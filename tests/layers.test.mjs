import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

// 构造 Skopeo dir 格式的真实 gzip 层，避免依赖容器引擎。
function fixture(t, paths) {
  const dir = mkdtempSync(join(tmpdir(), 'derp-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const diffIDs = []
  const layers = paths.map(path => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), 'data')
    const tar = execFileSync('tar', ['-cf', '-', '-C', dir, path])
    diffIDs.push('sha256:' + hash(tar))
    const blob = gzipSync(tar)
    writeFileSync(join(dir, hash(blob)), blob)
    return { digest: 'sha256:' + hash(blob), size: blob.length, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' }
  })
  const config = JSON.stringify({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: diffIDs } })
  writeFileSync(join(dir, hash(config)), config)
  const manifest = { schemaVersion: 2, config: { digest: 'sha256:' + hash(config) }, layers }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  return dir
}

// 用实际文件内容计算清单期望值。
const hash = data => createHash('sha256').update(data).digest('hex')

// 传入 Windows 或 Linux 均可读取的目录。
const inspect = dir => spawnSync('bash', ['.github/scripts/image-layers.sh', dir.replaceAll('\\', '/')], { encoding: 'utf8' })

test('包数据库和签名密钥可以保留', t => {
  const dir = fixture(t, ['lib/apk/db/installed', 'etc/apk/keys/release.rsa.pub'])
  const result = inspect(dir)
  assert.equal(result.status, 0, result.stderr)
})

for (const path of [
  'var/cache/apk/APKINDEX.test.tar.gz', 'tmp/pkg.apk', 'var/log/apk.log',
  'usr/local/go/bin/go', 'src/go.mod', 'root/.cache/go-build/file',
  'var/tmp/download', 'usr/bin/cc', 'etc/apk/cache/index.adb',
]) {
  test(`拒绝早期层残留 ${path}`, t => {
    const dir = fixture(t, [path, join(dirname(path), '.wh.' + path.split('/').at(-1)).replaceAll('\\', '/')])
    const result = inspect(dir)
    assert.notEqual(result.status, 0)
    assert.ok(result.stderr.includes(path), result.stderr)
  })
}
