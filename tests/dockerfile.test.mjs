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
