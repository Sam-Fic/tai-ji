import { tsImport } from 'tsx/esm/api'

import { assert } from './probe-lib.mjs'

const moduleUrl = new URL('../../../apps/electron/main/update/compat-ingest.ts', import.meta.url)
const { needsManifest, parseManifestAssets } = await tsImport(moduleUrl.href, import.meta.url)
const compat = {
  schemaVersion: 1,
  canonicalVersion: 1,
  generatedBy: 'scripts/compat/judge.mjs',
  fromRange: 12,
  entries: [],
}
const info = { compat }
const completeAssets = [{ sha256: 'a'.repeat(64) }]
const incompleteAssets = [{}]

assert(needsManifest({}, completeAssets), 'missing compat must force manifest fetch')
assert(needsManifest({ compat }, incompleteAssets), 'missing sha256 must force manifest fetch')
assert(!needsManifest(info, completeAssets), 'complete info must not fetch manifest')

const parsed = parseManifestAssets(JSON.stringify({
  version: '0.14.1',
  compat,
  assets: { 'TaiJi-mac-arm64.dmg': { sha256: 'b'.repeat(64), size: 123 } },
}))
assert(parsed !== null, 'manifest must parse')
assert(JSON.stringify(parsed.compat) === JSON.stringify(compat), 'compat must be preserved')
assert(parsed.assets.get('TaiJi-mac-arm64.dmg')?.sha256 === 'b'.repeat(64), 'sha256 must be extracted')
assert(parsed.assets.get('TaiJi-mac-arm64.dmg')?.size === 123, 'size must be extracted')
console.log('needsManifest=true')
console.log('compat-preserved')
