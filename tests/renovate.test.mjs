import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const config = JSON.parse(readFileSync('renovate.json', 'utf8'))

test('Renovate 以 GitHub 正式发布同步管理两份 Dockerfile，保留 v 前缀', () => {
  assert.equal(config.forkProcessing, 'enabled')
  assert.ok(config.enabledManagers.includes('custom.regex'))
  const [manager] = config.customManagers
  assert.equal(manager.datasourceTemplate, 'github-releases')
  assert.equal(manager.depNameTemplate, 'tailscale/tailscale')
  assert.equal(manager.versioningTemplate, 'semver')
  const path = new RegExp(manager.managerFilePatterns[0].slice(1, -1))
  const line = new RegExp(manager.matchStrings[0])
  const version = new RegExp(manager.extractVersionTemplate)
  for (const file of ['Dockerfile', 'Dockerfile-alpine']) {
    assert.ok(path.test(file))
    const text = readFileSync(file, 'utf8')
    const current = line.exec(text).groups.currentValue
    const next = version.exec('v9.8.7').groups.version
    const updated = text.replace(line, match => match.replace(current, next))
    assert.match(updated, /^ARG DERP_VERSION=v9\.8\.7$/m)
  }
  assert.ok(!path.test('other/Dockerfile'))
  assert.equal(line.exec('FROM go\r\nARG DERP_VERSION=v1.2.3\r\n').groups.currentValue, '1.2.3')
  for (const invalid of ['latest', '1.2.3', 'v1.2.3-rc.1', 'v1.2.3+debug', 'v1.2']) {
    assert.equal(version.test(invalid), false)
    assert.equal(line.test('ARG DERP_VERSION=' + invalid), false)
  }
})

test('Tailscale 补丁与次版本可自动合并，大版本留给人工确认', () => {
  assert.equal(config.automerge, false)
  const rules = config.packageRules.filter(rule => rule.matchPackageNames?.includes('tailscale/tailscale'))
  assert.ok(rules.some(rule => rule.groupName && rule.ignoreUnstable))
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
