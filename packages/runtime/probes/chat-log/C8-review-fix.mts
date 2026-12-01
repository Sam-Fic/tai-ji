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
const publishDelta = (from: number, delta: string, type: 'message.text_delta' | 'message.thinking_delta' = 'message.text_delta') => {
  bus.publish(sid, { type, payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from, delta } } as ServerMessage)
}

await subscribe(a as unknown as BusClient)
await subscribe(b as unknown as BusClient)
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } } as ServerMessage)
await ack(a as unknown as BusClient, 2)

// 首条批建立 per-client 的 lastBatchSeqAt=2；A 已追平，B 尚未 ack。
publishDelta(0, 'warmup')
await drain()
assert.deepEqual(texts(a), ['warmup'])
assert.deepEqual(texts(b), ['warmup'])

await handler.handleSessionMessage(rpc('body.subscribe', { sessionId: sid, key: 'a-1', contentIndex: 0 }), a as never)
publishDelta(0, 'think-A', 'message.thinking_delta')
publishDelta(5, 'A')
await drain()
assert.deepEqual(texts(a), ['warmup', 'think-A', 'A'], 'A 持续 ack 时 thinking/text delta 必须实时到达')
assert.deepEqual(texts(b), ['warmup'], 'B 未 ack 时只能积压自己的批')

publishDelta(6, 'B')
await drain()
assert.deepEqual(texts(a), ['warmup', 'think-A', 'A', 'B'], 'A 无 held 且不滞后时后续批立即到达')
await ack(a as unknown as BusClient, 2)
assert.deepEqual(texts(b), ['warmup'], 'A 的 ack 不得提前放行 B 的 held')

await ack(b as unknown as BusClient, 2)
assert.deepEqual(texts(b), ['warmup', 'A', 'B'], 'B ack 后收到自己的累积批；未订阅正文的 thinking 仍被过滤')
assert.equal(deltas(b).some((d) => (d as { type?: string }).type === 'thinking'), false)

// 新连接 baseline 仍初始化；首个无记录间隔的批立即到达，不继承 B 的 held。
const c = client()
await subscribe(c as unknown as BusClient)
publishDelta(7, 'C')
await drain()
assert.deepEqual(texts(a), ['warmup', 'think-A', 'A', 'B', 'C'])
assert.deepEqual(texts(c), ['C'], '新连接 subscribe baseline 必须独立初始化')
await unsubscribe(c as unknown as BusClient)

// B 退订只删除 B 的 held，不得重置或阻塞 A。
publishDelta(8, 'held-B')
await drain()
assert.equal(texts(a).includes('held-B'), true)
await unsubscribe(b as unknown as BusClient)
publishDelta(16, 'D')
await drain()
assert.equal(texts(a).includes('D'), true, 'B 退订后 A 必须继续实时收批')
assert.equal(texts(b).includes('D'), false, '退订连接不得再收到后续批')

console.log('OK: C8 per-client held/ack/epoch baseline, selective body delivery, accumulated B release, and unsubscribe isolation')
