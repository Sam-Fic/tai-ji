/**
 * 压缩后上下文估算（compactionContextEstimates）行为测试。
 *
 * 背景（根因）：压缩落盘后、压缩后首个 assistant 响应前，pi get_session_stats.contextUsage
 * 返回 { tokens: null, contextWindow, percent: null }（pi 实装锚点 dist/core/agent-session.js
 * getContextUsage：latest compaction 无 post-compaction usage 即无权威值）。该窗口内 runtime
 * 旧行为发布「无值占位帧」→ 前端把无值分区渲染成「已用 0」——composer 上下文用量 ICON 压缩
 * 后丢数值的根因。修复：压缩事实点（compaction_end 的 estimatedTokensAfter / smart-context
 * 落盘信号 tokensAfter）登记的估算在窗口内作为 context.update 服务值（推算依据与分量见
 * session-state-projection.compactionContextEstimates 字段注释）。
 *
 * 覆盖：估算帧发布（替代占位帧）/ 无估算回归锚（占位帧不变）/ pi 真值到达清估算 /
 * 新估算覆盖旧估算 / percent 换算与 100 封顶 / resolveFetchContextFallback（fetchContext
 * 无值分支的估算兜底）/ 非法估算值拒登记 / onSessionDisposed 清估算。
 *
 * timer 红线：markDirty 防抖 + setTimeout 0 发布全用 fake timers（TEST-STRATEGY）。
 * 运行：cd packages/runtime && npx vitest run compaction-context-estimate
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SessionStateProjection, type SessionStateProjectionDeps } from '../session-state-projection.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import { SCALAR_STATE_DEBOUNCE_MS } from '../replicated-states.config.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 's1'

/** pi 真值形态（tokens 为 number）。 */
function statsResponse(tokens: number, percent = 25): Record<string, unknown> {
  return { contextUsage: { tokens, contextWindow: 128_000, percent } }
}

/** pi 无值形态（压缩后无新 turn）：tokens/percent 为 null，窗口仍在（pi 实装形态）。 */
function statsNullResponse(contextWindow = 128_000): Record<string, unknown> {
  return { contextUsage: { tokens: null, contextWindow, percent: null } }
}

/** 最小 IManagedSessionView stub（projection 只读 id/modelId/thinkingLevel）。 */
function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: SID,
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

/** projection 直测环境（形态对齐 session-state-projection.test.ts 的 makeEnv）。 */
function makeEnv(opts: { stats?: () => Promise<Record<string, unknown>> } = {}) {
  const sessions = new Map<string, IManagedSessionView>()
  sessions.set(SID, makeSessionView())
  const client = {
    getState: vi.fn(async () => ({ thinkingLevel: 'high', model: { provider: 'xiaomi', id: 'mimo' } })),
    getSessionStats: opts.stats ?? vi.fn(async () => statsNullResponse()),
    getCommands: vi.fn(async () => [{ name: '/cmd', description: 'd' }]),
  }
  const pm = {
    getClient: vi.fn(() => client as unknown as IPiEngine),
  } as unknown as IProcessManager
  const bus = new MessageBus()
  const publishSpy = vi.spyOn(bus, 'publish')
  const deps: SessionStateProjectionDeps = {
    pm,
    getSession: (sessionId) => sessions.get(sessionId),
    hasSession: (sessionId) => sessions.has(sessionId),
    getMessageBus: () => bus,
    fetchContext: vi.fn(async () => null),
    persistSessionOutcome: vi.fn(),
    tryPersistProjectBinding: vi.fn(),
  }
  const projection = new SessionStateProjection(deps)
  return { projection, publishSpy, client, sessions }
}

/** 播种 + 推进到播种快照落定与 setTimeout 0 发布宏任务执行完。 */
async function settle(projection: SessionStateProjection, sessionId = SID): Promise<void> {
  projection.registerReplicatedStates(sessionId)
  await vi.advanceTimersByTimeAsync(0)
}

/** 推进 markDirty 防抖到点 → fetch 链微任务 → setTimeout 0 发布宏任务的完整收敛链。 */
async function settleDirty(): Promise<void> {
  await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS) // 防抖到点，doFetch 发起
  await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS) // fetch 链完成，发布 setTimeout(0) 挂上并到点
  await vi.advanceTimersByTimeAsync(0)
}

type PublishCall = [string, ServerMessage]

function contextPayloads(publishSpy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return (publishSpy.mock.calls as unknown as PublishCall[])
    .map(([, msg]) => msg)
    .filter((m) => m.type === 'context.update')
    .map((m) => m.payload as Record<string, unknown>)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('压缩估算帧（无值窗口内 context.update 的服务值）', () => {
  it('估算登记 + pi tokens=null → 发布三字段齐备的估算帧（inputTokens=估算 / contextLimit=pi 随附窗口 / percent=换算取整）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    // 播种期 pi 已是无值形态：回归锚——无估算时发占位帧
    expect(contextPayloads(env.publishSpy)).toEqual([{ sessionId: SID }])

    env.projection.applyCompactionContextEstimate(SID, 100_200)
    await settleDirty()

    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({
      sessionId: SID,
      inputTokens: 100_200,
      contextLimit: 128_000,
      usagePercent: Math.round((100_200 / 128_000) * 100), // 78
    })
  })

  it('无估算 + pi tokens=null → 占位帧（回归锚：估算机制缺席时的既有语义不变）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    // 无登记动作：后续 dirty 重拉（模拟他源 markDirty）仍占位帧
    env.projection.getReplicatedStates(SID)!.usage.markDirty()
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({ sessionId: SID })
  })

  it('pi 真值到达 → 估算清除：真值帧发布，后续无值窗口（无新估算）回落占位帧', async () => {
    let stats = statsNullResponse()
    const env = makeEnv({ stats: vi.fn(async () => stats) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    await settleDirty()
    expect(contextPayloads(env.publishSpy)).toHaveLength(2)

    // 压缩后首个 turn 完成：pi 上报真实值
    stats = statsResponse(95_000, 74)
    env.projection.applyContextUpdate(SID, 95_000, 95_000) // turn 事件只做失效
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(3)
    expect(payloads[2]).toEqual({ sessionId: SID, inputTokens: 95_000, contextLimit: 128_000, usagePercent: 74 })

    // 估算已被真值清除：再次进入无值窗口（如二次压缩无估算登记）→ 占位帧
    stats = statsNullResponse()
    env.projection.getReplicatedStates(SID)!.usage.markDirty()
    await settleDirty()
    const after = contextPayloads(env.publishSpy)
    expect(after).toHaveLength(4)
    expect(after[3]).toEqual({ sessionId: SID })
  })

  it('新压缩覆盖旧估算（最新压缩的投影才是当前推算基准）', async () => {
    const env = makeEnv()
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    await settleDirty()
    env.projection.applyCompactionContextEstimate(SID, 60_500)
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(3)
    expect(payloads[2]).toMatchObject({ inputTokens: 60_500 })
  })

  it('估算越过窗口 → usagePercent 100 封顶（不产荒谬百分数）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => statsNullResponse(100_000)) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate(SID, 120_000)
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
    const env = makeEnv()
    env.projection.registerReplicatedStates(SID)
    env.projection.applyCompactionContextEstimate(SID, value)
    expect(env.projection.getCompactionContextEstimate(SID)).toBeUndefined()
    // 无估算 → 无 markDirty → 无重拉 → 播种占位帧之后无新帧
    await vi.advanceTimersByTimeAsync(0)
    expect(contextPayloads(env.publishSpy)).toHaveLength(1)
  })

  it('pi 随附窗口缺失（contextWindow 非 正数）→ 占位帧（无从算 percent，不发布残帧）', async () => {
    const env = makeEnv({ stats: vi.fn(async () => ({ contextUsage: { tokens: null, contextWindow: 0, percent: null } })) })
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    await settleDirty()
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual({ sessionId: SID })
  })

  it('onSessionDisposed 清估算：同 id 重建后无值窗口回落占位帧', async () => {
    const env = makeEnv()
    await settle(env.projection)
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    expect(env.projection.getCompactionContextEstimate(SID)).toBe(100_200)

    env.projection.onSessionDisposed(SID)
    expect(env.projection.getCompactionContextEstimate(SID)).toBeUndefined()
    // 同 id 重建（切换回来）：无估算 → 占位帧
    await settle(env.projection)
    const payloads = contextPayloads(env.publishSpy)
    expect(payloads[payloads.length - 1]).toEqual({ sessionId: SID })
  })
})

describe('resolveFetchContextFallback（fetchContext 无值分支的估算兜底）', () => {
  it('有估算 + pi 无值形态（窗口随附）→ 合成 payload（与估算帧同源同值）', () => {
    const env = makeEnv()
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    expect(env.projection.resolveFetchContextFallback(SID, { tokens: null, contextWindow: 128_000 })).toEqual({
      inputTokens: 100_200,
      contextLimit: 128_000,
      usagePercent: Math.round((100_200 / 128_000) * 100),
    })
  })

  it('无估算 → null（调用方维持既有 null 语义）；cu 缺失（model 未知形态）→ null', () => {
    const env = makeEnv()
    expect(env.projection.resolveFetchContextFallback(SID, { tokens: null, contextWindow: 128_000 })).toBeNull()
    expect(env.projection.resolveFetchContextFallback(SID, undefined)).toBeNull()
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    expect(env.projection.resolveFetchContextFallback(SID, undefined)).toBeNull()
  })

  it('窗口缺失（0）→ contextLimit=0、usagePercent 缺省（renderer hasPercent=false 只显用量）', () => {
    const env = makeEnv()
    env.projection.applyCompactionContextEstimate(SID, 100_200)
    expect(env.projection.resolveFetchContextFallback(SID, { tokens: null, contextWindow: 0 })).toEqual({
      inputTokens: 100_200,
      contextLimit: 0,
      usagePercent: undefined,
    })
  })
})
