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

console.log('manifest-valid')
console.log('COMPAT_MANIFEST_MISSING')
console.log('COMPAT_MANIFEST_INVALID')
