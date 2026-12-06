import assert from 'node:assert/strict'
import { runDisposition } from './disposition-fixture.mjs'

const { result, logs, calls } = await runDisposition({ compat: undefined })
assert.equal(result.branch, 'incompatible')
assert.equal(result.errorCode, 'COMPAT_MANIFEST_MISSING')
assert.equal(calls.length, 0)
assert.ok(logs.some((line) => line.includes('COMPAT_MANIFEST_MISSING')))
console.log('branch=incompatible')
console.log('COMPAT_MANIFEST_MISSING')
