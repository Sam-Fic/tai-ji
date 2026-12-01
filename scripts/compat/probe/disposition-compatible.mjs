import assert from 'node:assert/strict'
import { runDisposition } from './disposition-fixture.mjs'

const { result, calls, quitCalled } = await runDisposition()
assert.equal(result.branch, 'compatible')
assert.equal(result.handlerCalled, true)
assert.deepEqual(calls, [{ fromVersion: '0.0.1', toVersion: '0.0.2' }])
assert.equal(quitCalled, true)
console.log('compatible-handler-called')
console.log('no-incompatible-dialog')
