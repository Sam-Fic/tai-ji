/**
 * S5 轻量探针（acceptance.md S5 行）：诊断记录。
 *
 * 场景列：驱动切回 / 重连 / 撤回 / gap 四个入口后读 runtime 日志：每入口一条含 callsite、
 * sessionId、W、epoch、替换前后消息数与身份计数的行；行内不含正文字段（fixture 正文字串
 * 不出现）。
 *
 * 实现（api.md「配置」节「重同步诊断记录」行：恒开、无开关、出口 = console.info）：
 *   - 静态：`logChatLogResync` 的 facts 字段集（callsite 字面量 + reason/sid/epoch/watermark/
 *     anchorEntryId/inflightBlocks/inflightTools + 可选 messages/records/notices/gap/prepend），
 *     且三处调用点（session.history ×2 + session.subscribe ×1）全部透传 reason、subscribe
 *     处带 gap 标记；字段集内无任何正文字段（message / content / text / entry / payload）。
 *   - 进程内：真实 `SessionMessageHandler` + 真实 `MessageBus` + 真实 `SessionLogService`
 *     （scanner / seq 为注入的外部端口），经真实 RPC case 驱动四个入口，捕获 console.info
 *     的诊断行并断言字段与「不含正文」。
 *
 * 四入口 ↔（callsite, reason, gap）：
 *   switch-back → session.history   + reason 'switch-back'（已种子化：日志切快照分支）
 *   revoke      → session.history   + reason 'revoke'     （未种子化：epoch 0 文件直读分支）
 *   reconnect   → session.subscribe + reason 'reconnect'  （增量回放）
 *   gap         → session.subscribe + fromSeq < anchorSeq → gap:true
 *
 * 命令：cd packages/runtime && node --import tsx probes/chat-log/resync-diagnostics.mts
 * 预期：exit:0;contains:DIAG_OK
 */
import { readFileSync } from 'node:fs'
import { SessionMessageHandler } from '../../src/transport/session-message-handler'
import type { SessionHandlerContext } from '../../src/transport/session-message-handler'
import { MessageBus } from '../../src/services/message-bus/message-bus'
import { SessionLogService } from '../../src/services/session-log/session-log-service'
import type { ClientMessage } from '@taiji/shared'

const HANDLER_SRC = new URL('../../src/transport/session-message-handler.ts', import.meta.url)

/** fixture 正文字串（断言诊断行内不出现的样本；同时作为 reply 的正文载荷）。 */
const BODY_SAMPLE = 'DIAG_BODY_SAMPLE_9f31c7'
const SEEDED_SID = 'probe-s5-seeded'
const UNSET_SID = 'probe-s5-unset'

function fail(message: string): never {
  console.log(`FAIL: ${message}`)
  process.exit(1)
}

function assertTrue(condition: unknown, message: string): void {
  if (!condition) fail(message)
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) fail(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

// ── 静态：调用链写 reason + 字段集无正文 ─────────────────────────────────

function staticChecks(): void {
  const src = readFileSync(HANDLER_SRC, 'utf8')
  const lines = src.split('\n')

  // logChatLogResync 定义 + facts 字段集
  const defIdx = lines.findIndex((l) => /^function logChatLogResync\(/.test(l))
  assertTrue(defIdx >= 0, 'static: logChatLogResync definition located')
  let depth = 0
  let end = lines.length
  for (let i = defIdx; i < lines.length; i += 1) {
    for (const ch of lines[i]!) {
      if (ch === '{') depth += 1
      else if (ch === '}') { depth -= 1; if (depth === 0 && i > defIdx) { end = i + 1; break } }
    }
    if (end !== lines.length) break
  }
  const def = lines.slice(defIdx, end).join('\n')
  const callsiteLiterals = [...def.matchAll(/'(session\.history|session\.subscribe)'/g)].map((m) => m[1]!)
  assertEqual(callsiteLiterals.join(','), 'session.history,session.subscribe', 'static: callsite value domain = the two reply paths')
  const factsMatch = /facts:\s*\{([\s\S]*?)\n  \},/.exec(def)
  assertTrue(factsMatch !== undefined, 'static: facts shape located in the signature')
  const factsBody = factsMatch![1]!
  const fieldNames = [...factsBody.matchAll(/^\s{4}(\w+)\??:/gm)].map((m) => m[1]!)
  const required = ['reason', 'sessionId', 'epoch', 'watermark', 'pathVersion', 'leafEntryId', 'confirms', 'inflight', 'notices', 'inflightBlocks', 'inflightTools']
  for (const key of required) assertTrue(fieldNames.includes(key), `static: facts carries ${key}`)
  const optional = ['messages', 'records', 'notices', 'gap', 'prepend']
  for (const key of optional) assertTrue(fieldNames.includes(key), `static: facts carries optional ${key}`)
  // 正文字段判定按**字段名精确比对**（计数类字段 messages / 身份类字段 anchorEntryId 不承载
  // 正文，不算正文字段；真正会夹带正文的字段名逐一列在 DENYLIST）。
  const bodyFieldDenylist = ['content', 'text', 'entry', 'entries', 'payload', 'body', 'message', 'delta', 'output', 'outputTail']
  const bodyLike = fieldNames.filter((k) => bodyFieldDenylist.includes(k))
  assertEqual(bodyLike.join(','), '', `static: facts field set carries no message-body field (denylist: ${bodyFieldDenylist.join('/')})`)
  console.log(`[s5] static: logChatLogResync facts fields = [${fieldNames.join(', ')}] (no body field)`)

  // 三处调用点全部透传 reason；subscribe 处带 gap 标记
  const callSites: Array<{ line: number; callsite: string; hasReason: boolean; hasGap: boolean }> = []
  for (const [i, line] of lines.entries()) {
    const m = /logChatLogResync\('(session\.history|session\.subscribe)'/.exec(line)
    if (m === null) continue
    // 调用点实参块 = 该行到下一个 `})` 收尾
    let block = line
    for (let j = i + 1; j < Math.min(i + 32, lines.length); j += 1) {
      block += `\n${lines[j]!}`
      if (/^\s*\}\)\s*$/.test(lines[j]!)) break
    }
    callSites.push({
      line: i + 1,
      callsite: m[1]!,
      hasReason: /^\s+reason,/m.test(block),
      hasGap: /\.\.\.\(gap \? \{ gap: true \} : \{\}\)/.test(block),
    })
  }
  assertEqual(callSites.length, 3, 'static: three logChatLogResync call sites (history ×2 + subscribe ×1)')
  for (const site of callSites) {
    assertTrue(site.hasReason, `static: call site at :${site.line} (${site.callsite}) writes reason into the log line`)
  }
  const historySites = callSites.filter((s) => s.callsite === 'session.history')
  assertEqual(historySites.length, 2, 'static: both session.history branches (log-cut + epoch-0 file read) log')
  assertTrue(callSites.some((s) => s.callsite === 'session.subscribe' && s.hasGap), 'static: session.subscribe call site carries the gap flag')
  // reason 归一入口：resyncReasonOf 在两 handler 内都被调用
  const reasonCalls = (src.match(/resyncReasonOf\(msg\.payload\.reason\)/g) ?? []).length
  assertEqual(reasonCalls, 2, 'static: both handlers normalise the request-body reason (resyncReasonOf)')
  console.log(`[s5] static: ${callSites.length} call sites (${callSites.map((s) => `${s.callsite}@${s.line}`).join(', ')}) all write reason; subscribe carries the gap flag`)
}

// ── 进程内：真实 handler 驱动四入口，捕获 console.info ────────────────────

interface Captured { line: string; arg: unknown }

async function inProcessChecks(): Promise<void> {
  const bus = new MessageBus()
  const chatLog = new SessionLogService({
    scanner: { readSeedEntries: () => Promise.resolve({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
    seq: { reserveSeq: (_sid, count) => count, currentSeq: () => 0 },
  })
  // 种子化一个 session（chatLog.snapshot 返回视图 → history 走日志切快照分支）；
  // anchorSeq = baseSeq，供 subscribe 的 gap 判定（fromSeq < anchorSeq）。
  chatLog.registry.seed(SEEDED_SID, [], { anchorEntryId: null, baseSeq: 5, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const captured: Captured[] = []
  const originalInfo = console.info
  console.info = (line: unknown, arg?: unknown): void => {
    if (typeof line === 'string' && line.startsWith('[chat-log] resync')) captured.push({ line, arg })
  }
  try {
    const ctx = {
      send: () => {},
      reply: (_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => { replies.push({ type, payload }) },
      sendError: (_ws: unknown, code: string, message: string) => { fail(`unexpected sendError: ${code} ${message}`) },
      sessionService: {
        ensureActive: () => Promise.resolve(undefined),
        chatLog,
        // 未种子化 session 的文件直读回复（epoch 0 分支）
        getHistory: () => Promise.resolve({ messages: [{ id: 'file-1', role: 'user', content: BODY_SAMPLE, status: 'complete', timestamp: 1 }], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }),
      },
      messageBus: bus,
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    const ws = { readyState: 1, send: () => {} } as never
    const req = (type: string, payload: Record<string, unknown>): ClientMessage => ({ type, id: `req-${type}`, payload }) as unknown as ClientMessage

    // ① 切回：已种子化 session 的 session.history（reason switch-back）
    await handler.handleSessionHistory(req('session.history', { sessionId: SEEDED_SID, reason: 'switch-back' }), ws)
    // ② 撤回后刷新：未种子化 session 的 session.history（reason revoke，epoch 0 文件直读）
    await handler.handleSessionHistory(req('session.history', { sessionId: UNSET_SID, reason: 'revoke' }), ws)
    // ③ 重连：session.subscribe（reason reconnect，增量回放）
    await handler.handleSessionSubscribe(req('session.subscribe', { sessionId: SEEDED_SID, fromSeq: 9, reason: 'reconnect' }), ws)
    // ④ gap：fromSeq 早于日志锚 → gap:true
    await handler.handleSessionSubscribe(req('session.subscribe', { sessionId: SEEDED_SID, fromSeq: 2, reason: 'reconnect' }), ws)
  } finally {
    console.info = originalInfo
  }

  assertEqual(captured.length, 4, 'four resync entries logged (one per entry point)')
  const parsed = captured.map((c) => {
    assertTrue(c.line.startsWith('[chat-log] resync '), `log line prefix: ${c.line}`)
    const facts = c.arg as Record<string, unknown>
    assertTrue(typeof facts === 'object' && facts !== null, 'log line carries a structured facts object')
    return { line: c.line, facts }
  })

  // 四入口 ↔ 期望（callsite, reason, 关键字段）
  const expectations = [
    { idx: 0, callsite: 'session.history', reason: 'switch-back', sid: SEEDED_SID },
    { idx: 1, callsite: 'session.history', reason: 'revoke', sid: UNSET_SID },
    { idx: 2, callsite: 'session.subscribe', reason: 'reconnect', sid: SEEDED_SID },
    { idx: 3, callsite: 'session.subscribe', reason: 'reconnect', sid: SEEDED_SID },
  ]
  for (const exp of expectations) {
    const { line, facts } = parsed[exp.idx]!
    assertTrue(line.includes(exp.callsite), `entry ${exp.idx}: callsite ${exp.callsite} in the log line`)
    assertEqual(facts['reason'], exp.reason, `entry ${exp.idx}: reason`)
    assertEqual(facts['sessionId'], exp.sid, `entry ${exp.idx}: sessionId`)
    assertTrue(typeof facts['epoch'] === 'number', `entry ${exp.idx}: epoch is a number`)
    assertTrue(typeof facts['watermark'] === 'number', `entry ${exp.idx}: watermark (W) is a number`)
    assertTrue('anchorEntryId' in facts, `entry ${exp.idx}: anchorEntryId present`)
    assertTrue(typeof facts['inflightBlocks'] === 'number' && typeof facts['inflightTools'] === 'number', `entry ${exp.idx}: inflight counts present`)
    // 计数族按 callsite 分流：history 路径记「替换后消息数」messages；subscribe 路径记
    // 「回放记录数」records + 「提示行身份数」notices（投影计数在 history 路径上，两路合起来
    // 覆盖 api.md「消息数与身份计数」——差异登记见 docs/chat-log/t1-rootcause.md F-2026-11-30-7）。
    if (exp.callsite === 'session.history') {
      assertTrue(typeof facts['messages'] === 'number', `entry ${exp.idx}: message count present`)
    } else {
      assertTrue(typeof facts['records'] === 'number', `entry ${exp.idx}: record count present`)
      assertTrue(typeof facts['notices'] === 'number', `entry ${exp.idx}: notice (identity) count present`)
    }
  }
  console.log('[s5] NOTE count-field coverage: session.history lines carry the post-replacement message count; session.subscribe lines carry the replayed-record count + notice (identity) count — together they cover the api.md "message + identity counts" wording (registered divergence: docs/chat-log/t1-rootcause.md F-2026-11-30-7).')
  // epoch 0 文件直读入口：epoch / W 恒 0（无水位语义）
  assertEqual(parsed[1]!.facts['epoch'], 0, 'entry 1: epoch-0 file-direct-read entry reports epoch 0')
  assertEqual(parsed[1]!.facts['watermark'], 0, 'entry 1: epoch-0 file-direct-read entry reports W 0')

  // 行内不含正文字段：序列化后的四行均无 fixture 正文样本
  for (const [i, c] of captured.entries()) {
    const serialized = JSON.stringify({ line: c.line, arg: c.arg })
    assertTrue(!serialized.includes(BODY_SAMPLE), `entry ${i}: serialized log line carries no message body sample`)
  }
  // reply 侧确实携带了该正文（证明「行内不含正文」不是「根本没传正文」的假通过）
  const fileReply = replies.find((r) => r.type === 'session.history' && Array.isArray(r.payload['messages']) && (r.payload['messages'] as Array<{ content?: string }>)[0]?.content === BODY_SAMPLE)
  assertTrue(fileReply !== undefined, 'control: the epoch-0 reply does carry the fixture body (so the absence in the log line is meaningful)')
  console.log('[s5] in-process: four entries (switch-back / revoke / reconnect / gap) each logged one line with callsite + reason + sid + W + epoch + counts; no body sample in any line')
}

async function main(): Promise<void> {
  staticChecks()
  await inProcessChecks()
  console.log('DIAG_OK')
  process.exit(0)
}

void main()
