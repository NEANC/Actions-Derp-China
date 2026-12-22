import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// 用最小容器响应替身检查脚本的失败路径，不接触本机 Docker。
function verify(fault) {
  return spawnSync('bash', ['-c', `
    # 模拟容器中运行的三个版本命令及 LocalAPI。
    docker() {
      case "$1:$3" in
        run:*) echo test-container ;;
        rm:*) echo "cleaned $3" >&2 ;;
        exec:derper)
          if [[ $fault == derper ]]; then echo 1.2.4; else echo "1.2.3-taaaaaaaaaaaa"; fi ;;
        exec:/tmp/derp-probe) [[ $fault != probe ]] ;;
        exec:tailscale|exec:tailscaled)
          if [[ $4 == --version ]]; then
            echo 1.2.3
            echo "  tailscale commit: $actual"
            echo "  long version: 1.2.3-taaaaaaaaaaaa"
            if [[ $fault == buildinfo ]]; then echo ERR-BuildInfo; fi
          else
            if [[ $fault == status ]]; then
              echo '{"BackendState":"Running"}'
            else
              echo '{"BackendState":"NeedsLogin"}'
            fi
          fi ;;
        *) return 0 ;;
      esac
    }
    # 让容器命令在当前测试进程内执行。
    timeout() { shift; "$@"; }
    # 离线状态超时用虚拟时间覆盖。
    sleep() { SECONDS=$((SECONDS+31)); }
    actual=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    expected=$actual
    if [[ $fault == commit ]]; then expected=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab; fi
    source .github/scripts/verify-alpine.sh test-image v1.2.3 "$expected" test-probe
  `], { env: { ...process.env, fault }, encoding: 'utf8' })
}

test('版本、提交和离线 LocalAPI 一致时放行并删除验证容器', () => {
  const result = verify('')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /NeedsLogin/)
  assert.match(result.stderr, /cleaned test-container/)
})

for (const fault of ['commit', 'buildinfo', 'derper', 'status', 'probe']) {
  test(`验证失败时拒绝发布并清理容器 ${fault}`, () => {
    const result = verify(fault)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /cleaned test-container/)
  })
}
