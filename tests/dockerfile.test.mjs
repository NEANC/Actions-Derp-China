import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// 按仓库根目录读取构建配置，兼容 Windows 检出。
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')

test('构建上下文只放行构建文件、探针与入口脚本，并强制 Alpine 文件使用 LF', () => {
  assert.deepEqual(read('.dockerignore').trim().split('\n').sort(),
    ['*', '!Dockerfile', '!Dockerfile-alpine', '!init.sh', '!tests/derp-probe.go'].sort())
  assert.match(read('.gitattributes'), /^Dockerfile-alpine text eol=lf$/m)
})

test('构建只接受三段稳定版本和 linux/amd64，解引用标签并核对源码版本', () => {
  const file = read('Dockerfile-alpine')
  assert.match(file, /^ARG DERP_VERSION=v\d+\.\d+\.\d+$/m)
  assert.match(file, /test "\$TARGETPLATFORM" = linux\/amd64/)
  assert.match(file, /grep -Eq '\^v\[0-9\]\+/)
  assert.match(file, /git fetch --depth=1 https:\/\/github.com\/tailscale\/tailscale.git "refs\/tags\/\$DERP_VERSION"/)
  assert.match(file, /FETCH_HEAD\^\{commit\}/)
  assert.ok(file.includes('test "v$(cat VERSION.txt)" = "$DERP_VERSION"'))
})

test('两个二进制共享源码、版本戳和已核验依赖，CLI 仅编入守护进程', () => {
  const file = read('Dockerfile-alpine')
  for (const flag of ['shortStamp', 'longStamp', 'gitCommitStamp']) {
    assert.ok(file.includes('tailscale.com/version.' + flag + '='))
  }
  assert.match(file, /go mod verify/)
  assert.match(file, /--network=none/)
  assert.match(file, /CGO_ENABLED=1 go build .* -tags "\$TS_TAGS" .*\.\/cmd\/tailscaled/)
  assert.match(file, /TS_TAGS=netcgo,ts_omit_aws,ts_omit_kube,ts_include_cli/)
  assert.match(file, /CGO_ENABLED=0 go build .*\.\/cmd\/derper/)
  assert.doesNotMatch(file, /go build .*\.\/cmd\/tailscale\b/)
})

test('发布阶段保持入口、端口和运行目录，两个命令只占一份空间', () => {
  const runtime = read('Dockerfile-alpine').split(/^FROM alpine:\d+\.\d+$/m)[1]
  assert.ok(runtime)
  assert.match(runtime, /ca-certificates iptables iproute2-minimal/)
  assert.match(runtime, /mkdir -p \/var\/lib\/tailscale \/var\/run\/tailscale/)
  assert.match(runtime, /ln -s \/usr\/sbin\/tailscaled \/usr\/bin\/tailscale/)
  assert.match(runtime, /COPY --from=builder \/out\/derper \/usr\/local\/bin\/derper/)
  assert.match(runtime, /COPY --chmod=755 init\.sh \/init\.sh/)
  assert.match(runtime, /EXPOSE 444\/tcp 3478\/udp/)
  assert.match(runtime, /ENTRYPOINT \["\/init.sh"\]/)
})

test('发布阶段禁止 APK 缓存和安装日志，保留包管理元数据', () => {
  const runtime = read('Dockerfile-alpine').split(/^FROM alpine:\d+\.\d+$/m)[1]
  assert.match(runtime, /apk add --no-cache --no-logfile ca-certificates iptables iproute2-minimal/)
  assert.doesNotMatch(runtime, /\brm\b|apk del/)
})

test('同版协议探针单独导出，不进入发布镜像', () => {
  const [build, runtime] = read('Dockerfile-alpine').split(/^FROM alpine:\d+\.\d+$/m)
  assert.match(build, /FROM builder AS probe-build/)
  assert.match(build, /FROM scratch AS probe\nCOPY --from=probe-build \/derp-probe \/derp-probe/)
  assert.doesNotMatch(runtime, /probe/)
})

test('两份构建文件使用唯一且相同的默认正式版本', () => {
  const versions = ['Dockerfile', 'Dockerfile-alpine'].map(path => {
    const lines = read(path).split('\n').filter(line => /^ARG DERP_VERSION\b/.test(line))
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^ARG DERP_VERSION=v\d+\.\d+\.\d+$/)
    return lines[0]
  })
  assert.equal(versions[0], versions[1])
})
