/**
 * chat-log T-a1：applySnapshot 快照五规则单测（docs/chat-log/design.md 契约要点 3 / 任务书规则①～⑤）。
 *
 * 规则：
 * ① reply.epoch 缺省或为 0 → 整体替换（文件直读快照，不推进 W、不建立水位语义）
 * ② reply.epoch !== local.epoch → 整体替换并置 epoch
 * ③ reply.watermark < local.watermark → 拒绝（warn 一条，投影与状态不变）
 * ④ reply.anchorEntryId 在本地分区命中 → 锚前缀保留、锚后整体替换；未命中 → 整体替换
 * ⑤ 替换后把本地 seq > W 的记录按 seq 升序重放
 *
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/chat-log-snapshot.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import type { ChatStoreInstance } from '../store'
import type { Message, Segment } from '@taiji/shared'
import { textToSegments } from '@taiji/shared'
import { toRenderItems } from '../message-turns'
import { deriveTurnAggregates } from '../turn-aggregates'
import { msg } from './helpers/fixtures'
import fixture from './fixtures/chat-log/midturn-7plus7.json'

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

function userMsg(id: string, content = 'hi', overrides: Partial<Message> = {}): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1, ...overrides }
}

function assistantMsg(id: string, content = '回复', overrides: Partial<Message> = {}): Message {
  return { id, role: 'assistant', content, status: 'complete', timestamp: 1, ...overrides }
}

function fileUser(fileId: string, content = 'hi'): Message {
  return { ...userMsg(fileId, content), piEntryId: fileId }
}

function fileAssistant(fileId: string, content = '回复', outputTokens = 0): Message {
  return {
    ...assistantMsg(fileId, content),
    piEntryId: fileId,
    ...(outputTokens > 0 ? { usage: { inputTokens: 10, outputTokens } } : {}),
  }
}

/** 乐观 user 气泡（appendUser 形态：客户端 u-<uuid> id，无 piEntryId）。 */
function liveUser(id: string, content = 'hi'): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1 }
}

function ids(store: ChatStoreInstance, sid: string): string[] {
  return store.getMessages(sid).map((m) => m.id)
}

function foldOf(store: ChatStoreInstance, sid: string) {
  const st = store.testInternals._foldStatesForTest.get(sid)
  expect(st, `fold state for ${sid} should exist after first snapshot/record`).toBeDefined()
  return st!
}

// ── 规则① ──────────────────────────────────────────────────────────

describe('applySnapshot 规则①：epoch 缺省或 0 = 文件直读快照', () => {
  // [chat-log T-b2] 原「整体替换保留 liveOnly system」过渡期规则已删除：taiji 自产提示行改为
  // runtime notice 记录，快照整体替换后由记录重放收敛（preserveLiveOnlyNotices 退役）。
  it('整体替换分区（liveOnly 保留规则已退役，提示行由 notice 记录重放收敛）、不推进 W', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 预置 live 实体：streaming assistant + 乐观 user
    store.applyRecord('s1', msg('s1', 'message.message_start', { messageId: 'a-live-1' }))
    store.appendUser('s1', textToSegments('正在输入') satisfies Segment[])
    const baseline = [fileUser('f-u1', '历史一'), fileAssistant('f-a2', '历史二', 5)]

    store.applySnapshot('s1', { messages: baseline })

    // 整体替换：live streaming 气泡与乐观气泡被快照取代，无任何 liveOnly 保留
    const out = store.getMessages('s1')
    expect(out.map((m) => m.id)).toEqual(['f-u1', 'f-a2'])
    expect(out.some((m) => m.id === 'a-live-1')).toBe(false)
    // 不推进 W、不建立水位语义：appliedSeq/watermark 保持 0
    const st = foldOf(store, 's1')
    expect(st.watermark).toBe(0)
    expect(st.epoch).toBe(0)
    expect(st.appliedSeq).toBe(0)
  })

  it('epoch 0 与 epoch 缺省同语义；W 未建立时 seq 记录按序正常应用（不被 W 门控误杀）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('f-u1')], epoch: 0 })
    expect(foldOf(store, 's1').watermark).toBe(0)
    // seq=1 记录在 appliedSeq=0 下恰为「下一序」，正常应用
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'f-u9',
        entry: { type: 'message', id: 'f-u9', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'next', timestamp: 2 } },
      }),
      seq: 1,
    })
    expect(store.getMessages('s1').some((m) => m.id === 'f-u9')).toBe(true)
    expect(foldOf(store, 's1').appliedSeq).toBe(1)
  })
})

// ── 规则② ──────────────────────────────────────────────────────────

describe('applySnapshot 规则②：epoch 变化 → 整体替换并置 epoch', () => {
  it('epoch 翻转后分区整体替换、appliedSeq 随新快照水位重置', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('f-u1')], epoch: 1, watermark: 10 })
    expect(foldOf(store, 's1')).toMatchObject({ epoch: 1, watermark: 10, appliedSeq: 10 })

    store.applySnapshot('s1', { messages: [fileUser('f-u2', '新纪元')], epoch: 2, watermark: 5 })
    expect(ids(store, 's1')).toEqual(['f-u2'])
    const st = foldOf(store, 's1')
    expect(st.epoch).toBe(2)
    expect(st.watermark).toBe(5)
    expect(st.appliedSeq).toBe(5)
  })

  it('epoch 翻转丢弃旧 epoch 本地记录缓冲与保留记录（旧 epoch 帧不跨纪元重放）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [], epoch: 1, watermark: 10 })
    // 本地保留一条 seq 11 记录
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r1',
        entry: { type: 'message', id: 'u-r1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'r1', timestamp: 2 } },
      }),
      seq: 11,
    })
    expect(foldOf(store, 's1').records.has(11)).toBe(true)
    store.applySnapshot('s1', { messages: [fileUser('f-u9')], epoch: 2, watermark: 3 })
    const st = foldOf(store, 's1')
    expect(st.records.size).toBe(0)
  })
})

// ── 规则③ ──────────────────────────────────────────────────────────

describe('applySnapshot 规则③：watermark 回退 → 拒绝', () => {
  it('旧快照不覆盖新日志：投影、epoch/watermark/appliedSeq 不变，warn 一条', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('f-u1'), fileAssistant('f-a2')], epoch: 1, watermark: 10 })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    store.applySnapshot('s1', { messages: [fileUser('f-stale', '过期快照')], epoch: 1, watermark: 9 })

    expect(ids(store, 's1')).toEqual(['f-u1', 'f-a2'])
    const st = foldOf(store, 's1')
    expect(st.watermark).toBe(10)
    expect(st.epoch).toBe(1)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    // 不记正文：warn 参数不得包含分区消息正文
    const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(warnText).not.toContain('过期快照')
    warnSpy.mockRestore()
  })

  it('拒绝后本地 seq > W 记录不丢（C4：保留记录仍可继续应用）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r1',
        entry: { type: 'message', id: 'u-r1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'r1', timestamp: 2 } },
      }),
      seq: 11,
    })
    expect(ids(store, 's1')).toEqual(['u-r1'])
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.applySnapshot('s1', { messages: [fileUser('f-stale')], epoch: 1, watermark: 9 })
    // 拒绝：记录 11 仍在分区（未被旧快照抹掉）
    expect(ids(store, 's1')).toEqual(['u-r1'])
    // 后续正常推进的记录仍按序应用（12 = appliedSeq+1）
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r2',
        entry: { type: 'message', id: 'u-r2', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'r2', timestamp: 3 } },
      }),
      seq: 12,
    })
    expect(ids(store, 's1')).toEqual(['u-r1', 'u-r2'])
    vi.mocked(console.warn).mockRestore()
  })
})

// ── 规则④ ──────────────────────────────────────────────────────────

describe('applySnapshot 规则④：锚点拼接', () => {
  it('anchor 命中 → 锚前缀保留（同引用）、锚后整体替换', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    const p1 = fileUser('p1', '更早一')
    const p2 = fileUser('p2', '更早二')
    const anchor = { ...fileAssistant('m3', '锚旧', 3), piEntryId: 'm3' }
    const m4 = fileAssistant('m4', '锚后旧', 4)
    // 首张快照建立 epoch 1 基线（纪元匹配才走规则④锚点拼接；跨纪元快照按规则②整体替换）
    store.applySnapshot('s1', { messages: [p1, p2, anchor, m4], epoch: 1, watermark: 10 })
    const seeded = store.getMessages('s1')

    store.applySnapshot('s1', {
      messages: [fileAssistant('m3', '锚新版', 33), fileAssistant('m5', '新消息', 5)],
      epoch: 1,
      watermark: 40,
      anchorEntryId: 'm3',
    })

    const out = store.getMessages('s1')
    expect(out.map((m) => m.id)).toEqual(['p1', 'p2', 'm3', 'm5'])
    // 锚前缀同引用保留（已加载页不动——保留的是分区内现有对象，非入参原始对象）
    expect(out[0]).toBe(seeded[0])
    expect(out[1]).toBe(seeded[1])
    // 锚及之后被快照版本整体替换
    expect(out[2]!.content).toBe('锚新版')
    expect(out[2]!.usage?.outputTokens).toBe(33)
  })

  it('anchor 未命中 → 整体替换', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('p1'), fileAssistant('m2')] })
    store.applySnapshot('s1', {
      messages: [fileUser('f-x1', '全新一'), fileAssistant('f-x2', '全新二', 7)],
      epoch: 1,
      watermark: 20,
      anchorEntryId: 'f-not-loaded',
    })
    expect(ids(store, 's1')).toEqual(['f-x1', 'f-x2'])
  })
})

// ── 规则⑤ ──────────────────────────────────────────────────────────

describe('applySnapshot 规则⑤：替换后重放本地 seq > W 的记录', () => {
  it('同 epoch 新快照 W 推进后，seq > W 的本地记录按序重放（message_start 气泡重现）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [], epoch: 1, watermark: 10 })
    // 本地记录 11（user 定稿）与 12（assistant 在飞占位）
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r1',
        entry: { type: 'message', id: 'u-r1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'r1', timestamp: 2 } },
      }),
      seq: 11,
    })
    store.applyRecord('s1', { ...msg('s1', 'message.message_start', { key: 'a-live-9' }), seq: 12 })
    expect(ids(store, 's1')).toEqual(['u-r1', 'a-live-9'])

    // 快照替换：W 推进到 11（只覆盖 user 定稿）→ 记录 12 仍属「本地 seq > W」必须重放
    store.applySnapshot('s1', { messages: [fileUser('u-r1', 'r1')], epoch: 1, watermark: 11 })
    const out = store.getMessages('s1')
    expect(out.map((m) => m.id)).toEqual(['u-r1', 'a-live-9'])
    expect(out[1]).toMatchObject({ role: 'assistant', status: 'streaming' })
    expect(foldOf(store, 's1').appliedSeq).toBe(12)
  })

  it('seq ≤ W 的记录释放后不再重放（快照已承载其效果）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r1',
        entry: { type: 'message', id: 'u-r1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'r1', timestamp: 2 } },
      }),
      seq: 11,
    })
    // 快照直接承载 user r1（W=11 覆盖记录 11）→ 重放集为空，分区恰一份
    store.applySnapshot('s1', { messages: [fileUser('u-r1', 'r1')], epoch: 1, watermark: 11 })
    expect(ids(store, 's1')).toEqual(['u-r1'])
    expect(foldOf(store, 's1').records.size).toBe(0)
  })
})

// ── prepend 页（前缀段，不进 seq 空间）──

describe('applySnapshot prepend=true：前缀页不触碰水位语义', () => {
  it('前插去重，epoch/watermark/appliedSeq/记录保留不动', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('p2', '后页')], epoch: 1, watermark: 30 })
    store.applyRecord('s1', {
      ...msg('s1', 'message.message_end', {
        key: 'u-r1',
        entry: { type: 'message', id: 'u-r1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'r1', timestamp: 2 } },
      }),
      seq: 31,
    })

    store.applySnapshot('s1', { messages: [fileUser('p1', '前页'), fileUser('p2', '后页')], prepend: true })

    expect(ids(store, 's1')).toEqual(['p1', 'p2', 'u-r1'])
    const st = foldOf(store, 's1')
    expect(st.epoch).toBe(1)
    expect(st.watermark).toBe(30)
    expect(st.appliedSeq).toBe(31)
  })
})

// ── hydrate / reconcileHistory 薄壳（同语义入口）──

describe('hydrate / reconcileHistory 薄壳走 applySnapshot 语义', () => {
  it('hydrate 首入 = 快照整体替换 + 标记 hydrated + 窗口状态', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.hydrate('s1', [fileUser('f-u1'), fileAssistant('f-a2')], { truncated: true, loadedTurns: 2, totalTurnsEstimate: 5 })
    expect(store.isHydrated('s1')).toBe(true)
    expect(ids(store, 's1')).toEqual(['f-u1', 'f-a2'])
    expect(store.getHistoryWindow('s1')).toMatchObject({ truncated: true, loadedTurns: 2 })
    // 二次 hydrate 幂等（一次性守卫保留）
    store.hydrate('s1', [fileUser('f-x9')])
    expect(ids(store, 's1')).toEqual(['f-u1', 'f-a2'])
  })

  it('reconcileHistory 刷新 = applySnapshot（锚点拼接语义），不再有合并分支', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.hydrate('s1', [fileUser('p1'), { ...fileAssistant('m2'), piEntryId: 'm2' }])
    // 已 hydrate 刷新：锚 m2 命中 → 前缀保留、锚后替换
    store.reconcileHistory(
      's1',
      [{ ...fileAssistant('m2', '锚新版'), piEntryId: 'm2' }, fileAssistant('m3', '新消息')],
      { truncated: false, loadedTurns: 3, totalTurnsEstimate: 3 },
      { epoch: 1, watermark: 15, anchorEntryId: 'm2' },
    )
    expect(ids(store, 's1')).toEqual(['p1', 'm2', 'm3'])
    expect(foldOf(store, 's1').watermark).toBe(15)
  })

  it('未 hydrate 时 reconcileHistory 等价 hydrate（标记 + 快照语义）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.reconcileHistory('s1', [fileUser('f-u1')], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, { epoch: 1, watermark: 4 })
    expect(store.isHydrated('s1')).toBe(true)
    expect(foldOf(store, 's1').watermark).toBe(4)
  })
})

// ── disposeSession / LRU 清理 ──

describe('fold state 生命周期：随分区销毁', () => {
  it('disposeSession 清除 fold 分区', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s1', { messages: [fileUser('f-u1')], epoch: 1, watermark: 3 })
    expect(store.testInternals._foldStatesForTest.has('s1')).toBe(true)
    store.disposeSession('s1')
    expect(store.testInternals._foldStatesForTest.has('s1')).toBe(false)
  })
})

// ── 文件序号晚到回填 ──

describe('file-log confirmation：低序号晚到回填', () => {
  const pathVersion = { instance: 'runtime-1', n: 0 }
  const confirmation = (ordinal: number, entryId: string, entry: unknown, key?: string) => msg(
    's-ordinal',
    'message.entry_appended',
    { ordinal, entryId, ...(key !== undefined ? { key } : {}), entry },
  )

  it('toolResult 先推进 W，再晚到 assistant 低序号仍回填正文与 usage', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s-ordinal', {
      messages: [
        { ...fileUser('f-u', 'q'), ordinal: 1 },
        { ...fileAssistant('f-a1', 'A1', 7), ordinal: 2 },
      ],
      watermark: 2,
      pathVersion,
      leafEntryId: 'f-a1',
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })

    store.applyRecord('s-ordinal', confirmation(4, 'f-tr', {
      type: 'message',
      id: 'f-tr',
      parentId: 'f-a1',
      timestamp: '2026-12-02T00:00:00.000Z',
      message: { role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: 'tool output' }], timestamp: 1 },
    }))
    store.applyRecord('s-ordinal', confirmation(3, 'f-a2', {
      type: 'message',
      id: 'f-a2',
      parentId: 'f-a1',
      timestamp: '2026-12-02T00:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'STEP4-TEXT' }],
        usage: { input: 10, output: 25, totalTokens: 35 },
        stopReason: 'stop',
        timestamp: 1,
      },
    }, 'a-step4'))

    const messages = store.getMessages('s-ordinal')
    const step4 = messages.find((message) => message.content === 'STEP4-TEXT')
    expect(step4).toBeDefined()
    expect(step4).toMatchObject({ id: 'a-step4', ordinal: 3, usage: { outputTokens: 25 } })
    expect(new Set(messages.map((message) => message.ordinal)).size).toBe(messages.length)
    expect(foldOf(store, 's-ordinal')).toMatchObject({ watermark: 4, windowStartOrdinal: 1 })
  })

  it('windowStartOrdinal 外的低序号仍丢弃且不推进水位', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot('s-ordinal', {
      messages: [
        { ...fileUser('f-u5', 'q5'), ordinal: 5 },
        { ...fileAssistant('f-a6', 'A6', 6), ordinal: 6 },
      ],
      watermark: 6,
      pathVersion,
      leafEntryId: 'f-a6',
      windowStartOrdinal: 5,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      store.applyRecord('s-ordinal', confirmation(4, 'f-a4', {
        type: 'message',
        id: 'f-a4',
        parentId: 'f-u5',
        timestamp: '2026-12-02T00:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'OUTSIDE-SECRET' }], timestamp: 1 },
      }, 'a-outside'))

      expect(store.getMessages('s-ordinal').some((message) => message.content === 'OUTSIDE-SECRET')).toBe(false)
      expect(foldOf(store, 's-ordinal').persistent.has(4)).toBe(false)
      expect(foldOf(store, 's-ordinal').watermark).toBe(6)
      expect(warnSpy).toHaveBeenCalledWith('[chat] late-lower-ordinal outside-window dropped', expect.objectContaining({
        sessionId: 's-ordinal',
        ordinal: 4,
        entryId: 'f-a4',
        windowStartOrdinal: 5,
        watermark: 6,
      }))
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('OUTSIDE-SECRET')
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ── 事故 fixture（midturn-7plus7）──

interface FixtureFinalized { // oe-exempt:20261129:test:事故 fixture 的形状声明（单实现测试数据契约，非端口接口）
  turn: number
  fileId: string
  role: string
  outputTokens?: number
  textLen: number
}

function fixtureMessage(f: FixtureFinalized): Message {
  const body = 'x'.repeat(f.textLen)
  return f.role === 'user' ? fileUser(f.fileId, body) : fileAssistant(f.fileId, body, f.outputTokens ?? 0)
}

describe('事故 fixture midturn-7plus7：快照到达后投影单份、usage 不双计', () => {
  const finalized = fixture.finalized as FixtureFinalized[]
  const inflight = fixture.inflight as { liveKey: string; outputTokens: number; textLen: number }
  const accidentSignature = 2 * 4133 + 338
  const expectedUsage = 4133 + 338

  /** 事故分区形态（旧合并启发式的产物）：turn7 内 A187 文件副本 + live streaming 副本双份 + A204 在飞。 */
  function accidentPartition(): Message[] {
    const base = finalized.map(fixtureMessage)
    const a702Live = {
      ...assistantMsg('a-live-702', 'x'.repeat(finalized[finalized.length - 1]!.textLen), {
        piEntryId: 'f-a702',
        usage: { inputTokens: 10, outputTokens: 4133 },
      }),
      status: 'streaming',
    } satisfies Message
    const a703 = {
      ...assistantMsg(inflight.liveKey, 'x'.repeat(inflight.textLen), {
        usage: { inputTokens: 5, outputTokens: inflight.outputTokens },
      }),
      status: 'streaming',
    } satisfies Message
    return [...base, a702Live, a703]
  }

  /** 新 runtime 快照形态：fold(log[anchor..W]) ⊕ inflight（A204 全量体随快照）。 */
  function snapshotMessages(): Message[] {
    const a703 = {
      ...assistantMsg(inflight.liveKey, 'x'.repeat(inflight.textLen), {
        usage: { inputTokens: 5, outputTokens: inflight.outputTokens },
      }),
      status: 'streaming',
    } satisfies Message
    return [...finalized.map(fixtureMessage), a703]
  }

  function lastTurnTokens(messages: Message[]): number {
    const turns = toRenderItems(messages).filter((i) => i.kind === 'turn')
    const last = turns[turns.length - 1]
    return last ? deriveTurnAggregates(last.turn).generatedTokens : 0
  }

  it('事故签名锚定：替换前事故分区轮头 usage = 8604（2×4133+338，双计形态）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.setMessages('s1', accidentPartition())
    expect(lastTurnTokens(store.getMessages('s1'))).toBe(accidentSignature)
    expect(store.getMessages('s1').filter((m) => m.piEntryId === 'f-a702')).toHaveLength(2)
  })

  it('快照到达后：A187 恰一份、A204 不丢、轮头 usage = 4471', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.setMessages('s1', accidentPartition())
    expect(lastTurnTokens(store.getMessages('s1'))).toBe(accidentSignature)

    store.applySnapshot('s1', {
      messages: snapshotMessages(),
      epoch: fixture.snapshot.epoch,
      watermark: fixture.snapshot.watermark,
      anchorEntryId: fixture.snapshot.anchorEntryId,
    })

    const out = store.getMessages('s1')
    // 投影单份：A187 文件身份恰一条；A204 在飞不丢
    expect(out.filter((m) => m.piEntryId === 'f-a702')).toHaveLength(1)
    expect(out.filter((m) => m.id === inflight.liveKey)).toHaveLength(1)
    // usage 不双计：轮头 generatedTokens = 4133 + 338 = 4471（事故值 8604）
    expect(lastTurnTokens(out)).toBe(expectedUsage)
    expect(lastTurnTokens(out)).not.toBe(accidentSignature)
  })
})
