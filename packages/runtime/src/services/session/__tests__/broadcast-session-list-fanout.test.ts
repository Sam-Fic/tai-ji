/**
 * 摘要增量通道频度护栏（E 程序 T2/T3/T11——原 config.sessions 整表广播护栏的契约平移版）。
 *
 * 背景：未读信号（移动壳客户端 diff lastActiveAt 推进 / status 翻转）与列表行状态的
 * 触发源由「config.sessions 整表广播」平移为「session.summary 按会话增量 upsert」
 * （方案 B：publisher 单点投影 + 逐字段 diff 无变化不发）。频度契约（护栏本体）：
 * 每 prompt 受理 + 每回合终态各恰好一帧 upsert，事件边界去重、无定时器合帧、
 * 消息活动不逐帧重播；无 diff 边沿零帧。
 *
 * 覆盖：
 * - 写点①：每次投递受理恰好一次 upsert；两次受理（lastActiveAt 推进）= 两次；
 *   受理后的 pi 消息事件链零 upsert。
 * - 写点②：回合终态恰好一次 upsert；willRetry（attempt 级中间失败）零帧（回合未结束，
 *   终态边沿未发生）；deps 缺席 = no-op。
 * - publisher 无变化不发（F3 防风暴根）：同状态重复边沿零帧；状态变化边沿恰一帧；
 *   removed 帧语义（含 reason / archiveCount）；archivesMeta 边沿（OQ-2）。
 * - git flushAll（F12 简化裁定）：首建帧 + 无变化零帧 + 单会话变化恰好一帧 upsert。
 * - TOPIC_TABLE 防误入（F11 删除裁定 + E5）：session.summary / session.removed /
 *   config.archivesMeta 不在 TOPIC_TABLE / STATE_TYPE_KEY_MAP / STATE_NO_KEY_TOPICS。
 * - 19 触发点映射语义覆盖（T3）：publisher 侧边沿语义表逐行断言（handler/服务层接线
 *   由 transport-bundle-2 / session-manager / archive-bundle / handoff-service 各自
 *   的用例钉住——本表是语义行的单点对账面）。
 *
 * mock 层（零 pi 进程零 token）；装配形态对齐 session-projection-bundle.test.ts 的投递
 * 记录崩溃恢复段（真 registry + MockPiClient）与 session-state-projection.test.ts
 * （projection 直测 env）。真实进程层回归归 e2e-map E2E-DELIVERY-01/02。
 * 运行：cd packages/runtime && npx vitest run broadcast-session-list-fanout
 */


import type { SyncOutboxStorage } from '../outbox-store.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'

/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}


import { describe, expect, it, vi } from 'vitest'
import { createSessionDeliveryRegistry, type SessionDeliveryDeps } from '../session-delivery-registry.js'
import { SessionStateProjection, type SessionStateProjectionDeps } from '../session-state-projection.js'
import { STATE_NO_KEY_TOPICS, STATE_TYPE_KEY_MAP, TOPIC_TABLE } from '../../message-bus/message-bus.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import {
  createSessionSummaryPublisher,
  type SessionSummaryPublisher,
} from '../session-summary-publisher.js'
import type { ServerMessage, SessionStatus, SessionSummary } from '@taiji/shared'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'

/** 短轮询等待（谓词命中即返；超时 2s 显式失败，防静默悬挂）。 */
async function until(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - start > 2_000) throw new Error(`until timeout: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** MockPiClient：registry 消费的 IPiEngine 窄接口替身（prompt 立即受理）。 */
class MockPiClient {
  eventListener: ((event: unknown) => void) | undefined

  async prompt(): Promise<unknown> {
    return { data: {} }
  }

  async getEntries(): Promise<unknown> {
    return { data: { entries: [] } }
  }

  async getCommands(): Promise<unknown[]> {
    return []
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.eventListener = listener
    return () => {}
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    return { steering: [], followUp: [] }
  }
}

function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}

// ── publisher harness：views/status 共享面（registry/projection 与投影读同一真值）────

interface PublisherHarness {
  publisher: SessionSummaryPublisher
  frames: ServerMessage[]
  summaryFrames(): Array<ServerMessage<'session.summary'>>
  removedFrames(): Array<ServerMessage<'session.removed'>>
  /** 注册表视图面（registry markSessionActive 直改 view.lastActiveAt → 投影读同值）。 */
  views: Map<string, IManagedSessionView>
  /** 列表 status 面（用例直接改写模拟终态翻转）。 */
  status: Map<string, SessionStatus>
  seed(sid: string, status?: SessionStatus): void
}

function makePublisherHarness(): PublisherHarness {
  const frames: ServerMessage[] = []
  const views = new Map<string, IManagedSessionView>()
  const status = new Map<string, SessionStatus>()
  const publisher = createSessionSummaryPublisher({
    getSessionView: (sid) => views.get(sid),
    buildActiveSummary: (sid) => {
      const view = views.get(sid)
      const st = status.get(sid)
      if (view === undefined || st === undefined) return undefined
      return { id: sid, label: view.label, cwd: view.cwd, status: st, lastActiveAt: view.lastActiveAt }
    },
    buildScannedSummary: () => undefined,
    listAllSidebarSummaries: () => [...views.keys()]
      .filter((sid) => status.has(sid))
      .map((sid) => {
        const view = views.get(sid)!
        return { id: sid, label: view.label, cwd: view.cwd, status: status.get(sid)!, lastActiveAt: view.lastActiveAt }
      }),
    broadcast: (msg) => frames.push(msg),
    nextPushId: () => `push-${frames.length}`,
    getArchiveCount: () => 1,
  })
  return {
    publisher,
    frames,
    summaryFrames: () => frames.filter((m): m is ServerMessage<'session.summary'> => m.type === 'session.summary'),
    removedFrames: () => frames.filter((m): m is ServerMessage<'session.removed'> => m.type === 'session.removed'),
    views,
    status,
    seed(sid: string, statusValue?: SessionStatus) {
      views.set(sid, makeView(sid))
      if (statusValue !== undefined) status.set(sid, statusValue)
    },
  }
}

/** 写点①装配：单 session registry + publisher 通道（notifySummaryUpsert 转发）。 */
function makeDeliveryEnv(harness: PublisherHarness) {
  harness.seed('s1', 'idle')
  const client = new MockPiClient()
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => harness.views.get(sid),
    ensureActive: async () => client as unknown as IPiEngine,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: () => {},
    getMessageBus: () => null,
    outboxStore: memOutboxStore(),
    notifySummaryUpsert: (sid) => harness.publisher.notifySessionChanged(sid, 'delivery-accepted'),
  }
  const registry = createSessionDeliveryRegistry(deps)
  return { registry, client }
}

describe('§6.3 fallback 写点①（契约平移）：prompt 受理每边沿一帧 upsert、消息活动零重播', () => {
  it('两条 prompt 受理 = 恰好两次 upsert（lastActiveAt 推进 → diff 命中）', async () => {
    const harness = makePublisherHarness()
    const { registry } = makeDeliveryEnv(harness)
    registry.submit('s1', { content: 'first prompt' })
    await until(() => harness.summaryFrames().length >= 1, 'first accept upsert')
    expect(harness.summaryFrames()).toHaveLength(1)
    expect(harness.summaryFrames()[0]!.payload.sessionId).toBe('s1')

    registry.submit('s1', { content: 'second prompt' })
    await until(() => harness.summaryFrames().length >= 2, 'second accept upsert')
    expect(harness.summaryFrames()).toHaveLength(2)
    registry.disposeAll()
  })

  it('受理后的 pi 消息事件链不触发 upsert（无逐帧重播）', async () => {
    const harness = makePublisherHarness()
    const { registry, client } = makeDeliveryEnv(harness)
    registry.submit('s1', { content: 'streaming prompt' })
    await until(() => harness.summaryFrames().length >= 1, 'accept upsert')
    // 模拟回合推进的 pi 事件流：事件链无任何摘要边沿——upsert 只发生在受理与终态两个
    // 事件边界（turn 维 occupancy 转移不进列表谓词，design 显式不做表登记）。
    client.eventListener?.({ type: 'message_start', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'message_update', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'message_end', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'agent_end', stopReason: 'turnEnd' })
    // microtask 排空后仍停在受理那一帧
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(harness.summaryFrames()).toHaveLength(1)
    registry.disposeAll()
  })

  it('deps 缺席 notifySummaryUpsert = no-op（既有测试装配零变化）', async () => {
    const views = new Map<string, IManagedSessionView>()
    views.set('s1', makeView('s1'))
    const deps: SessionDeliveryDeps = {
      getSession: (sid) => views.get(sid),
      ensureActive: async () => new MockPiClient() as unknown as IPiEngine,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
    }
    const registry = createSessionDeliveryRegistry(deps)
    registry.submit('s1', { content: 'legacy assembly' })
    await until(() => registry.entries('s1')?.active.every((e) => e.attempted === true) ?? false, 'attempted in-flight')
    registry.disposeAll()
  })
})

/** 写点②装配：projection 直测 env（形态对齐 session-state-projection.test.ts）。 */
function makeProjectionEnv(harness: PublisherHarness) {
  harness.seed('s1', 'idle')
  const deps: SessionStateProjectionDeps = {
    pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
    getSession: (sessionId) => harness.views.get(sessionId),
    hasSession: (sessionId) => harness.views.has(sessionId),
    getMessageBus: () => new MessageBus(),
    fetchContext: vi.fn(async () => null),
    persistSessionOutcome: vi.fn(),
    tryPersistProjectBinding: vi.fn(),
    notifyTurnEndUpsert: (sessionId) => harness.publisher.notifySessionChanged(sessionId, 'turn-end'),
  }
  return { projection: new SessionStateProjection(deps), deps }
}

describe('§6.3 fallback 写点②（契约平移）：回合终态每边沿一帧 upsert、attempt 级失败零帧', () => {
  it('回合终态（willRetry 缺省）恰好一次 upsert；新回合终态再一帧', () => {
    const harness = makePublisherHarness()
    const { projection } = makeProjectionEnv(harness)
    // 第一回合终态：投影状态翻 done → diff 命中 → 恰好一帧
    harness.status.set('s1', 'done')
    projection.handleTurnEndSideEffects('s1')
    expect(harness.summaryFrames()).toHaveLength(1)
    expect(harness.summaryFrames()[0]!.payload.session.status).toBe('done')
    // 同状态重入（无 diff）：零帧——频度契约的负向半边由 publisher 无变化不发承担
    projection.handleTurnEndSideEffects('s1')
    expect(harness.summaryFrames()).toHaveLength(1)
    // 新回合终态：状态翻转 error → 恰好再一帧
    harness.status.set('s1', 'error')
    projection.handleTurnEndSideEffects('s1', 'error')
    expect(harness.summaryFrames()).toHaveLength(2)
  })

  it('willRetry=true（attempt 级中间失败）不写终态也不发 upsert', () => {
    const harness = makePublisherHarness()
    const { projection, deps } = makeProjectionEnv(harness)
    projection.handleTurnEndSideEffects('s1', 'error', true)
    expect(harness.summaryFrames()).toHaveLength(0)
    expect(deps.persistSessionOutcome).not.toHaveBeenCalled()
  })

  it('deps 缺席 notifyTurnEndUpsert = no-op（既有装配零变化）', () => {


    const sessions = new Map<string, IManagedSessionView>([['s1', makeView('s1')]])
    const deps: SessionStateProjectionDeps = {
      pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
      getSession: (sessionId) => sessions.get(sessionId),
      hasSession: (sessionId) => sessions.has(sessionId),
      getMessageBus: () => new MessageBus(),
      fetchContext: vi.fn(async () => null),
      persistSessionOutcome: vi.fn(),
      tryPersistProjectBinding: vi.fn(),
    }
    const projection = new SessionStateProjection(deps)
    expect(() => projection.handleTurnEndSideEffects('s1')).not.toThrow()
  })
})

describe('SessionSummaryPublisher：diff / 无变化不发 / removed / archivesMeta（T3 语义行对账）', () => {
  it('无变化边沿零帧（F3 防风暴根）；状态变化边沿恰一帧', () => {
    const harness = makePublisherHarness()
    harness.seed('s1', 'idle')
    const { publisher } = harness
    publisher.notifySessionChanged('s1', 'structural')
    expect(harness.summaryFrames()).toHaveLength(1) // 首个边沿：缓存空 = 必发（进程重启语义）
    publisher.notifySessionChanged('s1', 'structural')
    expect(harness.summaryFrames()).toHaveLength(1) // 同状态：无变化不发
    harness.status.set('s1', 'done')
    publisher.notifySessionChanged('s1', 'turn-end')
    expect(harness.summaryFrames()).toHaveLength(2) // 状态变化：diff 命中
  })

  it('session.removed 帧：reason 封闭枚举 + archiveCount 伴随（archived/purged 边沿）+ 缓存条目删除', () => {
    const harness = makePublisherHarness()
    harness.seed('s1', 'idle')
    const { publisher } = harness
    publisher.notifySessionChanged('s1', 'structural')
    expect(harness.summaryFrames()).toHaveLength(1)
    publisher.notifySessionRemoved('s1', 'archived', 3)
    const removed = harness.removedFrames()[0]
    expect(removed?.payload).toEqual({ sessionId: 's1', reason: 'archived', archiveCount: 3 })
    // 缓存条目已删：同 id 边沿重新 upsert（removed 后复活语义，T7 前置）
    publisher.notifySessionChanged('s1', 'structural')
    expect(harness.summaryFrames()).toHaveLength(2)
  })

  it('deleteByCwd 批量 removed：逐会话一帧', () => {
    const harness = makePublisherHarness()
    harness.seed('a', 'idle')
    harness.seed('b', 'idle')
    const { publisher } = harness
    publisher.notifySessionsRemoved(['a', 'b'], 'deleteByCwd')
    const removeds = harness.removedFrames()
    expect(removeds).toHaveLength(2)
    expect(removeds.map((m) => m.payload.sessionId).sort()).toEqual(['a', 'b'])
    expect(removeds.every((m) => m.payload.reason === 'deleteByCwd')).toBe(true)
  })

  it('config.archivesMeta 边沿（OQ-2）：恰一帧 + 无 summary（触发点 #13 列表内容零变化）', () => {
    const harness = makePublisherHarness()
    let archiveCount = 5
    const publisher: SessionSummaryPublisher = createSessionSummaryPublisher({
      getSessionView: () => undefined,
      buildActiveSummary: () => undefined,
      buildScannedSummary: () => undefined,
      listAllSidebarSummaries: () => [],
      getArchiveCount: () => archiveCount,
      broadcast: (msg) => harness.frames.push(msg),
      nextPushId: () => `push-${harness.frames.length}`,
    })
    publisher.notifyArchivesMeta('archive')
    const meta = harness.frames.find((m): m is ServerMessage<'config.archivesMeta'> => m.type === 'config.archivesMeta')
    expect(meta?.payload).toEqual({ archiveCount: 5 })
    expect(harness.summaryFrames()).toHaveLength(0)
    // 压缩结束边沿再发一次（staging/archived 两态同计 → 值不变仍发，信号帧语义）
    publisher.notifyArchivesMeta('archive')
    expect(harness.frames.filter((m) => m.type === 'config.archivesMeta')).toHaveLength(2)
    void archiveCount
  })

  it('per-notify 异常隔离：build 抛错不上抛不产生帧（事件链保护）', () => {
    const frames: ServerMessage[] = []
    const publisher = createSessionSummaryPublisher({
      getSessionView: () => makeView('s1'),
      buildActiveSummary: () => { throw new Error('projection exploded') },
      buildScannedSummary: () => undefined,
      listAllSidebarSummaries: () => [],
      broadcast: (msg) => frames.push(msg),
      nextPushId: () => 'push-1',
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => publisher.notifySessionChanged('s1', 'turn-end')).not.toThrow()
    expect(frames).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('两路径投影：注册表不在册 → scanned 路径兜底（收割/冷会话 upsert 形态）', () => {
    const frames: ServerMessage[] = []
    const scannedSummary: SessionSummary = { id: 'cold', label: 'cold', cwd: '/tmp', status: 'stopped', lastActiveAt: 1 }
    const publisher = createSessionSummaryPublisher({
      getSessionView: () => undefined,
      buildActiveSummary: () => { throw new Error('registry path must not be hit for unregistered session') },
      buildScannedSummary: (sid) => (sid === 'cold' ? scannedSummary : undefined),
      listAllSidebarSummaries: () => [],
      broadcast: (msg) => frames.push(msg),
      nextPushId: () => 'push-1',
    })
    publisher.notifySessionChanged('cold', 'terminal')
    const frame = frames.find((m): m is ServerMessage<'session.summary'> => m.type === 'session.summary')
    expect(frame?.payload.session.status).toBe('stopped')
    // 查无条目（延迟落盘窗口）：静默跳过零帧
    publisher.notifySessionChanged('unknown', 'terminal')
    expect(frames).toHaveLength(1)
  })

  it('注册表命中：buildSummary 走 buildActiveSummary 返回（scanned 路径零调用），build 无产出时静默零帧', () => {
    const activeSummary: SessionSummary = { id: 'live', label: 'live', cwd: '/tmp', status: 'idle', lastActiveAt: 7 }
    const buildScannedSummary = vi.fn(() => {
      throw new Error('scanned path must not be hit for registered session')
    })
    let buildCalls = 0
    const frames: ServerMessage[] = []
    const publisher = createSessionSummaryPublisher({
      getSessionView: () => makeView('live'),
      // 首调返回 summary；次调返回 undefined（在册但投影竞态窗口形态）
      buildActiveSummary: () => (buildCalls++ === 0 ? activeSummary : undefined),
      buildScannedSummary,
      listAllSidebarSummaries: () => [],
      broadcast: (msg) => frames.push(msg),
      nextPushId: () => 'push-1',
    })
    publisher.notifySessionChanged('live', 'structural')
    const frame = frames.find((m): m is ServerMessage<'session.summary'> => m.type === 'session.summary')
    expect(frame?.payload.session).toEqual(activeSummary)
    expect(buildScannedSummary).not.toHaveBeenCalled()
    // 注册表命中但 buildActiveSummary 无产出（竞态窗口）：不回退 scanned 路径，静默零帧
    publisher.notifySessionChanged('live', 'structural')
    expect(frames).toHaveLength(1)
    expect(buildScannedSummary).not.toHaveBeenCalled()
  })

  it('notifySessionsChanged 批量：逐 sid 各一帧（deleteByCwd / 收割批形态）', () => {
    const harness = makePublisherHarness()
    harness.seed('m1', 'idle')
    harness.seed('m2', 'idle')
    harness.publisher.notifySessionsChanged(['m1', 'm2'], 'structural')
    const sids = harness.summaryFrames().map((m) => m.payload.sessionId)
    expect(sids).toEqual(['m1', 'm2'])
  })

  it('best-effort 出站隔离：broadcast 抛错时 removed / flushAll / archivesMeta 均不上抛且 warn 出声', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const summary: SessionSummary = { id: 's1', label: 's1', cwd: '/tmp', status: 'idle', lastActiveAt: 1 }
      const publisher = createSessionSummaryPublisher({
        getSessionView: () => makeView('s1'),
        buildActiveSummary: () => summary,
        buildScannedSummary: () => undefined,
        listAllSidebarSummaries: () => [summary],
        getArchiveCount: () => 2,
        broadcast: () => { throw new Error('socket exploded') },
        nextPushId: () => 'push-1',
      })
      expect(() => publisher.notifySessionRemoved('s1', 'purged')).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(
        '[session-summary-publisher] notifySessionRemoved failed (non-blocking, sid=s1, reason=purged):',
        expect.any(Error),
      )
      expect(() => publisher.flushAll()).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(
        '[session-summary-publisher] flushAll failed (non-blocking):',
        expect.any(Error),
      )
      expect(() => publisher.notifyArchivesMeta('archive')).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(
        '[session-summary-publisher] notifyArchivesMeta failed (non-blocking, source=archive):',
        expect.any(Error),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('git flushAll（触发点 #10，F12 简化裁定）：首建帧 + 无变化零帧 + 变化恰一帧', () => {
  it('T11：全表首建 → 无变化零帧 → 单会话变化恰好一帧 upsert', () => {
    const harness = makePublisherHarness()
    harness.seed('a', 'idle')
    harness.seed('b', 'idle')
    const { publisher, views } = harness
    // 首次 flushAll（缓存空）= 全表首建帧
    publisher.flushAll()
    expect(harness.summaryFrames()).toHaveLength(2)
    // 无变化再 flush：零帧
    publisher.flushAll()
    expect(harness.summaryFrames()).toHaveLength(2)
    // 单会话变化（git 边沿场景 = branch 字段变化；harness 以 lastActiveAt 维承载 diff 面）：
    // 恰好一帧 upsert
    const viewA = views.get('a')!
    views.set('a', { ...viewA, lastActiveAt: viewA.lastActiveAt + 1000 })
    publisher.flushAll()
    expect(harness.summaryFrames()).toHaveLength(3)
    const last = harness.summaryFrames().at(-1)
    expect(last?.payload.sessionId).toBe('a')
  })
})

describe('E5 防误入 bus（F11 删除裁定）：三类型不在 TOPIC_TABLE / STATE_TYPE_KEY_MAP / STATE_NO_KEY_TOPICS', () => {
  const FORBIDDEN = ['session.summary', 'session.removed', 'config.archivesMeta']

  it('TOPIC_TABLE 零登记（不入 bus 即无快照键：不占 seq、不入 ring、不入 stateSnapshot）', () => {
    for (const type of FORBIDDEN) {
      expect(type in TOPIC_TABLE).toBe(false)
    }
  })

  it('STATE_TYPE_KEY_MAP / STATE_NO_KEY_TOPICS 零登记', () => {
    for (const type of FORBIDDEN) {
      expect(type in STATE_TYPE_KEY_MAP).toBe(false)
      expect(STATE_NO_KEY_TOPICS.has(type)).toBe(false)
    }
  })
})

describe('19 触发点映射语义表（T3 对账面：publisher 侧边沿语义逐行）', () => {
  it('映射表语义行：upsert 边沿集合与 removed 边沿集合的帧语义分行断言', () => {
    const harness = makePublisherHarness()
    harness.seed('sess-create', 'idle')
    harness.seed('sess-turn', 'idle')
    harness.seed('sess-rename', 'idle')
    harness.seed('sess-archive', 'idle')
    const { publisher } = harness
    // upsert 族（#1 create / #2 restore / #3 fork / #6 rename / #7 setProject / #8 import /
    // #9 agent-create / #11 handoff 双 upsert / #14 unarchive / #16 turn-end / #17 #18 受理 /
    // N1 counts / N2 pendingUi / N3 收割 / N4 reattach-skip / M2 dead）：同一出口
    // notifySessionChanged——逐边沿 ≤1 帧。
    for (const sid of ['sess-create', 'sess-turn', 'sess-rename']) {
      publisher.notifySessionChanged(sid, 'structural')
    }
    expect(harness.summaryFrames()).toHaveLength(3)
    // removed 族（#4 delete / #5 deleteByCwd / #12 archive / #15 purge）：同一出口
    // notifySessionRemoved——reason 封闭枚举分行。
    publisher.notifySessionRemoved('sess-archive', 'archived', 1)
    expect(harness.removedFrames()[0]?.payload.reason).toBe('archived')
    // 无帧族（#13 压缩完成 → archivesMeta 承载；R 拉取快照 → 不经 publisher）：
    publisher.notifyArchivesMeta('archive')
    expect(harness.frames.some((m) => m.type === 'config.archivesMeta')).toBe(true)
    // runtime 侧零整表帧产出（publisher 出站唯一形态 = broker.broadcast 增量帧，
    // 静态防线 scripts/check-summary-channel.mjs 对任意大小写 broadcastSessionList 零豁免）
    expect(harness.frames.filter((m) => m.type === 'config.sessions')).toHaveLength(0)
  })
})
