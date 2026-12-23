import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { imageTarget } from './image-release.mjs'
import { github, successfulBuilds } from './pr-builds.mjs'

// 从已合并提交反查同仓 PR。squash 会改变提交标识，文件树必须完全一致。
export async function prImage({ repo, sha, tree, version, kind, commit }, api) {
  assert.ok(['debian', 'alpine'].includes(kind))
  const alpine = kind === 'alpine'
  if (alpine && !/^[a-f0-9]{40}$/.test(commit)) return
  const pulls = await api('commits/' + sha + '/pulls')
  const [pr] = pulls
  if (pulls.length !== 1 || !pr.merged_at || pr.merge_commit_sha !== sha ||
      pr.base.ref !== 'main' || pr.base.repo.full_name !== repo || !/^[a-f0-9]{40}$/.test(pr.head.sha)) return
  const { tag, publish } = imageTarget(version, 'pull_request', '', repo, pr, alpine)
  if (!publish) return
  const head = await api('git/commits/' + pr.head.sha)
  if (head.tree.sha !== tree) return
  const builds = await successfulBuilds(pr, api)
  if (!builds) return

  // 只读本轮推送记录的名称。GitHub 的 artifact.digest 标识压缩包，与清单摘要不同。
  const run = builds[kind]
  const result = await api('actions/runs/' + run.id + '/artifacts?per_page=100')
  if (result.total_count !== result.artifacts.length) return
  const prefix = 'published-' + tag + '-' + run.run_attempt + '-' + (alpine ? commit + '-' : '')
  const records = result.artifacts.filter(a => a.name.startsWith(prefix))
  const [record] = records
  if (records.length !== 1 || record.expired !== false ||
      record.workflow_run?.id !== run.id || record.workflow_run.head_sha !== pr.head.sha) return
  const hash = record.name.slice(prefix.length)
  if (/^[a-f0-9]{64}$/.test(hash)) return { number: pr.number, run: run.id, digest: 'sha256:' + hash }
}

// 只把注册表明确报告的清单缺失视为可重建，鉴权和网络错误必须中止。
function manifestDigest(result) {
  if (result.status === 0) return 'sha256:' + createHash('sha256').update(result.stdout).digest('hex')
  if (/(manifest|name) unknown(["\s]|$)/.test(result.stderr)) return
  throw new Error(result.stderr?.toString() || '无法读取镜像清单')
}

// 先保留已有正式版本，再按不可变地址核对同一仓库中的预览镜像。
export async function releaseImage(options, api, inspect) {
  const { repo, version, kind } = options
  const image = 'docker://ghcr.io/' + repo.split('/')[0].toLowerCase() + '/derpin-china'
  const tag = version + (kind === 'alpine' ? '-alpine' : '')
  if (manifestDigest(inspect(image + ':' + tag))) return { exists: true }
  const candidate = await prImage(options, api)
  if (!candidate) return {}
  const actual = manifestDigest(inspect(image + '@' + candidate.digest))
  if (!actual) return {}
  assert.equal(actual, candidate.digest, '预览镜像清单摘要不一致')
  return candidate
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  assert.ok(['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME))
  const [sha, tree] = execFileSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], { encoding: 'utf8' }).trim().split(/\r?\n/)
  const result = await releaseImage({
    repo: env.GITHUB_REPOSITORY, sha, tree, version: env.VERSION, kind: process.argv[2], commit: env.COMMIT,
  }, github, source => spawnSync('skopeo', ['inspect', '--raw', '--creds', env.GITHUB_ACTOR + ':' + env.GH_TOKEN, source]))
  let summary = '没有匹配且可用的 PR 镜像，执行完整构建和验证。'
  if (result.exists) {
    appendFileSync(env.GITHUB_OUTPUT, 'exists=true\n')
    summary = '正式标签已存在，跳过构建和版本推送。'
  } else if (result.digest) {
    appendFileSync(env.GITHUB_OUTPUT, 'digest=' + result.digest + '\n')
    summary = `复用 PR #${result.number} 的运行 ${result.run}，镜像清单 ${result.digest}。`
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary + '\n')
}
