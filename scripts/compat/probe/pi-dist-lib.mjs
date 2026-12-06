import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { PI_VERSION } from '../../../packages/shared/src/pi-distribution.ts'

export function integrity(data) {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`
}
export function makeTarball(root, version = PI_VERSION, binary = 'pi-darwin-arm64') {
  const work = join(root, `fixture-${version}`)
  const pkg = join(work, 'package')
  mkdirSync(join(pkg, 'bin'), { recursive: true })
  mkdirSync(join(pkg, 'theme'), { recursive: true })
  mkdirSync(join(pkg, 'export-html'), { recursive: true })
  writeFileSync(join(pkg, 'bin', binary), `#!/bin/sh\necho ${version}\n`)
  writeFileSync(join(pkg, 'theme', 'theme.json'), '{}')
  writeFileSync(join(pkg, 'export-html', 'template.html'), '<html></html>')
  const tarball = join(root, `pi-binary-darwin-arm64-${version}.tgz`)
  execFileSync('tar', ['czf', tarball, '-C', work, 'package'])
  return { tarball, data: readFileSync(tarball) }
}
export async function serve(handler) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers })
    handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { base: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) }
}
/** 滞留整包元数据（packument）：模拟镜像同步窗口内同一端点返回的旧形状，只含指定版本。 */
export function metadata(data, base, version = PI_VERSION) {
  return JSON.stringify({ versions: { [version]: { dist: { integrity: integrity(data), tarball: `${base}/fixture.tgz` } } } })
}
/** 版本文档：npmjs 版本端点真实形状，顶层直接带 dist、无 versions 键。 */
export function versionDocument(data, base, version = PI_VERSION) {
  return JSON.stringify({ name: '@zhushanwen/pi-binary-darwin-arm64', version, dist: { integrity: integrity(data), tarball: `${base}/fixture.tgz` } })
}
/** 升级目标版本：minor 加一、patch 归零（1.8.0 → 1.9.0），禁写死版本字面量。 */
export function upgradeVersion(version = PI_VERSION) {
  const [major, minor] = version.split('.').map(Number)
  return `${major}.${minor + 1}.0`
}
export function temp() { return mkdtempSync(join(tmpdir(), 'taiji-pd-')) }
