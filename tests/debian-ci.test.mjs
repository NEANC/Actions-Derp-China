import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { imageTarget, releaseSource } from '../.github/scripts/image-release.mjs'

const workflow = readFileSync('.github/workflows/Builds-derpinchina.yml', 'utf8').replaceAll('\r\n', '\n')
const main = 'refs/heads/main'
const repo = 'NEANC/Actions-Derp-China'
const sha = 'a'.repeat(40)
const tag = 'v1.106.5'

test('Debian 读取唯一全局默认版本，验证正式发布，拒绝阶段覆盖', () => {
  const text = 'ARG DERP_VERSION=' + tag + '\nFROM golang\nARG DERP_VERSION\nFROM debian\nARG DERP_VERSION\n'
  const api = path => {
    assert.equal(path, 'releases/tags/' + tag)
    return { tag_name: tag, draft: false, prerelease: false }
  }
  assert.deepEqual(releaseSource(text, api, false), { version: tag })
  for (const invalid of [text.repeat(2), text.replace(tag, 'latest'), text + 'ARG DERP_VERSION=v1.106.6', 'FROM go\n' + text]) {
    assert.throws(() => releaseSource(invalid, api, false))
  }
  assert.throws(() => releaseSource(text, path => ({ ...api(path), prerelease: true }), false))
})

test('Debian 仅 main 发布正式标签，同仓 PR 限定编号与提交，外部 PR 只验证', () => {
  const pr = { number: 42, head: { sha, repo: { full_name: repo } }, user: { login: 'renovate[bot]' } }
  for (const event of ['push', 'workflow_dispatch']) {
    assert.deepEqual(imageTarget(tag, event, main, repo, null, false), { tag, publish: true })
    assert.throws(() => imageTarget(tag, event, 'refs/heads/codex/refactor/alpine-build', repo, null, false))
  }
  const target = repository => imageTarget(tag, 'pull_request', '', repository, pr, false)
  assert.deepEqual(target(repo), { tag: tag + '-pr42-aaaaaaa', publish: true })
  assert.equal(target('fork/other').publish, false)
  pr.user.login = 'dependabot[bot]'
  assert.equal(target(repo).publish, false)
  pr.head.sha = 'main'
  assert.throws(() => target(repo))
})

test('Debian 移除定时选版，串行发布，外部 Action 使用标准主版本', () => {
  assert.doesNotMatch(workflow, /schedule:|cron:|timezone:|releases\/latest/)
  assert.match(workflow, /push:\n    branches: \[main\]/)
  assert.match(workflow, /pull_request:\n    branches: \[main\]/)
  assert.match(workflow, /concurrency:\n  group: debian-.*\n  cancel-in-progress: false\n  queue: max/)
  for (const [, action] of workflow.matchAll(/uses:\s*(\S+)/g)) assert.match(action, /^[\w.-]+\/[\w.-]+@v\d+$/)
  const [build, publish] = workflow.split(/^  publish:/m)
  assert.doesNotMatch(build, /packages: write/)
  assert.match(build, /image-release.mjs Dockerfile\b/)
  assert.match(build, /steps\.existing\.outputs\.exists != 'true'[\s\S]*docker build [\s\S]+verify-debian.sh[\s\S]+upload-artifact/)
  assert.match(publish, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
  assert.match(publish, /packages: write/)
  assert.doesNotMatch(publish, /actions\/checkout/)
})

// 运行工作流中的实际命令，只替代容器与外部服务。
function run(step, overrides = {}) {
  const command = workflow.split('        run: |\n').find(part => part.includes(step))
  assert.ok(command, step)
  return spawnSync('bash', ['-c', `
    RUNNER_TEMP=$(mktemp -d)
    GITHUB_OUTPUT="$RUNNER_TEMP/output"
    touch "$GITHUB_OUTPUT"
    trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT" "$RUNNER_TEMP/image.digest"; rmdir "$RUNNER_TEMP"' EXIT
    # 只返回主分支的构建文件。
    gh() {
      [[ $* == *"contents/Dockerfile?ref=main"* ]] || return 1
      echo "ARG DERP_VERSION=$MAIN_VERSION"
    }
    # 记录所有写操作，并模拟标签列表和清单结果。
    skopeo() {
      case "$1" in
        inspect)
          if [[ $ERROR ]]; then echo "$ERROR" >&2; return 1; fi
          if [[ $* == *:latest ]]; then echo "$LATEST"; else echo "current"; fi ;;
        list-tags) echo "$TAGS" ;;
        copy)
          if [[ $2 == --digestfile ]]; then printf %s "$PUSHED" > "$3"; fi
          echo "$*" ;;
        *) return 1 ;;
      esac
    }
    ${command.split('\n      - ')[0].split('\n  publish:')[0]}
  `], { encoding: 'utf8', env: {
    ...process.env, GITHUB_REF: main, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'push',
    GITHUB_STEP_SUMMARY: '/dev/null', GH_TOKEN: 'local', GITHUB_ACTOR: 'tester',
    OWNER: 'NEANC', TAG: tag, PR: '', HEAD_SHA: sha, PUSHED: 'sha256:' + 'd'.repeat(64),
    MAIN_VERSION: tag, ERROR: '', EXISTS: 'false', DIGEST: '', LATEST: 'current',
    TAGS: '{"Tags":["v1.106.4","latest","v1.106.10-alpine","v1.107.0-pr1-abc1234"]}', ...overrides,
  } })
}

test('Debian 只在主线按清单摘要发布，保留已有标签和历史版本的 latest 保护', () => {
  const digest = 'sha256:' + 'e'.repeat(64)
  const image = 'docker://ghcr.io/neanc/derpin-china'
  const copy = 'copy --preserve-digests ' + image + '@' + digest + ' ' + image + ':' + tag + '\n'
  const publish = args => run('skopeo list-tags', { DIGEST: digest, LATEST: 'old', ...args })
  const current = publish()
  assert.equal(current.status, 0, current.stderr)
  assert.equal(current.stdout, copy + 'copy --all --preserve-digests ' + image + ':' + tag + ' ' + image + ':latest\n')
  assert.equal(publish({ MAIN_VERSION: 'v1.106.6' }).stdout, copy)
  assert.equal(publish({ TAGS: '{"Tags":["v1.106.5","latest"]}', LATEST: 'current' }).stdout, '')
  for (const args of [{ DIGEST: 'sha256:bad' }, { DIGEST: digest + ':other' }, { GITHUB_REF: 'refs/heads/dev' },
    { GITHUB_EVENT_NAME: 'pull_request', PR: '42', TAG: tag + '-pr42-aaaaaaa' }]) {
    const rejected = publish(args)
    assert.notEqual(rejected.status, 0)
    assert.equal(rejected.stdout, '')
  }
})

test('Debian 发布保留已有版本，允许单独补齐 latest，历史补跑不回退', () => {
  const publish = params => {
    const result = run('skopeo list-tags', params)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.equal(publish({ EXISTS: 'true' }), '')
  assert.equal(publish({ TAGS: '{"Tags":["v1.106.5","latest"]}' }), '')
  assert.match(publish({ EXISTS: 'true', LATEST: 'old' }), /^copy .*:v1\.106\.5 .*:latest\n$/)
  assert.match(publish({ LATEST: 'old' }), /^copy .*:v1\.106\.5\ncopy .*:latest\n$/)
  for (const historical of [{ MAIN_VERSION: 'v1.106.6' }, { TAGS: '{"Tags":["v1.106.10","latest"]}' }]) {
    assert.doesNotMatch(publish({ ...historical, LATEST: 'old' }), /:latest/)
  }
  const pr = { PR: '42', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge' }
  const preview = { ...pr, TAG: tag + '-pr42-aaaaaaa' }
  assert.match(publish(preview), /^copy .*:v1\.106\.5-pr42-aaaaaaa\ndigest=d{64}\n$/)
  assert.notEqual(run('skopeo list-tags', { ...preview, PUSHED: 'sha256:bad' }).status, 0)
  for (const invalid of [tag, 'latest', tag + '-pr42-bbbbbbb']) {
    assert.notEqual(run('skopeo list-tags', { ...pr, TAG: invalid }).status, 0)
  }
})

test('三个程序必须实际运行且精确匹配，任一不一致则失败', () => {
  for (const bad of ['', 'tailscale', 'tailscaled', 'derper']) {
    const result = spawnSync('bash', ['-c', `
      # 模拟断网镜像里的版本输出。
      docker() {
        [[ $* == *"--network none"* && $* == *"--version"* ]] || return 1
        if [[ -n $bad && " $* " == *" $bad "* ]]; then echo '1.106.50'; else echo '1.106.5'; fi
      }
      source .github/scripts/verify-debian.sh image v1.106.5
    `], { encoding: 'utf8', env: { ...process.env, bad } })
    assert.equal(result.status === 0, !bad, result.stderr)
    if (!bad) for (const name of ['tailscale', 'tailscaled', 'derper']) assert.match(result.stdout, new RegExp(name + '.*1.106.5'))
  }
})
