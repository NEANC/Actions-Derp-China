import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { changeTitle, readChanges } from './renovate-changes.mjs'

const workflows = ['Builds-derpinchina.yml', 'Builds-derpinchina-alpine.yml']

// 只向当前仓库发送请求，PR 中的文本不进入 shell。
async function github(path, method = 'GET', body) {
  const env = process.env
  const response = await fetch(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/' + path, {
    method, headers: { Authorization: 'Bearer ' + env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw Object.assign(new Error(method + ' ' + path + ' HTTP ' + response.status), { status: response.status })
  if (response.status !== 204) return response.json()
}

// GitHub 也可能返回带分支引用的路径，只接受主分支和当前 PR 分支。
function fromWorkflow(run, file) {
  const path = '.github/workflows/' + file
  return run.path === path || ['main', run.head_branch].some(ref =>
    run.path === path + '@' + ref || run.path === path + '@refs/heads/' + ref)
}

// 运行记录可能没有关联 PR。此时仍通过同仓分支、目标分支和提交确定唯一的 PR。
async function pullNumber(event, repo, api) {
  const run = event.workflow_run
  if (!run) {
    const number = event.inputs.pr_number
    assert.match(String(number), /^[1-9]\d*$/)
    assert.ok(Number.isSafeInteger(Number(number)))
    return Number(number)
  }
  if (!workflows.some(file => fromWorkflow(run, file)) ||
      run.event !== 'pull_request' || run.status !== 'completed' || run.conclusion !== 'success' ||
      run.head_repository?.full_name !== repo || !run.head_branch.startsWith('renovate/')) return
  const head = encodeURIComponent(repo.split('/')[0] + ':' + run.head_branch)
  const pulls = await api('pulls?state=open&base=main&head=' + head)
  if (pulls.length === 1 && pulls[0].head.sha === run.head_sha && matchesRun(run, pulls[0])) return pulls[0].number
}

// 新增人工标签会暂停合并，不删除任何标签。
function updateKind(pr, repo) {
  if (pr.state !== 'open' || pr.draft !== false || pr.user.login !== 'renovate[bot]' ||
      pr.base.ref !== 'main' || pr.base.repo.full_name !== repo ||
      pr.head.repo?.full_name !== repo || !pr.head.ref.startsWith('renovate/')) return
  const labels = pr.labels.map(label => label.name)
  if (labels.length !== 2 || !labels.includes('renovate')) return
  return labels.find(label => label === 'tailscale' || label === 'github-actions')
}

// 同名工作流或其他分支的成功记录不能替代当前提交的检查。
function matchesRun(run, pr) {
  return run.event === 'pull_request' && run.head_sha === pr.head.sha && run.head_branch === pr.head.ref &&
    run.head_repository?.full_name === pr.head.repo?.full_name &&
    (!run.pull_requests.length || run.pull_requests.some(p => p.number === pr.number && p.base.ref === 'main'))
}

// 按文件查询所有状态，防止旧的成功记录覆盖重跑中的新状态。
async function passed(file, pr, api) {
  const result = await api('actions/workflows/' + file + '/runs?event=pull_request&head_sha=' + pr.head.sha + '&per_page=100')
  if (result.total_count !== result.workflow_runs.length) return false
  const [latest] = result.workflow_runs
    .filter(run => fromWorkflow(run, file) && matchesRun(run, pr))
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)
  return latest?.status === 'completed' && latest.conclusion === 'success'
}

// 每次重试都复核两个构建和 PR，合并请求用 sha 原子限定已检查的提交。
export async function mergeUpdate(event, repo, api, changes = readChanges, wait = delay) {
  const number = await pullNumber(event, repo, api)
  if (!number) return
  const path = 'pulls/' + number
  const pr = await api(path)
  const kind = updateKind(pr, repo)
  if (!kind || (event.workflow_run && !matchesRun(event.workflow_run, pr))) return
  const sha = pr.head.sha
  const title = changeTitle(kind, changes(pr.base.sha, sha))
  if (!title) return
  for (let attempt = 1; attempt <= 3; attempt++) {
    const checks = await Promise.all(workflows.map(file => passed(file, pr, api)))
    if (!checks.every(Boolean)) return
    const current = await api(path)
    if (current.head.sha !== sha || current.head.ref !== pr.head.ref || updateKind(current, repo) !== kind) return
    let result
    try {
      result = await api(path + '/merge', 'PUT', {
        sha, merge_method: 'squash', commit_title: title, commit_message: '',
      })
    } catch (error) {
      if (![405, 409].includes(error.status) || attempt === 3) throw error
      await wait(5000)
      continue
    }
    assert.equal(result.merged, true)
    assert.match(result.sha, /^[a-f0-9]{40}$/)
    // GITHUB_TOKEN 合并不会触发 push。派发失败只能补跑发布，不能重试合并。
    const dispatches = await Promise.allSettled(workflows.map(file =>
      api('actions/workflows/' + file + '/dispatches', 'POST', {
        ref: 'main', inputs: { merge_commit_sha: result.sha },
      })))
    const failed = workflows.filter((file, index) => dispatches[index].status === 'rejected')
    if (failed.length) {
      const causes = dispatches.filter(item => item.status === 'rejected').map(item => item.reason)
      throw new AggregateError(causes, '已合并，请在 main 单独补跑 ' + failed.join('、') + ' 并填写 merge_commit_sha=' + result.sha)
    }
    return result.sha
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const sha = await mergeUpdate(event, process.env.GITHUB_REPOSITORY, github)
  console.log(sha ? '已合并 ' + sha : '当前没有满足全部条件的更新，跳过合并')
}
