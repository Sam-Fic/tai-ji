/**
 * C1 分界行实时化（feat-compaction-closure）：smart-context 后台压缩落盘信号的分诊与合成帧。
 *
 * 链路：扩展 persistBackgroundCompaction 成功 → sendMessage（customType smart-context +
 * details.source compaction-entry-appended，display:false）→ pi emit message_start →
 * event-adapter 翻译 message.customStart → interpreter 分诊（本文件覆盖段）→ getPiEntries
 * 取 compaction entry → 合成 message.compactionSummary 帧（字段口径与 compaction_end 通路
 * CompactionNotifier.onCompactionEnd 成功分支一致）。
 *
 * 覆盖：命中合成 / id 未命中尾部兜底 / 非目标 customType 与 source 不触发 / entry 缺失与
 * 拉取失败降级（不发帧、不抛、warn 留痕）/ pickCompactionEntryForSignal 纯函数选择序。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/event-interpreter-compaction-signal.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import type { PiTranslatedEvent } from '../services/session/types.js'
import { EventInterpreter } from '../services/session/event-interpreter.js'
import { flushCompactionPersistSignal } from '../services/session/event-interpreter-compaction-record.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SessionLogRegistry } from '../services/session-log/session-log.js'
import { foldLogRecords } from '../services/session-log/fold.js'
import { replayEntries } from '../../../core/src/domain/chat/apply-entry.js'
import { COMPACTION_ENTRY_APPENDED_SOURCE, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { pickCompactionEntryForSignal } from '../services/session/event-interpreter-compaction.js'

const SID = 'sid-c1'

function makeInterpreter(overrides: {
  send?: (m: ServerMessage) => void
  getPiEntries?: () => Promise<readonly unknown[] | undefined>
} = {}) {
  const sent: ServerMessage[] = []
  const send = overrides.send ?? ((m: ServerMessage) => { sent.push(m) })
  const getPiEntries = overrides.getPiEntries
  const interp = new EventInterpreter(SID, { send, getPiEntries })
  return { interp, sent, getPiEntries }
}

/** 构造 customStart message 事件（落盘信号载体，形态与 event-adapter 翻译产物一致）。 */
function customStart(customType: string, details: Record<string, unknown> | undefined): PiTranslatedEvent {
  return {
    kind: 'message',
    message: {
      type: 'message.customStart',
      payload: { sessionId: SID, customType, details },
    } as ServerMessage,
  }
}

function signalDetails(compactionId?: string): Record<string, unknown> {
  return { source: COMPACTION_ENTRY_APPENDED_SOURCE, ...(compactionId !== undefined ? { compactionId } : {}) }
}

function compactionEntry(id: string, summary: string, tokensBefore: number) {
  return { type: 'compaction', id, parentId: null, timestamp: new Date(0).toISOString(), summary, tokensBefore, firstKeptEntryId: 'e1' }
}

function messageEntry(id: string) {
  return { type: 'message', id, parentId: null, timestamp: new Date(0).toISOString(), message: { role: 'user', content: 'hi', timestamp: 0 } }
}

/** flush 信号链的异步收尾（emit 是 fire-and-forget，内部仅一次 await）。 */
async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('A2 epoch identity', () => {
  it('已注入 currentEpoch 时 undefined → number 也丢弃迟到回调', async () => {
    let epoch: number | undefined
    let release!: (entries: unknown[]) => void
    const gate = new Promise<unknown[]>((resolve) => { release = resolve })
    const send = vi.fn()
    const appendChatLogEntry = vi.fn()
    const pending = flushCompactionPersistSignal({
      type: 'message.customStart',
      payload: { sessionId: SID, customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, details: signalDetails('c-old') },
    } as ServerMessage, {
      sessionId: SID, send, appendChatLogEntry, getPiEntries: () => gate, currentEpoch: () => epoch,
    })
    epoch = 1
    release([compactionEntry('c-old', 'OLD', 1)])
    await pending
    expect(send).not.toHaveBeenCalled()
    expect(appendChatLogEntry).not.toHaveBeenCalled()
  })

  it('start + end 同批配对后跨 epoch：compaction 与 message_end 均不恢复', async () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sent: ServerMessage[] = []
    let release!: (entries: unknown[]) => void
    const gate = new Promise<unknown[]>((resolve) => { release = resolve })
    const interp = new EventInterpreter(SID, {
      send: (m) => { sent.push(m); bus.publish(SID, m) },
      getPiEntries: () => gate,
      chatLogEpoch: () => registry.get(SID)?.epoch,
      appendChatLogEntry: (entry) => bus.appendChatLogRecord!(SID, { kind: 'entry', key: '', payload: entry }),
    })
    registry.seed(SID, [], { anchorEntryId: null, baseSeq: bus.reserveSeq(SID, 1), truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    interp.interpret([
      customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c-old')),
      {
        kind: 'message',
        message: {
          type: 'message.message_end',
          payload: {
            sessionId: SID,
            entry: { type: 'message', parentId: null, timestamp: 't', message: { role: 'custom', customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, content: '', display: false, timestamp: 0 } },
          },
        },
      } as unknown as PiTranslatedEvent,
    ])
    const log = registry.get(SID)!
    const epochSeq = bus.reserveSeq(SID, 1)
    log.flipEpoch('revoke', epochSeq)
    log.reseed([messageEntry('new')], { anchorEntryId: 'new', baseSeq: epochSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    release([compactionEntry('c-old', 'OLD', 1)])
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(sent).toEqual([])
    expect(log.recordsSnapshot.some((r) => (r.payload as { summary?: string })?.summary === 'OLD')).toBe(false)
  })

  it('跨 epoch 的迟到 compaction 拉取不写日志、不广播', async () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sent: ServerMessage[] = []
    let release!: (entries: unknown[]) => void
    const gate = new Promise<unknown[]>((resolve) => { release = resolve })
    const interp = new EventInterpreter(SID, {
      send: (m) => { sent.push(m); bus.publish(SID, m) },
      getPiEntries: () => gate,
      chatLogEpoch: () => registry.get(SID)?.epoch,
      appendChatLogEntry: (entry) => bus.appendChatLogRecord!(SID, { kind: 'entry', key: '', payload: entry }),
    })
    registry.seed(SID, [], { anchorEntryId: null, baseSeq: bus.reserveSeq(SID, 1), truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c-old'))])
    const log = registry.get(SID)!
    const epochSeq = bus.reserveSeq(SID, 1)
    log.flipEpoch('revoke', epochSeq)
    log.reseed([messageEntry('new')], { anchorEntryId: 'new', baseSeq: epochSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    release([compactionEntry('c-old', 'OLD BRANCH SUMMARY', 1)])
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    expect(log.epoch).toBe(2)
    expect(log.recordsSnapshot.some((r) => (r.payload as { summary?: string })?.summary === 'OLD BRANCH SUMMARY')).toBe(false)
    expect(sent).toEqual([])
  })
})

describe('C1 落盘信号分诊 → 合成 message.compactionSummary 帧', () => {
  it('命中（customType + source + compactionId）→ 按该 entry 合成帧，customStart 帧照发前端', async () => {
    const entries = [messageEntry('m1'), compactionEntry('c-old', '旧摘要', 1000), compactionEntry('c-new', '本次摘要', 9000)]
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => entries })

    const events = [customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c-new'))]
    interp.interpret(events)
    await flushAsync()

    // customStart 帧照常转发（core 侧 display:false 透明跳过，对话流不渲染）
    expect(sent.filter((m) => m.type === 'message.customStart')).toHaveLength(1)
    const frames = sent.filter((m) => m.type === 'message.compactionSummary')
    expect(frames).toHaveLength(1)
    // 字段口径与 compaction_end 通路一致（sessionId 精确 + summary/tokensBefore 同源透传）
    expect(frames[0]!.payload).toMatchObject({ sessionId: SID, summary: '本次摘要', tokensBefore: 9000 })
    expect(typeof (frames[0]!.payload as { timestamp?: number }).timestamp).toBe('number')
  })

  it('compactionId 在 entries 中定位失败 → 尾部最近一条 compaction entry（抢先落盘漂移窗口的正确呈现）', async () => {
    const entries = [compactionEntry('c-old', '旧摘要', 1000), compactionEntry('c-tail', '尾部摘要', 8000), messageEntry('m2')]
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => entries })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c-stale'))])
    await flushAsync()

    const frames = sent.filter((m) => m.type === 'message.compactionSummary')
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload).toMatchObject({ sessionId: SID, summary: '尾部摘要', tokensBefore: 8000 })
  })

  it('信号未携带 compactionId（undefined）→ 尾部兜底', async () => {
    const entries = [messageEntry('m1'), compactionEntry('c-only', '唯一摘要', 500)]
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => entries })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails(undefined))])
    await flushAsync()

    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(1)
    expect(sent.find((m) => m.type === 'message.compactionSummary')!.payload).toMatchObject({ summary: '唯一摘要', tokensBefore: 500 })
  })

  it('非目标 customType → 不触发拉取、不发帧', async () => {
    const getPiEntries = vi.fn(async () => [compactionEntry('c1', 's', 1)])
    const { interp, sent } = makeInterpreter({ getPiEntries })

    interp.interpret([customStart('subagent-bg-notify', { id: 'bg-1' })])
    await flushAsync()

    expect(getPiEntries).not.toHaveBeenCalled()
    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
  })

  it('customType 命中但 details.source 不符（如普通可见通知）→ 不发帧', async () => {
    const getPiEntries = vi.fn(async () => [compactionEntry('c1', 's', 1)])
    const { interp, sent } = makeInterpreter({ getPiEntries })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, { source: 'compact-complete' })])
    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, undefined)])
    await flushAsync()

    expect(getPiEntries).not.toHaveBeenCalled()
    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
  })
})

describe('C1 落盘信号降级契约（entry 缺失 / 拉取失败：不发帧、不抛、warn 留痕）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('getPiEntries 返回 undefined（client 未就绪）→ 无帧 + warn', async () => {
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => undefined })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1'))])
    await flushAsync()

    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('entries 无任何 compaction entry → 无帧 + warn', async () => {
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => [messageEntry('m1')] })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1'))])
    await flushAsync()

    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('getPiEntries 未注入（存量构造形态）→ 无帧、不抛', async () => {
    const { interp, sent } = makeInterpreter()

    expect(() => interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1'))])).not.toThrow()
    await flushAsync()
    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
  })

  it('getPiEntries reject → 异步内吞不逃逸（unhandled rejection 防线）+ warn', async () => {
    const { interp, sent } = makeInterpreter({ getPiEntries: async () => { throw new Error('rpc boom') } })

    expect(() => interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1'))])).not.toThrow()
    await flushAsync()

    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('compaction persist signal: entry pull failed'))
  })
})

describe('pickCompactionEntryForSignal 纯函数（选择序：id 精确 → 尾部最近 → undefined）', () => {
  it('id 命中优先于尾部', () => {
    const entries = [compactionEntry('c-a', 'A', 1), compactionEntry('c-b', 'B', 2)]
    expect(pickCompactionEntryForSignal(entries, 'c-a')).toEqual({ summary: 'A', tokensBefore: 1 })
  })

  it('id 未命中 / 无 id → 尾部最近一条', () => {
    const entries = [compactionEntry('c-a', 'A', 1), compactionEntry('c-b', 'B', 2), messageEntry('m1')]
    expect(pickCompactionEntryForSignal(entries, 'c-x')).toEqual({ summary: 'B', tokensBefore: 2 })
    expect(pickCompactionEntryForSignal(entries, undefined)).toEqual({ summary: 'B', tokensBefore: 2 })
  })

  it('无 entries / 无 compaction entry / 形状缺失字段 → 逐级降级', () => {
    expect(pickCompactionEntryForSignal(undefined, 'c1')).toBeUndefined()
    expect(pickCompactionEntryForSignal([], 'c1')).toBeUndefined()
    expect(pickCompactionEntryForSignal([messageEntry('m1')], 'c1')).toBeUndefined()
    // summary/tokensBefore 非预期形状 → 字段置 undefined（消费方 readCompactionSummary 缺省透传）
    expect(pickCompactionEntryForSignal([{ type: 'compaction', id: 'c1' }], 'c1')).toEqual({ summary: undefined, tokensBefore: undefined })
  })
})

/**
 * [chat-log R1] 落盘信号的日志记录段：compaction entry 记录必须入日志，且早于同条 notice 的
 * message_end 记录（文件侧 pi appendCompaction → sendMessage 的落盘序镜像）。
 *
 * 背景：smart-context 后台落盘直调 sessionManager.appendCompaction，不发 compaction_end
 * （UD6），runtime 侧原只合成 live 分界行帧、零 entry{type:compaction} 记录——切快照后
 * 压缩提示行从投影消失（live ≡ reload 破绽）。
 */
describe('C1 落盘信号 → entry{type:compaction} 记录（R1 补缺）', () => {
  function chain(getPiEntries: () => Promise<readonly unknown[] | undefined>) {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sent: ServerMessage[] = []
    const appended: unknown[] = []
    const interp = new EventInterpreter(SID, {
      send: (m: ServerMessage) => { sent.push(m); bus.publish(SID, m) },
      getPiEntries,
      appendChatLogEntry: (entry: unknown) => { appended.push(entry); bus.appendChatLogRecord(SID, { kind: 'entry', key: '', payload: entry }) },
    })
    return { registry, bus, interp, sent, appended }
  }

  it('customStart 信号 → 先 compaction entry 记录、后 notice 的 message_end 记录', async () => {
    const entries = [messageEntry('m1'), compactionEntry('c1', '本次摘要', 9000)]
    const { registry, bus, interp, sent, appended } = chain(async () => entries)
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [messageEntry('m0')], { anchorEntryId: 'm0', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    // 生产形态：pi 对同一 custom message 双发 start + end，两事件同批到达
    interp.interpret([
      customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1')),
      {
        kind: 'message',
        message: {
          type: 'message.message_end',
          payload: {
            sessionId: SID,
            entry: { type: 'message', parentId: null, timestamp: new Date(0).toISOString(), message: { role: 'custom', customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, content: '', display: false, timestamp: 0 } },
          },
        },
      } as unknown as PiTranslatedEvent,
    ])
    await flushAsync()

    const records = registry.get(SID)!.recordsSnapshot
    const compactionRecord = records.find((r) => {
      const e = r.payload as { type?: string } | undefined
      return r.kind === 'entry' && e?.type === 'compaction'
    })
    expect(compactionRecord).toBeDefined()
    // 记录载荷是 pi 权威 entry 原样（含 firstKeptEntryId，重放折叠要用）
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({ type: 'compaction', id: 'c1', summary: '本次摘要', tokensBefore: 9000, firstKeptEntryId: 'e1' })
    const noticeRecord = records.find((r) => {
      const e = (r.payload as { entry?: { message?: { customType?: string } } } | undefined)?.entry
      return r.kind === 'message_end' && e?.message?.customType === SMART_CONTEXT_NOTICE_CUSTOM_TYPE
    })
    expect(noticeRecord).toBeDefined()
    expect(compactionRecord!.seq).toBeLessThan(noticeRecord!.seq)
    // live 分界行帧照旧（行为不回退）
    expect(sent.filter((m) => m.type === 'message.compactionSummary')).toHaveLength(1)
  })

  it('拉取失败 → 不落记录但 notice 帧与降级 warn 照旧（不新增故障面）', async () => {
    const { registry, bus, interp, sent, appended } = chain(async () => { throw new Error('rpc boom') })
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [messageEntry('m0')], { anchorEntryId: 'm0', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    interp.interpret([customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1'))])
    await flushAsync()

    expect(appended).toHaveLength(0)
    // customStart 帧仍转发（信号本身不是给用户看的，但帧通道不变）
    expect(sent.filter((m) => m.type === 'message.customStart')).toHaveLength(1)
    // 种子段自带的 entry 记录仍在（与压缩无关），压缩 entry 记录为零
    expect(registry.get(SID)!.recordsSnapshot.filter((r) => {
      const e = r.payload as { type?: string } | undefined
      return r.kind === 'entry' && e?.type === 'compaction'
    })).toHaveLength(0)
  })

  it('日志侧折叠与文件侧重放出同一条压缩提示行（live ≡ reload）', async () => {
    const entries = [messageEntry('m1'), compactionEntry('c1', '本次摘要', 9000)]
    const { registry, bus, interp } = chain(async () => entries)
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [messageEntry('m0')], { anchorEntryId: 'm0', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    interp.interpret([
      customStart(SMART_CONTEXT_NOTICE_CUSTOM_TYPE, signalDetails('c1')),
      {
        kind: 'message',
        message: {
          type: 'message.message_end',
          payload: {
            sessionId: SID,
            entry: { type: 'message', parentId: null, timestamp: new Date(0).toISOString(), message: { role: 'custom', customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, content: '', display: false, timestamp: 0 } },
          },
        },
      } as unknown as PiTranslatedEvent,
    ])
    await flushAsync()

    const records = registry.get(SID)!.recordsSnapshot
    const watermark = records.reduce((max, r) => Math.max(max, r.seq), 0)
    const logMessages = foldLogRecords(records, watermark)
    const fileMessages = replayEntries([
      messageEntry('m0'),
      compactionEntry('c1', '本次摘要', 9000),
      { type: 'custom_message', id: 'n1', parentId: null, timestamp: new Date(0).toISOString(), customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, content: '', display: false, details: { source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 'c1' } },
    ] as never)
    const shape = (m: { role: string; compactionSummary?: unknown; customType?: string }) => ({
      role: m.role,
      compaction: m.compactionSummary !== undefined,
      customType: m.customType,
    })
    expect(logMessages.map(shape)).toEqual(fileMessages.messages.map(shape))
    expect(logMessages.filter((m) => m.compactionSummary !== undefined)).toHaveLength(1)
  })
})
