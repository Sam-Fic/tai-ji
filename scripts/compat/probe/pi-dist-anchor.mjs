import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { serve } from './pi-dist-lib.mjs'
const root = resolve(process.cwd())
const temp = mkdtempSync(join(tmpdir(), 'pd-anchor-'))
const server = await serve((req, res) => {
  if (req.url.startsWith('/@zhushanwen/')) {
    const key = decodeURIComponent(req.url.split('/')[2]).replace('pi-binary-', '')
    const good = req.headers['x-fixture'] !== 'tamper'
    res.end(JSON.stringify({ versions: { '1.0.0': { dist: { integrity: good ? anchor(key) : 'sha512-bad' } } } }))
  } else res.statusCode = 404; res.end()
})
function anchor(key) { return `sha512-${createHash('sha512').update(key).digest('base64')}` }
const piAssets = {}
for (const key of ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64', 'linux-arm64', 'linux-x64']) piAssets[key] = { integrity: anchor(key), tarball: `https://example.test/${key}.tgz` }
const file = join(temp, 'manifest.json')
writeFileSync(file, JSON.stringify({ piVersion: '1.0.0', piAssets }))
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
function runJudge(path, sha) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/compat/judge.mjs', 'anchor-verify', '--from', 'HEAD', '--anchor-commit', head, '--manifest', path, '--anchor-manifest-sha256', sha, '--pi-registry', server.base, '--json'], { cwd: root })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })
}
try {
  const good = await runJudge(file, digest)
  assert.equal(good.code, 0, good.output)
  assert.match(good.output, /anchor-matched/)
  const badFile = join(temp, 'bad.json')
  writeFileSync(badFile, JSON.stringify({ piVersion: '1.0.0', piAssets: { ...piAssets, 'darwin-arm64': { ...piAssets['darwin-arm64'], integrity: 'sha512-bad' } } }))
  const badDigest = createHash('sha256').update(readFileSync(badFile)).digest('hex')
  const bad = await runJudge(badFile, badDigest)
  assert.equal(bad.code, 1, bad.output)
  assert.match(bad.output, /COMPAT_PI_ANCHOR_MISMATCH/)
  console.log('anchor-matched\nCOMPAT_PI_ANCHOR_MISMATCH\npi-anchor-rejected')
} finally { await server.close(); rmSync(temp, { recursive: true, force: true }) }
