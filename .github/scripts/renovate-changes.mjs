import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// 只读 Git 对象，按字节比较完整文件，不检出 PR，也不依赖可能被截断的补丁。
export function readChanges(base, head, cwd) {
  assert.match(base, /^[a-f0-9]{40}$/)
  assert.match(head, /^[a-f0-9]{40}$/)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'latin1' })
  const fields = git('diff', '--raw', '--no-abbrev', '--no-renames', '-z', base + '...' + head).split('\0')
  const changes = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    const entry = /^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/.exec(fields[i])
    if (!entry) return []
    changes.push({
      file: fields[i + 1],
      before: git('cat-file', 'blob', entry[1]),
      after: git('cat-file', 'blob', entry[2]),
    })
  }
  return changes
}

// 两份构建文件只能发生同一次正式版本升级。
function tailscaleTitle(changes) {
  if (changes.length !== 2 || !['Dockerfile', 'Dockerfile-alpine'].every(name => changes.some(c => c.file === name))) return null
  const pattern = /^ARG DERP_VERSION=v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/m
  const old = pattern.exec(changes[0].before)
  const next = pattern.exec(changes[0].after)
  if (!old || !next || old[1] !== next[1]) return null
  if (BigInt(next[2]) < BigInt(old[2]) || (next[2] === old[2] && BigInt(next[3]) <= BigInt(old[3]))) return null
  if (!changes.every(({ before, after }) => pattern.exec(before)?.[0] === old[0] && before.replace(pattern, next[0]) === after)) return null
  return 'chore(deps): 更新 Tailscale 至 ' + next[0].split('=')[1]
}

// 仅匹配仓库现有的步骤缩进，逐行核对 Action 的名称和目标主版本。
function actionTitle(changes) {
  const pattern = /^(      - |        )uses: ([\w.-]+\/[\w.-]+)@v([1-9]\d*)$/
  let title = null
  for (const { file, before, after } of changes) {
    if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file)) return null
    const lines = before.split('\n')
    const updated = after.split('\n')
    if (lines.length !== updated.length || before === after) return null
    for (const [i, line] of lines.entries()) {
      if (line === updated[i]) continue
      const old = pattern.exec(line)
      const next = pattern.exec(updated[i])
      if (!old || !next || old[1] !== next[1] || old[2] !== next[2] || BigInt(old[3]) >= BigInt(next[3])) return null
      const message = 'chore(deps): 更新工作流依赖 ' + next[2] + ' 至 v' + next[3]
      if (title && title !== message) return null
      title = message
    }
  }
  return title
}

// 不将 PR 标题或正文拼入提交信息。
export function changeTitle(kind, changes) {
  if (kind === 'tailscale') return tailscaleTitle(changes)
  if (kind === 'github-actions') return actionTitle(changes)
  return null
}
