import assert from 'node:assert/strict'
import { imageTarget } from './image-release.mjs'
import { successfulBuilds } from './pr-builds.mjs'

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
