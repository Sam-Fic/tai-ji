import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export function integrity(data) {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`
}
export function makeTarball(root, version = '1.0.0', binary = 'pi-darwin-arm64') {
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
export function metadata(data, base) {
  return JSON.stringify({ versions: { '1.0.0': { dist: { integrity: integrity(data), tarball: `${base}/fixture.tgz` } }, '1.1.0': { dist: { integrity: integrity(data), tarball: `${base}/upgrade.tgz` } } } })
}
export function temp() { return mkdtempSync(join(tmpdir(), 'taiji-pd-')) }
