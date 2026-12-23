import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { prImage, releaseImage } from '../.github/scripts/pr-image.mjs'

const repo = 'NEANC/Actions-Derp-China'
const head = 'a'.repeat(40)
const sha = 'b'.repeat(40)
const tree = 'c'.repeat(40)
const commit = 'd'.repeat(40)
const version = 'v1.2.3'
const hashes = { debian: '1'.repeat(64), alpine: '2'.repeat(64) }

// 模拟 squash 合并后查询的 PR、两个工作流及各自的推送结果。
function fixture() {
  const pr = {
    number: 7, merged_at: '2026-12-22T06:00:00Z', merge_commit_sha: sha, user: { login: 'renovate[bot]' },
    base: { ref: 'main', repo: { full_name: repo } },
    head: { sha: head, ref: 'renovate/tailscale', repo: { full_name: repo } },
  }
  const pulls = [pr]
  const git = { tree: { sha: tree } }
  const runs = {}
  const records = {}
  const responses = { ['commits/' + sha + '/pulls']: pulls, ['git/commits/' + head]: git }
  for (const kind of ['debian', 'alpine']) {
    const alpine = kind === 'alpine'
    const file = alpine ? 'Builds-derpinchina-alpine.yml' : 'Builds-derpinchina.yml'
    const id = alpine ? 88 : 77
    runs[kind] = {
      id, event: 'pull_request', path: '.github/workflows/' + file, run_number: 12, run_attempt: 2,
      head_branch: pr.head.ref, head_sha: head, head_repository: { full_name: repo },
      pull_requests: [], status: 'completed', conclusion: 'success',
    }
    responses['actions/workflows/' + file + '/runs?event=pull_request&head_sha=' + head + '&per_page=100'] =
      { total_count: 1, workflow_runs: [runs[kind]] }
    const prefix = alpine ? 'v1.2.3-pr7-alpine-2-' + commit : 'v1.2.3-pr7-aaaaaaa-2'
    const record = {
      name: 'published-' + prefix + '-' + hashes[kind], expired: false,
      workflow_run: { id, head_sha: head }, digest: 'sha256:' + '3'.repeat(64),
    }
    records[kind] = { total_count: 2, artifacts: [record, { name: kind + '-image' }] }
    responses['actions/runs/' + id + '/artifacts?per_page=100'] = records[kind]
  }
  // 只接受本次合并对应的只读查询。
  const api = async path => {
    assert.ok(Object.hasOwn(responses, path), path)
    return responses[path]
  }
  const find = (kind, args = {}) => prImage({ repo, sha, tree, version, kind, commit, ...args }, api)
  return { pr, pulls, git, runs, records, find, api }
}

test('读取对应运行的清单摘要，同一 PR 的两种镜像互不混用', async () => {
  const f = fixture()
  f.runs.alpine.pull_requests = [{ number: 7, base: { ref: 'main' } }]
  assert.deepEqual(await f.find('debian', { commit: '' }), { number: 7, run: 77, digest: 'sha256:' + hashes.debian })
  assert.deepEqual(await f.find('alpine'), { number: 7, run: 88, digest: 'sha256:' + hashes.alpine })
})

test('仅复用唯一同仓已合并 PR，且合并后的文件树必须与已验证提交相同', async () => {
  for (const change of [
    f => f.pulls.pop(), f => f.pulls.push(f.pr), f => { f.pr.merged_at = null },
    f => { f.pr.merge_commit_sha = head }, f => { f.pr.base.ref = 'other' },
    f => { f.pr.base.repo.full_name = 'fork/repo' }, f => { f.pr.head.repo = null },
    f => { f.pr.head.repo.full_name = 'fork/repo' }, f => { f.pr.user.login = 'dependabot[bot]' },
    f => { f.pr.head.sha = 'main' }, f => { f.git.tree.sha = head },
    f => { f.runs.debian.conclusion = 'failure' }, f => { f.runs.alpine.status = 'queued' },
    f => { f.runs.alpine.head_branch = 'other' }, f => { f.runs.debian.head_sha = sha },
  ]) {
    const f = fixture()
    change(f)
    for (const kind of ['debian', 'alpine']) assert.equal(await f.find(kind), undefined, String(change))
  }
})

test('拒绝过期、跨运行、歧义和无效摘要，仅影响对应镜像', async () => {
  for (const change of [
    (r, a) => { a.expired = true }, (r, a) => { a.workflow_run.id = 88 },
    (r, a) => { a.workflow_run.head_sha = sha }, (r, a) => { a.name += '-extra' },
    (r, a) => { a.name = a.name.replace('-pr7-', '-pr8-') }, (r, a) => { a.name = a.name.replace('-2-', '-1-') },
    (r, a) => { a.name = a.name.replace(hashes.debian, 'z'.repeat(64)) },
    (r, a) => { r.artifacts.push({ ...a, name: a.name.replace(hashes.debian, hashes.alpine) }); r.total_count++ },
    r => { r.total_count++ }, r => { r.artifacts.shift(); r.total_count-- },
  ]) {
    const f = fixture()
    const records = f.records.debian
    change(records, records.artifacts[0])
    assert.equal(await f.find('debian'), undefined, String(change))
    assert.equal((await f.find('alpine')).run, 88)
  }
})

test('版本或上游源码变化时不复用，禁止把另一种镜像作为候选', async () => {
  const f = fixture()
  for (const kind of ['debian', 'alpine']) assert.equal(await f.find(kind, { version: 'v1.2.4' }), undefined)
  assert.equal(await f.find('alpine', { commit: head }), undefined)
  assert.equal(await f.find('alpine', { commit: '' }), undefined)
  await assert.rejects(f.find('other'))
})

test('正式标签优先，只有明确缺少清单才继续，鉴权和网络错误阻断发布', async () => {
  const options = { repo, sha, tree, version, kind: 'debian' }
  const resolve = result => releaseImage(options, assert.fail, source => {
    assert.equal(source, 'docker://ghcr.io/neanc/derpin-china:v1.2.3')
    return result
  })
  assert.deepEqual(await resolve({ status: 0, stdout: '{}' }), { exists: true })
  for (const stderr of ['denied', 'timeout', 'manifest unknownish', 'proxy 404']) {
    await assert.rejects(resolve({ status: 1, stderr }), new RegExp(stderr))
  }
  const missing = () => ({ status: 1, stderr: 'manifest unknown' })
  assert.deepEqual(await releaseImage(options, async () => [], missing), {})
  await assert.rejects(releaseImage(options, async () => { throw new Error('HTTP 403') }, missing), /HTTP 403/)
})

test('仅按仓库清单摘要读取预览镜像，已删除则重建，摘要不一致则阻断', async () => {
  const manifest = Buffer.from('{"schemaVersion":2}')
  const hash = createHash('sha256').update(manifest).digest('hex')
  for (const kind of ['debian', 'alpine']) {
    const f = fixture()
    const record = f.records[kind].artifacts[0]
    record.name = record.name.replace(hashes[kind], hash)
    const image = 'docker://ghcr.io/neanc/derpin-china'
    const tag = version + (kind === 'alpine' ? '-alpine' : '')
    const missing = { status: 1, stderr: 'reading manifest: manifest unknown"' }
    const resolve = result => releaseImage({ repo, sha, tree, version, kind, commit }, f.api, source => {
      if (source === image + ':' + tag) return missing
      assert.equal(source, image + '@sha256:' + hash)
      return result
    })
    assert.deepEqual(await resolve({ status: 0, stdout: manifest }), {
      number: 7, run: record.workflow_run.id, digest: 'sha256:' + hash,
    })
    assert.deepEqual(await resolve(missing), {})
    await assert.rejects(resolve({ status: 0, stdout: 'changed' }), /清单摘要/)
    await assert.rejects(resolve({ status: 1, stderr: 'denied' }), /denied/)
  }
})
