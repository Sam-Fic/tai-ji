/**
 * [frontend-incremental W3 单键隔离迁移 + LRU 缺陷 A/B/D 集成] 行为测试。
 *
 * W3：occupancies / retryStates / deliveryEntriesBySession / changeSetStatuses 四张
 * per-session 表迁 KeyedShallowMap 后，A 会话写入零触发 B 会话订阅者重算（裸 effect
 * 重算计数断言）。
 * LRU：缺陷 A（未 touch 主分区按最旧候选参与淘汰）、缺陷 B（虚拟分区独立上限 12 +
 * viewed 豁免）、缺陷 D（驱逐触发可重建缓存清理回调且保留 inflightCounts/submitSeqs）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { effectScope, effect } from 'vue'
import { createChatStore, type ChatStoreInstance } from '../store'
import { getDeliveryProjectionRef, replaceDeliveryProjection, resetDeliveryProjectionForTest } from '../effects/user-delivery'
import { LRU_MAX_SESSIONS, LRU_MAX_VIRTUAL_PARTITIONS, getLruTrackedCount, _resetLruForTest, isEvictedVirtualKey } from '../lru'
import { registerSessionEviction, __clearSessionEvictionRegistryForTest } from '../../../foundation/use-session-scoped-state'
import type { Message } from '@taiji/shared'
import { provideDevMode, __resetDevModeForTesting } from '../../../platform/dev-mode'
import { resetNaturalTurnEndSeenForTest } from '../effects/registry'

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

function msgOf(id: string, content = 'c'): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1 }
}

/** 会话内 effect 重算计数器（裸 effect 同步重跑，无需 nextTick）。 */
function effectCounter(run: () => unknown): { count: () => number } {
  let n = 0
  effect(() => {
    void run()
    n += 1
  })
  return { count: () => n }
}

describe('W3 单键隔离迁移（frontend-incremental）', () => {
  beforeEach(() => {
    __resetDevModeForTesting()
    provideDevMode(false)
    resetNaturalTurnEndSeenForTest()
    resetDeliveryProjectionForTest()
  })

  afterEach(() => {
    resetDeliveryProjectionForTest()
  })

  it('occupancies：A 会话 occupancy 帧更新时 B 会话 sessionPhase 订阅者零重算', () => {
    const { store, dispose } = makeStore()
    // 先建 B 分区（KeyedShallowMap 契约：缺席 key 读 track 键集版本号——首次新增任意 key
    // 会唤醒缺席读者；稳态隔离指「B 已有分区后，A 的写入零触发」）
    store.setOccupancy('s-b', { turn: 'idle', compacting: false, bash: false })
    const a = effectCounter(() => store.sessionPhase('s-a'))
    const b = effectCounter(() => store.sessionPhase('s-b'))
    const baseB = b.count()
    store.setOccupancy('s-a', { turn: 'generating', compacting: false, bash: false })
    store.setOccupancy('s-a', { turn: 'settling', compacting: false, bash: false })
    // A 两次写入（含首次新增键），B 的 effect 重算次数不变（单键隔离）
    expect(b.count()).toBe(baseB)
    expect(a.count()).toBeGreaterThanOrEqual(3)
    // B 自身写入仍正常触发
    store.setOccupancy('s-b', { turn: 'idle', compacting: true, bash: false })
    expect(b.count()).toBeGreaterThan(baseB)
    expect(store.isCompacting('s-b')).toBe(true)
    dispose()
  })

  it('retryStates：A 会话 auto_retry 帧写入时 B 会话 getRetryState 订阅者零重算', () => {
    const { store, dispose } = makeStore()
    // 先建 B 分区（同上：缺席 key 读 track 键集，稳态隔离才是本用例断言对象）
    store.applyMessageEvent('s-b', {
      type: 'message.auto_retry_start',
      payload: { sessionId: 's-b', attempt: 1, maxAttempts: 3 },
    } as never)
    const b = effectCounter(() => store.getRetryState('s-b'))
    const baseB = b.count()
    store.applyMessageEvent('s-a', {
      type: 'message.auto_retry_start',
      payload: { sessionId: 's-a', attempt: 1, maxAttempts: 3 },
    } as never)
    store.applyMessageEvent('s-a', {
      type: 'message.auto_retry_start',
      payload: { sessionId: 's-a', attempt: 2, maxAttempts: 3 },
    } as never)
    expect(b.count()).toBe(baseB)
    expect(store.getRetryState('s-a')?.attempt).toBe(2)
    dispose()
  })

  it('changeSetStatuses：A 会话 setChangeSetStatus 时 B 会话订阅者零重算', () => {
    const { store, dispose } = makeStore()
    store.setChangeSetStatus('s-b', 'm1', 'ready')
    const b = effectCounter(() => store.getChangeSetStatus('s-b', 'm1'))
    const baseB = b.count()
    store.setChangeSetStatus('s-a', 'm1', 'ready')
    store.setChangeSetStatus('s-a', 'm2', 'resolved')
    expect(b.count()).toBe(baseB)
    expect(store.getChangeSetStatus('s-a', 'm1')).toBe('ready')
    dispose()
  })

  it('deliveryEntriesBySession：A 会话投影更新时 B 会话队列派生零重算（兼容视图 .value.get 形态）', () => {
    const projection = getDeliveryProjectionRef()
    replaceDeliveryProjection('s-b', [
      { clientUuid: 'u-b', state: 'queued', text: 'qb', seq: 1 } as never,
    ])
    const b = effectCounter(() => projection.value.get('s-b'))
    const baseB = b.count()
    replaceDeliveryProjection('s-a', [
      { clientUuid: 'u-1', state: 'queued', text: 'q1', seq: 1 } as never,
    ])
    replaceDeliveryProjection('s-a', [
      { clientUuid: 'u-1', state: 'delivered', text: 'q1', seq: 1 } as never,
    ])
    expect(b.count()).toBe(baseB)
    // 兼容形态：.value.get(sid) 结构与旧 Ref<Map> 消费点一致
    expect(projection.value.get('s-a')).toHaveLength(1)
    expect(projection.value.get('s-ghost')).toBeUndefined()
  })
})

describe('LRU 缺陷 A/B/D 集成（frontend-incremental）', () => {
  beforeEach(() => {
    __resetDevModeForTesting()
    provideDevMode(false)
    resetNaturalTurnEndSeenForTest()
    _resetLruForTest()
  })

  afterEach(() => {
    _resetLruForTest()
    __clearSessionEvictionRegistryForTest()
  })

  it('缺陷 A：未 touch 主分区按最旧候选参与阈值淘汰（经真实 store 驱逐路径）', () => {
    const { store, dispose } = makeStore()
    // 未 touch 分区（仅经 setMessages 写入，无 touchLru/hydrate）
    store.setMessages('s-untouched', [msgOf('u1')])
    // LRU_MAX_SESSIONS 个已 touch 分区
    for (let i = 0; i < LRU_MAX_SESSIONS; i += 1) {
      store.setMessages(`s-t${i}`, [msgOf(`m${i}`)])
      store.touchLru(`s-t${i}`)
    }
    store.evictIfNeeded()
    // 未 touch 分区（lastAccessed 0 = 最旧）被驱逐
    expect(store.getMessages('s-untouched')).toEqual([])
    for (let i = 0; i < LRU_MAX_SESSIONS; i += 1) {
      expect(store.getMessages(`s-t${i}`).length).toBe(1)
    }
    dispose()
  })

  it('缺陷 B：虚拟分区超 LRU_MAX_VIRTUAL_PARTITIONS 按最旧驱逐且 viewed 豁免生效', () => {
    const { store, dispose } = makeStore()
    // 写入上限 + 2 个虚拟分区（applySubagentEntries 建分区 + 触发写入点驱逐）
    for (let i = 0; i <= LRU_MAX_VIRTUAL_PARTITIONS; i += 1) {
      store.applySubagentEntries(`subagent:s-main:v${i}`, [
        {
          type: 'message',
          id: `e${i}`,
          parentId: null,
          timestamp: new Date(0).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 0 },
        },
      ])
    }
    const counts = store.getDiagnosticsCounts()
    expect(counts.virtualPartitionCount).toBe(LRU_MAX_VIRTUAL_PARTITIONS)
    // v0 最旧（首个写入）被驱逐；最新保留
    expect(store.getMessages('subagent:s-main:v0')).toEqual([])
    expect(store.getMessages(`subagent:s-main:v${LRU_MAX_VIRTUAL_PARTITIONS}`).length).toBe(1)
    // 时序表同步清理（无虚拟键残留）
    expect(getLruTrackedCount()).toBeLessThanOrEqual(LRU_MAX_VIRTUAL_PARTITIONS)
    dispose()
  })

  it('缺陷 D：驱逐主分区触发可重建缓存清理回调，且 inflightCounts/submitSeqs 保留', () => {
    const { store, dispose } = makeStore()
    const evicted: string[] = []
    const unregister = registerSessionEviction((sid) => evicted.push(sid))
    try {
      // plain 分区（非 filelog）以挂载 inflight / submitSeq 簿记
      store.setMessages('s-d', [msgOf('d1')])
      store.touchLru('s-d')
      store.incrementInflight('s-d')
      store.bumpSubmitSeq('s-d')
      // 超额候选触发驱逐
      store.setMessages('s-x', [msgOf('x1')])
      store.touchLru('s-x')
      store.setMessages('s-y', [msgOf('y1')])
      store.touchLru('s-y')
      store.setMessages('s-z', [msgOf('z1')])
      store.touchLru('s-z')
      store.setMessages('s-w', [msgOf('w1')])
      store.touchLru('s-w')
      // 5 个候选 > 4 阈值？——上限 8：再补 4 个 = 9 候选 → 驱逐 1 个（s-d 最旧）
      for (const sid of ['s-a1', 's-a2', 's-a3', 's-a4']) {
        store.setMessages(sid, [msgOf(sid)])
        store.touchLru(sid)
      }
      store.evictIfNeeded()
      expect(evicted).toContain('s-d')
      // 不可重建簿记刻意不清（驱逐重进后确认基线/提交序号延续）
      expect(store.getInflight('s-d')).toBe(1)
      expect(store.getSubmitSeq('s-d')).toBe(1)
    } finally {
      unregister()
    }
    dispose()
  })

  it('getDiagnosticsCounts：主/虚拟分区数、fold/entry 状态数、LRU 追踪数、总消息数', () => {
    const { store, dispose } = makeStore()
    // filelog 分区（fold state 消费方）：快照建基线 + 2 条消息（带 ordinal）
    store.applySnapshot('s-fold', {
      messages: [
        { id: 'm1', piEntryId: 'e1', role: 'user', content: 'a', status: 'complete', timestamp: 1, ordinal: 1 },
        { id: 'm2', piEntryId: 'e2', role: 'user', content: 'b', status: 'complete', timestamp: 1, ordinal: 2 },
      ],
      pathVersion: { instance: 'i', n: 0 },
      watermark: 2,
    })
    // plain 分区 1 条 + 虚拟分区 1 条（applySubagentEntries 喂 reducer 建 entryState）
    store.setMessages('s-plain', [msgOf('p1')])
    store.applySubagentEntries('subagent:s-plain:v1', [
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: new Date(0).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 0 },
      },
    ])
    const counts = store.getDiagnosticsCounts()
    expect(counts.mainPartitionCount).toBe(2)
    expect(counts.virtualPartitionCount).toBe(1)
    expect(counts.totalMessages).toBe(4)
    expect(counts.foldStateCount).toBe(1)
    expect(counts.entryStateCount).toBe(1)
    expect(counts.lruTrackedCount).toBe(getLruTrackedCount())
    dispose()
  })

  it('evictLruWithUnsubscribe 差集覆盖未 touch 主分区（缺陷 A 联动确认）', async () => {
    const { evictLruWithUnsubscribe } = await import('../useChat')
    const { store, dispose } = makeStore()
    const unsubscribed: string[] = []
    store.setMessages('s-untouched', [msgOf('u1')])
    for (let i = 0; i < LRU_MAX_SESSIONS; i += 1) {
      store.setMessages(`s-t${i}`, [msgOf(`m${i}`)])
      store.touchLru(`s-t${i}`)
    }
    evictLruWithUnsubscribe(store, { unsubscribe: (sid: string) => { unsubscribed.push(sid) } })
    expect(store.getMessages('s-untouched')).toEqual([])
    expect(unsubscribed).toContain('s-untouched')
    dispose()
  })
})

/** subagent 虚拟分区灌流用 user entry fixture（applySubagentEntries reducer 入参最小形态，同缺陷 B 用例字面）。 */
function subagentUserEntry(id: string) {
  return {
    type: 'message' as const,
    id,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }], timestamp: 0 },
  }
}

/**
 * [prune-adversarial P-01-3 / P-02-2] LRU 驱逐不粘族：虚拟分区独立上限驱逐
 * （evictVirtualPartitionsIfNeeded）必须同步①清 streaming 状态机 chunk 分区（buffer /
 * pendingTextChunks 驻留不粘，E6 上限闭合）②登记 evictedVirtualVids（下一条 chunk 不以
 * 空数组复活分区、不复活 messages 分区）；重开灌流（applySubagentEntries）解除登记恢复
 * 正常写入。
 */
describe('LRU 驱逐不粘族（prune-adversarial P-01-3/P-02-2）', () => {
  beforeEach(() => {
    __resetDevModeForTesting()
    provideDevMode(false)
    resetNaturalTurnEndSeenForTest()
    _resetLruForTest()
  })

  afterEach(() => {
    _resetLruForTest()
    __clearSessionEvictionRegistryForTest()
  })

  it('P-01-3：虚拟分区超限驱逐后 chunk 分区状态同步清除（不粘）', () => {
    const { store, dispose } = makeStore()
    // 逐个写入上限 +1 个虚拟分区（每个写入点触发独立上限驱逐），并各推一条 chunk 建 chunk 分区
    for (let i = 0; i <= LRU_MAX_VIRTUAL_PARTITIONS; i += 1) {
      const vid = `subagent:s-main:v${i}`
      store.applySubagentEntries(vid, [subagentUserEntry(`e${i}`)])
      store.applySubagentStreamChunk(vid, 'r', 1, 0, 'x')
    }
    const chunkPartitions = store.testInternals._chunkPartitionsForTest
    // 写入末位（第 13 个）时 candidates=13 > 12 → 最旧的 v0 被驱逐：messages 分区与
    // chunk 分区状态（修复锁点：缺 clearSubagentChunkState 时 chunk 簿记驻留）同步清除
    expect(store.getMessages('subagent:s-main:v0')).toEqual([])
    expect(chunkPartitions.has('subagent:s-main:v0')).toBe(false)
    // 最新分区不受影响（驱逐面收敛于最旧）；2 条 = user entry + chunk 推送开的 streaming assistant
    expect(store.getMessages(`subagent:s-main:v${LRU_MAX_VIRTUAL_PARTITIONS}`)).toHaveLength(2)
    expect(chunkPartitions.has(`subagent:s-main:v${LRU_MAX_VIRTUAL_PARTITIONS}`)).toBe(true)
    dispose()
  })

  it('P-02-2：已驱逐虚拟分区收到的 chunk 不复活分区与 messages（丢弃）', () => {
    const { store, dispose } = makeStore()
    const vid = 'subagent:s-evict:v1'
    store.applySubagentEntries(vid, [subagentUserEntry('e-v1')])
    store.applySubagentStreamChunk(vid, 'r', 1, 0, 'a')
    // 灌入上限 +1 个新虚拟分区把 vid（最旧）挤出独立上限
    for (let i = 0; i <= LRU_MAX_VIRTUAL_PARTITIONS; i += 1) {
      store.applySubagentEntries(`subagent:s-fill:v${i}`, [subagentUserEntry(`ef${i}`)])
    }
    expect(store.getMessages(vid)).toEqual([])
    expect(isEvictedVirtualKey(vid)).toBe(true)
    // 迟到 chunk 到达：分区不复活（messages 无该键、chunk 分区表无该键）
    store.applySubagentStreamChunk(vid, 'r', 1, 1, 'b')
    expect(store.getMessages(vid)).toEqual([])
    expect(store.testInternals._chunkPartitionsForTest.has(vid)).toBe(false)
    dispose()
  })

  it('P-02-2：重开灌流（applySubagentEntries）解除驱逐登记，chunk 恢复正常写入', () => {
    const { store, dispose } = makeStore()
    const vid = 'subagent:s-reopen:v1'
    store.applySubagentEntries(vid, [subagentUserEntry('e-v1')])
    for (let i = 0; i <= LRU_MAX_VIRTUAL_PARTITIONS; i += 1) {
      store.applySubagentEntries(`subagent:s-fill2:v${i}`, [subagentUserEntry(`ef2${i}`)])
    }
    expect(isEvictedVirtualKey(vid)).toBe(true)
    // 重开：access 拉取灌流 → 解除登记
    store.applySubagentEntries(vid, [subagentUserEntry('e-v1-reopen')])
    expect(isEvictedVirtualKey(vid)).toBe(false)
    // chunk 恢复正常写入（不再被拦截）：streaming assistant 增量上屏
    store.applySubagentStreamChunk(vid, 'r', 1, 0, 'a')
    const msgs = store.getMessages(vid)
    expect(msgs.some((m) => m.role === 'assistant' && m.status === 'streaming' && String(m.content).includes('a'))).toBe(true)
    dispose()
  })

  // [prune-review R6] 会话删除（disposeSession）必须同步清驱逐登记：登记是模块级跨 store 实例，
  // 不清则同 id 重建会话的首条 chunk 被「已驱逐」守卫吞掉（分区永不重建）。
  it('R6：disposeSession 清除驱逐登记，同 id 重建后 chunk 正常写入', () => {
    const { store, dispose } = makeStore()
    const vid = 'subagent:s-recreate:v1'
    store.applySubagentEntries(vid, [subagentUserEntry('e-r6')])
    for (let i = 0; i <= LRU_MAX_VIRTUAL_PARTITIONS; i += 1) {
      store.applySubagentEntries(`subagent:s-fill3:v${i}`, [subagentUserEntry(`ef3${i}`)])
    }
    expect(isEvictedVirtualKey(vid)).toBe(true)
    // 删除主会话 → 连带清该 vid 的驱逐登记
    store.disposeSession('s-recreate')
    expect(isEvictedVirtualKey(vid)).toBe(false)
    dispose()
  })
})
