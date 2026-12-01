import assert from 'node:assert/strict'
import { SessionMessageHandler, type SessionHandlerContext } from '../../src/transport/session-message-handler.ts'
import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import type { BusClient } from '../../src/services/message-bus/types.ts'
import type { ClientMessage, ServerMessage } from '@taiji/shared'

const sid = 'sid-c8-review-fix'
const registry = new SessionLogRegistry()
const bus = new MessageBus(undefined, undefined, undefined, registry)
registry.seed(sid, [], { anchorEntryId: null, baseSeq: bus.reserveSeq(sid, 1), truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
const ctx = {
  send: () => {}, reply: () => {}, sendError: () => {},
  sessionService: { chatLog: undefined },
  messageBus: bus,
  nextPushId: () => 'push-1', broadcastSessionList: () => {}, broadcast: () => {},
  deliveryRegistry: { onChange: () => () => {}, getDelivery: () => undefined },
} as unknown as SessionHandlerContext
const handler = new SessionMessageHandler(ctx)
const client = () => {
  const frames: ServerMessage[] = []
  return { readyState: 1, send(raw: string) { frames.push(JSON.parse(raw) as ServerMessage); return true }, frames }
}
const a = client()
const b = client()
const rpc = (type: string, payload: Record<string, unknown>): ClientMessage => ({ type, payload, id: `req-${type}` } as unknown as ClientMessage)
const subscribe = (ws: BusClient) => handler.handleSessionMessage(rpc('session.subscribe', { sessionId: sid }), ws as never)
const unsubscribe = (ws: BusClient) => handler.handleSessionMessage(rpc('session.unsubscribe', { sessionId: sid }), ws as never)
const ack = (ws: BusClient, watermark: number) => handler.handleSessionMessage(rpc('client.ack', { sessionId: sid, watermark }), ws as never)
const drain = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
const deltas = (ws: ReturnType<typeof client>) => ws.frames.filter((f) => f.type === 'message.delta_batch').flatMap((f) => (f.payload as { deltas?: unknown[] }).deltas ?? [])
const texts = (ws: ReturnType<typeof client>) => deltas(ws).map((d) => (d as { text?: string }).text)
const publishDelta = (from: number, delta: string, type: 'message.text_delta' | 'message.thinking_delta' = 'message.text_delta', key = 'a-1') => {
  bus.publish(sid, { type, payload: { sessionId: sid, key, contentIndex: 0, from, delta } } as ServerMessage)
}
const publishStart = () => bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } } as ServerMessage)

await subscribe(a as unknown as BusClient)
await subscribe(b as unknown as BusClient)
publishStart()
await ack(a as unknown as BusClient, 2)

// 观测连接只 subscribe、不发 ack：没有滞后证据，两个连接都必须实时收到完整批。
publishDelta(0, 'warmup')
await drain()
assert.deepEqual(texts(a), ['warmup'])
assert.deepEqual(texts(b), ['warmup'])
publishDelta(7, 'still-live')
await drain()
assert.deepEqual(texts(a), ['warmup', 'still-live'])
assert.deepEqual(texts(b), ['warmup', 'still-live'], 'B 从未 ack 时不得因记录水位前进而被扣留')
await ack(a as unknown as BusClient, 2)
assert.deepEqual(texts(b), ['warmup', 'still-live'], 'A 的 ack 不得改变 B 的交付')

// B 首次 ack 后才有滞后判据；A 已追平 seq 3，B 停在 seq 2。
publishStart()
await ack(a as unknown as BusClient, 3)
await ack(b as unknown as BusClient, 1)
publishDelta(0, 'held-B')
await drain()
assert.deepEqual(texts(a), ['warmup', 'still-live', 'held-B'])
assert.deepEqual(texts(b), ['warmup', 'still-live'], 'B 首次 ack 后水位滞后，只扣留 B')
await ack(a as unknown as BusClient, 3)
assert.deepEqual(texts(b), ['warmup', 'still-live'], 'A 的 ack 不得释放 B 的 held')
await ack(b as unknown as BusClient, 3)
assert.deepEqual(texts(b), ['warmup', 'still-live', 'held-B'], 'B 自己的后续 ack 才释放累积批')

// 再制造一个仅属于 B 的 held，验证退订不影响 A。
publishStart()
await ack(a as unknown as BusClient, 4)
await ack(b as unknown as BusClient, 3)
publishDelta(0, 'held-B-2')
await drain()
assert.equal(texts(a).includes('held-B-2'), true)
await unsubscribe(b as unknown as BusClient)
publishDelta(0, 'live-A')
await drain()
assert.equal(texts(a).includes('live-A'), true, 'B 退订后 A 必须继续实时收批')
assert.equal(texts(b).includes('live-A'), false, '退订连接不得再收到后续批')

// 新连接只 subscribe、不发 ack，仍独立初始化基线并实时收批。
const c = client()
await subscribe(c as unknown as BusClient)
publishDelta(0, 'new-observer')
await drain()
assert.equal(texts(a).includes('new-observer'), true)
assert.deepEqual(texts(c), ['new-observer'])

console.log('OK: C8 never-acked observers stream live; first lagging ack holds only B; B ack releases B; unsubscribe isolates A')
