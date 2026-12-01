import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
const sid = 'probe-multi-client-ack'
const registry = new SessionLogRegistry()
const bus = new MessageBus(undefined, undefined, undefined, registry)
registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
const client = () => ({ readyState: 1, sent: Array.from({ length: 0 }, () => ({ type: '', payload: { deltas: [] as unknown[] } })), send(this: { sent: unknown[] }, x: string) { this.sent.push(JSON.parse(x)); return true } })
const a = client(); const b = client()
bus.subscribe(sid, a); bus.subscribe(sid, b)
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } })
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 0, delta: 'A' } })
await Promise.resolve()
const before = { a: a.sent.length, b: b.sent.length }
bus.acknowledge(sid, 1, a)
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 1, delta: 'B' } })
await Promise.resolve()
const after = { a: a.sent.length, b: b.sent.length }
const bBatchDeltas = b.sent.filter((f) => f.type === 'message.delta_batch').flatMap((f) => f.payload.deltas)
if (after.b > before.b) {
  console.log('FAIL: C8 one connection ack released another connection', JSON.stringify({ before, after, bBatchDeltas }))
  process.exit(1)
}
bus.acknowledge(sid, after.a, b)
await Promise.resolve()
const released = b.sent.length > after.b
if (!released) { console.log('FAIL: C8 lagging connection never released after its own ack', JSON.stringify({ before, after })); process.exit(1) }
console.log('OK: C8 connection ack watermarks are independent', JSON.stringify({ before, after, released }))
