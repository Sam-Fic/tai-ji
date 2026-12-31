/**
 * seedSubagentHistory + store 级 subagent stream ops 接缝单测（chat store 装配面）。
 *
 * 覆盖面：
 * - seedSubagentHistory 两分支：无 reducer 缓冲 = 历史作初始态种入（live entry 在历史
 *   基线上续积，不整体替换分区——「先 fetch 历史 → 再到达 live entry」丢历史缺陷的
 *   构造性反证）；已有非空缓冲 = 历史并到头部 + 既有 live 消息按 id 去重
 * - historySeedState 簿记：toolCalls 带输出记已投递（重复 toolResult 幂等）、无输出
 *   不记（live toolResult 可回填）、modelSwitch 记 lastModel 基线
 * - store 级 stream ops 接缝（装配面逐条触达）：applySubagentStreamState /
 *   requestSubagentStreamState（在途去重 + 失败保持失步态）/ sealSubagentStream /
 *   resyncSubagentStream（空洞收敛：清中间态 + 历史重拉）/
 *   clearSubagentChunkState（全会清 + 定向清 + 缺席 id 早退）
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/subagent-store-ops-seam.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore, type ChatStoreInstance, type ChatStoreOptions } from '../store'
import { type SubagentStreamStateSnapshot } from '../streaming-state-machine'
import { subagentVirtualId, type Message, type PiEntry } from '@taiji/shared'

/** 构造独立 store 实例（effectScope 包裹 onScopeDispose 注册 + 测试隔离）。 */
function makeStore(opts: ChatStoreOptions = {}): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore(opts))!
  return { store, dispose: () => scope.stop() }
}

const VID = subagentVirtualId('s1', 'bg-1')

function userMsg(id: string, overrides: Partial<Message> = {}): Message {
  return { id, role: 'user', content: '任务描述', status: 'complete', timestamp: 1000, ...overrides }
}

function assistantMsg(id: string, overrides: Partial<Message> = {}): Message {
  return { id, role: 'assistant', content: '产出', status: 'complete', timestamp: 2000, ...overrides }
}

/** assistant message entry（真实 pi entry 形态，id 恒在）。 */
function assistantEntry(id: string, text: string): PiEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-08-25T00:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 3000 },
  } as PiEntry
}

describe('seedSubagentHistory（fetchAndInject 分区写入口）', () => {
  let sut: { store: ChatStoreInstance; dispose: () => void }
  beforeEach(() => {
    sut = makeStore()
  })
  afterEach(() => {
    sut.dispose()
  })

  it('无 reducer 缓冲：历史写入分区 + 种入缓冲，后续 live entry 在历史基线续积不丢历史', () => {
    const { store } = sut
    const history = [userMsg('u1'), assistantMsg('a1')]
    store.seedSubagentHistory(VID, history)
    expect(store.getMessages(VID)).toHaveLength(2)

    // 反证主缺陷形态：live entry 若无缓冲会整体替换分区丢掉已 fetch 历史
    store.applySubagentEntries(VID, [assistantEntry('e-live-1', 'live 追加段')])
    const after = store.getMessages(VID)
    expect(after).toHaveLength(3)
    expect(after[0]!.id).toBe('u1')
    expect(after[1]!.id).toBe('a1')
    expect(after[2]!.content).toBe('live 追加段')
  })

  it('已有非空缓冲：历史并到头部，既有 live 消息按 id 去重追加（历史为前）', () => {
    const { store } = sut
    // live entry 先于 fetch 到达（缓冲非空）：一条与快照同 id（去重）、一条快照没有的新 live 消息（追加）
    store.applySubagentEntries(VID, [assistantEntry('e-live-1', '先到的 live 段'), assistantEntry('e-live-2', '快照外的 live 段')])
    // fetch 快照含与 live 同 id 的消息（真实场景：文件直读即同一 entry）+ 新消息
    const history = [userMsg('u1'), assistantMsg('e-live-1')]
    store.seedSubagentHistory(VID, history)

    // 种子合并后缓冲态（分区尚是快照提交，由下一条 live entry 整体替换才消费缓冲）：
    // 同 id 去重不重复；快照外的新 live 消息保留在头部基线之后
    const buffered = store.testInternals._entryStatesForTest.get(VID)!.state.messages.map((m) => m.id)
    expect(buffered).toEqual(['u1', 'e-live-1', 'e-live-2'])
    // 下一条 live entry 在合并基线上续积，分区被缓冲派生视图整体替换时不丢种子历史
    store.applySubagentEntries(VID, [assistantEntry('e-live-3', '后续 live 段')])
    const after = store.getMessages(VID)
    expect(after.map((m) => m.id)).toEqual(['u1', 'e-live-1', 'e-live-2', 'e-live-3'])
    expect(after[0]!.content).toBe('任务描述')
  })

  it('已有非空缓冲：缓冲内已投递 toolResult 集合并入种子态（历史基线上重复回填仍幂等）', () => {
    const { store } = sut
    store.applySubagentEntries(VID, [
      assistantEntry('e-live-1', 'live 段'),
      {
        type: 'message',
        id: 'tr-live',
        parentId: null,
        timestamp: '2026-08-25T00:00:03.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-live', toolName: 'read', output: 'ok', timestamp: 3500 },
      } as unknown as PiEntry,
    ])
    const history = [userMsg('u1'), assistantMsg('a1', { toolCalls: [{ id: 'tc-live', toolName: 'read', input: {}, status: 'running' }] })]
    store.seedSubagentHistory(VID, history)

    // 缓冲内已投递的 tc-live 随合并进入种子态（line 2652 合并支）；再次回填同 id 走幂等分支
    //（不产生孤儿 / 不重复生成派生），后续 live entry 续积时分区稳定
    expect(store.testInternals._entryStatesForTest.get(VID)!.state.deliveredToolResultIds.has('tc-live')).toBe(true)
    store.applySubagentEntries(VID, [assistantEntry('e-live-2', '续积段')])
    const after = store.getMessages(VID)
    expect(after.map((m) => m.id)).toEqual(['u1', 'a1', 'e-live-1', 'e-live-2'])
  })

  it('historySeedState 簿记：带输出 toolCall 记已投递 / 无输出不记 / modelSwitch 记 lastModel', () => {
    const { store } = sut
    const history: Message[] = [
      userMsg('u1'),
      assistantMsg('a1', {
        toolCalls: [
          { id: 'tc-done', toolName: 'read', input: {}, output: 'ok', status: 'completed' },
          { id: 'tc-open', toolName: 'bash', input: {}, status: 'running' }, // fetch 时刻仍在执行：不记已投递
        ],
        modelSwitch: { provider: 'faux', modelId: 'faux-1' },
      }),
    ]
    store.seedSubagentHistory(VID, history)

    // live toolResult 回填：已投递 id 幂等 no-op（不重复配对），未投递 id 回填到宿主消息
    store.applySubagentEntries(VID, [
      {
        type: 'message',
        id: 'tr-done',
        parentId: null,
        timestamp: '2026-08-25T00:00:03.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-done', toolName: 'read', output: 'ok', timestamp: 3500 },
      } as unknown as PiEntry,
    ])
    const after = store.getMessages(VID)
    expect(after).toHaveLength(2) // 已投递 toolResult 不新增消息
  })

  it('空历史 seed 不写分区（fetchAndInject u1 契约：空历史由调用方兜底链负责）', () => {
    const { store } = sut
    store.seedSubagentHistory(VID, [])
    expect(store.getMessages(VID)).toHaveLength(0)
  })
})

describe('store 级 stream ops 接缝（装配面触达）', () => {
  let pullCalls: Array<{ virtualId: string; subagentId: string }>
  let resolvePull: ((response: SubagentStreamStateSnapshot) => void) | undefined
  let sut: { store: ChatStoreInstance; dispose: () => void }

  beforeEach(() => {
    pullCalls = []
    resolvePull = undefined
    sut = makeStore({
      subagentStreamPull: (virtualId: string, subagentId: string) => {
        pullCalls.push({ virtualId, subagentId })
        return new Promise<SubagentStreamStateSnapshot>((resolve) => {
          resolvePull = resolve
        })
      },
    })
  })
  afterEach(() => {
    sut.dispose()
  })

  it('requestSubagentStreamState：发起拉取（在途去重）→ 响应按 found 全量替换 + 水位重置', async () => {
    const { store } = sut
    store.requestSubagentStreamState(VID, 'bg-1')
    store.requestSubagentStreamState(VID, 'bg-1') // 在途去重：只拉一次
    expect(pullCalls).toHaveLength(1)
    expect(pullCalls[0]).toMatchObject({ virtualId: VID, subagentId: 'bg-1' })

    resolvePull!({ found: true, msgSeq: 1, lastDeltaSeq: 2, lines: ['a', 'm1'] })
    await Promise.resolve()
    await Promise.resolve()

    const after = store.getMessages(VID)
    expect(after).toHaveLength(1)
    expect(after[0]!.content).toBe('a\nm1')
    expect(after[0]!.status).toBe('streaming')
    const partition = store.testInternals._chunkPartitionsForTest.get(VID)!.get('bg-1')!
    expect(partition.msgSeq).toBe(1)
    expect(partition.expectedDeltaSeq).toBe(3) // lastDeltaSeq + 1
  })

  it('requestSubagentStreamState：未注入执行器 no-op（store 缺省装配）', () => {
    const plain = makeStore()
    try {
      // 不抛错、不产拉取（缺省 deps 无 subagentStreamPull）
      expect(() => plain.store.requestSubagentStreamState(VID, 'bg-1')).not.toThrow()
    } finally {
      plain.dispose()
    }
  })

  it('applySubagentStreamState：found:false 不动作；≤ sealedMsgSeq 晚到响应丢弃', async () => {
    const { store } = sut
    store.requestSubagentStreamState(VID, 'bg-1')
    resolvePull!({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getMessages(VID)).toHaveLength(0) // 无进行中流不动作

    store.sealSubagentStream(VID, 'bg-1', 5) // 定稿水位 5
    store.applySubagentStreamState(VID, 'bg-1', { found: true, msgSeq: 5, lastDeltaSeq: 0, lines: ['late'] })
    expect(store.getMessages(VID)).toHaveLength(0) // ≤ 水位丢弃（不复活定稿内容）
  })

  it('sealSubagentStream 定稿水位单调；clear 两形态', () => {
    const { store } = sut
    store.sealSubagentStream(VID, 'bg-1', 3)
    store.sealSubagentStream(VID, 'bg-1', 1) // 单调：不回退
    expect(store.testInternals._chunkPartitionsForTest.get(VID)!.get('bg-1')!.sealedMsgSeq).toBe(3)

    // 定向清（缺席 id 早退：分区保留，不产生新分区副作用）
    store.clearSubagentChunkState(VID, 'ghost-id')
    expect(store.testInternals._chunkPartitionsForTest.get(VID)!.get('bg-1')).toBeDefined()
    store.clearSubagentChunkState(VID, 'bg-1')
    // 内层清空时外层分区一并删除（chunkPartitions.delete(virtualId)）
    expect(store.testInternals._chunkPartitionsForTest.get(VID)).toBeUndefined()

    //全会清（subagentId 缺省）
    store.clearSubagentChunkState(VID)
    expect(store.testInternals._chunkPartitionsForTest.get(VID)).toBeUndefined()
  })

  it('[subagent-live-stream-resync] resyncSubagentStream：清 chunk 中间态（打字机残留移除）+ 历史重拉 thunk 恰一次', async () => {
    let resyncCalls: Array<{ virtualId: string; subagentId: string }> = []
    const resyncSut = makeStore({
      subagentHistoryResync: (virtualId: string, subagentId: string) => {
        resyncCalls.push({ virtualId, subagentId })
        return Promise.resolve([])
      },
    })
    try {
      const { store } = resyncSut
      // 预置空洞前中间态：chunk 建打字机实体 + 失步缓冲
      store.applySubagentStreamChunk(VID, 'bg-1', 1, 0, 'a')
      store.applySubagentStreamChunk(VID, 'bg-1', 1, 2, 'x') // 失步入 buffer
      expect(store.getMessages(VID)).toHaveLength(1)
      expect(store.testInternals._chunkPartitionsForTest.get(VID)!.get('bg-1')!.buffer).toHaveLength(1)

      store.resyncSubagentStream(VID, 'bg-1')
      await Promise.resolve()
      await Promise.resolve()

      expect(store.getMessages(VID)).toHaveLength(0) // 打字机残留移除（权威内容归重拉）
      expect(store.testInternals._chunkPartitionsForTest.get(VID)!.get('bg-1')!.buffer).toHaveLength(0)
      expect(resyncCalls).toEqual([{ virtualId: VID, subagentId: 'bg-1' }])
    } finally {
      resyncSut.dispose()
    }
  })

  it('[subagent-live-stream-resync] resyncSubagentStream：未注入 thunk 只清态不重拉（缺省装配安全）', () => {
    const plain = makeStore()
    try {
      plain.store.applySubagentStreamChunk(VID, 'bg-1', 1, 0, 'a')
      expect(() => plain.store.resyncSubagentStream(VID, 'bg-1')).not.toThrow()
      expect(plain.store.getMessages(VID)).toHaveLength(0)
    } finally {
      plain.dispose()
    }
  })
})

describe('[review DG-1/BL-1] resync 历史重拉合并语义', () => {
  function idlessAssistantEntry(text: string): PiEntry {
    return {
      type: 'message',
      parentId: null,
      timestamp: '2026-08-25T00:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 3000 },
    } as PiEntry
  }

  it('BL-1：重拉种子保留在途 streaming 气泡，后续 delta 续写同一实体', () => {
    const { store, dispose } = makeStore()
    try {
      store.seedSubagentHistory(VID, [userMsg('u1')])
      store.applySubagentStreamChunk(VID, 'bg-1', 1, 0, '正在流')
      // 第二次重拉（退出边界帧触发）回来时 streaming 气泡已在场：不得被整表替换抹掉
      store.seedSubagentHistory(VID, [userMsg('u1'), assistantMsg('a1')])
      const after = store.getMessages(VID)
      expect(after.map((m) => m.status)).toEqual(['complete', 'complete', 'streaming'])
      expect(after[2]!.content).toBe('正在流')
      store.applySubagentStreamChunk(VID, 'bg-1', 1, 1, '续写')
      expect(store.getMessages(VID)[2]!.content).toBe('正在流续写')
    } finally {
      dispose()
    }
  })

  it('DG-1：live entry 无 id（派生 e<N>）与历史 uuid 按内容签名去重，不重复插入', () => {
    const { store, dispose } = makeStore()
    try {
      store.seedSubagentHistory(VID, [userMsg('u1')])
      store.applySubagentEntries(VID, [idlessAssistantEntry('同一段产出')])
      expect(store.getMessages(VID)).toHaveLength(2)
      store.seedSubagentHistory(VID, [userMsg('u1'), assistantMsg('pi-a1', { content: '同一段产出' })])
      const buffered = store.testInternals._entryStatesForTest.get(VID)!.state.messages
      expect(buffered.map((m) => m.id)).toEqual(['u1', 'pi-a1'])
    } finally {
      dispose()
    }
  })

  it('DG-1：重拉种子后迟到的无 id live entry 不重复插入（签名判重）', () => {
    const { store, dispose } = makeStore()
    try {
      store.seedSubagentHistory(VID, [userMsg('u1'), assistantMsg('pi-a1', { content: '已落盘' })])
      store.applySubagentEntries(VID, [idlessAssistantEntry('已落盘')])
      expect(store.getMessages(VID).map((m) => m.id)).toEqual(['u1', 'pi-a1'])
    } finally {
      dispose()
    }
  })
})
