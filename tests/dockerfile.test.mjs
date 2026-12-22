import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// 按仓库根目录读取构建配置，兼容 Windows 检出。
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')

test('构建上下文只放行构建文件与入口脚本，并强制 Alpine 文件使用 LF', () => {
  assert.deepEqual(read('.dockerignore').trim().split('\n').sort(),
    ['*', '!Dockerfile', '!Dockerfile-alpine', '!init.sh'].sort())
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
