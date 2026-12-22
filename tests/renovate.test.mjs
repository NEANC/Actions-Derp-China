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
