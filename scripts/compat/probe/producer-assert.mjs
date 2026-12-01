import assert from 'node:assert/strict'
import { CONTRACTS } from '../../../packages/extension-protocol/src/contracts/index.ts'
import { assertContractPayload, assertDetails, CompatContractViolation } from '../../../packages/extension-protocol/src/contracts/assert.ts'
import { assertDetails as rootAssert } from '../../../packages/extension-protocol/src/index.ts'
const valid = { id:'a', status:'running', agent:'x', startedAt:1 }
assert.equal(assertDetails(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', valid), valid)
assert.equal(rootAssert(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', valid), valid)
assert.throws(() => assertDetails(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', { ...valid, status:'paused' }), (error) => error instanceof CompatContractViolation && error.code === 'COMPAT_PRODUCER_SCHEMA_VIOLATION' && error.errors.some((entry) => entry.path === '/status'))
assert.throws(() => assertContractPayload({ customType:'not-registered', details:{} }), (error) => error.code === 'COMPAT_NO_SCHEMA')
console.log('accepted=1')
console.log('COMPAT_PRODUCER_SCHEMA_VIOLATION')
console.log('path=/status')
console.log('COMPAT_NO_SCHEMA')
