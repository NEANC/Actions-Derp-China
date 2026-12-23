import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { changeTitle, readChanges } from '../.github/scripts/renovate-changes.mjs'

// 使用真实 Git 对象验证文件内容与元数据，不依赖 GitHub 可能截断的补丁。
function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'derp-merge-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.hooksPath', 'no-hooks')
  // 仅在临时 Git 仓库生成用于比对的提交。
  const commit = () => {
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test')
    return git('rev-parse', 'HEAD')
  }
  const files = ['Dockerfile', 'Dockerfile-alpine']
  for (const file of files) writeFileSync(join(cwd, file), 'ARG DERP_VERSION=v1.9.8\n')
  git('add', '.')
  const base = commit()
  // 固定共同祖先，模拟主分支其后有无关提交。
  writeFileSync(join(cwd, 'other'), 'other')
  git('add', '.')
  const main = commit()
  git('switch', '--quiet', '--detach', base)
  return { cwd, git, commit, files, main }
}

test('从三点差异核对两处同版本升级，拒绝仅改一份、掺杂文件和模式变化', t => {
  const { cwd, git, commit, files, main } = history(t)
  for (const file of files) {
    writeFileSync(join(cwd, file), 'ARG DERP_VERSION=v1.10.0\n')
    git('add', file)
    const title = changeTitle('tailscale', readChanges(main, commit(), cwd))
    assert.equal(title, file === 'Dockerfile' ? null : 'chore(deps): 更新 Tailscale 至 v1.10.0')
  }
  git('update-index', '--chmod=+x', 'Dockerfile')
  assert.equal(changeTitle('tailscale', readChanges(main, commit(), cwd)), null)
  git('update-index', '--chmod=-x', 'Dockerfile')
  writeFileSync(join(cwd, 'extra'), 'extra')
  git('add', 'extra')
  assert.equal(changeTitle('tailscale', readChanges(main, commit(), cwd)), null)
})

// 构造与 Git 原始对象等价的单文件差异。
function versionChange(file, next, before = '1.9.8') {
  return { file, before: 'ARG DERP_VERSION=v' + before + '\n', after: 'ARG DERP_VERSION=v' + next + '\n' }
}

test('只接受两处相同的正式补丁或次版本，拒绝回退、主版本和其他内容', () => {
  const pair = next => ['Dockerfile', 'Dockerfile-alpine'].map(file => versionChange(file, next))
  assert.equal(changeTitle('tailscale', pair('1.9.10')), 'chore(deps): 更新 Tailscale 至 v1.9.10')
  for (const next of ['2.0.0', '1.9.8', '1.9.7', '1.8.12', '1.9.9-beta', '1.09.9', '1.9.9\nRUN echo leak']) {
    assert.equal(changeTitle('tailscale', pair(next)), null)
  }
  for (const edit of [{ file: 'tmp/Dockerfile' }, { before: 'ARG DERP_VERSION=v1.9.6\n' },
    { after: 'ARG DERP_VERSION=v1.9.11\n' }, { after: 'ARG DERP_VERSION=v1.9.10' }]) {
    const changes = pair('1.9.10')
    Object.assign(changes[0], edit)
    assert.equal(changeTitle('tailscale', changes), null)
  }
  assert.equal(changeTitle('tailscale', [pair('1.9.10')[0], versionChange('Dockerfile-alpine', '1.9.10', '1.9.80')]), null)
  assert.equal(changeTitle('github-actions', pair('1.9.10')), null)
})

test('同一 Action 可跨文件更新主版本，拒绝其他依赖、脚本、权限和任意引用', () => {
  // 基于真实工作流的两种步骤缩进，避免锁定当前主版本。
  const workflows = ['Builds-derpinchina.yml', 'Builds-derpinchina-alpine.yml'].map(name => {
    const file = '.github/workflows/' + name
    const before = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replace(/actions\/checkout@v\d+/g, 'actions/checkout@v9')
    return { file, before, after: before.replaceAll('actions/checkout@v9', 'actions/checkout@v10') }
  })
  const title = changes => changeTitle('github-actions', changes)
  assert.equal(title(workflows), 'chore(deps): 更新工作流依赖 actions/checkout 至 v10')
  const [first, second] = workflows
  for (const ref of ['v8', 'v9', 'v11', 'v10.1', 'main', 'v10 # tag', 'b'.repeat(40)]) {
    assert.equal(title([first, { ...second, after: second.after.replaceAll('checkout@v10', 'checkout@' + ref) }]), null)
  }
  assert.equal(title([first, { ...second, after: second.after.replace('contents: read', 'contents: write') }]), null)
  assert.equal(title([first, { ...second, file: '.github/scripts/action.yml' }]), null)
  assert.equal(title([first, { ...second, before: second.before.replace('actions/', 'evil/') }]), null)
  assert.equal(title([first, { ...second, after: second.before.replace(/docker\/login-action@v\d+/, 'docker/login-action@v10') }]), null)
  assert.equal(title([{ file: first.file, before: '          uses: a/b@v1', after: '          uses: a/b@v2' }]), null)
  assert.equal(title([]), null)
})
