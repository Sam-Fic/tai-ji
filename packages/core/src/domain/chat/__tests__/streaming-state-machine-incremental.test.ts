/**
 * [H7/F17] subagent chunk 通道增量消费状态机 Stage 3 增量单测
 * （frontend-incremental-impl Stage 3，G4/T15 锚；契约权威 = streaming-state-machine.ts §4.3）。
 *
 * 覆盖三件事：
 * 1. chunk 连续追加等价：正常路径（== expected 逐条即时合并）对外可见性契约不变——
 *    applySubagentStreamChunk 同步返回后 messages ref 已含本条增量（store-merged.test.ts
 *    同步断言锁的契约，本文件复锁）。
 * 2. [F17] 回放批尾单次合并：buffer 回放批内 K 条 == expected chunk 攒批（O(1) 入
 *    pendingTextChunks 链表），循环尾单次 join + 单次数组浅拷 + 单次分区 ref 提交；
 *    最终内容与逐条合并等价。
 * 3. [F17/E5] LRU 驱逐清理接线：createStreamingStateMachine 注册 foundation
 *    registerSessionEviction —— triggerSessionEvictions(mainSid) 清除归属该主会话的
 *    全部 subagent chunk 分区（幂等，其他会话分区不受影响）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { shallowRef, type ShallowRef } from 'vue'
import { subagentVirtualId, type Message } from '@taiji/shared'
import { createStreamingStateMachine, type SubagentStreamStateSnapshot } from '../streaming-state-machine'
import {
  registerSessionEviction,
  triggerSessionEvictions,
  __clearSessionEvictionRegistryForTest,
} from '../../../foundation/use-session-scoped-state'

/** 提交计数分区载体：commitMessages 对已存在 key 走 existing.value = next——以自定义
 *  holder 统计提交次数（回放攒批「K 条 chunk 1 次提交」的唯一可观测面）。 */
function makeCountingPartitionRef(initial: Message[]): { ref: ShallowRef<Message[]>; commitCount: () => number; current: () => Message[] } {
  let current = initial
  let count = 0
  const holder = {
    get value(): Message[] {
      return current
    },
    set value(next: Message[]) {
      current = next
      count += 1
    },
  }
  return { ref: holder as unknown as ShallowRef<Message[]>, commitCount: () => count, current: () => current }
}

function streamingAssistant(id: string, content: string): Message {
  return { id, role: 'assistant', content, status: 'streaming', timestamp: 1 }
}

describe('H7 — [subagent-live-stream-resync] resyncSubagentStream（seq 空洞收敛）', () => {
  it('复用 found:false 原语清态：打字机残留移除 + expectedDeltaSeq/buffer 归零；thunk 恰一次', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    const historyResync = vi.fn<(virtualId: string, subagentId: string) => Promise<unknown>>(() => Promise.resolve([]))
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentStreamPull: () => new Promise<SubagentStreamStateSnapshot>(() => {}), // 永不归：失步缓冲保留
      subagentHistoryResync: historyResync,
    })

    // 预置空洞前中间态：打字机实体（chunk 管线开新消息）+ 失步缓冲
    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, 'a')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 2, 'x') // 失步入 buffer + 触发流状态拉取
    expect(partition.current()[0]?.content).toBe('a')
    expect(partition.current()[0]?.status).toBe('streaming')
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.buffer).toHaveLength(1)

    sm.resyncSubagentStream(VID, 'r1')
    await Promise.resolve()
    await Promise.resolve()

    // 中间态全清：expectedDeltaSeq 归零、buffer 清空、打字机残留（sa-* streaming 实体）移除
    const state = sm._chunkPartitionsForTest.get(VID)?.get('r1')
    expect(state?.expectedDeltaSeq).toBe(0)
    expect(state?.buffer).toHaveLength(0)
    expect(partition.current()).toHaveLength(0) // streaming 实体已移除（权威内容归重拉）
    expect(historyResync).toHaveBeenCalledTimes(1)
    expect(historyResync).toHaveBeenCalledWith(VID, 'r1')
  })

  it('resync 前发起的 pull 响应迟到（msgSeq 相同、found:true、lines=旧文本）→ 不得重建 streaming 实体 / 不得写回旧文本；在途槽已清可再拉', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    let resolvePull: ((value: SubagentStreamStateSnapshot) => void) | undefined
    const pull = vi.fn<(virtualId: string, subagentId: string) => Promise<SubagentStreamStateSnapshot>>(
      () => new Promise<SubagentStreamStateSnapshot>((resolve) => { resolvePull = resolve }),
    )
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentStreamPull: pull,
      subagentHistoryResync: () => Promise.resolve([]),
    })

    // 空洞前：打字机实体 + 失步 chunk 触发的在途 pull
    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, '旧')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 2, 'x')
    expect(pull).toHaveBeenCalledTimes(1)
    expect(partition.current()[0]?.content).toBe('旧')

    sm.resyncSubagentStream(VID, 'r1')
    // 中间态已清、在途槽已失效（resync 后的新失步可立即再拉）
    expect(partition.current()).toHaveLength(0)
    expect(sm._pullDedupForTest.has(`${VID}::r1`)).toBe(false)

    // 旧响应迟到：msgSeq 与保留的 state.msgSeq 相同（1）、found:true、lines = 空洞前旧文本
    resolvePull?.({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['旧文本'] })
    await Promise.resolve()
    await Promise.resolve()

    expect(partition.current()).toHaveLength(0) // 不得重建 streaming 实体
    const state = sm._chunkPartitionsForTest.get(VID)?.get('r1')
    expect(state?.expectedDeltaSeq).toBe(0) // 旧响应未写回水位
    expect(state?.buffer).toHaveLength(0)
    expect(state?.resyncEpoch).toBe(1)
  })

  it('在途合并：在途期间两次 resync → 完成后补跑一次（共两轮 thunk，零定时器）', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    const resolvers: Array<(value: unknown) => void> = []
    const historyResync = vi.fn<(virtualId: string, subagentId: string) => Promise<unknown>>(
      () => new Promise((resolve) => resolvers.push(resolve)),
    )
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentHistoryResync: historyResync,
    })

    sm.resyncSubagentStream(VID, 'r1') // 第 1 次：发起重拉（在途）
    sm.resyncSubagentStream(VID, 'r1') // 在途：trailing 登记，不发起新拉
    sm.resyncSubagentStream(VID, 'r1') // 在途：合并（多次触发只补跑一次）
    expect(historyResync).toHaveBeenCalledTimes(1)

    resolvers[0]?.([]) // 第 1 轮完成 → 事件驱动补跑一次
    await Promise.resolve()
    await Promise.resolve()
    expect(historyResync).toHaveBeenCalledTimes(2)

    resolvers[1]?.([]) // 补拉轮完成 → 无进一步触发（trailing 标记已清）
    await Promise.resolve()
    await Promise.resolve()
    expect(historyResync).toHaveBeenCalledTimes(2)
  })

  it('thunk 失败不重试不抛出（首败即停，下一次 resync 帧事件驱动重触发）；未注入 thunk 只清态', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const VID2 = subagentVirtualId('s1', 'r2')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([
      [VID, partition.ref],
      [VID2, partition.ref],
    ]))
    let calls = 0
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentHistoryResync: () => {
        calls += 1
        return Promise.reject(new Error('pull failed'))
      },
    })
    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, 'a')
    expect(() => sm.resyncSubagentStream(VID, 'r1')).not.toThrow()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toBe(1) // 失败不自动重试
    expect(partition.current()).toHaveLength(0) // 清态照常发生

    // 未注入 thunk：只清中间态，不重拉
    const smNoThunk = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
    })
    smNoThunk.applySubagentStreamChunk(VID2, 'r2', 1, 0, 'b')
    expect(() => smNoThunk.resyncSubagentStream(VID2, 'r2')).not.toThrow()
    expect(partition.current()).toHaveLength(0)
  })
})

afterEach(() => {
  // 工厂创建点注册的驱逐回调随用例隔离（registry 为模块级 Set，foundation 测试逃生舱）
  __clearSessionEvictionRegistryForTest()
})

describe('H7 — chunk 连续追加等价（同步可见性契约不变）', () => {
  it('顺序 chunk 逐条同步上屏：content 即时累积、分区序号推进、单消息不新建', () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
    })

    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, 'a')
    expect(partition.current()[0]?.content).toBe('a')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 1, 'b')
    expect(partition.current()[0]?.content).toBe('ab')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 2, 'c')
    expect(partition.current()[0]?.content).toBe('abc')
    expect(partition.current()).toHaveLength(1)
    expect(partition.current()[0]?.status).toBe('streaming')
    // 首条 chunk = 边界开新消息提交 + 追加提交 2 次；后续每 chunk 追加提交 1 次（逐条即时合并契约不变）
    expect(partition.commitCount()).toBe(4)
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.expectedDeltaSeq).toBe(3)
    // 攒批链表在非批路径恒空（合并点不在本次调用之外）
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.pendingTextChunks).toBeUndefined()
  })
})

describe('H7 — [F17] 回放批尾单次合并（攒批等价 + 提交次数收敛）', () => {
  it('失步回放 2 条 chunk：批尾 1 次提交（非逐条 2 次），最终内容与逐条等价', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    let resolvePull: ((response: SubagentStreamStateSnapshot) => void) | undefined
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentStreamPull: () =>
        new Promise<SubagentStreamStateSnapshot>((resolve) => {
          resolvePull = resolve
        }),
    })

    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, 'a')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 2, 'x') // 跳过 1 → 失步入 buffer + 拉取
    sm.applySubagentStreamChunk(VID, 'r1', 1, 3, 'y') // 在途未归：只入 buffer
    const commitsBeforeReplay = partition.commitCount()
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.buffer).toHaveLength(2)

    // 响应水位 = 1（含 a + mid），回放 buffer 两条（deltaSeq 2/3 均 == expected 顺次追加）
    resolvePull?.({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['a', 'mid'] })
    await Promise.resolve()
    await Promise.resolve()

    // 最终内容与逐条合并等价：权威全文 + 回放增量按序拼接
    expect(partition.current()[0]?.content).toBe('a\nmidxy')
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.expectedDeltaSeq).toBe(4)
    // 提交次数 = 权威全文替换 1 次 + 回放批尾合并 1 次（逐条合并路径会是 1 + 2 = 3 次）
    expect(partition.commitCount()).toBe(commitsBeforeReplay + 2)
    // 批尾已清（链表非空窗口只在回放同步续体内）
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.pendingTextChunks).toBeUndefined()
  })

  it('回放跨消息边界：攒批中归属旧消息的增量先落旧实体，再开新消息（逐条等价）', async () => {
    const VID = subagentVirtualId('s1', 'r1')
    const partition = makeCountingPartitionRef([])
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map([[VID, partition.ref]]))
    let resolvePull: ((response: SubagentStreamStateSnapshot) => void) | undefined
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentStreamPull: () =>
        new Promise<SubagentStreamStateSnapshot>((resolve) => {
          resolvePull = resolve
        }),
    })

    sm.applySubagentStreamChunk(VID, 'r1', 1, 0, 'a')
    sm.applySubagentStreamChunk(VID, 'r1', 1, 2, 'x') // 失步入 buffer（水位仍 0）
    resolvePull?.({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['a', 'mid'] })
    await Promise.resolve()
    await Promise.resolve()

    // 回放批内再入一条旧消息 chunk 后推进边界：旧消息增量落旧实体、边界 chunk 开新消息
    sm.applySubagentStreamChunk(VID, 'r1', 2, 0, 'b')

    const after = partition.current()
    expect(after).toHaveLength(2)
    expect(after[0]?.status).toBe('complete')
    expect(after[0]?.content).toBe('a\nmidx') // 攒批增量（x）归属旧消息实体
    expect(after[1]?.status).toBe('streaming')
    expect(after[1]?.content).toBe('b')
    expect(sm._chunkPartitionsForTest.get(VID)?.get('r1')?.pendingTextChunks).toBeUndefined()
  })
})

describe('H7 — [F17/E5] LRU 驱逐清理接线（registerSessionEviction）', () => {
  it('triggerSessionEvictions(mainSid) 清归属该主会话的全部分区；其他会话分区不受影响；幂等', () => {
    const vidS1 = subagentVirtualId('s1', 'r1')
    const vidS1b = subagentVirtualId('s1', 'r2')
    const vidS2 = subagentVirtualId('s2', 'r9')
    const messages = shallowRef<Map<string, ShallowRef<Message[]>>>(new Map())
    const sm = createStreamingStateMachine({
      messages,
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
    })

    // s1 名下两个子代理分区 + s2 名下一个
    sm.applySubagentStreamChunk(vidS1, 'r1', 1, 0, 'a')
    sm.applySubagentStreamChunk(vidS1b, 'r2', 1, 0, 'b')
    sm.applySubagentStreamChunk(vidS2, 'r9', 1, 0, 'c')
    expect(sm._chunkPartitionsForTest.size).toBe(3)

    // 注册成立：工厂创建即挂接驱逐回调
    triggerSessionEvictions('s1')
    expect(sm._chunkPartitionsForTest.has(vidS1)).toBe(false)
    expect(sm._chunkPartitionsForTest.has(vidS1b)).toBe(false)
    expect(sm._chunkPartitionsForTest.has(vidS2)).toBe(true)
    expect(sm._chunkPartitionsForTest.get(vidS2)?.get('r9')?.msgSeq).toBe(1)

    // 幂等：重复驱逐与无分区会话 no-op 不抛错
    expect(() => triggerSessionEvictions('s1')).not.toThrow()
    expect(() => triggerSessionEvictions('ghost')).not.toThrow()
    // 非三段式键不归属任何 main session，驱逐后保留
    sm.applySubagentStreamChunk('other:x', 'k', 1, 0, 'z')
    triggerSessionEvictions('x')
    expect(sm._chunkPartitionsForTest.has('other:x')).toBe(true)
  })
})
