import assert from 'node:assert/strict'
import { NOTICE_APPEND_TOO_LARGE, OUTBOUND_FRAME_TRUNCATE_BYTES } from '@taiji/shared'
import { buildFileLogSnapshotView } from '../../src/services/session/file-log-service.ts'
import { ServerMessageBroker } from '../../src/transport/message-broker.ts'
import { SessionMessageHandler } from '../../src/transport/session-message-handler.ts'

// severity 1 断言化探针（E2E-CHATLOG-12）：notice 快照段字节预算裁剪 + notice.append 超限
// 拒绝。[prune A2-4] 裁剪单点 = buildFileLogSnapshotView（notice 段与 fileChanges 段同口径
// selectSnapshotRecords，模块私有）；裁剪口径与输入形态不变（逐条整条省略、诊断显式报告损失）。
const text = 'x'.repeat(12 * 1024 * 1024)
const notices = [0, 1, 2].map((i) => ({ key: `n-${i}`, kind: 'mobile-action' as const, text, afterOrdinal: i }))
const view = buildFileLogSnapshotView({
  sessionId: 's-cap', messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0,
  watermark: 0, pathVersion: { instance: 'probe', n: 0 }, leafEntryId: null, windowStartOrdinal: 0,
  inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
  pending: [], fileChanges: [],
  notices,
} as never)
const selected = { notices: view.notices, droppedCount: view.noticeDiagnostics.droppedCount, droppedBytes: view.noticeDiagnostics.droppedBytes, budgetBytes: view.noticeDiagnostics.budgetBytes }
const snap = { notices: selected.notices, noticeDiagnostics: { droppedCount: selected.droppedCount, droppedBytes: selected.droppedBytes, budgetBytes: selected.budgetBytes } }
const sent: Array<{ type: string; payload?: { code?: string } }> = []
const ws = { readyState: 1, bufferedAmount: 0, send(raw: string) { sent.push(JSON.parse(raw)) } }
const broker = new ServerMessageBroker({ clients: [] }, {})
broker.reply(ws as never, 'req-1', 'session.history', { sessionId: 's-cap', messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0, watermark: 0, pathVersion: { instance: 'probe', n: 0 }, inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], ...snap, fileChanges: [], prepend: false })

const errors: string[] = []
const handler = new SessionMessageHandler({
  messageBus: {},
  sendError(_ws: unknown, code: string) { errors.push(code) },
} as never)
await handler.handleSessionMessage({ type: 'notice.append', id: 'req-2', payload: { sessionId: 's-cap', kind: 'mobile-action', text } } as never, ws as never)
const snapshotBytes = Buffer.byteLength(JSON.stringify({ notices: snap.notices, noticeDiagnostics: snap.noticeDiagnostics }))
const evidence = { replyType: sent[0]?.type, errorCode: sent[0]?.payload?.code, snapshotBytes, notices: snap.notices.length, diagnostics: snap.noticeDiagnostics, errors }
try {
  assert.equal(sent[0]?.type, 'session.history')
  assert.equal(sent[0]?.payload?.code, undefined)
  assert.ok(snapshotBytes <= OUTBOUND_FRAME_TRUNCATE_BYTES)
  assert.equal(snap.notices.length, 0)
  assert.equal(snap.noticeDiagnostics.droppedCount, 3)
  assert.deepEqual(errors, [NOTICE_APPEND_TOO_LARGE])
  console.log('OK:', JSON.stringify(evidence))
} catch (err) {
  console.error('FAIL:', JSON.stringify(evidence), String(err))
  process.exit(1)
}
