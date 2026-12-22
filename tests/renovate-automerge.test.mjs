import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { mergeUpdate } from '../.github/scripts/renovate-automerge.mjs'

const repo = 'NEANC/Actions-Derp-China'
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const merged = 'c'.repeat(40)
const branch = 'renovate/tailscale'
const builds = ['Builds-derpinchina.yml', 'Builds-derpinchina-alpine.yml']
const dispatches = builds.map(file => ({
  path: 'actions/workflows/' + file + '/dispatches', method: 'POST',
  body: { ref: 'main', inputs: { merge_commit_sha: merged } },
}))

// 模拟两个构建的最新记录，包含 GitHub 返回空关联列表的情形。
function fixture() {
  const pr = {
    number: 7, state: 'open', draft: false, user: { login: 'renovate[bot]' },
    base: { ref: 'main', sha: base, repo: { full_name: repo } },
    head: { ref: branch, sha: head, repo: { full_name: repo } },
    labels: [{ name: 'renovate' }, { name: 'tailscale' }],
  }
  const runs = builds.map(file => [{
    event: 'pull_request', path: '.github/workflows/' + file, head_repository: { full_name: repo },
    head_branch: branch, head_sha: head, pull_requests: [], status: 'completed', conclusion: 'success',
    run_number: 10, run_attempt: 1,
  }])
  const changes = ['Dockerfile', 'Dockerfile-alpine'].map(file => ({
    file, before: 'ARG DERP_VERSION=v1.2.3\n', after: 'ARG DERP_VERSION=v1.2.4\n',
  }))
  const event = { workflow_run: structuredClone(runs[0][0]) }
  const writes = []
  // 只接受限定仓库、分支、事件、提交和文件的查询。
  async function api(path, method = 'GET', body) {
    if (method !== 'GET') {
      writes.push({ path, method, body })
      if (method === 'POST') return
      assert.equal(path, 'pulls/7/merge')
      return { merged: true, sha: merged }
    }
    if (path === 'pulls?state=open&base=main&head=NEANC%3Arenovate%2Ftailscale') return [pr]
    if (path === 'pulls/7') return pr
    const index = builds.findIndex(file => path === 'actions/workflows/' + file + '/runs?event=pull_request&head_sha=' + head + '&per_page=100')
    assert.notEqual(index, -1, path)
    return { workflow_runs: runs[index], total_count: runs[index].length }
  }
  // 隔离网络请求与等待时间，实际执行校验和合并决策。
  const execute = (trigger = event, request = api) => mergeUpdate(trigger, repo, request, (from, to) => {
    assert.equal(from, base)
    assert.equal(to, head)
    return changes
  }, async () => {})
  return { pr, runs, changes, event, writes, execute, api }
}

test('两个工作流通过后按精确提交合并，支持事件缺少关联 PR 和手动重试', async () => {
  for (const trigger of [undefined, { inputs: { pr_number: '7' } }]) {
    const f = fixture()
    assert.equal(await f.execute(trigger), merged)
    assert.deepEqual(f.writes, [{ path: 'pulls/7/merge', method: 'PUT', body: {
      sha: head, merge_method: 'squash', commit_title: 'chore(deps): 更新 Tailscale 至 v1.2.4', commit_message: '',
    } }, ...dispatches])
  }
})

test('Action 主版本更新符合相同合并条件，保留全部标签', async () => {
  const f = fixture()
  f.pr.labels[1].name = 'github-actions'
  f.changes.splice(0, 2, { file: '.github/workflows/action.yml', before: '      - uses: a/b@v1', after: '      - uses: a/b@v2' })
  assert.equal(await f.execute(), merged)
  assert.equal(f.writes[0].body.commit_title, 'chore(deps): 更新工作流依赖 a/b 至 v2')
  assert.deepEqual(f.writes.slice(1), dispatches)
})

test('仅在真实合并后派发两份工作流，失败时只提示补跑失败项', async () => {
  for (const invalid of [{ merged: false, sha: merged }, { merged: true, sha: 'invalid' }]) {
    const f = fixture()
    await assert.rejects(f.execute(undefined, (...args) => args[1] === 'PUT' ? invalid : f.api(...args)))
    assert.deepEqual(f.writes, [])
  }
  for (const failed of [[0], [1], [0, 1]]) {
    const f = fixture()
    await assert.rejects(f.execute(undefined, async (...args) => {
      const result = await f.api(...args)
      if (failed.some(i => dispatches[i].path === args[0])) throw Object.assign(new Error('dispatch'), { status: 409 })
      return result
    }), error => {
      assert.match(error.message, new RegExp('main.*merge_commit_sha=' + merged))
      for (const [i, file] of builds.entries()) assert.equal(error.message.includes(file), failed.includes(i))
      return true
    })
    assert.deepEqual(f.writes.map(write => write.method), ['PUT', 'POST', 'POST'])
    assert.deepEqual(f.writes.slice(1), dispatches)
    f.pr.state = 'closed'
    await f.execute({ inputs: { pr_number: '7' } })
    assert.equal(f.writes.length, 3)
  }
})

test('同名伪造、外部仓库和过期事件不触发自动合并', async () => {
  for (const mutate of [
    f => { f.event.workflow_run.path = '.github/workflows/other.yml' },
    f => { f.event.workflow_run.event = 'push' },
    f => { f.event.workflow_run.head_repository.full_name = 'fork/other' },
    f => { f.event.workflow_run.conclusion = 'failure' },
    f => { f.event.workflow_run.head_sha = base },
    f => { f.event.workflow_run.pull_requests = [{ number: 123 }] },
  ]) {
    const f = fixture()
    mutate(f)
    await f.execute()
    assert.deepEqual(f.writes, [], String(mutate))
  }
})

test('兼容工作流路径的引用后缀，同时拒绝伪造文件名和无关分支', async () => {
  for (const suffix of ['@main', '@refs/heads/main', '@' + branch, '@refs/heads/' + branch]) {
    const f = fixture()
    f.event.workflow_run.path += suffix
    for (const [run] of f.runs) run.path += suffix
    assert.equal(await f.execute(), merged, suffix)
  }
  for (const suffix of ['@main.yml', '@refs/heads/other', '@main@other', '.bak@main']) {
    const f = fixture()
    f.event.workflow_run.path += suffix
    await f.execute()
    f.runs[1][0].path += suffix
    await f.execute({ inputs: { pr_number: '7' } })
    assert.deepEqual(f.writes, [], suffix)
  }
})

test('自动与手动均核对作者、同仓来源、标签及改动，手动只接受正整数编号', async () => {
  for (const mutate of [
    f => { f.pr.user.login = 'other' }, f => { f.pr.draft = true }, f => { f.pr.state = 'closed' },
    f => { f.pr.base.ref = 'dev' }, f => { f.pr.head.ref = 'other' },
    f => { f.pr.base.repo.full_name = 'fork/other' }, f => { f.pr.head.repo = null },
    f => { f.pr.labels = [] }, f => { f.pr.labels[1].name = 'major' },
    f => { f.pr.labels.push({ name: 'hold' }) }, f => { f.pr.labels.push({ name: 'github-actions' }) },
    f => { f.changes[0].after += 'RUN something' },
  ]) {
    const f = fixture()
    mutate(f)
    await f.execute()
    assert.deepEqual(f.writes, [], String(mutate))
    await f.execute({ inputs: { pr_number: '7' } })
    assert.deepEqual(f.writes, [], String(mutate))
  }
  for (const number of ['0', '7.5', '-7', '7/merge', '']) {
    await assert.rejects(fixture().execute({ inputs: { pr_number: number } }))
  }
})

test('每个文件分别检查最新运行与重跑，过期成功和其他 PR 的检查无效', async () => {
  for (const index of [0, 1]) {
    for (const invalid of [
      { status: 'in_progress', run_attempt: 2 }, { conclusion: 'failure', run_number: 11 },
      { path: '.github/workflows/fake.yml' }, { event: 'push' }, { head_sha: base },
      { head_branch: 'other' }, { head_repository: { full_name: 'fork/repo' } },
      { pull_requests: [{ number: 7, base: { ref: 'dev' } }] }, { pull_requests: [{ number: 2 }] },
    ]) {
      const f = fixture()
      const list = f.runs[index]
      if (invalid.run_number || invalid.run_attempt) list.push({ ...list[0], ...invalid })
      else Object.assign(list[0], invalid)
      await f.execute()
      assert.deepEqual(f.writes, [], JSON.stringify(invalid))
    }
    const f = fixture()
    f.runs[index].unshift({ ...f.runs[index][0], run_number: 9, conclusion: 'failure' })
    assert.equal(await f.execute(), merged)
  }
})

test('合并前重新获取标签和头部，冲突后复核检查并有限重试', async () => {
  for (const update of [f => { f.pr.head.sha = base }, f => { f.pr.labels.push({ name: 'hold' }) }]) {
    const f = fixture()
    await f.execute(undefined, async (...args) => {
      const response = await f.api(...args)
      if (args[0].includes('/runs?')) update(f)
      return structuredClone(response)
    })
    assert.equal(f.writes.length, 0)
  }
  for (const status of [405, 409, 403]) {
    const f = fixture()
    let attempts = 0
    const run = f.execute(undefined, async (...args) => {
      if (args[1] === 'PUT' && attempts++ === 0) {
        if (status === 409) f.runs[1][0].status = 'in_progress'
        throw Object.assign(new Error('merge'), { status })
      }
      return f.api(...args)
    })
    if (status === 403) await assert.rejects(run, /merge/)
    else assert.equal(await run, status === 405 ? merged : undefined)
    assert.equal(attempts, status === 405 ? 2 : 1)
  }
})

test('拒绝不完整的检查记录，合并持续失败时明确终止', async () => {
  const f = fixture()
  await f.execute(undefined, async (...args) => {
    const result = await f.api(...args)
    if (result.workflow_runs) result.total_count++
    return result
  })
  assert.deepEqual(f.writes, [])
  let attempts = 0
  await assert.rejects(f.execute(undefined, async (...args) => {
    if (args[1] === 'PUT') {
      attempts++
      throw Object.assign(new Error('blocked'), { status: 405 })
    }
    return f.api(...args)
  }), /blocked/)
  assert.equal(attempts, 3)
})

test('写权限作业只在 main 运行可信脚本，所有工作流依赖使用主版本标签', () => {
  const dir = '.github/workflows/'
  const workflow = readFileSync(dir + 'renovate-automerge.yml', 'utf8')
  for (const file of builds) assert.ok(workflow.includes(readFileSync(dir + file, 'utf8').split(/\r?\n/)[0].slice(6)))
  assert.match(workflow, /workflow_run:[\s\S]*types: \[completed\]/)
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/)
  assert.match(workflow, /fetch-depth: 0/)
  assert.match(workflow, /persist-credentials: false/)
  assert.match(workflow, /actions: write/)
  assert.match(workflow, /run: node \.github\/scripts\/renovate-automerge\.mjs/)
  assert.doesNotMatch(workflow, /pull_request_target|download-artifact|packages: write|secrets\./)
  for (const name of readdirSync(dir).filter(file => /\.ya?ml$/.test(file))) {
    for (const [, value] of readFileSync(dir + name, 'utf8').matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)) {
      assert.match(value, /^[\w.-]+\/[\w.-]+@v[1-9]\d*$/)
    }
  }
})
