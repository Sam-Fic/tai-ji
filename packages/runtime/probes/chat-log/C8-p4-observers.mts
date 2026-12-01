import assert from 'node:assert/strict'
import { SessionMessageHandler, type SessionHandlerContext } from '../../src/transport/session-message-handler.ts'
import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import type { ClientMessage, ServerMessage } from '@taiji/shared'

const sid = 'sid-c8-p4-observers'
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
const drain = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
const deltas = (ws: ReturnType<typeof client>) => ws.frames.filter((f) => f.type === 'message.delta_batch').flatMap((f) => (f.payload as { deltas?: unknown[] }).deltas ?? [])
const thinkingTexts = (ws: ReturnType<typeof client>) => deltas(ws).filter((d) => (d as { type?: string }).type === 'thinking').map((d) => (d as { text?: string }).text)
const publish = (key: string, type: 'message.text_delta' | 'message.thinking_delta', delta: string) => {
  bus.publish(sid, { type, payload: { sessionId: sid, key, contentIndex: 0, from: 0, delta } } as ServerMessage)
}

await handler.handleSessionMessage(rpc('session.subscribe', { sessionId: sid }), a as never)
await handler.handleSessionMessage(rpc('session.subscribe', { sessionId: sid }), b as never)

// P4 观测连接不发送 client.ack，且尚未 body.subscribe：thinking 锚点必须可见。
publish('a-1', 'message.thinking_delta', 'before-subscribe')
await drain()
assert.deepEqual(thinkingTexts(a), ['before-subscribe'])
assert.deepEqual(thinkingTexts(b), ['before-subscribe'])

await handler.handleSessionMessage(rpc('body.subscribe', { sessionId: sid, key: 'a-1', contentIndex: 0 }), a as never)
publish('a-1', 'message.thinking_delta', 'requested')
publish('a-2', 'message.thinking_delta', 'other-key')
publish('a-1', 'message.text_delta', 'text')
await drain()
assert.deepEqual(thinkingTexts(a), ['before-subscribe', 'requested'], 'subscribe 后仍只收对应 key 的 thinking')
assert.deepEqual(thinkingTexts(b), ['before-subscribe'], '存在 body subscription 后，未订阅连接只收 text + progress')
assert.equal(deltas(b).some((d) => (d as { text?: string }).text === 'text'), true)

console.log('OK: C8 P4 never-acked observers see thinking before body.subscribe; afterwards filtering stays connection/key scoped')
