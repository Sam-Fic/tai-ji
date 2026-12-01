import assert from 'node:assert/strict'
import { runDisposition } from './disposition-fixture.mjs'

import { DEFAULT_COMPATIBLE_RESTART_HANDLER } from './disposition-fixture.mjs'
const { result, calls, logs } = await runDisposition({ handler: DEFAULT_COMPATIBLE_RESTART_HANDLER })
assert.equal(result.fallback, 'full-restart')
assert.equal(result.handlerCalled, false)
assert.equal(calls.length, 0)
assert.ok(logs.some((line) => line.includes('COMPAT_EXECUTION_LAYER_UNBOUND')))
console.log('COMPAT_EXECUTION_LAYER_UNBOUND')
console.log('fallback=full-restart')
