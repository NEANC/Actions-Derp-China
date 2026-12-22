import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 只接受 Dockerfile 中唯一的固定版本。标注标签需要再解引用一次。
export function releaseSource(text, api, alpine = true) {
  const lines = text.split(/\r?\n/).filter(line =>
    /^\s*ARG\s+DERP_VERSION\b/i.test(line) && (alpine || line !== 'ARG DERP_VERSION'))
  assert.equal(lines.length, 1, 'DERP_VERSION 必须且只能定义一次')
  assert.match(lines[0], /^ARG[ \t]+DERP_VERSION=v\d+\.\d+\.\d+[ \t]*$/)
  if (!alpine) assert.ok(text.split(/^FROM\s/im)[0].includes(lines[0]), 'Debian 必须使用全局默认值')
  const version = lines[0].split('=')[1].trim()
  const release = api(`releases/tags/${version}`)
  assert.equal(release.tag_name, version)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, false)
  if (!alpine) return { version }
  let { object } = api(`git/ref/tags/${version}`)
  if (object.type === 'tag') {
    assert.match(object.sha, /^[a-f0-9]{40}$/)
    object = api(`git/tags/${object.sha}`).object
  }
  assert.equal(object.type, 'commit')
  assert.match(object.sha, /^[a-f0-9]{40}$/)
  return { version, commit: object.sha }
}

// 开发与 PR 标签可以覆盖，正式标签由发布作业串行保护。
export function imageTarget(version, event, ref, repo, pr, alpine = true) {
  if (event === 'pull_request') {
    assert.ok(Number.isSafeInteger(pr.number) && pr.number > 0)
    const publish = pr.head.repo?.full_name === repo && pr.user.login !== 'dependabot[bot]'
    if (!alpine) assert.match(pr.head.sha, /^[a-f0-9]{40}$/)
    return { tag: `${version}-pr${pr.number}-${alpine ? 'alpine' : pr.head.sha.slice(0, 7)}`, publish }
  }
  assert.ok(['push', 'workflow_dispatch'].includes(event))
  const dev = alpine && ref === 'refs/heads/codex/refactor/alpine-build'
  assert.ok(dev || ref === 'refs/heads/main', '仅允许指定分支发布')
  if (!alpine) return { tag: version, publish: true }
  return { tag: version + (dev ? '-alpine-test' : '-alpine'), publish: true }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  const file = process.argv[2]
  assert.ok(['Dockerfile', 'Dockerfile-alpine'].includes(file))
  const alpine = file === 'Dockerfile-alpine'
  const source = releaseSource(readFileSync(file, 'utf8'), path =>
    JSON.parse(execFileSync('gh', ['api', 'repos/tailscale/tailscale/' + path], { encoding: 'utf8' })), alpine)
  const target = imageTarget(source.version, env.GITHUB_EVENT_NAME, env.GITHUB_REF, env.GITHUB_REPOSITORY, event.pull_request, alpine)
  for (const [key, value] of Object.entries({ ...source, ...target })) {
    appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  }
}
