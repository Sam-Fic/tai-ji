/** F-S4：切回 / 重连 / 撤回 / 回放四入口的重同步诊断字段与无正文约束。 */
import assert from 'node:assert/strict'
import type { ClientMessage, Message } from '@taiji/shared'
import { SessionMessageHandler, type SessionHandlerContext } from '../../src/transport/session-message-handler.js'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../../src/services/ports/session-chat-log.js'

const SID = 'diag-session'
const SECRET = 'DIAG_SECRET_BODY_MUST_NOT_APPEAR'
const cut: ChatLogSnapshotView = {
  epoch: 1,
  watermark: 7,
  pathVersion: { instance: 'diag-runtime', n: 2 },
  leafEntryId: 'diag-leaf',
  windowStartOrdinal: 3,
  anchorEntryId: null,
  anchorSeq: 0,
  truncated: false,
  loadedTurns: 1,
  totalTurnsEstimate: 1,
  messages: [{ id: 'diag-message', role: 'assistant', content: SECRET, status: 'complete', timestamp: 1 }],
  inflight: {
    state: 'known-present',
    openMessages: [{ key: 'diag-live', role: 'assistant' }],
    blocks: [{ key: 'diag-live', contentIndex: 0, type: 'text', text: SECRET }],
    tools: [],
  },
  pending: [],
  notices: [{ key: 'diag-notice', kind: 'mobile-action', text: SECRET, afterOrdinal: 7 }],
  noticeDiagnostics: { droppedCount: 0, droppedBytes: 0, budgetBytes: 1024 },
  fileChanges: [],
}

const chatLog: SessionChatLogPort = {
  snapshot: () => cut,
  entriesSince: () => [1, 2, 3].map((ordinal) => ({ ordinal, entryId: `e-${ordinal}`, type: 'message' })),
  recordsSince: () => [],
  dump: () => ({
    sessionId: SID,
    watermark: cut.watermark,
    pathVersion: cut.pathVersion,
    leafEntryId: cut.leafEntryId,
    cursor: 0,
    confirms: [],
    pending: [],
    aliases: [],
    notices: cut.notices,
    fileChanges: cut.fileChanges,
  }),
  hasTailState: () => true,
  pathVersion: () => cut.pathVersion,
  watermark: () => cut.watermark,
  bumpPathVersion: () => {},
}

const logs: Array<{ callsite: string; facts: Record<string, unknown> }> = []
const originalInfo = console.info
console.info = (...args: unknown[]) => {
  if (typeof args[0] !== 'string' || !args[0].startsWith('[chat-log] resync ')) return
  const callsite = args[0].slice('[chat-log] resync '.length)
  const facts = typeof args[1] === 'object' && args[1] !== null ? args[1] as Record<string, unknown> : {}
  logs.push({ callsite, facts })
}

const replies: Array<Record<string, unknown>> = []
const ctx = {
  reply: (_ws: unknown, _id: string | undefined, _type: string, payload: Record<string, unknown>) => { replies.push(payload) },
  send: () => {},
  sendError: () => {},
  nextPushId: () => 'diag-push',
  sessionService: {
    chatLog,
    getHistory: async () => ({ messages: [] as Message[], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
  },
  messageBus: {
    subscribe: () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }),
    registerSubscriber: () => {},
    publish: () => {},
  },
} as unknown as SessionHandlerContext

function request(type: string, payload: Record<string, unknown>): ClientMessage {
  return { type, payload, id: `diag-${type}-${logs.length}` } as ClientMessage
}

try {
  const handler = new SessionMessageHandler(ctx)
  const ws = {} as never
  await handler.handleSessionMessage(request('session.history', { sessionId: SID, reason: 'switch-back' }), ws)
  await handler.handleSessionMessage(request('session.history', { sessionId: SID, reason: 'reconnect' }), ws)
  await handler.handleSessionMessage(request('session.history', { sessionId: SID, reason: 'revoke' }), ws)
  await handler.handleSessionMessage(request('session.subscribe', { sessionId: SID, reason: 'runtime-restart', fromOrdinal: 7 }), ws)

  assert.equal(logs.length, 4)
  assert.deepEqual(logs.map((entry) => entry.callsite), [
    'session.history', 'session.history', 'session.history', 'session.subscribe',
  ])
  assert.deepEqual(logs.map((entry) => entry.facts['reason']), [
    'switch-back', 'reconnect', 'revoke', 'runtime-restart',
  ])
  assert.deepEqual(logs.map((entry) => entry.facts['confirms']), [8, 8, 8, 3])
  for (const { facts } of logs) {
    assert.equal(facts['sessionId'], SID)
    assert.equal(facts['watermark'], 7)
    assert.deepEqual(facts['pathVersion'], { instance: 'diag-runtime', n: 2 })
    assert.equal(facts['leafEntryId'], 'diag-leaf')
    assert.equal(facts['inflight'], 1)
    assert.equal(facts['notices'], 1)
    assert.equal(JSON.stringify(facts).includes(SECRET), false)
  }
  assert.equal(replies.length, 4)
  console.log('DIAG_OK entries=4 fields=sessionId/watermark/pathVersion/leaf/confirms/inflight/notices body=absent')
} finally {
  console.info = originalInfo
}
