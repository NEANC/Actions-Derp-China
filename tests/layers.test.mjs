import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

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
const inspect = (dir, ...args) => spawnSync('bash', ['.github/scripts/image-layers.sh', dir.replaceAll('\\', '/'), ...args], { encoding: 'utf8' })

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

test('传输字节按摘要去重，解压大小逐层累计，旧镜像允许保留历史日志', t => {
  const dir = fixture(t, ['var/log/apk.log'])
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  const config = JSON.parse(readFileSync(join(dir, manifest.config.digest.slice(7))))
  manifest.layers.push(manifest.layers[0])
  config.rootfs.diff_ids.push(config.rootfs.diff_ids[0])
  const content = JSON.stringify(config)
  manifest.config.digest = 'sha256:' + hash(content)
  writeFileSync(join(dir, hash(content)), content)
  const json = JSON.stringify(manifest)
  writeFileSync(join(dir, 'manifest.json'), json)
  const blob = readFileSync(join(dir, manifest.layers[0].digest.slice(7)))
  const result = inspect(dir, '--baseline')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), `sha256:${hash(json)} ${blob.length} ${2 * gunzipSync(blob).length}`)
})

test('损坏的镜像层不得用于发布或对照', t => {
  const dir = fixture(t, ['etc/apk/world'])
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  const layer = join(dir, manifest.layers[0].digest.slice(7))
  const data = readFileSync(layer)
  data[0] ^= 1
  writeFileSync(layer, data)
  assert.notEqual(inspect(dir, '--baseline').status, 0)
})

// 用 Docker 导出清单和本地 RootFS 模拟两种存储后端的共同身份。
function compare(dir, wrong) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  const id = manifest.config.digest.slice(7)
  const config = readFileSync(join(dir, id))
  const diffIDs = JSON.parse(config).rootfs.diff_ids
  mkdirSync(join(dir, 'archive'))
  const name = (wrong === 'config' ? 'b'.repeat(64) : id) + '.json'
  writeFileSync(join(dir, 'archive', name), config)
  writeFileSync(join(dir, 'archive', 'manifest.json'), JSON.stringify([{ Config: name }]))
  execFileSync('tar', ['-cf', join(dir, 'image.tar'), '-C', join(dir, 'archive'), name, 'manifest.json'])
  return spawnSync('bash', ['-c', `
    # 仅替换 Docker 读取接口。
    docker() { echo "$layers"; }
    dir=$(cd "$dir" && pwd)
    source .github/scripts/compare-images.sh "$dir" "$dir/image.tar" alpine:test
  `], { env: { ...process.env, dir: dir.replaceAll('\\', '/'), layers: JSON.stringify(wrong === 'rootfs' ? [] : diffIDs) }, encoding: 'utf8' })
}

for (const bad of ['', 'rootfs', 'config']) {
  test(`仅接受同一份镜像配置与运行层 ${bad}`, t => {
    const result = compare(fixture(t, ['etc/apk/world']), bad)
    assert.equal(result.status === 0, !bad, result.stderr)
    if (!bad) assert.match(result.stdout, /MiB/)
  })
}
