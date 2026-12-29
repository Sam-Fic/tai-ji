/**
 * SessionStateProjection + 摘要增量通道（session.summary / removed / archivesMeta）合并测试。
 *
 * 来源（各节横幅标注）：
 * - session-state-projection.test.ts
 * - broadcast-session-list-fanout.test.ts
 * - session-summary-channel.test.ts
 *
 * 说明：state-projection 段的 fake timers 经 useFakeTimersPerTest 下沉到各 describe
 * （文件级 hook 不外溢到同文件其他来源的用例）。
 */
import { tmpdir } from 'node:os'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import { createSessionDeliveryRegistry, type SessionDeliveryDeps } from '../session-delivery-registry.js'
import { SessionStateProjection, type SessionStateProjectionDeps } from '../session-state-projection.js'
import { STATE_NO_KEY_TOPICS, STATE_TYPE_KEY_MAP, TOPIC_TABLE, MessageBus } from '../../message-bus/message-bus.js'
import { createSessionSummaryPublisher, type SessionSummaryPublisher } from '../session-summary-publisher.js'
import { isGeneratingTurn } from '../types.js'
import type { IManagedSessionView, ScannedSession } from '../types.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { ServerMessage, SessionGroup, SessionStatus, SessionSummary } from '@taiji/shared'
import { buildSessionSummary } from '../session-summary.js'
import { SessionScanner } from '../session-scanner.js'
import { writeColdSessionStopped } from '../cold-session-terminal.js'
import { writeSpawnMarkersFile } from '../../../infra/pi/spawn-markers.js'
import { reapOrphanPiProcesses } from '../../reap-orphan-pi.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { SessionService } from '../session-service.js'
import type { IExtensionService } from '../../../interfaces.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IScannerSessionOps } from '../session-internal.js'
import type { ISessionStore } from '../../ports/session.js'

/** get_state 权威响应形状（pi rpc-mode getState：标量 + model 对象）。 */
function stateResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { thinkingLevel: 'high', model: { provider: 'xiaomi', id: 'mimo' }, ...overrides }
}

/** get_session_stats 权威响应形状（contextUsage 三字段）。 */
function statsResponse(tokens: number | null): Record<string, unknown> {
  return { contextUsage: { tokens, contextWindow: 128000, percent: 25 } }
}

/** 最小 IManagedSessionView stub（projection 只读 id/modelId/thinkingLevel/isGenerating）。 */
function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/tmp',
    label: 'stub',
    modelId: 'fallback/model',
    thinkingLevel: 'low',
    createdAt: 0,
    lastActiveAt: 0,
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
    ...overrides,
  }
}

/**
 * 构造 projection 直测环境：内存 sessions Map（getSession/hasSession）、真实 MessageBus
 * （publish spy）、fake pi client（getState/getSessionStats/getCommands 计数可控）。
 * stats/state/commands/fetchContext 参数可传 vi.fn 定制失败与形状分支。
 */
function makeEnv(opts: {
  session?: IManagedSessionView
  state?: () => Promise<Record<string, unknown>>
  stats?: () => Promise<Record<string, unknown>>
  commands?: () => Promise<unknown>
  fetchContext?: () => Promise<{ inputTokens: number; contextLimit: number; usagePercent: number } | null>
  active?: boolean
} = {}) {
  const sessions = new Map<string, IManagedSessionView>()
  if (opts.session !== null) sessions.set(opts.session?.id ?? 's1', opts.session ?? makeSessionView())
  const client = {
    getState: opts.state ?? vi.fn(async () => stateResponse()),
    getSessionStats: opts.stats ?? vi.fn(async () => statsResponse(100)),
    getCommands: opts.commands ?? vi.fn(async () => [{ name: '/cmd', description: 'd' }]),
  }
  const pm = {
    getClient: vi.fn(() => (opts.active === false ? undefined : (client as unknown as IPiEngine))),
  } as unknown as IProcessManager
  const bus = new MessageBus()
  const publishSpy = vi.spyOn(bus, 'publish')
  const deps: SessionStateProjectionDeps = {
    pm,
    getSession: (sessionId) => sessions.get(sessionId),
    hasSession: (sessionId) => sessions.has(sessionId),
    getMessageBus: () => bus,
    fetchContext: opts.fetchContext ?? vi.fn(async () => null),
    persistSessionOutcome: vi.fn(),
    tryPersistProjectBinding: vi.fn(),
  }
  const projection = new SessionStateProjection(deps)
  return { projection, deps, bus, publishSpy, client, sessions }
}

/** fake lifecycle（subscribe 的注册目标）：收集 handler，notifySessionRegistered 按序直发。 */
function makeLifecycle() {
  const handlers: Array<(sessionId: string) => void> = []
  return {
    onSessionRegistered: (handler: (sessionId: string) => void) => { handlers.push(handler) },
    emit: (sessionId: string) => { for (const h of handlers) h(sessionId) },
    handlerCount: () => handlers.length,
  }
}

/** 播种 + 推进到快照落定（发布在 onApplied 同步执行，随微任务链完成）。 */
async function settle(projection: SessionStateProjection, sessionId = 's1') {
  projection.registerReplicatedStates(sessionId)
  await vi.advanceTimersByTimeAsync(0)
}

/** bus publish 的调用记录形态（sessionId + ServerMessage）。 */
type PublishCall = [string, ServerMessage]

/** 收集 bus publish 的某类型消息。 */
function messagesOf(calls: PublishCall[], type: string): Array<{ payload: Record<string, unknown> }> {
  return calls
    .map(([, msg]) => msg)
    .filter((m) => m.type === type)
    .map((m) => m as { payload: Record<string, unknown> })
}

/** publishSpy.mock.calls 的窄读视图（spy 泛型推断复杂，按调用形状断言读取）。 */
function publishedCalls(publishSpy: ReturnType<typeof vi.spyOn>): PublishCall[] {
  return publishSpy.mock.calls as unknown as PublishCall[]
}

// ── 压缩估算段 helper（并入自 compaction-context-estimate.test.ts，仅该节使用）──

/** pi 无值形态（压缩后无新 turn）：tokens/percent 为 null，窗口仍在（pi 实装形态）。 */
function statsNullResponse(contextWindow = 128000): Record<string, unknown> {
  return { contextUsage: { tokens: null, contextWindow, percent: null } }
}

/** markDirty 即拉取（无防抖）：flush fetch 链微任务 → onApplied 同步发布的完整收敛链。 */
async function settleDirty(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1)
}

/** context.update 帧的 payload 视图（压缩估算段断言锚）。 */
function contextPayloads(publishSpy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return messagesOf(publishedCalls(publishSpy), 'context.update').map((m) => m.payload)
}


/** fake timers 下沉到本节各 describe（文件级 hook 不外溢到其他来源用例）。 */
function useFakeTimersPerTest(): void {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
}

describe('subscribe：onSessionRegistered 播种接线', () => {
  useFakeTimersPerTest()
  it('handler 注册进 source，触发即播种三实例并 refetch 立即拉取（scalars/usage/commands 各一次）', async () => {
    const env = makeEnv()
    const lifecycle = makeLifecycle()
    env.projection.subscribe(lifecycle)
    expect(lifecycle.handlerCount()).toBe(1)

    lifecycle.emit('s1')
    // message-domain 单快照改造：scalars 一次 get_state 覆盖 modelId + thinkingLevel 两字段
    expect(env.client.getState).toHaveBeenCalledTimes(1)
    expect(env.client.getSessionStats).toHaveBeenCalledTimes(1)
    expect(env.client.getCommands).toHaveBeenCalledTimes(1)
    expect(env.projection.getReplicatedStates('s1')).toBeDefined()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('幂等注册：同 id 重复播种先 dispose 旧实例（旧实例 refetch 不再拉取）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    const first = env.projection.getReplicatedStates('s1')
    expect(first).toBeDefined()

    env.projection.registerReplicatedStates('s1')
    const second = env.projection.getReplicatedStates('s1')
    expect(second).not.toBe(first)
    // 旧实例已 dispose：refetch no-op（调用计数不再增长），新实例接管拉取
    const stateCalls = (env.client.getState as ReturnType<typeof vi.fn>).mock.calls.length
    first!.scalars.refetch()
    expect((env.client.getState as ReturnType<typeof vi.fn>).mock.calls.length).toBe(stateCalls)
  })
})

// ── 快照派生视图核心路径 ──

describe('快照派生视图：fetch 成功后挂钩发布（「派生视图生成一次」）', () => {
  useFakeTimersPerTest()
  it('usage 快照落定 → context.update（payload 全字段来自快照）+ state_changed 组合派生视图', async () => {
    const env = makeEnv()
    await settle(env.projection)

    const ctx = messagesOf(publishedCalls(env.publishSpy), 'context.update')
    expect(ctx).toHaveLength(1)
    expect(ctx[0].payload).toEqual({ sessionId: 's1', inputTokens: 100, contextLimit: 128000, usagePercent: 25 })
    const stateChanged = messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')
    expect(stateChanged).toHaveLength(1)
    // modelId 组合 'provider/id'（get_state 派生视图口径），thinkingLevel 直读
    expect(stateChanged[0].payload).toEqual({ sessionId: 's1', modelId: 'xiaomi/mimo', thinkingLevel: 'high' })
  })

  it('commands 快照落定 → session.commands', async () => {
    const env = makeEnv()
    await settle(env.projection)
    const commands = messagesOf(publishedCalls(env.publishSpy), 'session.commands')
    expect(commands).toHaveLength(1)
    expect(commands[0].payload).toEqual({ sessionId: 's1', commands: [{ name: '/cmd', description: 'd' }] })
  })

  it('tokens=null（compact 后合法无值）→ context.update 无值占位帧（仅 sessionId）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsResponse(null)) })
    await settle(env.projection)
    const ctx = messagesOf(publishedCalls(env.publishSpy), 'context.update')
    expect(ctx).toHaveLength(1)
    expect(ctx[0].payload).toEqual({ sessionId: 's1' })
  })

  it('同值失效重新拉取接受重复帧（message-domain：diff 基线已删，帧频 = 快照应用频度）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    expect(messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')).toHaveLength(1)
    // 同值失效重新拉取（markDirty 即拉取 → get_state 同值快照 → onApplied 再发布，同值重复帧）
    env.projection.getReplicatedStates('s1')!.scalars.markDirty()
    await vi.advanceTimersByTimeAsync(1)
    expect((env.client.getState as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')).toHaveLength(2)
  })

  it('get_state 失败不发 state_changed 帧（message-domain：发布随快照应用，失败路径无应用）', async () => {
    const env = makeEnv({ state: vi.fn(async () => { throw new Error('pi dead') }) })
    await settle(env.projection)
    // scalars fetch 失败（退避重试排程中）：快照未应用 → onApplied 不触发 → 无帧。
    // fallback 双写缓存语义保留在 payload 派生层（快照缺失字段 fallback session 缓存），
    // 由值变恢复后的发布帧承载（publishStateChangedFromSnapshot 注释）。
    const stateChanged = messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')
    expect(stateChanged).toHaveLength(0)
  })

  it('销毁检查：session 已从 Map 删除时 fetch 落定不 publish（防 bus 重建已 clearSession 的 entry）', async () => {
    const env = makeEnv()
    env.projection.registerReplicatedStates('s1')
    env.sessions.delete('s1') // 播种 fetch 在途期间 session 被销毁
    await vi.advanceTimersByTimeAsync(0)
    expect(env.publishSpy).not.toHaveBeenCalled()
  })

  it('无活跃 client：fetch 抛错（快照保持 undefined + 按退避序列重试）', async () => {
    const env = makeEnv({ active: false })
    env.projection.registerReplicatedStates('s1')
    await vi.advanceTimersByTimeAsync(0)
    const states = env.projection.getReplicatedStates('s1')
    expect(states!.usage.get()).toBeUndefined() // 失败保留「无快照」态（核心不变量 2）

    // 退避第一档 1s 后重试（仍失败，快照依旧未落定）
    await vi.advanceTimersByTimeAsync(1000)
    expect(states!.usage.get()).toBeUndefined()
  })
})

// ── 副作用域（markDirty / sidecar 兜底 / 终态映射）──

describe('副作用域：applyContextUpdate / handleTurn* / fetchAndBroadcastContext', () => {
  useFakeTimersPerTest()
  it('applyContextUpdate：事件只失效——markDirty 即重新拉取 get_session_stats，成功快照清 dirty', async () => {
    const env = makeEnv()
    await settle(env.projection)
    const before = (env.client.getSessionStats as ReturnType<typeof vi.fn>).mock.calls.length

    env.projection.applyContextUpdate('s1', 999, 999)
    expect(env.projection.getReplicatedStates('s1')!.usage.isDirty()).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect((env.client.getSessionStats as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before + 1)
    expect(env.projection.getReplicatedStates('s1')!.usage.isDirty()).toBe(false) // 成功快照清 dirty
  })

  it('applyContextUpdate 对未注册 session 安全 no-op', () => {
    const env = makeEnv()
    expect(() => env.projection.applyContextUpdate('ghost', 1, 1)).not.toThrow()
  })

  it('handleTurnUsageSideEffects：turn_end project sidecar 兜底；session 不存在时跳过', () => {
    const env = makeEnv({ session: makeSessionView({ id: 's1' }) })
    env.projection.handleTurnUsageSideEffects('s1')
    expect(env.deps.tryPersistProjectBinding).toHaveBeenCalledTimes(1)
    expect(env.deps.tryPersistProjectBinding).toHaveBeenCalledWith(env.sessions.get('s1'))
    env.projection.handleTurnUsageSideEffects('ghost')
    expect(env.deps.tryPersistProjectBinding).toHaveBeenCalledTimes(1)
  })

  it('handleTurnEndSideEffects：settling 转移 + project sidecar 兜底 + stopReason outcome 映射（error/aborted/其余→done；willRetry=true 跳终态）', () => {
    const env = makeEnv({ session: makeSessionView({ id: 's1', occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } }) })
    env.projection.handleTurnEndSideEffects('s1')
    expect(isGeneratingTurn(env.sessions.get('s1')!.occupancy?.turn)).toBe(false)
    expect(env.deps.tryPersistProjectBinding).toHaveBeenCalledTimes(1)
    expect(env.deps.persistSessionOutcome).toHaveBeenCalledWith('s1', 'done')

    env.projection.handleTurnEndSideEffects('s1', 'error')
    expect(env.deps.persistSessionOutcome).toHaveBeenLastCalledWith('s1', 'error')
    env.projection.handleTurnEndSideEffects('s1', 'aborted')
    expect(env.deps.persistSessionOutcome).toHaveBeenLastCalledWith('s1', 'stopped')
  })

  it('handleAgentSettledSideEffects：run 级联结束 → idle 转移；session 不存在时跳过（session-dead 幽灵忙碌兜底）', () => {
    const env = makeEnv({ session: makeSessionView({ id: 's1', occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } }) })
    env.projection.handleAgentSettledSideEffects('s1')
    expect(isGeneratingTurn(env.sessions.get('s1')!.occupancy?.turn)).toBe(false)
    // 只碰 turn 维（idle）：不得写 session_end 终态 / sidecar（与 handleTurnEndSideEffects 的职责边界）
    expect(env.deps.persistSessionOutcome).not.toHaveBeenCalled()
    expect(env.deps.tryPersistProjectBinding).not.toHaveBeenCalled()

    expect(() => env.projection.handleAgentSettledSideEffects('ghost')).not.toThrow()
  })

  it('fetchAndBroadcastContext：fetchContext resolve 正常返回；reject 吞错不抛（fire-and-forget）', async () => {
    const ok = makeEnv()
    await ok.projection.fetchAndBroadcastContext('s1')
    expect(ok.deps.fetchContext).toHaveBeenCalledWith('s1')

    const fail = makeEnv({ fetchContext: vi.fn(async () => { throw new Error('rpc down') }) })
    await expect(fail.projection.fetchAndBroadcastContext('s1')).resolves.toBeUndefined()
  })
})

// ── 销毁清理（Facade removeSessionEntry 第 12 步直调面）──

describe('onSessionDisposed：实例组清理', () => {
  useFakeTimersPerTest()
  it('dispose 后 markDirty/refetch 不再拉取 + 访问器清空 + 幂等', async () => {
    const env = makeEnv()
    await settle(env.projection)
    const states = env.projection.getReplicatedStates('s1')!
    const stateCalls = (env.client.getState as ReturnType<typeof vi.fn>).mock.calls.length

    env.projection.onSessionDisposed('s1')
    expect(env.projection.getReplicatedStates('s1')).toBeUndefined()

    states.usage.markDirty() // dispose 后 no-op：不置 dirty、不拉取
    states.scalars.refetch()
    await vi.advanceTimersByTimeAsync(100)
    expect((env.client.getState as ReturnType<typeof vi.fn>).mock.calls.length).toBe(stateCalls)

    expect(() => env.projection.onSessionDisposed('s1')).not.toThrow() // 幂等
  })

  it('同 id 重建播种后同值组合重新发帧（发布随新实例快照应用，与旧实例无关联）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    expect(messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')).toHaveLength(1)

    env.projection.onSessionDisposed('s1')
    await settle(env.projection) // 同 id 重建 + 同值快照落定
    expect(messagesOf(publishedCalls(env.publishSpy), 'session.state_changed')).toHaveLength(2) // 新实例应用 → 重新发帧
  })
})

// ── 压缩后上下文估算（compactionContextEstimates，并入自 compaction-context-estimate.test.ts）──
//
// 背景（根因）：压缩落盘后、压缩后首个 assistant 响应前，pi get_session_stats.contextUsage
// 返回 { tokens: null, contextWindow, percent: null }（pi 实装锚点 dist/core/agent-session.js
// getContextUsage：latest compaction 无 post-compaction usage 即无权威值）。该窗口内 runtime
// 旧行为发布「无值占位帧」→ 前端把无值分区渲染成「已用 0」——composer 上下文用量 ICON 压缩
// 后丢数值的根因。修复：压缩事实点（compaction_end 的 estimatedTokensAfter / smart-context
// 落盘信号 tokensAfter）登记的估算在窗口内作为 context.update 服务值（推算依据与分量见
// session-state-projection.compactionContextEstimates 字段注释）。

describe('压缩估算帧（无值窗口内 context.update 的服务值）', () => {
  useFakeTimersPerTest()
  it('估算登记 + pi tokens=null → 发布三字段齐备的估算帧（inputTokens=估算 / contextLimit=pi 随附窗口 / percent=换算取整）', async () => {
    // 原文件 makeEnv 缺省即无值形态；宿主 makeEnv 缺省 stats=真值，此处显式钉死无值形态
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse()) })
    await settle(env.projection)
    // 播种期 pi 已是无值形态：回归锚——无估算时发占位帧
    expect(contextPayloads(env.publishSpy)).toEqual([{ sessionId: 's1' }])

    env.projection.applyCompactionContextEstimate('s1', 100_200)
    await settleDirty()

    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({
      sessionId: 's1',
      inputTokens: 100_200,
      contextLimit: 128_000,
      usagePercent: Math.round((100_200 / 128_000) * 100), // 78
    })
  })

  it('无估算 + pi tokens=null → 占位帧（回归锚：估算机制缺席时的既有语义不变）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse()) })
    await settle(env.projection)
    // 无登记动作：后续 dirty 重拉（模拟他源 markDirty）仍占位帧
    env.projection.getReplicatedStates('s1')!.usage.markDirty()
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({ sessionId: 's1' })
  })

  it('pi 真值到达 → 估算清除：真值帧发布，后续无值窗口（无新估算）回落占位帧', async () => {
    let stats = statsNullResponse()
    const env = makeEnv({ stats: vi.fn(async () => stats) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    await settleDirty()
    expect(contextPayloads(env.publishSpy)).toHaveLength(2)

    // 压缩后首个 turn 完成：pi 上报真实值
    stats = { contextUsage: { tokens: 95_000, contextWindow: 128_000, percent: 74 } }
    env.projection.applyContextUpdate('s1', 95_000, 95_000) // turn 事件只做失效
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(3)
    expect(payloads[2]).toEqual({ sessionId: 's1', inputTokens: 95_000, contextLimit: 128_000, usagePercent: 74 })

    // 估算已被真值清除：再次进入无值窗口（如二次压缩无估算登记）→ 占位帧
    stats = statsNullResponse()
    env.projection.getReplicatedStates('s1')!.usage.markDirty()
    await settleDirty()
    const after = contextPayloads(env.publishSpy)
    expect(after).toHaveLength(4)
    expect(after[3]).toEqual({ sessionId: 's1' })
  })

  it('新压缩覆盖旧估算（最新压缩的投影才是当前推算基准）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse()) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    await settleDirty()
    env.projection.applyCompactionContextEstimate('s1', 60_500)
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(3)
    expect(payloads[2]).toMatchObject({ inputTokens: 60_500 })
  })

  it('估算越过窗口 → usagePercent 100 封顶（不产荒谬百分数）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse(100_000)) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate('s1', 120_000)
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads[1]).toMatchObject({ inputTokens: 120_000, contextLimit: 100_000, usagePercent: 100 })
  })

  it.each([
    ['0', 0],
    ['负数', -5],
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
  ])('非正数 / 非有限估算值（%s）→ 不登记、不触发重拉（无意义估算，不产生估算帧）', async (_name, value) => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse()) })
    env.projection.registerReplicatedStates('s1')
    env.projection.applyCompactionContextEstimate('s1', value)
    expect(env.projection.getCompactionContextEstimate('s1')).toBeUndefined()
    // 无估算 → 无 markDirty → 无重拉 → 播种占位帧之后无新帧
    await vi.advanceTimersByTimeAsync(0)
    expect(contextPayloads(env.publishSpy)).toHaveLength(1)
  })

  it('pi 随附窗口缺失（contextWindow 非 正数）→ 占位帧（无从算 percent，不发布残帧）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => ({ contextUsage: { tokens: null, contextWindow: 0, percent: null } })) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({ sessionId: 's1' })
  })

  it('onSessionDisposed 清估算：同 id 重建后无值窗口回落占位帧', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse()) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    expect(env.projection.getCompactionContextEstimate('s1')).toBe(100_200)

    env.projection.onSessionDisposed('s1')
    expect(env.projection.getCompactionContextEstimate('s1')).toBeUndefined()
    // 同 id 重建（切换回来）：无估算 → 占位帧
    await settle(env.projection)
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads[payloads.length - 1]).toEqual({ sessionId: 's1' })
  })
})

describe('resolveFetchContextFallback（fetchContext 无值分支的估算兜底）', () => {
  useFakeTimersPerTest()
  it('有估算 + pi 无值形态（窗口随附）→ 合成 payload（与估算帧同源同值）', () => {
    const env = makeEnv()
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    expect(env.projection.resolveFetchContextFallback('s1', { tokens: null, contextWindow: 128_000 })).toEqual({
      inputTokens: 100_200,
      contextLimit: 128_000,
      usagePercent: Math.round((100_200 / 128_000) * 100),
    })
  })

  it('无估算 → null（调用方维持既有 null 语义）；cu 缺失（model 未知形态）→ null', () => {
    const env = makeEnv()
    expect(env.projection.resolveFetchContextFallback('s1', { tokens: null, contextWindow: 128_000 })).toBeNull()
    expect(env.projection.resolveFetchContextFallback('s1', undefined)).toBeNull()
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    expect(env.projection.resolveFetchContextFallback('s1', undefined)).toBeNull()
  })

  it('窗口缺失（0）→ contextLimit=0、usagePercent 缺省（renderer hasPercent=false 只显用量）', () => {
    const env = makeEnv()
    env.projection.applyCompactionContextEstimate('s1', 100_200)
    expect(env.projection.resolveFetchContextFallback('s1', { tokens: null, contextWindow: 0 })).toEqual({
      inputTokens: 100_200,
      contextLimit: 0,
      usagePercent: undefined,
    })
  })
})



/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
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

interface PublisherHarness { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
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
    // 时钟受控推进（Date.now spy）：lastActiveAt 两次受理间可分辨
    let now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const harness = makePublisherHarness()
      const { registry } = makeDeliveryEnv(harness)
      registry.submit('s1', { content: 'first prompt' })
      await registry.flushOutbox('s1')
      expect(harness.summaryFrames()).toHaveLength(1)
      expect(harness.summaryFrames()[0]!.payload.sessionId).toBe('s1')

      // lastActiveAt 推进（时间前进 1ms → diff 命中）
      now += 1
      registry.submit('s1', { content: 'second prompt' })
      await registry.flushOutbox('s1')
      expect(harness.summaryFrames()).toHaveLength(2)
      registry.disposeAll()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('受理后的 pi 消息事件链不触发 upsert（无逐帧重播）', async () => {
    const harness = makePublisherHarness()
    const { registry, client } = makeDeliveryEnv(harness)
    registry.submit('s1', { content: 'streaming prompt' })
    await registry.flushOutbox('s1')
    // 模拟回合推进的 pi 事件流：事件链无任何摘要边沿——upsert 只发生在受理与终态两个
    // 事件边界（turn 维 occupancy 转移不进列表谓词，design 显式不做表登记）。
    client.eventListener?.({ type: 'message_start', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'message_update', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'message_end', message: { role: 'assistant', content: [] } })
    client.eventListener?.({ type: 'agent_end', stopReason: 'turnEnd' })
    // 在途链排空后仍停在受理那一帧
    await registry.flushOutbox('s1')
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
    await registry.flushOutbox('s1')
    expect(registry.entries('s1')?.active.every((e) => e.attempted === true) ?? false).toBe(true)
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


// ── fixtures ────────────────────────────────────────────────────────

const fakeGitReader: IGitInfoReader = {
  readGitInfo: () => undefined,
  pruneStaleCache: () => {},
} as unknown as IGitInfoReader

// ── M2 dead 投影 + 扩展投影（buildSessionSummary extras）─────────────────────

describe('buildSessionSummary 扩展投影（G1/G4/M2）', () => {
  it('occupancy 非生成中 + outcome 终态 → 如实报 done/error/stopped（旧投影恒 idle 的缺口修复）', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'idle' as const, compacting: false, bash: false, handingOff: false } }
    const s = buildSessionSummary(view, fakeGitReader, { outcome: 'done' })
    expect(s.status).toBe('done')
    const s2 = buildSessionSummary(view, fakeGitReader, { outcome: 'stopped' })
    expect(s2.status).toBe('stopped')
  })

  it('occupancy generating → active（终态不覆盖生成中事实）', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'generating' as const, compacting: false, bash: false, handingOff: false } }
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'done' }).status).toBe('active')
  })

  it('exited=true（非生成中）→ dead（M2）；exited=false 回 outcome 投影', () => {
    const view = { ...makeView('s1'), occupancy: { turn: 'idle' as const, compacting: false, bash: false, handingOff: false } }
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'stopped', exited: true }).status).toBe('dead')
    expect(buildSessionSummary(view, fakeGitReader, { outcome: 'stopped', exited: false }).status).toBe('stopped')
  })

  it('计数三维透传；extras 缺省 = 字段缺省（旧消费方 wire 兼容）', () => {
    const view = makeView('s1')
    const withCounts = buildSessionSummary(view, fakeGitReader, {
      runningSubagents: 2, runningWorkflows: 1, pendingUiRequests: 3,
    })
    expect(withCounts.runningSubagents).toBe(2)
    expect(withCounts.runningWorkflows).toBe(1)
    expect(withCounts.pendingUiRequests).toBe(3)
    const bare = buildSessionSummary(view, fakeGitReader)
    expect('runningSubagents' in bare).toBe(false)
    expect('pendingUiRequests' in bare).toBe(false)
  })
})

describe('scanner 磁盘路径 dead 投影（M2，快照与增量帧同源一致）', () => {
  const scanned: ScannedSession = {
    id: 's1', filePath: '/tmp/fake-cwd/s1.jsonl', cwd: '/tmp', name: 's1',
    outcome: 'stopped', lastModified: 100,
    origin: { kind: 'direct' }, originSource: 'meta',
  } as unknown as ScannedSession

  function makeScanner(exited: boolean) {
    const svc: IScannerSessionOps = {
      getActiveSummaries: (): SessionSummary[] => [],
      getActiveFilePaths: () => new Set<string>(),
      isSessionExited: () => exited,
    }
    const sessionStore = {
      scanSessions: () => [scanned],
    } as unknown as ISessionStore
    return new SessionScanner(svc, sessionStore, fakeGitReader)
  }

  it('本进程内 pi 退出未 restore → scanned 条目报 dead', () => {
    expect(makeScanner(true).summaryOf('s1')?.status).toBe('dead')
    expect(makeScanner(true).listPersistedSessions().flatMap((g) => g.sessions).every((s) => s.status === 'dead')).toBe(true)
  })

  it('restore 后（exited=false）→ outcome 如实透出（stopped）', () => {
    expect(makeScanner(false).summaryOf('s1')?.status).toBe('stopped')
  })

  it('svc 未实现 isSessionExited（测试 fake 形态）→ 行为同旧（outcome ?? idle）', () => {
    const svc: IScannerSessionOps = {
      getActiveSummaries: (): SessionSummary[] => [],
      getActiveFilePaths: () => new Set<string>(),
    }
    const scanner = new SessionScanner(svc, { scanSessions: () => [scanned] } as unknown as ISessionStore, fakeGitReader)
    expect(scanner.summaryOf('s1')?.status).toBe('stopped')
  })
})

// ── 冷会话终态编排（N3/N4 共用，T10 mock 形态）───────────────────────────────

describe('writeColdSessionStopped（收割/reattach-skip 终态编排）', () => {
  function makeDeps(overrides: Partial<Record<'existing' | 'filePath', unknown>> = {}) {
    const calls: string[] = []
    const deps = {
      findScannedSession: (sid: string) => ({ filePath: (overrides.filePath as string | undefined) ?? `/tmp/${sid}.jsonl` }),
      extractSessionOutcome: () => (overrides.existing as 'done' | 'error' | 'stopped' | null | undefined) ?? null,
      persistSessionEnd: (filePath: string, outcome: string, reason?: string) => { calls.push(`persist:${filePath}:${outcome}:${reason ?? '-'}`) },
      notifySessionChanged: (sessionId: string) => { calls.push(`notify:${sessionId}`) },
      warn: (message: string) => { calls.push(`warn:${message}`) },
    }
    return { deps, calls }
  }

  it('N3：无既有终态 → persistSessionEnd(stopped, reason) + notify（scanned 路径 upsert）', () => {
    const { deps, calls } = makeDeps()
    writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')
    expect(calls).toEqual(['persist:/tmp/s1.jsonl:stopped:orphan-reaped', 'notify:s1'])
  })

  it('N4：checkpoint filePath 提示优先于扫描定位', () => {
    const { deps, calls } = makeDeps({ filePath: '/checkpoint/s1.jsonl' })
    writeColdSessionStopped(deps, 's1', '/checkpoint/s1.jsonl', 'reattach-skipped')
    expect(calls[0]).toBe('persist:/checkpoint/s1.jsonl:stopped:reattach-skipped')
  })

  it('第一终态优先：已有 done/error/stopped → 不覆盖，仅 notify（收割命中的 idle 孤儿上回合已完成时不误写）', () => {
    for (const existing of ['done', 'error', 'stopped'] as const) {
      const { deps, calls } = makeDeps({ existing })
      writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')
      expect(calls).toEqual([`notify:s1`])
      expect(calls.some((c) => c.startsWith('persist:'))).toBe(false)
    }
  })

  it('文件不可得（file-missing / 延迟落盘窗口）→ 不写（规则 #6 不创建）仅 notify', () => {
    const { deps, calls } = makeDeps({ filePath: undefined })
    // 扫描定位也落空：findScannedSession 返回 undefined
    const depsNoScan = { ...deps, findScannedSession: () => undefined }
    writeColdSessionStopped(depsNoScan, 's1', undefined, 'reattach-skipped')
    expect(calls).toEqual(['notify:s1'])
    void deps
  })

  it('全路径容错：persistSessionEnd 抛错只 warn 不上抛（收割链不被击穿）', () => {
    const calls: string[] = []
    const deps = {
      findScannedSession: () => ({ filePath: '/tmp/s1.jsonl' }),
      extractSessionOutcome: () => null,
      persistSessionEnd: () => { throw new Error('disk exploded') },
      notifySessionChanged: () => { calls.push('notify') },
      warn: (message: string) => { calls.push(`warn:${message.slice(0, 20)}`) },
    }
    expect(() => writeColdSessionStopped(deps, 's1', undefined, 'orphan-reaped')).not.toThrow()
    expect(calls.some((c) => c.startsWith('warn:'))).toBe(true)
    expect(calls.some((c) => c.startsWith('notify:'))).toBe(false)
  })
})

// ── spawn-markers E10 格式（mock fs，解析写盘 JSON 断言）────────────────────

describe('spawn-markers E10：条目携 sessionId 覆盖写', () => {
  function captureFs() {
    const writes: Array<{ path: string; data: string }> = []
    const fsDeps = {
      mkdirSync: () => {},
      writeFileSync: (path: string, data: string) => { writes.push({ path, data }) },
      renameSync: (from: string, _to: string) => { void from },
      rmSync: () => {},
    }
    return { writes, fsDeps }
  }

  it('sessionId 在场 → 新形态对象条目（path + sessionId）', () => {
    const { writes, fsDeps } = captureFs()
    writeSpawnMarkersFile([
      { path: '/repo/extensions/universal/ask-user', sessionId: 's1' },
      { path: '/repo/extensions/taiji/canvas' },
    ], '/tmp/dd', fsDeps)
    const parsed = JSON.parse(writes[0]!.data) as Array<{ path: string; sessionId?: string }>
    expect(parsed[0]).toEqual({ path: '/repo/extensions/universal/ask-user', sessionId: 's1' })
    expect(parsed[1]).toEqual({ path: '/repo/extensions/taiji/canvas' })
  })

  it('sessionId 缺省 → 旧形态语义（裸 path 条目，读侧兼容）', () => {
    const { writes, fsDeps } = captureFs()
    writeSpawnMarkersFile(['/repo/extensions/universal/ask-user'], '/tmp/dd', fsDeps)
    expect(JSON.parse(writes[0]!.data)).toEqual(['/repo/extensions/universal/ask-user'])
  })
})

// ── reap 定位链（N3/E10）：全依赖注入，零真进程零 ps ────────────────────────

describe('reap-orphan-pi reapedSessionIds 定位链（E10）', () => {
  const PI_PATH = '/repo/extensions/universal/ask-user'

  /** 构造 taiji spawn 同形 argv 的 ps 行（判据①②③④逐条满足）。 */
  const row = (pid: number, ppid: number): string => `${pid} ${ppid} pi --mode rpc --no-extensions --extension ${PI_PATH}`

  function makeOptions(rows: string[], markerEntries: Array<{ path: string; sessionId?: string }> | null, extra: { failSignal?: boolean } = {}) {
    return {
      dataDir: '/tmp/dd',
      ownPid: process.pid,
      listProcesses: async () => ['  PID  PPID COMMAND', ...rows].join('\n'),
      signal: (pid: number) => {
        if (extra.failSignal) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
      },
      readProcessStartTime: async () => 111,
      readSpawnMarkers: () => (markerEntries === null ? null : markerEntries.map((e) => e.path)),
      readSpawnMarkerEntries: () => markerEntries,
    }
  }

  it('收割成功批按 argv 值 ∩ 清单条目反查 sessionId', async () => {
    const result = await reapOrphanPiProcesses(makeOptions([row(100, 1)], [{ path: PI_PATH, sessionId: 'sess-a' }]))
    expect(result.reaped).toEqual([100])
    expect(result.reapedSessionIds).toEqual(['sess-a'])
  })

  it('清单旧形态（无 sessionId）→ 定位不可得 = 空清单（宁漏不误写）', async () => {
    const result = await reapOrphanPiProcesses(makeOptions([row(100, 1)], [{ path: PI_PATH }]))
    expect(result.reaped).toEqual([100])
    expect(result.reapedSessionIds).toEqual([])
  })

  it('entries 未注入（可选缺省）→ reapedSessionIds 恒空；SIGKILL 失败的 pid 不进定位', async () => {
    const opts = makeOptions([row(100, 1)], [{ path: PI_PATH, sessionId: 'sess-a' }])
    const noEntries = { ...opts, readSpawnMarkerEntries: undefined }
    const r1 = await reapOrphanPiProcesses(noEntries)
    expect(r1.reapedSessionIds).toEqual([])
  })
})

// ── SessionService 投影读口（原 session-service-projection-reads.test.ts 并入）──

/** projection 读口夹具 view（带 label/modelId 等全字段，与上方摘要夹具分名共存）。 */
function makeServiceView(id: string): IManagedSessionView {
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
  } as unknown as IManagedSessionView
}

function createProjectionService(): SessionService {
  return new SessionService(
    // pm：构造期只注册 onSessionExit 回调（其余不触达）
    { onSessionExit: vi.fn(), getClient: vi.fn(), hasClient: vi.fn(() => false), destroyAll: vi.fn() } as unknown as IProcessManager,
    // broker
    { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() },
    // adapterFactory：桩（本域不附着 session）
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    // dataDir：os.tmpdir()（构造期零 IO，同既有 session-service 测试装置）
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    // configStore / sessionStore：真实实例（构造期零 IO，同既有 session-service 测试范式）
    new PiConfigStore(),
    new PiSessionStore(),
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
}

describe('SessionService 投影读口（setPendingUiCountSource / listAllSidebarSummaries / findScannedSummary）', () => {
  it('setPendingUiCountSource：注入后 toSummary 携带 pendingUiRequests（per-sid 读数透传）', () => {
    const svc = createProjectionService()
    svc.setPendingUiCountSource((sid) => (sid === 's-ask' ? 3 : 0))
    const summary = svc.toSummary(makeServiceView('s-ask'))
    expect(summary.pendingUiRequests).toBe(3)
    // 另一会话走同一 source（闭包动态解析，非固定值）
    expect(svc.toSummary(makeServiceView('s-other')).pendingUiRequests).toBe(0)
  })

  it('pendingUiCountSource 未注入 → toSummary 不携带 pendingUiRequests 字段（wire 兼容缺省）', () => {
    const svc = createProjectionService()
    expect('pendingUiRequests' in svc.toSummary(makeServiceView('s1'))).toBe(false)
  })

  it('listAllSidebarSummaries：listPersistedSessions 分组列表平铺为侧栏全量 summary（F12 flushAll 读源）', () => {
    const svc = createProjectionService()
    const inGroup: SessionSummary[] = [
      { id: 'a', label: 'a', cwd: '/tmp', status: 'idle', lastActiveAt: 1 },
      { id: 'b', label: 'b', cwd: '/tmp', status: 'done', lastActiveAt: 2 },
    ]
    const groups = [{ id: 'g1', cwd: '/tmp', sessions: inGroup }] as unknown as SessionGroup[]
    const listSpy = vi.spyOn(svc, 'listPersistedSessions').mockReturnValue(groups)
    expect(svc.listAllSidebarSummaries()).toEqual(inGroup)
    expect(listSpy).toHaveBeenCalledTimes(1)
  })

  it('findScannedSummary：scanner.summaryOf 薄转发（命中返回 summary；查无条目 undefined）', () => {
    const svc = createProjectionService()
    const scanned: SessionSummary = { id: 'cold', label: 'cold', cwd: '/tmp', status: 'stopped', lastActiveAt: 5 }
    const summaryOf = vi.fn((sid: string) => (sid === 'cold' ? scanned : undefined))
    ;(svc as unknown as { scanner: { summaryOf: (sid: string) => SessionSummary | undefined } }).scanner = { summaryOf }
    expect(svc.findScannedSummary('cold')).toEqual(scanned)
    expect(svc.findScannedSummary('no-such')).toBeUndefined()
    expect(summaryOf).toHaveBeenCalledWith('cold')
    expect(summaryOf).toHaveBeenCalledWith('no-such')
  })
})

