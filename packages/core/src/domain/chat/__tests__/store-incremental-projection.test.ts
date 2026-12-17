/**
 * [frontend-incremental H1/W1/缺口③④⑤] 档位 1 分层增量物化行为测试。
 *
 * 锁定三条性质（验收锚 T2/T3/T16 对应的单测层防线）：
 * - 600 消息 × 100 帧 delta_batch：前 599 条 Message 引用 === 100% 恒等（历史消息零克隆
 *   零截断重算的构造性证明——重新克隆/重截断必换新引用）、0 变更帧零 commitMessages、
 *   批内多 delta 正确累积（批尾单次 join 物化）；
 * - 确认路径增量（W1/E12）：600 条基线后新增 1 条确认，前 599 条引用恒等；重复确认
 *   幂等命中零 commit（缺口⑥的 0 变更早退收敛）；
 * - 契约缺口：③ thinking 首帧 from > 0 拒绝、④ closedBlocks 同 contentIndex 的
 *   text/thinking 互不遮蔽、⑤ applyFileLogPendingEnd 去重早退仍提交残余 inflight 清理。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore, type ChatStoreInstance } from '../store'
import type { Message, ToolCall } from '@taiji/shared'
import { provideDevMode, __resetDevModeForTesting } from '../../../platform/dev-mode'
import { resetNaturalTurnEndSeenForTest } from '../effects/registry'

const PV = { instance: 'inc-test', n: 0 }

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

let ordinalSeq = 0

/** 带超大 toolOutput 的 complete assistant（4KB 截断路径覆盖：截断产物进 WeakMap 缓存）。 */
function toolAssistant(id: string, outputChars: number): Message {
  const call: ToolCall = {
    id: `tc-${id}`,
    toolName: 'read',
    input: {},
    output: 'x'.repeat(outputChars),
    status: 'completed',
    startTime: 1,
  }
  return {
    id,
    piEntryId: `entry-${id}`,
    role: 'assistant',
    content: `reply ${id}`,
    status: 'complete',
    timestamp: 1,
    ordinal: ordinalSeq++,
    toolCalls: [call],
  }
}

function userAt(id: string): Message {
  return {
    id,
    piEntryId: `entry-${id}`,
    role: 'user',
    content: 'hi',
    status: 'complete',
    timestamp: 1,
    ordinal: ordinalSeq++,
  }
}

/** 600 条历史消息（交替 user / 带大 output 的 assistant——截断缓存路径全覆盖）。 */
function makeBaseline(count: number): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < count; i += 1) {
    messages.push(i % 2 === 0 ? userAt(`m${i}`) : toolAssistant(`m${i}`, 6000))
  }
  return messages
}

describe('档位 1 分层增量物化（frontend-incremental H1/E1/E3）', () => {
  beforeEach(() => {
    ordinalSeq = 0
    __resetDevModeForTesting()
    provideDevMode(false)
    resetNaturalTurnEndSeenForTest()
  })

  it('600 消息 100 帧 delta_batch：前 599 条引用 === 恒等（历史零克隆零重截断）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-inc'
    store.applySnapshot(sid, {
      messages: makeBaseline(600),
      pathVersion: PV,
      watermark: ordinalSeq - 1,
    })
    // 开启在途 assistant（message_start → inflight 层）
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k-inflight' } } as never)
    const before = store.getMessages(sid).slice(0, 599).slice()
    expect(before).toHaveLength(599)

    for (let frame = 0; frame < 100; frame += 1) {
      store.applyRecord(sid, {
        type: 'message.delta_batch',
        payload: {
          sessionId: sid,
          deltas: [{ key: 'k-inflight', contentIndex: 0, type: 'text', from: frame * 4, text: 'abcd' }],
        },
      } as never)
    }
    const after = store.getMessages(sid)
    expect(after.length).toBe(601) // 600 基线 + 1 inflight
    for (let i = 0; i < 599; i += 1) {
      expect(after[i]).toBe(before[i])
    }
    // 截断产物引用恒等（WeakMap 命中）：历史 assistant 的截断 output 仍为 4KB 头 + 标记
    const firstTool = after[1]!
    expect(firstTool.toolCalls![0]!.output!.length).toBeLessThan(6000)
    dispose()
  })

  it('0 变更帧零 commitMessages：空 deltas / 全闭合 delta 的分区数组引用保持不变', () => {
    const { store, dispose } = makeStore()
    const sid = 's-zero'
    store.applySnapshot(sid, { messages: makeBaseline(50), pathVersion: PV, watermark: ordinalSeq - 1 })
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k1' } } as never)
    store.applyRecord(sid, {
      type: 'message.delta_batch',
      payload: { sessionId: sid, deltas: [{ key: 'k1', contentIndex: 0, type: 'text', from: 0, text: 'hi' }] },
    } as never)
    // 取分区数组引用本身（非拷贝）——后续断言 toBe 引用恒等
    const stable = store.getMessages(sid)

    // 空 deltas + 空 progress（runtime 心跳帧形态）：批内全 no-op → 零 commit
    store.applyRecord(sid, { type: 'message.delta_batch', payload: { sessionId: sid, deltas: [], progress: [] } } as never)
    expect(store.getMessages(sid)).toBe(stable)

    // 偏移不匹配（from 越过当前长度）的 delta：该条丢弃 → 批内全 no-op → 零 commit
    store.applyRecord(sid, {
      type: 'message.delta_batch',
      payload: { sessionId: sid, deltas: [{ key: 'k1', contentIndex: 0, type: 'text', from: 999, text: 'x' }] },
    } as never)
    expect(store.getMessages(sid)).toBe(stable)
    dispose()
  })

  it('批内多条 delta 累积正确：批尾单次 join 物化（content/textChunks 一致收敛）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-batch'
    store.applySnapshot(sid, { messages: [], pathVersion: PV, watermark: 0 })
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k1' } } as never)
    const deltas = Array.from({ length: 10 }, (_, i) => ({
      key: 'k1', contentIndex: 0, type: 'text' as const, from: i * 3, text: `d${i}!`,
    }))
    store.applyRecord(sid, { type: 'message.delta_batch', payload: { sessionId: sid, deltas } } as never)
    const messages = store.getMessages(sid)
    const inflight = messages[messages.length - 1]!
    expect(inflight.content).toBe(Array.from({ length: 10 }, (_, i) => `d${i}!`).join(''))
    expect(inflight.textChunks?.len).toBe(30)
    // chunks 数组 = 批内逐条追加（未逐条 join 重建），10 段齐全
    expect(inflight.textChunks?.chunks).toHaveLength(10)
    dispose()
  })

  it('确认路径增量（W1/E12）：600 条基线后新增 1 条确认，前 599 条引用恒等', () => {
    const { store, dispose } = makeStore()
    const sid = 's-confirm'
    store.applySnapshot(sid, { messages: makeBaseline(600), pathVersion: PV, watermark: ordinalSeq - 1 })
    const before = store.getMessages(sid).slice()
    expect(before).toHaveLength(600)

    const nextOrdinal = ordinalSeq
    store.applyRecord(sid, {
      type: 'message.entry_appended',
      payload: {
        sessionId: sid,
        ordinal: nextOrdinal,
        entryId: 'entry-new',
        key: 'm-new',
        entry: {
          type: 'message',
          id: 'entry-new',
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'follow-up' }], timestamp: 0 },
        },
      },
    } as never)
    const after = store.getMessages(sid)
    expect(after).toHaveLength(601)
    for (let i = 0; i < 599; i += 1) {
      expect(after[i]).toBe(before[i])
    }
    // 新确认消息 id = key
    expect(after[600]!.id).toBe('m-new')
    dispose()
  })

  it('重复确认幂等（缺口⑥）：无临时层可删时零 commit（分区引用不变）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-dup'
    store.applySnapshot(sid, { messages: makeBaseline(20), pathVersion: PV, watermark: ordinalSeq - 1 })
    const frame = {
      type: 'message.entry_appended',
      payload: {
        sessionId: sid,
        ordinal: ordinalSeq,
        entryId: 'entry-new',
        key: 'm-new',
        entry: {
          type: 'message',
          id: 'entry-new',
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'dup' }], timestamp: 0 },
        },
      },
    } as never
    store.applyRecord(sid, frame)
    const stable = store.getMessages(sid)
    // 同 ordinal 重复确认：临时层已空 → 零分配 no-op
    store.applyRecord(sid, frame)
    expect(store.getMessages(sid)).toBe(stable)
    expect(store.getMessages(sid)).toHaveLength(21)
    dispose()
  })

  it('缺口③：新建 thinking 块首帧 from > 0 被拒（零投影污染）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-gap3'
    store.applySnapshot(sid, { messages: [], pathVersion: PV, watermark: 0 })
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k1' } } as never)
    const stable = store.getMessages(sid)
    // 无 thinking 块时 from=5 的首帧：拒绝（与 text 分支偏移门对称）
    store.applyRecord(sid, {
      type: 'message.text_delta',
      payload: { sessionId: sid, key: 'k1', contentIndex: 2, type: 'thinking', from: 5, delta: 'orphan' },
    } as never)
    const messages = store.getMessages(sid)
    const inflight = messages[messages.length - 1]!
    expect(inflight.thinking).toBeUndefined()
    // 被拒帧不改变投影 → 引用不变
    expect(messages).toBe(stable)
    dispose()
  })

  it('缺口③对称：新建 thinking 块首帧 from === 0 放行（正文落地）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-gap3b'
    store.applySnapshot(sid, { messages: [], pathVersion: PV, watermark: 0 })
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k1' } } as never)
    store.applyRecord(sid, {
      type: 'message.thinking_delta',
      payload: { sessionId: sid, key: 'k1', contentIndex: 2, type: 'thinking', from: 0, delta: 'thought' },
    } as never)
    const inflight = store.getMessages(sid)[0]!
    expect(inflight.thinking).toHaveLength(1)
    expect(inflight.thinking![0]!.content).toBe('thought')
    dispose()
  })

  it('缺口④：同 contentIndex 的 text 与 thinking closedBlocks 互不遮蔽', () => {
    const { store, dispose } = makeStore()
    const sid = 's-gap4'
    store.applySnapshot(sid, { messages: [], pathVersion: PV, watermark: 0 })
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k1' } } as never)
    // text 块 0 闭合
    store.applyRecord(sid, {
      type: 'message.block_end',
      payload: { sessionId: sid, key: 'k1', contentIndex: 0, type: 'text', text: 'TEXT-BODY' },
    } as never)
    // 闭合后的 text 块滞后 delta 被拒
    store.applyRecord(sid, {
      type: 'message.delta_batch',
      payload: { sessionId: sid, deltas: [{ key: 'k1', contentIndex: 0, type: 'text', from: 9, text: 'late' }] },
    } as never)
    const midInflight = store.getMessages(sid)[0]!
    expect(midInflight.content).toBe('TEXT-BODY')
    // 同 contentIndex 的 thinking 块不受 text 闭合遮蔽：from 0 首帧照常落地
    store.applyRecord(sid, {
      type: 'message.thinking_delta',
      payload: { sessionId: sid, key: 'k1', contentIndex: 0, type: 'thinking', from: 0, delta: 'THINK' },
    } as never)
    const afterInflight = store.getMessages(sid)[0]!
    expect(afterInflight.thinking).toHaveLength(1)
    expect(afterInflight.thinking![0]!.content).toBe('THINK')
    // thinking 块闭合后，其自身滞后 delta 同样被拒（type 维度独立记账）
    store.applyRecord(sid, {
      type: 'message.block_end',
      payload: { sessionId: sid, key: 'k1', contentIndex: 0, type: 'thinking', text: 'THINK-FINAL' },
    } as never)
    store.applyRecord(sid, {
      type: 'message.delta_batch',
      payload: { sessionId: sid, deltas: [{ key: 'k1', contentIndex: 0, type: 'thinking', from: 5, text: 'late' }] },
    } as never)
    const finalInflight = store.getMessages(sid)[0]!
    expect(finalInflight.thinking![0]!.content).toBe('THINK-FINAL')
    dispose()
  })

  it('缺口⑤：applyFileLogPendingEnd 去重早退仍提交投影（残余 inflight 清理）', () => {
    const { store, dispose } = makeStore()
    const sid = 's-gap5'
    // 持久层尾部已含 piEntryId = entry-dup 的消息（身份守卫按 piEntryId 命中形态）
    store.applySnapshot(sid, {
      messages: [userAt('m0'), toolAssistant('m1', 100)],
      pathVersion: PV,
      watermark: ordinalSeq - 1,
    })
    // 在途层放入独立 key 的新气泡（key 与持久层 id 不冲突，message_start 正常建 inflight）
    store.applyRecord(sid, { type: 'message.message_start', payload: { sessionId: sid, key: 'k-live' } } as never)
    const withInflight = store.getMessages(sid)
    expect(withInflight.some((m) => m.id === 'k-live' && m.status === 'streaming')).toBe(true)

    // message_end（无 ordinal = pendingEnd 通道）携带的 entry id 命中持久层尾部身份：
    // 写入前身份守卫去重早退，但本帧已删过 inflight → 投影必须提交清理残余
    store.applyRecord(sid, {
      type: 'message.message_end',
      payload: {
        sessionId: sid,
        key: 'k-live',
        entry: {
          type: 'message',
          id: 'entry-m1',
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'final' }], timestamp: 0 },
        },
      },
    } as never)
    const after = store.getMessages(sid)
    expect(after.some((m) => m.id === 'k-live' && m.status === 'streaming')).toBe(false)
    // 去重早退：无第二份待确认副本入层（持久层 / 投影条数不变）
    expect(after).toHaveLength(2)
    dispose()
  })
})
