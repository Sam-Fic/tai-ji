import { tsImport } from 'tsx/esm/api'

import { assert } from './probe-lib.mjs'

const moduleUrl = new URL('../../../packages/runtime/src/services/update/check/compat-ingest.ts', import.meta.url)
const { buildLatestReleaseInfo } = await tsImport(moduleUrl.href, import.meta.url)
const compat = {
  schemaVersion: 1,
  canonicalVersion: 1,
  generatedBy: 'scripts/compat/judge.mjs',
  fromRange: 12,
  entries: [],
}
const release = {
  tag_name: 'v0.14.1',
  body: 'notes',
  published_at: '2026-01-01T00:00:00Z',
  html_url: 'https://example.com/release',
  prerelease: false,
  draft: false,
  assets: [{
    name: 'TaiJi-mac-arm64.dmg',
    browser_download_url: 'https://example.com/TaiJi-mac-arm64.dmg',
    size: 123,
    digest: `sha256:${'a'.repeat(64)}`,
  }],
}
const withCompat = buildLatestReleaseInfo('github', release, compat)
assert(JSON.stringify(withCompat.compat) === JSON.stringify(compat), 'compat must reach LatestReleaseInfo')
const withoutCompat = buildLatestReleaseInfo('github', release)
assert(withoutCompat.compat === undefined, 'missing compat must stay undefined')
console.log('compat-present')
console.log('compat-undefined-when-missing')
