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
const drain = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
const deltas = (ws: ReturnType<typeof client>) => ws.frames.filter((f) => f.type === 'message.delta_batch').flatMap((f) => (f.payload as { deltas?: unknown[] }).deltas ?? [])

await subscribe(a as unknown as BusClient)
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 0, delta: 'live' } } as ServerMessage)
await drain()
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 1, delta: '-stream' } } as ServerMessage)
await drain()
assert.equal(deltas(a).length, 2, 'transport 单连接订阅后连续 delta 不得扣留')

await handler.handleSessionMessage(rpc('body.subscribe', { sessionId: sid, key: 'a-1', contentIndex: 0 }), a as never)
bus.publish(sid, { type: 'message.thinking_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 0, delta: 'think' } } as ServerMessage)
await drain()
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'think'), true, '思考卡订阅必须经 transport 生效')

await subscribe(b as unknown as BusClient)
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } } as ServerMessage)
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 4, delta: 'A' } } as ServerMessage)
await drain()
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 5, delta: 'B' } } as ServerMessage)
await drain()
await handler.handleSessionMessage(rpc('client.ack', { sessionId: sid, watermark: 2 }), a as never)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'B'), false, '慢连接未追平前仍须扣留')
await unsubscribe(b as unknown as BusClient)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'B'), true, '慢连接退订后 held 必须重算释放')

await subscribe(b as unknown as BusClient)
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } } as ServerMessage)
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 6, delta: 'C' } } as ServerMessage)
await drain()
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 7, delta: 'D' } } as ServerMessage)
await drain()
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'D'), false)
await handler.handleSessionMessage(rpc('client.ack', { sessionId: sid, watermark: 3 }), a as never)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'D'), false)
await handler.handleSessionMessage(rpc('session.unsubscribe', { sessionId: sid }), b as never)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'D'), true)

await subscribe(b as unknown as BusClient)
bus.publish(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'a-1' } } as ServerMessage)
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 8, delta: 'E' } } as ServerMessage)
await drain()
bus.publish(sid, { type: 'message.text_delta', payload: { sessionId: sid, key: 'a-1', contentIndex: 0, from: 9, delta: 'F' } } as ServerMessage)
await drain()
await handler.handleSessionMessage(rpc('client.ack', { sessionId: sid, watermark: 4 }), a as never)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'F'), false)
bus.unsubscribeAll(b as unknown as BusClient)
assert.equal(deltas(a).some((d) => (d as { text?: string }).text === 'F'), true, 'unsubscribeAll 慢连接后 held 必须重算释放')
console.log('OK: C8 transport subscription baseline, thinking delivery, and unsubscribe/unsubscribeAll release')
