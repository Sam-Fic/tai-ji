import assert from 'node:assert/strict'
import { runDisposition, manifest } from './disposition-fixture.mjs'

const { result, calls, quitCalled } = await runDisposition({ compat: manifest('incompatible') })
assert.equal(result.branch, 'incompatible')
assert.equal(calls.length, 0)
assert.equal(quitCalled, true)
console.log('quit-called')
console.log('compatible-handler-not-called')
