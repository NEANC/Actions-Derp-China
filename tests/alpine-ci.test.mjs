import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { imageTarget, releaseSource } from '../.github/scripts/image-release.mjs'

const version = 'v1.2.3'
const dockerfile = 'ARG DERP_VERSION=' + version + '\r\n'
const commit = 'a'.repeat(40)
const tag = 'b'.repeat(40)
const repo = 'NEANC/Actions-Derp-China'
const main = 'refs/heads/main'
const dev = 'refs/heads/codex/refactor/alpine-build'
const workflow = readFileSync('.github/workflows/Builds-derpinchina-alpine.yml', 'utf8').replaceAll('\r\n', '\n')
const [buildJob, publishJob] = workflow.split('  publish:\n')
const [publishConfig, ...publishSteps] = publishJob.split('\n      - ')
const pushStep = publishSteps.find(step => step.includes('id: push\n'))
const latestStep = publishSteps.find(step => step.includes(':latest-alpine'))

// 提供 GitHub 正式发布与标注标签的响应。
function api(path) {
  const records = {
    'releases/tags/v1.2.3': { tag_name: version, draft: false, prerelease: false },
    'git/ref/tags/v1.2.3': { object: { type: 'tag', sha: tag } },
    ['git/tags/' + tag]: { object: { type: 'commit', sha: commit } },
  }
  return records[path]
}

test('核对唯一版本行和正式发布，支持标注标签与轻量标签', () => {
  assert.deepEqual(releaseSource(dockerfile, api), { version, commit })
  const lightweight = path => path.startsWith('git/ref/') ? { object: { type: 'commit', sha: commit } } : api(path)
  assert.equal(releaseSource(dockerfile, lightweight).commit, commit)
  for (const text of ['', dockerfile.repeat(2), dockerfile + 'ARG DERP_VERSION', dockerfile.replace(version, 'latest'), dockerfile.replace(version, 'v1.2.3-rc.1')]) {
    assert.throws(() => releaseSource(text, api))
  }
  for (const bad of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.2.4' }]) {
    assert.throws(() => releaseSource(dockerfile, path => ({ ...api(path), ...bad })))
  }
  assert.throws(() => releaseSource(dockerfile, path => path.startsWith('git/tags/') ? { object: { type: 'tree', sha: commit } } : api(path)))
})

test('开发、同仓 PR、外部 PR 和 main 的标签与发布权限互相隔离', () => {
  const pr = { number: 12, head: { repo: { full_name: repo } }, user: { login: 'renovate[bot]' } }
  assert.deepEqual(imageTarget(version, 'push', dev, repo), { tag: 'v1.2.3-alpine-test', publish: true })
  for (const event of ['push', 'workflow_dispatch']) {
    assert.deepEqual(imageTarget(version, event, main, repo), { tag: 'v1.2.3-alpine', publish: true })
  }
  assert.deepEqual(imageTarget(version, 'pull_request', '', repo, pr), { tag: 'v1.2.3-pr12-alpine', publish: true })
  assert.equal(imageTarget(version, 'pull_request', '', 'other/repo', pr).publish, false)
  pr.user.login = 'dependabot[bot]'
  assert.equal(imageTarget(version, 'pull_request', '', repo, pr).publish, false)
  assert.throws(() => imageTarget(version, 'workflow_dispatch', 'refs/heads/other', repo))
  assert.throws(() => imageTarget(version, 'schedule', main, repo))
})

test('独立流程只给发布作业写包权限，先验证再传递镜像，外部 Action 使用主版本', () => {
  assert.doesNotMatch(workflow, /schedule:/)
  for (const [, action] of workflow.matchAll(/uses:\s*(\S+)/g)) {
    assert.match(action, /^[\w.-]+\/[\w.-]+@v\d+$/)
  }
  assert.doesNotMatch(buildJob, /packages: write/)
  assert.match(buildJob, /verify-alpine\.sh[\s\S]+upload-artifact/)
  assert.match(buildJob, /compare-images\.sh[\s\S]+upload-artifact/)
  assert.doesNotMatch(publishJob, /:latest\b(?!-alpine)/)
  assert.match(publishJob, /packages: write/)
  assert.match(publishJob, /--preserve-digests/)
})

// 直接执行发布步骤，替换镜像仓库接口，不登录也不写入远端。
function publish(result, tag = 'v1.2.3-alpine', ref = main, pr = '', overrides = {}) {
  const step = pushStep.split('        run: |\n')[1]
  return spawnSync('bash', ['-c', `
    RUNNER_TEMP=$(mktemp -d)
    GITHUB_OUTPUT="$RUNNER_TEMP/output"
    touch "$GITHUB_OUTPUT"
    trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT" "$RUNNER_TEMP/image.digest"; rmdir "$RUNNER_TEMP"' EXIT
    # 记录是否真正走到镜像推送命令。
    skopeo() {
      case "$1" in
        inspect)
          if [[ $result == exists ]]; then return 0; fi
          echo "$result" >&2
          return 1 ;;
        copy)
          if [[ $3 == --digestfile ]]; then printf %s "$PUSHED" > "$4"; fi
          echo "$*" ;;
      esac
    }
    ${step}
  `], {
    encoding: 'utf8',
    env: { ...process.env, result, TAG: tag, PR: pr, OWNER: 'NEANC', GITHUB_REF: ref,
      GITHUB_EVENT_NAME: pr ? 'pull_request' : 'push', GITHUB_STEP_SUMMARY: '/dev/null',
      PUSHED: 'sha256:' + 'd'.repeat(64), DIGEST: '', ...overrides },
  })
}

test('生产标签只在明确缺失时写入，已存在时成功跳过，鉴权和网络错误阻断', () => {
  const absent = publish('Error reading manifest: manifest unknown"')
  assert.equal(absent.status, 0, absent.stderr)
  assert.match(absent.stdout, /copy --preserve-digests .*docker:\/\/ghcr.io\/neanc\/derpin-china:v1.2.3-alpine/)
  const exists = publish('exists')
  assert.equal(exists.status, 0)
  assert.equal(exists.stdout, '')
  for (const error of ['denied', 'connection timeout', '404 proxy error', 'manifest unknownish']) {
    const failed = publish(error)
    assert.notEqual(failed.status, 0)
    assert.equal(failed.stdout, '')
  }
})

test('测试标签可以覆盖，PR 和开发分支不能向正式标签写入', () => {
  assert.match(publish('exists', 'v1.2.3-alpine-test', dev).stdout, /copy /)
  assert.match(publish('exists', 'v1.2.3-pr7-alpine', '', '7').stdout, /copy .*\ndigest=d{64}\n$/)
  assert.notEqual(publish('exists', 'v1.2.3-pr7-alpine', '', '7', { PUSHED: 'sha256:bad' }).status, 0)
  assert.notEqual(publish('exists', 'v1.2.3-alpine', dev).status, 0)
  assert.notEqual(publish('exists', 'v1.2.3-alpine', '', '7').status, 0)
})

test('Alpine 只在主线按摘要发布，检查到正式标签时不再复制', () => {
  const digest = 'sha256:' + 'f'.repeat(64)
  const image = 'docker://ghcr.io/neanc/derpin-china'
  const reuse = (result, tag, ref, pr, value = digest) => publish(result, tag, ref, pr, { DIGEST: value })
  const released = reuse('manifest unknown')
  assert.equal(released.status, 0, released.stderr)
  assert.equal(released.stdout, 'copy --preserve-digests ' + image + '@' + digest + ' ' + image + ':v1.2.3-alpine\n')
  assert.equal(reuse('exists').stdout, '')
  for (const rejected of [reuse('manifest unknown', 'v1.2.3-alpine', main, '', 'sha256:bad'),
    reuse('exists', 'v1.2.3-alpine-test', dev), reuse('exists', 'v1.2.3-pr7-alpine', '', '7')]) {
    assert.notEqual(rejected.status, 0)
    assert.equal(rejected.stdout, '')
  }
})

test('Alpine 在主线串行维护 latest-alpine，已有版本也可跳过归档直接补标', () => {
  const download = publishSteps.find(step => step.includes('actions/download-artifact@'))
  assert.doesNotMatch(publishConfig, /outputs\.exists/)
  assert.match(publishConfig, /contents: read/)
  assert.match(publishConfig, /group: .*github\.ref == 'refs\/heads\/main' && 'release'/)
  assert.match(publishConfig, /queue: max/)
  assert.ok(download.includes("if: needs.build.outputs.exists != 'true' && needs.build.outputs.digest == ''"))
  assert.ok(pushStep.includes("if: needs.build.outputs.exists != 'true'"))
  assert.ok(latestStep.includes("if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'\n"))
  assert.ok(publishSteps.indexOf(pushStep) < publishSteps.indexOf(latestStep))
})

// 运行实际补标步骤，模拟主线构建文件和 GHCR 的标签、清单及写入结果。
function updateLatest(overrides = {}) {
  return spawnSync('bash', ['-c', `
    # 只读取主线 Alpine 版本。
    gh() {
      [[ $* == *"repos/$GITHUB_REPOSITORY/contents/Dockerfile-alpine?ref=main" ]] || return 1
      echo "ARG DERP_VERSION=$MAIN_VERSION"
    }
    # 记录写入操作，清单不可读时禁止覆盖标签。
    skopeo() {
      case "$1" in
        list-tags) echo "$TAGS" ;;
        inspect)
          if [[ $* == *:latest-alpine ]]; then
            if [[ $LATEST == denied ]]; then return 1; fi
            echo "$LATEST"
          else
            echo current
          fi ;;
        copy) echo "$*" ;;
        *) return 1 ;;
      esac
    }
    ${latestStep.split('        run: |\n')[1]}
  `], { encoding: 'utf8', env: {
    ...process.env, GITHUB_REPOSITORY: repo, GITHUB_STEP_SUMMARY: '/dev/null', OWNER: 'NEANC',
    TAG: 'v1.2.3-alpine', MAIN_VERSION: version, LATEST: 'old',
    TAGS: '{"Tags":["v1.2.3-alpine","latest-alpine","latest","v1.2.10","v2.0.0-pr7-alpine","v2.0.0-alpine-test"]}',
    ...overrides,
  } })
}

test('latest-alpine 只从正式镜像按原摘要补建或更新，清单不可读时中止', () => {
  const image = 'docker://ghcr.io/neanc/derpin-china'
  for (const args of [{ TAGS: '{"Tags":["v1.2.3-alpine","latest"]}' }, {}]) {
    const result = updateLatest(args)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'copy --all --preserve-digests ' + image + ':v1.2.3-alpine ' + image + ':latest-alpine\n')
  }
  const denied = updateLatest({ LATEST: 'denied' })
  assert.notEqual(denied.status, 0)
  assert.equal(denied.stdout, '')
})

test('相同清单、主线版本变化或已有更高 Alpine 版本时不改动 latest-alpine', () => {
  for (const args of [{ LATEST: 'current' }, { MAIN_VERSION: 'v1.2.4' },
    { TAGS: '{"Tags":["v1.2.3-alpine","v1.2.10-alpine"]}' }]) {
    const result = updateLatest(args)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
  }
})

// 在 GitHub 执行首次检出之前直接运行提交校验步骤，替换只读的比较接口。
function checkCommit(file, sha, ref, ancestor) {
  const yaml = readFileSync('.github/workflows/' + file, 'utf8').replaceAll('\r\n', '\n')
  const beforeCheckout = yaml.split('      - uses: actions/checkout@')[0]
  assert.match(beforeCheckout, /workflow_dispatch:\n    inputs:\n      merge_commit_sha:/)
  assert.match(beforeCheckout, /if: github\.event_name == 'workflow_dispatch' && inputs\.merge_commit_sha != ''/)
  assert.match(yaml, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| inputs\.merge_commit_sha \|\| github\.sha \}\}/)
  const step = beforeCheckout.split('        run: |\n')[1]
  return spawnSync('bash', ['-c', `
    # 验证提交比较方向和仓库，模拟共同祖先。
    gh() {
      [[ "$*" == "api repos/$GITHUB_REPOSITORY/compare/$MERGE_SHA...$GITHUB_SHA --jq .merge_base_commit.sha" ]] || return 1
      echo "$ANCESTOR"
    }
    ${step}
  `], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: repo, GITHUB_REF: ref, GITHUB_SHA: commit, MERGE_SHA: sha, ANCESTOR: ancestor },
  })
}

for (const file of ['Builds-derpinchina-alpine.yml', 'Builds-derpinchina.yml']) {
  test(file + ' 正式版本命中后跳过编译、验证与大文件传输，写权限作业不检出源码', () => {
    const yaml = readFileSync('.github/workflows/' + file, 'utf8').replaceAll('\r\n', '\n')
    const [build, publish] = yaml.split('  publish:\n')
    const kind = file.includes('alpine') ? 'alpine' : 'debian'
    assert.match(build, /actions: read/)
    assert.match(build, /pull-requests: read/)
    assert.ok(build.includes("if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'"))
    assert.ok(build.includes("if: inputs.merge_commit_sha != '' && inputs.merge_commit_sha != github.sha"))
    assert.match(build, /id: tools[\s\S]*ref: \$\{\{ github.sha \}\}\n          path: \.release\n          sparse-checkout: \.github\/scripts/)
    const command = "run: node ${{ steps.tools.outcome == 'success' && '.release/' || '' }}.github/scripts/pr-image.mjs " + kind
    assert.ok(build.includes(command))
    assert.ok(build.includes('digest: ${{ steps.existing.outputs.digest }}'))
    const steps = build.split(command)[1].split('\n      - ').slice(1)
    for (const step of steps.filter(s => !s.includes('if: always()'))) {
      assert.ok(step.includes("steps.existing.outputs.exists != 'true' && steps.existing.outputs.digest == ''"), step)
    }
    assert.match(publish, /download-artifact@v\d+\n        if: .*needs.build.outputs.digest == ''/)
    assert.ok(publish.includes('DIGEST: ${{ needs.build.outputs.digest }}'))
    assert.doesNotMatch(publish, /actions\/checkout|actions: read|pull-requests: read/)
  })

  test(file + ' 仅为成功推送的 PR 记录本次清单摘要，Alpine 还绑定上游提交', () => {
    const yaml = readFileSync('.github/workflows/' + file, 'utf8').replaceAll('\r\n', '\n')
    const [build, publish] = yaml.split('  publish:\n')
    const alpine = file.includes('alpine')
    if (alpine) assert.ok(build.includes('commit: ${{ steps.release.outputs.commit }}'))
    assert.match(publish, /download-artifact@v\d+[\s\S]*digest-mismatch: error/)
    assert.match(publish, /id: push[\s\S]*--digestfile[\s\S]*uses: actions\/upload-artifact@v\d+\n        if: github.event_name == 'pull_request'/)
    const name = 'published-${{ needs.build.outputs.tag }}-${{ github.run_attempt }}-' +
      (alpine ? '${{ needs.build.outputs.commit }}-' : '') + '${{ steps.push.outputs.digest }}'
    assert.ok(publish.includes('name: ' + name + '\n          path: ${{ runner.temp }}/image.digest'))
    assert.match(publish, /if-no-files-found: error\n          retention-days: 1/)
  })

  test(file + ' 合并派发在检出前核对 main 历史，只接受当前提交或其祖先', () => {
    for (const sha of [tag, commit]) {
      const result = checkCommit(file, sha, main, sha)
      assert.equal(result.status, 0, result.stderr)
    }
    for (const [sha, ref, ancestor] of [[tag, main, commit], [tag, dev, tag], ['main', main, 'main'],
      ['b'.repeat(39), main, 'b'.repeat(39)], ['x; exit 0', main, 'x; exit 0']]) {
      assert.notEqual(checkCommit(file, sha, ref, ancestor).status, 0)
    }
  })
}
