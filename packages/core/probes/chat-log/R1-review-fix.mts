import assert from 'node:assert/strict'
import { SessionLogService } from '../../../runtime/src/services/session-log/session-log-service.ts'
import { MessageBus } from '../../../runtime/src/services/message-bus/message-bus.ts'
import { SessionMessageHandler } from '../../../runtime/src/transport/session-message-handler.ts'
import type { ClientMessage, ServerMessage } from '@taiji/shared'

const sid = 'review-notice'
const chatLog = new SessionLogService({
  scanner: { async readSeedEntries() { return { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 } } },
  seq: { reserveSeq(_sessionId, count) { return count } },
})
const bus = new MessageBus(undefined, undefined, undefined, chatLog.registry)
const replies: ServerMessage[] = []
const errors: string[] = []
const handler = new SessionMessageHandler({
  messageBus: bus,
  sessionService: { chatLog },
  reply(_ws, _id, _type, payload) { replies.push({ type: 'notice.append', payload } as ServerMessage) },
  sendError(_ws, code) { errors.push(code) },
} as never)
const request = { type: 'notice.append', id: 'review-request', payload: { sessionId: sid, kind: 'mobile-action', text: 'review notice' } } as ClientMessage
const ws = { readyState: 1, bufferedAmount: 0, send() { return true } }
const pushed: ServerMessage[] = []
const subscriber = { readyState: 1, send(raw: string) { pushed.push(JSON.parse(raw) as ServerMessage); return true } }
bus.subscribe(sid, subscriber)

await handler.handleSessionMessage(request, ws as never)
try {
  assert.deepEqual(errors, ['notice_append_log_unavailable'])
  assert.equal(replies.length, 0)
  assert.equal(pushed.length, 0)
  assert.equal(chatLog.dump(sid).epoch, 0)

  const seeded = await chatLog.seed(sid)
  assert.equal(seeded, true, 'R1 seed must succeed')
  assert.equal(chatLog.dump(sid).epoch, 1, 'R1 seeded epoch')
  await handler.handleSessionMessage(request, ws as never)
  assert.deepEqual(errors, ['notice_append_log_unavailable'])
  assert.equal(replies.length, 1)
  assert.equal(pushed.length, 1)
  const receipt = replies[0]!.payload as { seq: number; epoch: number; key: string }
  assert.equal(receipt.epoch, 1)
  assert.equal(pushed[0]!.type, 'message.notice')
  assert.equal(pushed[0]!.seq, receipt.seq)
  assert.deepEqual(
    { epoch: pushed[0]!.payload.epoch, key: pushed[0]!.payload.key },
    { epoch: receipt.epoch, key: receipt.key },
  )
  const notices = chatLog.dump(sid).records.filter((record) => record.kind === 'notice')
  assert.equal(notices.length, 1)
  assert.equal(notices[0]!.key, receipt.key)
  console.log('OK: R1 notice.append rejects missing log before publish; seeded log publishes exactly once before reply')
} catch (error) {
  console.error('FAIL: R1 notice.append log availability', error)
  process.exit(1)
}
