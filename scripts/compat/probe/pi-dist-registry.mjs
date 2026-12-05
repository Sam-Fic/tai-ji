import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const pkg = process.argv[process.argv.indexOf('--pkg') + 1] ?? '@earendil-works/pi-coding-agent'
const version = process.argv[process.argv.indexOf('--version') + 1] ?? '1.7.0'
const encoded = pkg.replace('/', '%2F')
const npmjs = `https://registry.npmjs.org/${encoded}/${version}`
const mirror = `https://registry.npmmirror.com/${encoded}/${version}`
async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`registry-http:${response.status}:${url}`)
  return response
}
const [a, b] = await Promise.all([get(npmjs), get(mirror)])
const [am, bm] = await Promise.all([a.json(), b.json()])
const versionMetadata = (metadata) => metadata.versions?.[version] ?? metadata
const ai = versionMetadata(am).dist.integrity
const bi = versionMetadata(bm).dist.integrity
assert.equal(ai, bi)
console.log(`npmmirror-integrity-matches=1\nnpmjs-integrity-matches=1`)
const filename = versionMetadata(bm).dist.tarball.split('/').at(-1)
const direct = `https://registry.npmmirror.com/${pkg}/-/${filename}`
const response = await get(direct)
const bytes = Buffer.from(await response.arrayBuffer())
const [algorithm, expected] = ai.split('-', 2)
assert.equal(createHash(algorithm).update(bytes).digest('base64'), expected)
console.log(`tarball-sri-verified=1\nbytes=${bytes.length}`)
