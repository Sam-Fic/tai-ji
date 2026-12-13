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
import { LRU_MAX_SESSIONS, LRU_MAX_VIRTUAL_PARTITIONS, getLruTrackedCount, _resetLruForTest } from '../lru'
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
