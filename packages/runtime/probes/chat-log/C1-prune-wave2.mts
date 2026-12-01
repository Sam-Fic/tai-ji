process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
import assert from 'node:assert/strict'
import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import { SessionLogService } from '../../src/services/session-log/session-log-service.ts'
const sid = 'probe-batch-inflight'
const registry = new SessionLogRegistry()
const bus = new MessageBus(undefined, undefined, undefined, registry)
registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
bus.subscribe(sid, { readyState: 1, send: () => true })
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-probe' } })
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-probe', contentIndex: 0, from: 0, delta: 'ABC' } })
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-probe', contentIndex: 0, from: 3, delta: 'DEF' } })
await Promise.resolve()
const service = new SessionLogService({ registry, scanner: { async readSeedEntries() { return { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 } } }, seq: { reserveSeq() { return 0 } } })
const snap = service.snapshot(sid)
const actual = { inflight: registry.get(sid)!.cutWatermark().inflight, snapshotContent: snap!.messages.find((m) => m.id === 'a-probe')?.content }
assert.deepEqual(actual.inflight.blocks, [{ key: 'a-probe', contentIndex: 0, type: 'text', text: 'ABCDEF' }], JSON.stringify(actual))
assert.equal(actual.snapshotContent, 'ABCDEF')
console.log('OK: C1 batch inflight and snapshot content = ABCDEF')
