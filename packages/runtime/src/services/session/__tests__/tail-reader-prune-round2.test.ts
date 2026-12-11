/**
 * prune round 2 回归（.run/prune-review-findings.json RV-* 条目的仓内锁定）：
 * RV-1 / RV-4 / RV-5 / RV-6 / RV-7 / RV-8 / RV-9 / RV-10 / RV-13 / RV-14。
 * RV-2 锁定在 tail-reader-prune-wave2.test.ts（A2-4 两条件回收，RV2-5/RV2-6 口径），RV-3 锁定在
 * extensions/taiji/host-internals/src/__tests__/msg-id-mapper.test.ts（摘要捕获 + 幽灵清除）。
 * mutation 锚 = 各源文件 PRUNE4-RV*- 标记注释；摘除任一保护行须转红（复跑清单见
 * .run/prune-review-probes.json 与 .run/tree-plant/chat-log-filelog/exec/prune-round2-report.md）。
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { HISTORY_BUDGET } from '@taiji/shared'
import { TailReaderRegistry } from '../tail-reader-registry.js'
import { FileLogService } from '../file-log-service.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { verifySessionLeafAfterReply } from '../session-leaf-verify.js'
import { AttachmentStore } from '../attachment-store.js'
import { SEGMENTS_SIDECAR_MAX_ENTRIES } from '../chat-log-budgets.js'
import { readSegmentsSidecarSync } from '../tail-reader-snapshot.js'
import { initializeTailFile, readTailFileIdentityInfo, selectWindowEntries, TAIL_READ_INLINE_MAX_BYTES } from '../tail-reader-file.js'
import { selectIndexWindow } from '../history-reader.js'
import type { TailReaderDeps, TailReaderSnapshot } from '../tail-reader.js'
import { TailReader } from '../tail-reader.js'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-round2-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = 'sess-prune-round2'

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

function makeReader(file: string, overrides: Partial<TailReaderDeps> = {}): { reader: TailReader; sent: ServerFrame[]; pushed: TailReaderSnapshot[] } {
  const sent: ServerFrame[] = []
  const pushed: TailReaderSnapshot[] = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame) },
    pushSnapshot: (_sid, snapshot) => { pushed.push(snapshot) },
    instance: 'prune-round2-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent, pushed }
}

type ServerFrame = { type: string; payload?: unknown }

function makeHandler(ctxOverrides: Record<string, unknown>, chatLog: FileLogService): { handler: SessionMessageHandler; replies: Array<{ type: string; payload: Record<string, unknown> }>; errors: string[] } {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: string[] = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => { replies.push({ type, payload }) },
    send: () => {},
    sendError: (_ws: unknown, code: string, _message?: string) => { errors.push(code) },
    lastError: undefined as unknown,
    nextPushId: () => 'push-1',
    messageBus: { subscribe: () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }), registerSubscriber: () => {}, publish: () => {} },
    deliveryTopic: { sync: () => {} },
    sessionService: { chatLog, hasActiveSession: () => true, sessionExists: () => true, ...ctxOverrides },
  } as unknown as SessionHandlerContext
  return { handler: new SessionMessageHandler(ctx), replies, errors }
}

describe('prune round2 · RV-1 segments sidecar 非常规文件守卫', () => {
  it('segments.json 被目录占位（非常规文件）：降级 null + warn，不触发 open', () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666601'
    const attachments = join(root, 'ext-sessions', sid, 'attachments')
    mkdirSync(join(attachments, 'segments.json'), { recursive: true })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = readSegmentsSidecarSync(sid)
    expect(result.metadata).toBeNull()
    expect(result.mtime).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('not a regular file'))).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-5 O_NONBLOCK 打开 + fstat 复核（stat→open 窗口置换不阻塞）', () => {
  it('会话路径被非常规文件（目录）占位：身份读立即回 error 形态（不阻塞 open）', () => {
    const file = join(root, 'not-regular.jsonl')
    mkdirSync(file, { recursive: true })
    const started = Date.now()
    const result = readTailFileIdentityInfo(file)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(result.status).toBe('error')
    if (result.status === 'error') expect(result.reason).toContain('not a regular file')
  })

  it('全量初始化读同样拒绝非常规文件（TailNotRegularFileError 走初始化失败降级）', () => {
    const file = join(root, 'dir-init.jsonl')
    mkdirSync(file, { recursive: true })
    const started = Date.now()
    expect(() => initializeTailFile(file, [])).toThrowError(/not a regular file/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('常规文件语义不变：守卫后照常读出全文', () => {
    const file = join(root, 'regular.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const state = initializeTailFile(file, [])
    expect(state.cursor).toBe(statSync(file).size)
    expect(state.ordinalByEntryId.get('e1')).toBe(1)
  })
})

describe('prune round2 · RV-4 超阈值行按需解析形状校验', () => {
  it('伪造「message:null + 大填充」超阈值行：显式 history 不抛 TypeError，畸形行跳过 + warn', () => {
    const file = join(root, 'rv4.jsonl')
    const forged = `${JSON.stringify({ type: 'message', id: 'f1', parentId: 'a1', timestamp: 't', message: null, pad: 'A'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) })}\n`
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')) + forged)
    const { reader } = makeReader(file)
    reader.tick()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('oversize line skipped malformed message shape'))).toBe(true)
    // 对照：subscribe / 推送路径（不解析正文）不受影响
    expect(reader.snapshot({ includeOversizeBodies: false, checkIdentity: false }).messages.length).toBe(2)
    warnSpy.mockRestore()
  })

  it('合法超阈值 message 行照常携带正文进窗口', () => {
    const file = join(root, 'rv4b.jsonl')
    const big = `${JSON.stringify({ type: 'message', id: 'big1', parentId: 'a1', timestamp: 't', message: { role: 'user', content: [{ type: 'text', text: 'B'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }], timestamp: 1 } })}\n`
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')) + big)
    const { reader } = makeReader(file)
    reader.tick()
    const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
    expect(snapshot.messages.some((message) => message.id === 'big1')).toBe(true)
  })
})

describe('prune round2 · RV-6 断链签名去重纳入恢复事件', () => {
  it('链恢复后再断（同签名）：重新 warn + pathVersion 递增，不再静默跳过', () => {
    const file = join(root, 'rv6.jsonl')
    const msg = (value: unknown): string => `${JSON.stringify(value)}\n`
    const write = (a1Id: string, tail: string[]): void => {
      // a1Id 只替换 assistant entry 自身 id；u2 的 parent 固定 'a1'——就地改 id 后 u2.parent
      // 悬空（parentId 指向缺失 entry）= 断链形态（与复审探针 rv-b5-3-recurrence 同构）。
      writeFileSync(file, msg(headerLine(SID)) + msg(messageEntry('u1', null, 'user', 'q1')) + msg(messageEntry(a1Id, 'u1', 'assistant', 'ans1')) + msg(messageEntry('u2', 'a1', 'user', 'q2')) + msg(messageEntry('a2', 'u2', 'assistant', 'ans2')))
      for (const entry of tail) appendFileSync(file, entry)
    }
    write('a1', [])
    const { reader } = makeReader(file)
    reader.tick()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const chainBreakWarns = (): number => warnSpy.mock.calls.filter((call) => String(call[0]).includes('active-path chain break')).length
    const tail: string[] = []
    let step = 0
    const advance = (a1Id: string): { n: number; newWarns: number } => {
      step += 1
      tail.push(msg(messageEntry(`e${step}`, step === 1 ? 'a2' : `e${step - 1}`, 'user', `q${step + 2}`)))
      write(a1Id, tail)
      const before = chainBreakWarns()
      reader.tick()
      const snapshot = reader.snapshot()
      return { n: snapshot.pathVersion.n, newWarns: chainBreakWarns() - before }
    }
    const first = advance('b1')
    expect(first.newWarns).toBe(1)
    expect(first.n).toBe(1)
    const recovered = advance('a1')
    expect(recovered.newWarns).toBe(0)
    expect(recovered.n).toBe(1)
    const second = advance('b1')
    // 修复前：同签名被当成已处置跳过（零 warn、n 不变）；修复后恢复事件清签名簿 → 再断重新处置
    expect(second.newWarns).toBe(1)
    expect(second.n).toBeGreaterThan(recovered.n)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-7 session.subscribe 存在性门', () => {
  it('未知 id subscribe：错误回执 + 不建尾读器；已销毁会话不被订阅复活', () => {
    const file = join(root, 'rv7.jsonl')
    writeFileSync(file, line(headerLine(SID)))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    let livePresent = true
    const { handler, replies, errors } = makeHandler({ sessionExists: (id: string) => id === SID && livePresent }, chatLog)
    for (let index = 0; index < 5; index += 1) {
      handler.handleSessionMessage({ type: 'session.subscribe', payload: { sessionId: `unknown-${index}` }, id: `s-${index}` } as ClientMessage, {} as never)
    }
    expect(errors.length).toBe(5)
    expect(replies.filter((reply) => reply.type === 'session.subscribe').length).toBe(0)
    // 未知 id 不留尾读器（读者集合只有显式 ensure 过的 SID）
    expect(tailReaders.has(`unknown-0`)).toBe(false)
    // 已销毁会话：history 已有门（A1-3），subscribe 同门不复活
    tailReaders.dispose(SID)
    livePresent = false
    handler.handleSessionMessage({ type: 'session.subscribe', payload: { sessionId: SID }, id: 's-dead' } as ClientMessage, {} as never)
    expect(errors.length).toBe(6)
    expect(tailReaders.has(SID)).toBe(false)
  })
})

describe('prune round2 · RV-8 叶子核对导航重建读失败不广播', () => {
  it('重建快照携带 readFailed：持有上一良好快照（不 publish）+ warn', async () => {
    const file = join(root, 'rv8.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    tailReaders.ensure(SID).tick()
    const cut = chatLog.snapshot(SID, { checkIdentity: true })
    const published: unknown[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await verifySessionLeafAfterReply(SID, cut, {
      chatLog,
      // pi 叶子不在文件链上（真导航）+ 应答到达前文件变为不可读
      getPiEntries: async () => { chmodSync(file, 0o000); return { entries: [], leafId: 'other-branch-leaf' } },
      publish: (_sid, frame) => { published.push(frame) },
    })
    chmodSync(file, 0o644)
    expect(published.length).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('leaf-verify rebuild hit a read failure'))).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-9 logDump 读失败回错误形态', () => {
  it('文件不可读时 logDump 回 session_log_unreadable（不回成功 confirms:[]）', () => {
    const file = join(root, 'rv9.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    tailReaders.ensure(SID).tick()
    const { handler, replies, errors } = makeHandler({}, chatLog)
    chmodSync(file, 0o000)
    try {
      handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: SID }, id: 'd1' } as ClientMessage, {} as never)
    } finally {
      chmodSync(file, 0o644)
    }
    expect(errors).toEqual(['session_log_unreadable'])
    expect(replies.filter((reply) => reply.type === 'session.logDump').length).toBe(0)
    // 可读时照常成功形态
    handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: SID }, id: 'd2' } as ClientMessage, {} as never)
    expect(errors.length).toBe(1)
    expect(replies.at(-1)?.type).toBe('session.logDump')
  })

  it('读失败时序号表不标 complete（下一调用重试，不固化空表）', () => {
    const file = join(root, 'rv9b.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')))
    // 全新 reader：序号表未初始化，entryOrdinals 走文件补扫——读失败不得把空表标 complete
    const { reader } = makeReader(file)
    chmodSync(file, 0o000)
    try {
      const ordinals = reader.entryOrdinals()
      expect(ordinals.size).toBe(0)
      // 失败后表保持不完整（内部标记），恢复可读后重试补全
      expect(reader.entryOrdinals().size).toBe(0)
    } finally {
      chmodSync(file, 0o644)
    }
    expect(reader.entryOrdinals().get('u1')).toBe(1)
  })
})

describe('prune round2 · RV-10 sidecar 累计触顶 drop-oldest', () => {
  it('超过登记上限（512 条）后新条目淘汰最旧写入：写入恒成功，条数守恒，淘汰 warn 落日志且回执带 evicted', async () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666610'
    const store = new AttachmentStore({ trashFile: async () => {} })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const entry = (index: number) => ({ clientUuid: `u-${String(index).padStart(12, '0')}`, timestamp: index, segments: [{ type: 'text' as const, text: `t${index}` }] })
    for (let index = 0; index < SEGMENTS_SIDECAR_MAX_ENTRIES; index += 1) {
      await store.writeSegmentsMetadata(sid, entry(index))
    }
    // 超过登记上限的第 513 条照常写入（[prune RV-10] drop-oldest：不拒绝，淘汰最旧 1 条）
    const { evicted } = await store.writeSegmentsMetadata(sid, entry(SEGMENTS_SIDECAR_MAX_ENTRIES))
    expect(evicted).toBe(1)
    // 淘汰 warn 落日志（含原因与条数）
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('sidecar-cap-drop-oldest'))).toBe(true)
    warnSpy.mockRestore()
    const sidecar = JSON.parse(readFileSync(join(root, 'ext-sessions', sid, 'attachments', 'segments.json'), 'utf-8')) as { entries: Array<{ clientUuid?: string }> }
    expect(sidecar.entries.length).toBe(SEGMENTS_SIDECAR_MAX_ENTRIES)
    expect(sidecar.entries.at(0)?.clientUuid).toBe('u-000000000001')
    expect(sidecar.entries.at(-1)?.clientUuid).toBe(`u-${String(SEGMENTS_SIDECAR_MAX_ENTRIES).padStart(12, '0')}`)
  })

  it('handler 回执透传淘汰凭据（触顶写入回 evicted/reason，无淘汰空 payload）', async () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666611'
    const tailReaders = new TailReaderRegistry({ resolveFile: () => undefined, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    const store = new AttachmentStore({ trashFile: async () => {} })
    const entry = (index: number) => ({ clientUuid: `u-${String(index).padStart(12, '0')}`, timestamp: index, segments: [{ type: 'text' as const, text: 'x' }] })
    for (let index = 0; index < SEGMENTS_SIDECAR_MAX_ENTRIES; index += 1) await store.writeSegmentsMetadata(sid, entry(index))
    const { handler, replies } = makeHandler({ writeSegmentsMetadata: (s: string, e: unknown) => store.writeSegmentsMetadata(s, e as never) }, chatLog)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // entry.clientUuid 须过 P-06-03 形态校验（u-<uuid> 小写 hex 五段）：原 12 位数字形态
    // 落 invalid_payload（sendError，零回执）。
    const validEntry = (index: number): { clientUuid: string; timestamp: number; segments: Array<{ type: 'text'; text: string }> } => ({
      clientUuid: `u-${index.toString(16).padStart(8, '0')}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      timestamp: index,
      segments: [{ type: 'text', text: 'x' }],
    })
    handler.handleSessionMessage({ type: 'session.writeSegments', payload: { sessionId: sid, entry: validEntry(SEGMENTS_SIDECAR_MAX_ENTRIES) }, id: 'w1' } as ClientMessage, {} as never)
    await vi.waitFor(() => {
      const reply = replies.at(-1)
      expect(reply?.type).toBe('session.writeSegments:result')
      // [prune RV-10] 触顶写入（第 513 条）淘汰最旧 1 条：回执带 evicted/reason（RV2-12 消费端凭据）
      expect(reply?.payload).toEqual({ evicted: 1, reason: 'sidecar-cap-drop-oldest' })
    })
  })
})

describe('prune round2 · RV-13 cursor 翻页窗口钳制', () => {
  const TURNS = 100
  const TURN_BYTES = 50_000
  const turns = Array.from({ length: TURNS }, (_, index) => ({ entryId: `t${index}`, byteOffset: index * (TURN_BYTES + 1), byteLength: TURN_BYTES + 1, budgetBytes: TURN_BYTES }))
  const snapshot = { fileSize: TURNS * (TURN_BYTES + 1), mtimeMs: 1, scannedOffset: TURNS * (TURN_BYTES + 1), turns }

  it('翻页形状（selectIndexWindow）与快照形状（selectWindowEntries）同口径：非法 / 超默认预算回落默认预算', () => {
    const defaults = selectIndexWindow(snapshot as never, undefined)
    const huge = selectIndexWindow(snapshot as never, undefined, { limitTurns: 1e9, maxBytes: 1e15 })
    const nan = selectIndexWindow(snapshot as never, undefined, { limitTurns: Number.NaN, maxBytes: Number.NaN })
    expect(huge.loadedTurns).toBe(defaults.loadedTurns)
    expect(nan.loadedTurns).toBe(defaults.loadedTurns)
    expect(nan.truncated).toBe(defaults.truncated)
    const entries = turns.map((turn, index) => ({ ordinal: index, entryId: turn.entryId, type: 'message', role: 'user', bytes: turn.budgetBytes, oversize: false, entry: { type: 'message', id: turn.entryId, message: { role: 'user', content: 'x' } } }))
    expect(selectWindowEntries(entries, { limitTurns: 1e9, maxBytes: 1e15 }).length).toBe(selectWindowEntries(entries).length)
    expect(selectWindowEntries(entries, { limitTurns: Number.NaN }).length).toBe(selectWindowEntries(entries).length)
    expect(defaults.loadedTurns).toBeLessThanOrEqual(HISTORY_BUDGET.RECENT_TURNS)
  })
})

describe('prune round2 · RV-14 故障回执三段形态（可操作动作）', () => {
  it('session_log_unreadable 与 session_not_found 文案带 Next steps 恢复动作', () => {
    const file = join(root, 'rv14.jsonl')
    writeFileSync(file, line(headerLine(SID)))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    const messages: string[] = []
    const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
    const ctx = {
      reply: (_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => { replies.push({ type, payload }) },
      send: () => {},
      sendError: (_ws: unknown, _code: string, message: string) => { messages.push(message) },
      nextPushId: () => 'push-1',
      messageBus: { subscribe: () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }), registerSubscriber: () => {}, publish: () => {} },
      deliveryTopic: { sync: () => {} },
      sessionService: { chatLog, hasActiveSession: () => false, sessionExists: (id: string) => id === SID },
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    chmodSync(file, 0o000)
    try {
      handler.handleSessionMessage({ type: 'session.history', payload: { sessionId: SID }, id: 'h1' } as ClientMessage, {} as never)
    } finally {
      chmodSync(file, 0o644)
    }
    handler.handleSessionMessage({ type: 'session.history', payload: { sessionId: 'unknown-sid' }, id: 'h2' } as ClientMessage, {} as never)
    expect(messages.length).toBe(2)
    for (const message of messages) {
      expect(message).toContain('Next steps')
      expect(message.toLowerCase()).toMatch(/check|refresh/)
    }
  })
})
