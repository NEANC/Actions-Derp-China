import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const config = JSON.parse(readFileSync('renovate.json', 'utf8'))

test('Renovate 关闭依赖面板与告警 Issue，更新 PR 无需面板审批', () => {
  assert.deepEqual(config.extends, ['config:recommended', ':disableDependencyDashboard'])
  assert.deepEqual(config.suppressNotifications, ['configErrorIssue', 'missingCredentialsError'])
  for (const rule of [config, ...config.packageRules]) {
    assert.notEqual(rule.dependencyDashboardApproval, true)
    assert.notEqual(rule.prCreation, 'approval')
  }
})

test('Renovate 以官方 Bookworm amd64 包同步管理两份 Dockerfile，保留 v 前缀', () => {
  assert.equal(config.forkProcessing, 'enabled')
  assert.ok(config.enabledManagers.includes('custom.regex'))
  const [manager] = config.customManagers
  assert.equal(manager.datasourceTemplate, 'deb')
  assert.equal(manager.depNameTemplate, 'tailscale')
  assert.equal(manager.registryUrlTemplate, 'https://pkgs.tailscale.com/stable/debian?suite=bookworm&components=main&binaryArch=amd64')
  assert.equal(manager.versioningTemplate, 'semver')
  const path = new RegExp(manager.managerFilePatterns[0].slice(1, -1))
  const line = new RegExp(manager.matchStrings[0])
  const version = new RegExp(manager.extractVersionTemplate)
  for (const file of ['Dockerfile', 'Dockerfile-alpine']) {
    assert.ok(path.test(file))
    const text = readFileSync(file, 'utf8')
    const current = line.exec(text).groups.currentValue
    const next = version.exec('9.8.7').groups.version
    const updated = text.replace(line, match => match.replace(current, next))
    assert.match(updated, /^ARG DERP_VERSION=v9\.8\.7$/m)
  }
  assert.ok(!path.test('other/Dockerfile'))
  assert.equal(line.exec('FROM go\r\nARG DERP_VERSION=v1.2.3\r\n').groups.currentValue, '1.2.3')
  for (const invalid of ['latest', 'v1.2.3', '1.2.3-rc.1', '1.2.3+debug', '1.2', '1:1.2.3', '1.2.3-1']) {
    assert.equal(version.test(invalid), false)
    assert.equal(line.test('ARG DERP_VERSION=v' + invalid), false)
  }
  assert.equal(line.test('ARG DERP_VERSION=1.2.3'), false)
})

test('Tailscale 补丁与次版本可自动合并，大版本留给人工确认', () => {
  assert.equal(config.automerge, false)
  const rules = config.packageRules.filter(rule => rule.matchPackageNames?.includes('tailscale'))
  assert.ok(rules.some(rule => rule.groupName === 'Tailscale' && rule.ignoreUnstable))
  for (const type of ['patch', 'minor', 'major']) {
    const labels = rules.find(rule => rule.matchUpdateTypes?.includes(type)).addLabels
    assert.deepEqual(labels, ['renovate', type === 'major' ? 'major' : 'tailscale'])
  }
})

test('仅允许 Alpine 构建的基础镜像和 uses 主版本更新，排除 runner 和摘要', () => {
  assert.deepEqual(config.enabledManagers, ['custom.regex', 'dockerfile', 'github-actions'])
  assert.deepEqual(config.includePaths, ['Dockerfile', 'Dockerfile-alpine', '.github/workflows/*.yml', '.github/workflows/*.yaml'])
  assert.equal(config.pinDigests, false)
  const rules = config.packageRules
  const enabled = rules.filter(rule => rule.enabled === true)
  assert.equal(enabled.length, 2)
  const [docker, actions] = enabled
  assert.deepEqual(docker.matchFileNames, ['Dockerfile-alpine'])
  assert.deepEqual(docker.matchPackageNames, ['golang', 'alpine'])
  assert.deepEqual(docker.addLabels, ['renovate', 'major'])
  assert.deepEqual(actions.matchDepTypes, ['action'])
  assert.deepEqual(actions.addLabels, ['renovate', 'github-actions'])
  assert.match('v123', new RegExp(actions.allowedVersions.slice(1, -1)))
  assert.doesNotMatch('v1.2.3', new RegExp(actions.allowedVersions.slice(1, -1)))
  for (const manager of ['dockerfile', 'github-actions']) {
    const disabled = rules.filter(rule => rule.matchManagers?.includes(manager) && rule.enabled === false)
    assert.ok(disabled.some(rule => !rule.matchUpdateTypes))
    for (const type of ['minor', 'patch', 'digest', 'pinDigest', 'pin']) {
      assert.ok(disabled.some(rule => rule.matchUpdateTypes?.includes(type)))
    }
  }
})

test('自动提交使用中文摘要和英文类型范围，避免标签重复加 v', () => {
  assert.equal(config.semanticCommits, 'enabled')
  assert.equal(config.semanticCommitType, 'chore')
  assert.equal(config.semanticCommitScope, 'deps')
  assert.equal(config.commitMessageAction, '更新')
  assert.equal(config.commitMessageLowerCase, 'never')
  const topics = config.packageRules.filter(rule => rule.commitMessageTopic)
  assert.equal(topics.length, 3)
  // Docker 数据源会用英文默认值覆盖全局模板。
  assert.equal(topics[1].commitMessageExtra, '至 {{{newValue}}}')
  for (const [rule, dep, value, expected] of [
    [topics[0], 'tailscale', '1.2.3', '更新 Tailscale 至 v1.2.3'],
    [topics[1], 'alpine', '4.0', '更新基础镜像 alpine 至 4.0'],
    [topics[2], 'actions/checkout', 'v8', '更新工作流依赖 actions/checkout 至 v8'],
  ]) {
    const text = [rule.commitMessageAction ?? config.commitMessageAction, rule.commitMessageTopic,
      rule.commitMessageExtra ?? config.commitMessageExtra].join(' ')
    assert.equal(text.replace('{{{depName}}}', dep).replace('{{{newValue}}}', value), expected)
  }
})
