import assert from 'node:assert/strict'
import { runDisposition } from './disposition-fixture.mjs'

const { result, logs, calls } = await runDisposition({ currentVersion: '0.0.9' })
assert.equal(result.branch, 'incompatible')
assert.equal(result.errorCode, 'COMPAT_FROM_ENTRY_MISSING')
assert.equal(calls.length, 0)
assert.ok(logs.some((line) => line.includes('COMPAT_FROM_ENTRY_MISSING')))
console.log('branch=incompatible')
console.log('COMPAT_FROM_ENTRY_MISSING')
