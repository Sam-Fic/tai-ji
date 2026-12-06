import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { validateManifest } from '../manifest.mjs'

const fixture = (name) => fileURLToPath(new URL(`../fixtures/t15/${name}`, import.meta.url))
const valid = validateManifest(JSON.parse(readFileSync(fixture('manifest-valid.json'), 'utf8')))
const missing = validateManifest({ version: '0.14.1' })
const invalid = validateManifest(JSON.parse(readFileSync(fixture('manifest-invalid.json'), 'utf8')))

assert.deepEqual(valid, { ok: true })
assert.deepEqual(missing, { ok: false, error: 'COMPAT_MANIFEST_MISSING' })
assert.deepEqual(invalid, { ok: false, error: 'COMPAT_MANIFEST_INVALID' })

// skipped 条目（历史端契约树缺失的跳过披露）：带非空 skippedReason 即合法，缺 reason 判 invalid。
const skippedCompat = { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'g', fromRange: 12 }
const skippedValid = validateManifest({ compat: { ...skippedCompat, entries: [{ fromVersion: '0.12.8', skipped: true, skippedReason: 'chain.link-tree-missing:v0.12.8' }] } })
const skippedInvalid = validateManifest({ compat: { ...skippedCompat, entries: [{ fromVersion: '0.12.8', skipped: true }] } })
assert.deepEqual(skippedValid, { ok: true })
assert.deepEqual(skippedInvalid, { ok: false, error: 'COMPAT_MANIFEST_INVALID' })

console.log('manifest-valid')
console.log('COMPAT_MANIFEST_MISSING')
console.log('COMPAT_MANIFEST_INVALID')
console.log('skipped-entry')
