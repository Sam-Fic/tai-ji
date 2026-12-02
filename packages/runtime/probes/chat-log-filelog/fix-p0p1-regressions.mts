/**
 * filelog P0/P1 修复回归（redo-trunk / redo-runtime 攻击报告的针对性防线）。
 *
 * 逐段对应（报告编号 → 用例）：
 * - F-01/R4（trunk P1 / runtime P1）：custom_message 文件领先 → 配对前零帧；
 *   message_end 到达配对；无 live 对应的 custom 行在 turn_complete 统一确认；
 * - F-03/R9（trunk P1）：畸形行不跳过其前有效行；持久坏行有界跳过后恢复尾读；
 * - F-05/R5（trunk P1 / runtime P1）：快照走 reload 转换链——subagent-directive display
 *   覆写可见、assistant endedAt 回填、taiji.client-msg-id 映射 user key；
 * - R1/F-02（runtime P0 / trunk P1）：派生消息（custom_message / compaction）快照携带
 *   ordinal 与 piEntryId；
 * - R6（runtime P1）：超阈值行字段提取锚定顶层（嵌套 details 伪造 role 不参与配对）；
 * - R10/R11（runtime P2 顺手）：pending 初始化也读 header 日志身份、不发历史确认帧；
 * - F01（core P0 的 runtime 半边）：文件领先 + 在途开启窗口的快照单份（known-present
 *   排除），转 core 集成由 probes/chat-log-filelog/fix-p0p1-regressions.mts 承接。
 *
 * 运行：cd packages/runtime && node --import tsx probes/chat-log-filelog/fix-p0p1-regressions.mts
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerMessage } from '@taiji/shared'
import { TAIL_READ_INLINE_MAX_BYTES, scanTailLine } from '../../src/services/session/tail-reader-file.js'
import { TailReader } from '../../src/services/session/tail-reader.js'

const SID = 'fix-p0p1-probe'
const HEADER = { type: 'session', version: 3, id: SID, timestamp: 't', cwd: '/tmp' }

let checks = 0
function ok(condition: unknown, message: string): void {
  assert.ok(condition, message)
  checks += 1
}
function equal<T>(actual: T, expected: T, message: string): void {
  assert.deepStrictEqual(actual, expected, message)
  checks += 1
}

interface Harness { reader: TailReader; frames: ServerMessage[]; snapshots: unknown[]; file: string; cleanup: () => void }

function harness(seed: unknown[] = []): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'chatlog-fix-regress-'))
  const file = join(dir, 'session.jsonl')
  writeFileSync(file, [HEADER, ...seed].map((line) => JSON.stringify(line)).join('\n') + '\n')
  const frames: ServerMessage[] = []
  const snapshots: unknown[] = []
  const reader = new TailReader(SID, {
    resolveFile: () => file,
    send: (_sid, frame) => frames.push(frame),
    pushSnapshot: (_sid, snapshot) => snapshots.push(snapshot),
    instance: 'probe-instance',
    isActive: () => true,
  })
  return {
    reader,
    frames,
    snapshots,
    file,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
  }
}

function appendLine(file: string, value: unknown): void {
  appendFileSync(file, `${JSON.stringify(value)}\n`)
}

function messageEntry(id: string, parentId: string, role: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: '2026-12-02T00:00:00.000Z',
    message: { role, content: [{ type: 'text', text }], timestamp: 1, ...extra },
  }
}

function endFrame(value: unknown, key: string): ServerMessage {
  return { type: 'message.message_end', payload: { sessionId: SID, key, entry: value } } as ServerMessage
}

function customMessageEntry(id: string, parentId: string, content: string): Record<string, unknown> {
  return { type: 'custom_message', customType: 'subagent-bg-notify', content, display: true, id, parentId, timestamp: 't' }
}

// ── F-01/R4：custom_message 文件领先 ──────────────────────────────
{
  const h = harness()
  try {
    h.reader.tick()
    // pi _appendCustomMessage 先落盘再发事件：行先于 message_end 可见
    appendLine(h.file, customMessageEntry('c1', SID, 'DONE'))
    const prepared = h.reader.prepareMessageEnd(endFrame(
      { type: 'message', id: 'c1', parentId: SID, timestamp: 't', message: { role: 'custom', customType: 'subagent-bg-notify', content: 'DONE', timestamp: 1 } },
      'k-custom',
    ))
    ok(h.frames.length === 0, 'F-01 custom file-ahead: zero frames before pairing')
    ok((prepared.payload as Record<string, unknown>)['ordinal'] === 1, 'F-01 custom pairs with ordinal on message_end')
    ok(h.reader.snapshot().pending.length === 0, 'F-01 no pending ghost after pairing')
  } finally {
    h.cleanup()
  }
}
{
  // 无 live 对应的 custom 行（pi 崩溃 / 旧格式）：turn_complete 统一确认
  const h = harness()
  try {
    h.reader.tick()
    appendLine(h.file, customMessageEntry('c2', SID, 'ORPHAN'))
    h.reader.observeFrame({ type: 'message.turn_complete', payload: { sessionId: SID, key: 't', reason: 'stop' } } as ServerMessage)
    const confirmation = h.frames.find((frame) => frame.type === 'message.entry_appended'
      && (frame.payload as Record<string, unknown>)['entryId'] === 'c2')
    ok(confirmation !== undefined, 'F-01 unpaired custom flushed at turn_complete')
    ok(h.reader.dump().pending.length === 0, 'F-01 pending queue cleared at turn_complete')
  } finally {
    h.cleanup()
  }
}

// ── F-03/R9：畸形行 ──────────────────────────────────────────────
{
  const h = harness()
  try {
    h.reader.tick()
    // 坏行之前的同拍有效行必须照常处理（旧实现在处理 scan.lines 之前返回）
    appendLine(h.file, messageEntry('u-bad-pre', SID, 'user', 'GOOD'))
    appendFileSync(h.file, '{broken json\n')
    const prepared = h.reader.prepareMessageEnd(endFrame(
      messageEntry('u-bad-pre', SID, 'user', 'GOOD'), 'u-good'))
    ok((prepared.payload as Record<string, unknown>)['ordinal'] === 1, 'F-03 lines before bad line still pair')
    // 后续合法行照常读（游标停在坏行之前，但已读过的行不重读、坏行后的行继续消费）
    appendLine(h.file, messageEntry('a-after-bad', 'u-bad-pre', 'assistant', 'AFTER'))
    const prepared2 = h.reader.prepareMessageEnd(endFrame(
      messageEntry('a-after-bad', 'u-bad-pre', 'assistant', 'AFTER'), 'a-key'))
    ok((prepared2.payload as Record<string, unknown>)['ordinal'] === undefined
      && (prepared2.payload as Record<string, unknown>)['key'] === 'a-key',
    'F-03 line after held bad line not yet read (cursor held)')
  } finally {
    h.cleanup()
  }
}
{
  // 持久坏行：同一序号位连续两拍 → 有界跳过 + 快照推送，后续合法行恢复消费
  const h = harness()
  try {
    h.reader.tick()
    appendFileSync(h.file, '\n') // 完整坏行（空行）
    h.reader.tick() // 第一拍：游标停在坏行之前（strike 1）
    const firstSnapshots = h.snapshots.length
    // 坏行之后追加的合法行在跳过前不可配对（游标未越过坏行）
    appendLine(h.file, messageEntry('a-blocked', SID, 'assistant', 'BLOCKED'))
    const preparedBeforeSkip = h.reader.prepareMessageEnd(endFrame(
      messageEntry('a-blocked', SID, 'assistant', 'BLOCKED'), 'k-blocked'))
    ok(h.snapshots.length === firstSnapshots, 'F-03 persistent bad line held on first tick')
    ok((preparedBeforeSkip.payload as Record<string, unknown>)['ordinal'] === undefined,
      'F-03 line after held bad line not yet read (cursor held)')
    h.reader.tick() // 第二拍重试：strike 2 达阈值 → 有界跳过，游标越过坏行，配对恢复
    const pairedAfterSkip = h.frames.find((frame) => frame.type === 'message.message_end'
      && typeof (frame.payload as Record<string, unknown>)['ordinal'] === 'number'
      && (frame.payload as Record<string, unknown>)['key'] === 'k-blocked')
    ok(h.snapshots.length > firstSnapshots, 'F-03 skip pushes rebuild snapshot')
    ok(pairedAfterSkip !== undefined, 'F-03 tail reading resumes after bounded bad-line skip')
  } finally {
    h.cleanup()
  }
}

// ── R1/F-02 + F-05/R5：快照派生消息 ordinal/piEntryId + reload 转换链 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'chatlog-fix-snapshot-'))
  const file = join(dir, 'session.jsonl')
  try {
    const user = messageEntry('u-entry', SID, 'user', 'hello <!--taiji:msg:u-abc-123-->')
    const compaction = { type: 'compaction', id: 'cp1', parentId: 'u-entry', timestamp: 't', summary: 'compact' }
    const directive = {
      type: 'custom_message', customType: 'subagent-directive', content: 'go',
      display: false, details: { subagentId: 'sa', slug: 'worker', direction: 'user' },
      id: 'sd1', parentId: 'cp1', timestamp: 't',
    }
    const assistant = messageEntry('a-entry', 'sd1', 'assistant', 'reply')
    writeFileSync(file, [HEADER, user, compaction, directive, assistant].map((line) => JSON.stringify(line)).join('\n') + '\n')
    const frames: ServerMessage[] = []
    const reader = new TailReader(SID, {
      resolveFile: () => file,
      send: (_sid, frame) => frames.push(frame),
      instance: 'probe-instance',
      isActive: () => false,
    })
    // taiji.client-msg-id 映射行（U1）：userEntryId → clientUuid
    appendLine(file, { type: 'custom', customType: 'taiji.client-msg-id', data: { userEntryId: 'u-entry', clientUuid: 'u-abc-123' }, id: 'map1', parentId: 'a-entry', timestamp: 't' })
    reader.tick()
    const snapshot = reader.snapshot()
    const byId = new Map(snapshot.messages.map((message) => [message.id, message]))
    const compactionMessage = snapshot.messages.find((message) => message.piEntryId === 'cp1')
    ok(compactionMessage !== undefined, 'R1 derived compaction message has piEntryId')
    ok(compactionMessage?.ordinal !== undefined, 'R1 derived compaction message has ordinal')
    ok(snapshot.messages.every((message) => message.piEntryId !== undefined || message.role !== 'system'),
      'R1 derived system rows carry piEntryId')
    const userMessage = snapshot.messages.find((message) => message.piEntryId === 'u-entry')
    ok(userMessage !== undefined && userMessage.id === 'u-abc-123', 'F-05/R5 snapshot applies clientUuidMap to user key')
    const directiveMessage = snapshot.messages.find((message) => message.piEntryId === 'sd1')
    ok(directiveMessage?.display === true, 'F-05 subagent-directive visible under reload display semantics')
    const assistantMessage = snapshot.messages.find((message) => message.piEntryId === 'a-entry')
    ok(assistantMessage?.endedAt !== undefined, 'F-05 assistant endedAt backfilled from entry timestamp')
    void byId
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

// ── R6：超阈值行字段锚定提取 ─────────────────────────────────────
{
  const hostile = {
    type: 'custom_message', customType: 'subagent-bg-notify',
    content: [{ filler: 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES) }],
    details: { type: 'message', role: 'assistant', id: 'FAKE', parentId: 'EVIL' },
    id: 'real-custom', parentId: 'real-parent', timestamp: 't',
  }
  const raw = JSON.stringify(hostile)
  ok(Buffer.byteLength(raw, 'utf8') > TAIL_READ_INLINE_MAX_BYTES, 'R6 fixture is oversize')
  const line = scanTailLine(raw, 0)
  ok(line.oversize === true, 'R6 oversize flagged')
  equal(line.type, 'custom_message', 'R6 type from top-level prefix')
  equal(line.role, undefined, 'R6 forged nested role not extracted for custom_message')
  equal(line.entryId, 'real-custom', 'R6 id anchored at tail segment (custom_message)')
  equal(line.parentId, 'real-parent', 'R6 parentId anchored after id')
  const oversizeMessage = {
    type: 'message', id: 'real-msg', parentId: 'p1', timestamp: 't',
    message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(TAIL_READ_INLINE_MAX_BYTES) }] },
  }
  const msgLine = scanTailLine(JSON.stringify(oversizeMessage), 1)
  equal(msgLine.entryId, 'real-msg', 'R6 message id from prefix anchor')
  equal(msgLine.role, 'assistant', 'R6 message role from message-object prefix')
}

// ── F01 runtime 半边：文件领先 + 在途开启窗口的快照单份 ────────────
{
  const h = harness()
  try {
    h.reader.tick()
    h.reader.observeFrame({ type: 'message.message_start', payload: { sessionId: SID, key: 'a-live', role: 'assistant' } } as ServerMessage)
    h.reader.observeFrame({
      type: 'message.delta_batch',
      payload: { sessionId: SID, deltas: [{ key: 'a-live', contentIndex: 0, type: 'text', from: 0, text: 'STREAM-PREFIX' }] },
    } as ServerMessage)
    // pi 在 message_end 落盘，runtime 尚未消费 end 事件：文件已有完成体，tracker 仍开启
    appendLine(h.file, messageEntry('a-entry', SID, 'assistant', 'STREAM-PREFIX-AND-MORE'))
    const snapshot = h.reader.snapshot()
    const copies = snapshot.messages.filter((message) => message.piEntryId === 'a-entry').length
    const inflightCopy = snapshot.messages.some((message) => message.id === 'a-live')
    equal(copies, 0, 'F01 file-ahead completed entry excluded from snapshot messages')
    equal(inflightCopy, false, 'F01 inflight copy not duplicated into messages (inflight segment carries it)')
    // end 事件到达 → 配对确认 → 持久层单份
    const prepared = h.reader.prepareMessageEnd(endFrame(
      messageEntry('a-entry', SID, 'assistant', 'STREAM-PREFIX-AND-MORE'), 'a-live'))
    ok(typeof (prepared.payload as Record<string, unknown>)['ordinal'] === 'number', 'F01 confirmation pairs after snapshot window')
    equal(h.reader.snapshot().pending.length, 0, 'F01 no pending residue')
  } finally {
    h.cleanup()
  }
}

// ── R10/R11：pending 初始化读 header 身份 + 不发历史确认帧 ────────
{
  const dir = mkdtempSync(join(tmpdir(), 'chatlog-fix-pending-init-'))
  const file = join(dir, 'session.jsonl')
  const frames: ServerMessage[] = []
  const snapshots: unknown[] = []
  try {
    const historical = messageEntry('u-old', SID, 'user', 'OLD')
    const headerRewrite = { type: 'session', version: 3, id: 'rewritten-id', timestamp: 't', cwd: '/tmp' }
    writeFileSync(file, [HEADER, historical].map((line) => JSON.stringify(line)).join('\n') + '\n')
    const reader = new TailReader(SID, {
      resolveFile: () => file,
      send: (_sid, frame) => frames.push(frame),
      pushSnapshot: (_sid, snapshot) => snapshots.push(snapshot),
      instance: 'probe-instance',
      isActive: () => true,
    })
    // 首个触碰 = live message_end（runtime 重连流式中形态）：pending 初始化
    // （行已在文件——pi 先落盘再发事件）
    appendLine(file, messageEntry('u-new', 'u-old', 'user', 'NEW'))
    const prepared = reader.prepareMessageEnd(endFrame(messageEntry('u-new', 'u-old', 'user', 'NEW'), 'u-new-key'))
    ok(typeof (prepared.payload as Record<string, unknown>)['ordinal'] === 'number', 'R11 pending-init pairs via recentLines with ordinal')
    equal(frames.filter((frame) => frame.type === 'message.entry_appended').length, 0, 'R11 pending-init emits zero historical confirmations')
    // header 被整文件改写 → 日志身份变化识别生效（R10：pending 初始化路径也读 header）
    writeFileSync(file, [headerRewrite, messageEntry('u-old2', null, 'user', 'OLD2')].map((line) => JSON.stringify(line)).join('\n') + '\n')
    const snapshotsBefore = snapshots.length
    reader.tick()
    ok(snapshots.length > snapshotsBefore, 'R10 pending-init header rewrite triggers identity rebuild snapshot')
    equal(reader.pathVersion.n, 1, 'R10 pathVersion bumped on identity change')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

console.log(`FIX_P0P1_RUNTIME_OK checks=${checks}`)
