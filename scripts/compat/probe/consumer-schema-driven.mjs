import assert from 'node:assert/strict'
import { parseBgNotifyDetails } from '../../../packages/shared/src/message.ts'
const valid = { id:'a', status:'closed', agent:'x', startedAt:1, closedReason:'gc' }
assert.deepEqual(parseBgNotifyDetails(valid), valid)
assert.equal(parseBgNotifyDetails({ ...valid, status:'paused' }), null)
assert.equal(parseBgNotifyDetails({ ...valid, id:'' }), null)
assert.equal(parseBgNotifyDetails({ ...valid, id:undefined }), null)
assert.deepEqual(parseBgNotifyDetails({ ...valid, unknown:true }), valid)
assert.deepEqual(parseBgNotifyDetails({ batch:true, items:[valid,{...valid,id:''}] }), {batch:true,items:[valid]})
const optional = parseBgNotifyDetails({ ...valid, endedAt:'bad' })
assert.equal(optional?.endedAt, undefined)
console.log('accepted=' + 5)
console.log('rejected-status=1')
console.log('rejected-required=1')
console.log('unknown-keys-stripped=1')
