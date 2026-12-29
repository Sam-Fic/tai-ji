import { tsImport } from 'tsx/esm/api'

import { assert } from './probe-lib.mjs'

const moduleUrl = new URL('../../../packages/runtime/src/services/update/check/compat-ingest.ts', import.meta.url)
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

// 发布形态（release.yml 合并规则）：piVersion / piAssets 在顶层与 compat 平级，嵌套 compat
// 里没有它们。v0.13.10 实测清单写了 piVersion=1.8.0 而升级侧读不到——只换 pi 分支与升级前
// 预取 pi 都无从触发。解析层必须把顶层锚点并入 compat。
const piAssets = {
  'darwin-arm64': { integrity: `sha512-${'c'.repeat(86)}==`, tarball: 'https://registry.npmjs.org/@zhushanwen/pi-binary-darwin-arm64/-/pi-binary-darwin-arm64-1.8.0.tgz' },
}
const anchored = parseManifestAssets(JSON.stringify({
  version: '0.13.10', releasedAt: '2026-12-06T08:28:03Z', piVersion: '1.8.0', piAssets,
  assets: { 'TaiJi-0.13.10-mac-arm64.dmg': { sha256: 'd'.repeat(64), size: 118923955 } },
  commit: 'e'.repeat(40), compat,
}))
assert(anchored?.compat?.piVersion === '1.8.0', 'top-level piVersion must reach compat')
assert(JSON.stringify(anchored?.compat?.piAssets) === JSON.stringify(piAssets), 'top-level piAssets must reach compat')
assert(JSON.stringify({ ...anchored.compat, piVersion: undefined, piAssets: undefined }) === JSON.stringify(compat), 'compat core must be preserved')
console.log('pi-anchor-lifted')
