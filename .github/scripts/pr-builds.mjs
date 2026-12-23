export const workflows = ['Builds-derpinchina.yml', 'Builds-derpinchina-alpine.yml']

// 只向当前仓库发送请求，PR 中的文本不进入 shell。
export async function github(path, method = 'GET', body) {
  const env = process.env
  const response = await fetch(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/' + path, {
    method, headers: { Authorization: 'Bearer ' + env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw Object.assign(new Error(method + ' ' + path + ' HTTP ' + response.status), { status: response.status })
  if (response.status !== 204) return response.json()
}

// GitHub 也可能返回带分支引用的路径，只接受主分支和当前 PR 分支。
export function fromWorkflow(run, file) {
  const path = '.github/workflows/' + file
  return run.path === path || ['main', run.head_branch].some(ref =>
    run.path === path + '@' + ref || run.path === path + '@refs/heads/' + ref)
}

// 同名工作流或其他分支的成功记录不能替代当前提交的检查。
export function matchesRun(run, pr) {
  return run.event === 'pull_request' && run.head_sha === pr.head.sha && run.head_branch === pr.head.ref &&
    run.head_repository?.full_name === pr.head.repo?.full_name &&
    (!run.pull_requests.length || run.pull_requests.some(p => p.number === pr.number && p.base.ref === 'main'))
}

// 按文件查询所有状态，防止旧的成功记录覆盖重跑中的新状态。
async function latestSuccess(file, pr, api) {
  const result = await api('actions/workflows/' + file + '/runs?event=pull_request&head_sha=' + pr.head.sha + '&per_page=100')
  if (result.total_count !== result.workflow_runs.length) return
  const [latest] = result.workflow_runs
    .filter(run => fromWorkflow(run, file) && matchesRun(run, pr))
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)
  if (latest?.status === 'completed' && latest.conclusion === 'success') return latest
}

// 合并和发布都要求同一提交的两种镜像通过最新一轮检查。
export async function successfulBuilds(pr, api) {
  const [debian, alpine] = await Promise.all(workflows.map(file => latestSuccess(file, pr, api)))
  if (debian && alpine) return { debian, alpine }
}
