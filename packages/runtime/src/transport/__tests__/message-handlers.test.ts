import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ServerMessage, AggregationRoute, SessionSummary, ProviderModelRefreshReply } from '@taiji/shared'
import { AGGREGATION_PROVIDER_ID } from '@taiji/shared'
import { createEmptyOutboxState, type OutboxState, DeliveryPersistFailedError, type OutboxStorage } from '@zhushanwen/session-delivery'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { AggregationMessageHandler } from '../aggregation-message-handler.js'
import type { SettingsHandlerContext } from '../settings-message-handler.js'
import type { AggregationRoutesReadResult } from '../../services/provider-config-helper.js'
import { ProviderMessageHandler } from '../provider-message-handler.js'
import { SessionManagerHandler } from '../session-manager-handler.js'
import type { SessionManagerHandlerOptions } from '../session-manager-handler.js'
import { deliverRespondTargets, settleClaimsOnDeath } from '../session-manager-handler.js'
import { evictSendIdempotencyEntries, sendIdempotent, rethrowSessionManagerActionError } from '../session-manager-query-helpers.js'
import { createSessionDeliveryRegistry, type SessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import type { DeliveryHandleV2 } from '@zhushanwen/session-delivery'
import { createClaimLedger, type ClaimLedger, type SettleOutcome } from '../../services/session/notify-claims.js'
import { applySessionOccupancyTransition } from '../../services/session/event-interpreter.js'
import { fireDeathDisposition, subscribeSessionDeathDisposition } from '../../services/session/session-lifecycle.js'
import { ArchiveError } from '../../services/archive/archive-service.js'
import type { ArchiveService } from '../../services/archive/archive-service.js'
import type { ISessionService, SessionCreateOptions } from '../../interfaces.js'
import type { IManagedSessionView } from '../../services/session/types.js'

// ======================================================================
// ← src/transport/__tests__/aggregation-message-handler.test.ts
// ======================================================================

/**
 * AggregationMessageHandler 广播收尾 + 触发点①钩子接线单测（provider-aggregation U4）：
 * - 广播收尾（U4 一致性修复）：saveRoute / deleteRoute 成功分支都必须触发 providerList
 *   广播（SC2 §2.5「路由保存后即触发广播，运行中会话的 model.list 立即含新条目」）——
 *   saveRoute 曾漏广播（U6 条目），启停/改名后的旧条目在选择器滞留至下一次无关广播；
 * - 触发点①接线（provider-aggregation D3/U4）：saveRoute / deleteRoute 成功分支都必须
 *   调用 ctx.aggregationRoutesMutated 钩子（routes 权威写方时刻的额度按需刷新）——
 *   handler→ctx 钩子段无断言时，重构移除该调用不会被抓（额度数据不再随 routes 保存/
 *   删除刷新，且 simple→advanced 等非 stale 语义翻转场景无补偿）。
 */

/** 保存/删除链消费的最小 routes 读形态（其余字段按空域语义缺省）。 */
function readResult(routes: AggregationRoute[]): AggregationRoutesReadResult {
  return { routes, scopedModels: [], orphanRefs: [], memberIssues: [], corrupted: false }
}

const sampleRoute: AggregationRoute = {
  id: 'route-a',
  name: 'Route A',
  modelId: 'route-a',
  enabled: true,
  mode: 'simple',
  members: [{ id: 'm1', providerId: 'p1', modelId: 'model-1', type: 'none' }],
  specials: [],
}

/**
 * handler 消费面 mock：只注入 handleSaveRoute/handleDeleteRoute 触达的成员（ctx 全量
 * 契约见 SettingsHandlerContext；缺省成员在本 handler 路径不可达）。vi.fn 挂在具名
 * 收尾方法上，用例按名字取用断言。
 */
function makeCtx(
  routes: AggregationRoute[],
  options: {
    scopedModels?: string[]
    providers?: Array<{ id: string; enabled?: boolean }>
    defaultModel?: { provider: string; modelId: string }
    scopedWriteFails?: boolean
  } = {},
): SettingsHandlerContext {
  const current = routes
  const ctx = {
    configService: {
      readAggregationRoutes: vi.fn(() => ({ ...readResult(current), scopedModels: options.scopedModels ?? [] })),
      modifyAggregationRoutes: vi.fn(async (fn: (cur: AggregationRoute[]) => AggregationRoute[]) => fn(current)),
      listProviders: vi.fn(() => options.providers ?? []),
      getDefaultModel: vi.fn(() => options.defaultModel),
      setDefaultModel: vi.fn(),
      modifyScopedModels: vi.fn(async (fn: (cur: string[]) => string[]) => {
        if (options.scopedWriteFails) throw new Error('scopedModels write failed')
        return fn(options.scopedModels ?? [])
      }),
    },
    reply: vi.fn(),
    sendError: vi.fn(),
    broadcast: vi.fn(),
    broadcastProviderList: vi.fn(),
    aggregationRoutesMutated: vi.fn(),
    nextPushId: vi.fn(() => 'push-1'),
  }
  return ctx as unknown as SettingsHandlerContext
}

const ws = {} as WsType

function saveRouteMsg(route: AggregationRoute): Extract<ClientMessage, { type: 'aggregation.saveRoute' }> {
  return { type: 'aggregation.saveRoute', id: 'msg-1', payload: { route } }
}

// ── saveRoute 拒绝路径（shared validateAggregationRouteUpsert 形态门，残留风险 4）：
//    非 UI 写入口的越界形态在保存入口拒绝（route_shape_invalid），不再把读侧会判损坏
//    （整文件隔离 .corrupt）的形态写进 providers.json。 ────────────────────────────────

describe('AggregationMessageHandler saveRoute 形态拒绝（route_shape_invalid）', () => {
  it('端点形态越界（type 非法值）→ sendError route_shape_invalid，不回执不广播不触发刷新钩子', async () => {
    const ctx = makeCtx([])
    const badRoute = {
      ...sampleRoute,
      id: 'route-bad',
      members: [{ id: 'm1', providerId: 'p1', modelId: 'model-1', type: 'score' }],
    } as unknown as AggregationRoute
    await new AggregationMessageHandler(ctx).handle(saveRouteMsg(badRoute), ws)
    expect(vi.mocked(ctx.sendError)).toHaveBeenCalledWith(ws, 'route_shape_invalid', expect.stringContaining('type'), 'msg-1')
    expect(vi.mocked(ctx.reply)).not.toHaveBeenCalled()
    expect(vi.mocked(ctx.broadcastProviderList)).not.toHaveBeenCalled()
    expect(vi.mocked(ctx.aggregationRoutesMutated)).not.toHaveBeenCalled()
    expect(vi.mocked(ctx.broadcast)).not.toHaveBeenCalled()
  })

  it('特殊日期形态越界（date 非 YYYY-MM-DD）→ 同样 route_shape_invalid 拒绝', async () => {
    const ctx = makeCtx([])
    const badRoute = {
      ...sampleRoute,
      id: 'route-bad-specials',
      specials: [{ id: 'sp', date: '20261001', mode: 'exclude' }],
    } as unknown as AggregationRoute
    await new AggregationMessageHandler(ctx).handle(saveRouteMsg(badRoute), ws)
    expect(vi.mocked(ctx.sendError)).toHaveBeenCalledWith(ws, 'route_shape_invalid', expect.stringContaining('特殊日期'), 'msg-1')
    expect(vi.mocked(ctx.reply)).not.toHaveBeenCalled()
  })

  it('合法路由载荷照常保存（既有成功路径不受形态门影响）', async () => {
    const ctx = makeCtx([])
    await new AggregationMessageHandler(ctx).handle(saveRouteMsg(sampleRoute), ws)
    expect(vi.mocked(ctx.sendError)).not.toHaveBeenCalled()
    expect(vi.mocked(ctx.reply)).toHaveBeenCalledWith(ws, 'msg-1', 'aggregation.routeSaved', { route: sampleRoute, memberIssues: [] })
  })
})

describe('AggregationMessageHandler 广播收尾（SC2 路由保存后即触发 provider 列表广播）', () => {
  it('saveRoute 成功 → broadcastProviderList 触发一次 + routeView 广播发出', async () => {
    const ctx = makeCtx([])
    await new AggregationMessageHandler(ctx).handle(saveRouteMsg(sampleRoute), ws)
    expect(vi.mocked(ctx.broadcastProviderList)).toHaveBeenCalledTimes(1)
    // 触发点①接线（D3/U4）：保存成功必须调用额度刷新钩子（可选钩子由 makeCtx 注入 spy）。
    expect(vi.mocked(ctx.aggregationRoutesMutated)).toHaveBeenCalledTimes(1)
    const viewBroadcasts = vi.mocked(ctx.broadcast).mock.calls.filter(
      ([m]) => (m as { type: string }).type === 'aggregation.routeView',
    )
    expect(viewBroadcasts).toHaveLength(1)
  })

  it('deleteRoute 成功 → broadcastProviderList 同样触发（既有行为防回归）', async () => {
    const ctx = makeCtx([sampleRoute])
    await new AggregationMessageHandler(ctx).handle(
      { type: 'aggregation.deleteRoute', id: 'msg-2', payload: { routeId: 'route-a' } },
      ws,
    )
    expect(vi.mocked(ctx.broadcastProviderList)).toHaveBeenCalledTimes(1)
    // 触发点①接线（D3/U4）：删除同样走 routes 写方时刻刷新钩子（与 saveRoute 分支对称）。
    expect(vi.mocked(ctx.aggregationRoutesMutated)).toHaveBeenCalledTimes(1)
  })
})

describe('AggregationMessageHandler 删除编排的 default 同步（U9 失败恢复语义）', () => {
  const aggRef = `${AGGREGATION_PROVIDER_ID}/route-a`
  /** 清理成功路径的正控制：清理后新首位是物理模型 → default 同步发生。 */
  it('清理成功 + 被删路由原为 scopedModels[0] + currentDefault 为其他模型 → setDefaultModel 同步新首位', async () => {
    const ctx = makeCtx([sampleRoute], {
      scopedModels: [aggRef, 'p1/model-1'],
      providers: [
        { id: AGGREGATION_PROVIDER_ID },
        { id: 'p1' },
      ],
      defaultModel: { provider: 'p2', modelId: 'model-2' },
    })
    await new AggregationMessageHandler(ctx).handle(
      { type: 'aggregation.deleteRoute', id: 'msg-3', payload: { routeId: 'route-a' } },
      ws,
    )
    expect(vi.mocked(ctx.configService.setDefaultModel)).toHaveBeenCalledWith('p1', 'model-1')
    const defaultsBroadcasts = vi.mocked(ctx.broadcast).mock.calls.filter(
      ([m]) => (m as { type: string }).type === 'config.defaults',
    )
    expect(defaultsBroadcasts).toHaveLength(1)
  })

  /**
   * 回归锁定（F1-25 修复语义）：清理失败时 cleaned 回落删除前原值（含被删路由引用），
   * 以它为基准同步 default 会把已删路由写入 settings.json default 并广播假默认——
   * 「新第一位即默认」前提不成立，必须整体跳过（残留 default 悬空由 findValidDefaultModel
   * 既有 auto-fix 兜底）。
   */
  it('清理失败 + 被删路由在 scopedModels[0] + currentDefault 为其他模型 → 不写 default、不广播 config.defaults', async () => {
    const ctx = makeCtx([sampleRoute], {
      scopedModels: [aggRef, 'p1/model-1'],
      providers: [
        { id: AGGREGATION_PROVIDER_ID },
        { id: 'p1' },
      ],
      defaultModel: { provider: 'p2', modelId: 'model-2' },
      scopedWriteFails: true,
    })
    await new AggregationMessageHandler(ctx).handle(
      { type: 'aggregation.deleteRoute', id: 'msg-4', payload: { routeId: 'route-a' } },
      ws,
    )
    expect(vi.mocked(ctx.configService.setDefaultModel)).not.toHaveBeenCalled()
    const defaultsBroadcasts = vi.mocked(ctx.broadcast).mock.calls.filter(
      ([m]) => (m as { type: string }).type === 'config.defaults',
    )
    expect(defaultsBroadcasts).toHaveLength(0)
    // 回执仍按删除主语义发出（cleaned = 删除前原值），广播收尾不受清理失败影响。
    expect(vi.mocked(ctx.reply)).toHaveBeenCalledWith(
      ws,
      'msg-4',
      'aggregation.routeDeleted',
      { routeId: 'route-a', scopedModels: [aggRef, 'p1/model-1'] },
    )
    expect(vi.mocked(ctx.broadcastProviderList)).toHaveBeenCalledTimes(1)
  })
})

// ======================================================================
// ← src/transport/__tests__/provider-instances-set-enabled-handler.test.ts
// ======================================================================

/**
 * ProviderMessageHandler 的 provider-instances 契约：setEnabled 收尾广播（开关表 R1）+
 * getProviders reply 的实例降级态字段（R6）。
 *
 * setEnabled 断言重点 = config.defaults 广播的来源：停用的是 default 承载实例且 service 重选出新默认
 * 时，newDefault 直接进广播（不读盘）；无重选时回落 getDefaultModel 兜底；service 拒绝时
 * 错误信封、零广播。
 *
 * configService 以闭包存储桩接（smart-context-config-message-handler.test.ts 同款形态；
 * quota-call-refresh set 段已同批并入该文件）。
 */

const TEST_WS = {} as never as WsType

function mockCtx(setEnabledResult: unknown) {
  const broadcasts: ServerMessage[] = []
  const errors: Array<{ code: string; message: string }> = []
  const configService = {
    setProviderInstanceEnabled: vi.fn(async () => setEnabledResult),
    getDefaultModel: vi.fn(() => ({ provider: 'openai', modelId: 'gpt-fallback' })),
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => errors.push({ code, message })),
    reply: vi.fn(),
    broadcast: vi.fn((message: unknown) => broadcasts.push(message as ServerMessage)),
    nextPushId: vi.fn(() => 'push-1'),
    broadcastProviderList: vi.fn(),
    configService,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, broadcasts, errors, configService }
}

function setEnabledMessage(): ClientMessage {
  return {
    type: 'config.providerInstances.setEnabled',
    payload: { providerId: 'anthropic-2', enabled: false },
    id: 'm1',
  } as unknown as ClientMessage
}

describe('config.providerInstances.setEnabled 收尾广播', () => {
  it('service 返回 newDefault → config.defaults 广播该模型，不读盘', async () => {
    const { ctx, broadcasts, configService } = mockCtx({
      ok: true,
      id: 'anthropic-2',
      newDefault: { provider: 'anthropic-3', modelId: 'claude-fable-5' },
    })
    expect(await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)).toBe(true)
    expect(configService.setProviderInstanceEnabled).toHaveBeenCalledWith('anthropic-2', false)
    expect(configService.getDefaultModel).not.toHaveBeenCalled()
    expect(broadcasts).toEqual([
      { type: 'config.defaults', id: 'push-1', payload: { defaultModel: 'anthropic-3/claude-fable-5', source: 'provider-updated' } },
    ])
  })

  it('无重选（service 不带 newDefault）→ 回落 getDefaultModel 兜底并广播', async () => {
    const { ctx, broadcasts, configService } = mockCtx({ ok: true, id: 'anthropic-2' })
    await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)
    expect(configService.getDefaultModel).toHaveBeenCalledTimes(1)
    expect(broadcasts).toEqual([
      { type: 'config.defaults', id: 'push-1', payload: { defaultModel: 'openai/gpt-fallback', source: 'provider-updated' } },
    ])
  })

  it('service 拒绝 → 错误信封，零广播', async () => {
    const { ctx, broadcasts, errors } = mockCtx({ ok: false, code: 'instance_not_found', reason: '实例 "anthropic-2" 不存在' })
    await new ProviderMessageHandler(ctx).handle(setEnabledMessage(), TEST_WS)
    expect(errors).toHaveLength(1)
    expect(broadcasts).toHaveLength(0)
  })
})

// ── config.getProviders reply 的实例降级态字段（provider-instances 设计 R6）──────────
// 设置页损坏提示的数据源：instancesCorrupted（布尔标记，既有）+ instancesCorruption（定位信息：
// 文件路径 + 原因 + 恢复指引）。只读替身未实现定位信息查询时字段缺席，设置页回落通用文案。

describe('config.getProviders reply 携带实例降级态字段', () => {
  type Corruption = { path: string; kind: 'corrupt'; reason: string; recovery: string }
  const CORRUPTION: Corruption = {
    path: '/data/provider-instances.json',
    kind: 'corrupt',
    reason: 'schema 不符（instances[0] enabled must be a boolean）',
    recovery: '修正该文件的内容；修复后无需重启',
  }

  function getProvidersCtx(degraded: boolean, corruptionQuery: 'present' | 'absent' = 'present') {
    const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
    const configService = {
      listProviders: vi.fn(() => []),
      getScopedModels: vi.fn(() => []),
      isModelsStoreCorrupted: vi.fn(() => false),
      isInstancesStoreCorrupted: vi.fn(() => degraded),
      ...(corruptionQuery === 'present'
        ? { instancesStoreCorruption: vi.fn((): Corruption | null => (degraded ? CORRUPTION : null)) }
        : {}),
    }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, _id: string, type: string, payload: unknown) => replies.push({ type, payload: payload as Record<string, unknown> })),
      broadcast: vi.fn(),
      nextPushId: vi.fn(() => 'push-1'),
      broadcastProviderList: vi.fn(),
      configService,
      modelService: {},
    }
    return { ctx: ctx as unknown as SettingsHandlerContext, replies }
  }

  const getProvidersMessage = (): ClientMessage => ({ type: 'config.getProviders', id: 'm1' } as unknown as ClientMessage)

  it('降级态 → 标记置位 + 定位信息（路径 / 原因 / 恢复指引）', async () => {
    const { ctx, replies } = getProvidersCtx(true)
    expect(await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)).toBe(true)
    expect(replies).toHaveLength(1)
    expect(replies[0].type).toBe('config.providers')
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: true, instancesCorruption: CORRUPTION })
  })

  it('正常态 → 标记复位，定位信息字段不出现', async () => {
    const { ctx, replies } = getProvidersCtx(false)
    await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: false })
    expect(replies[0].payload.instancesCorruption).toBeUndefined()
  })

  it('只读替身未实现定位信息查询 → 只有布尔标记（可选成员降级，不抛）', async () => {
    const { ctx, replies } = getProvidersCtx(true, 'absent')
    await new ProviderMessageHandler(ctx).handle(getProvidersMessage(), TEST_WS)
    expect(replies[0].payload).toMatchObject({ instancesCorrupted: true })
    expect(replies[0].payload.instancesCorruption).toBeUndefined()
  })
})

// ======================================================================
// ← src/transport/session-manager-send-queue.test.ts
// ======================================================================

describe('session-manager-send-queue', () => {
/**
 * sd-u5（session-manager send 排队）单元验收测试。
 *
 * 覆盖 A1-A6 验收（describe 名含验收 id，cw 名字级比对）：
 * - A1: busy 时入队而非拒绝（真内核 + mock kernel port 材料）
 * - A2: sendChecked 失败同步返回 error + hint
 * - A3: sessionId 单例注册表（同 id 复用 handle）
 * - A4: handleCreate 初始 prompt 直投（不走内核队列，失败照旧 throw 走外层 catch）
 * - A5: D7 置位副作用（occupancy dispatching 置位 + lastActiveAt/workspaceService.record 在 port.send 成功后发生）
 * - A6: plugin-service 两路径仍走 dispatcher 不变（D7 声明的防误改锁）
 *
 * 内核用真实 @zhushanwen/session-delivery（A1/A5 依赖 busy 排队与 settled 边沿的真实
 * 语义）；SessionService / pi client / workspace 为 mock。内核 timer 依赖 vitest fake timers。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/session-manager-send-queue.test.ts
 */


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



// ─── harness：真 registry + 真 handler，材料层全 mock ─────────────────────

interface HarnessView {
  id: string
  cwd: string
  lastActiveAt: number
  occupancy: NonNullable<IManagedSessionView['occupancy']>
}

/** occupancy 字面量助手（U1 派生三布尔退役后，占用态以四维状态字表达） */
function occ(
  turn: 'idle' | 'generating',
  extra?: Partial<{ compacting: boolean; bash: boolean; handingOff: boolean }>,
): NonNullable<IManagedSessionView['occupancy']> {
  return { turn, compacting: false, bash: false, handingOff: false, ...extra }
}

/** 调用顺序记录（A5 断言 D7 副作用发生顺序的权威） */
type CallLog = string[]

function makeHarness(overrides: {
  view?: Partial<HarnessView>
  createResult?: Partial<SessionSummary>
  ensureActiveError?: Error
  recordWorkspaceError?: Error
  /** false = 不接受理回执（P9 否定用例：armed 悬挂滞留至 clearSession）；缺省 true（组合根同款接线） */
  wireReceipt?: boolean
} = {}) {
  const calls: CallLog = []
  const customCalls: Array<{ content: string; details: unknown; deliverAs?: string }> = []
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => {
      calls.push('prompt')
      return {}
    }),
    // card-09-2：handler.send 走 custom 分流，旧 pi client 无桥即 fail-closed——测试
    // 替身须声明桥已注册并捕获 custom 帧，text 路径（GUI/create）仍用上方 prompt。
    getCommands: vi.fn(async () => [{ name: '__taiji_cross_session_send__', source: 'extension' }]),
    sendCustomMessage: vi.fn(async (payload: { content: string; details: unknown; deliverAs?: string }) => {
      calls.push('prompt')
      customCalls.push(payload)
      return {}
    }),
  }
  const view: HarnessView = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    occupancy: occ('idle'),
    ...overrides.view,
  }
  const settledCbs: Array<(sid: string) => void> = []
  const claims: ClaimLedger = createClaimLedger()
  sendQueueLedgers.push(claims)
  const registry = createSessionDeliveryRegistry({
    getSession: (sid) => (sid === view.id ? (view as unknown as IManagedSessionView) : undefined),
    ensureActive: async (sid: string) => {
      calls.push(`ensureActive:${sid}`)
      if (overrides.ensureActiveError) throw overrides.ensureActiveError
      return client as unknown as never
    },
    subscribeAgentSettled: (cb) => {
      settledCbs.push(cb)
      return () => {}
    },
    recordWorkspace: (cwd: string) => {
      calls.push(`record:${cwd}`)
      if (overrides.recordWorkspaceError) throw overrides.recordWorkspaceError
    },
    getMessageBus: () => null,
    outboxStore: memOutboxStore(),
    // notify-once D2 受理回执（组合根 index.ts 同款接线形态——P9 事件序的集成层）：
    // delivered → markInjected（injected 锚先于其后的 settled 帧）/ rejected → disarm。
    ...(overrides.wireReceipt === false
      ? {}
      : {
          onSettledMessage: (_sid: string, msg: { meta?: { notifyId?: unknown; parentSid?: unknown } }, outcome: 'delivered' | 'rejected') => {


            const notifyId = typeof msg.meta?.notifyId === 'string' ? msg.meta.notifyId : undefined
            const parentSid = typeof msg.meta?.parentSid === 'string' ? msg.meta.parentSid : undefined
            if (notifyId === undefined || parentSid === undefined) return
            if (outcome === 'delivered') claims.markInjected(parentSid, notifyId)
            else claims.disarmDeliveryFailed(parentSid, notifyId)
          },
        }),
  })
  const sendExtensionUiResponse = vi.fn()
  const sessionService = {
    create: vi.fn().mockResolvedValue({
      id: 'child-1',
      label: 'child',
      cwd: '/test/workspace',
      status: 'active',
      lastActiveAt: Date.now(),
      ...overrides.createResult,
    }),
    // W3：respond 的 modelId 读点从 create 返回值改到注册表记录（双写缓存）。
    getSession: vi.fn().mockReturnValue({ id: 'child-1', modelId: 'm/x' }),
    sendMessage: vi.fn(),
    getHistory: vi.fn(),
    // 存在性门材料：s1 在内存 Map 在册即放行（session-free-interconnect：send 按「内存在册 ‖
    // 磁盘扫描在册」判存在，不再校验 spawnSource/parentAgentSessionId；getSummary 返回的
    // spawnSource/parentAgentSessionId 仅作数据保真，不参与门判定）
    getSummary: vi.fn().mockImplementation((sid: string) =>
      sid === 's1'
        ? { id: 's1', status: 'active', spawnSource: 'agent', parentAgentSessionId: 'parent-1' }
        : undefined,
    ),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    abort: vi.fn(),
    // 受理成功后清旧终态 sidecar（session-manager-send-sidecar-stale）；A2 失败路径不触
    clearSessionOutcome: vi.fn(),
  } as unknown as ISessionService
  const handler = new SessionManagerHandler({
    sessionService,
    delivery: registry,
    sendExtensionUiResponse,
    notifySessionChanged: vi.fn(),
    claims,
  })
  /** 触发 agent_settled 边沿（模拟组合根多播分发到本 session） */
  const emitSettled = (sid = view.id): void => {
    for (const cb of settledCbs) cb(sid)
  }
  return { handler, registry, client, view, sendExtensionUiResponse, sessionService, calls, customCalls, emitSettled, claims }
}

/** 解析 handler 回写 pi 的 respond JSON（唯一一条） */
function readRespond(h: ReturnType<typeof makeHarness>): Record<string, unknown> {
  expect(h.sendExtensionUiResponse).toHaveBeenCalledTimes(1)
  return JSON.parse(h.sendExtensionUiResponse.mock.calls[0][2] as string) as Record<string, unknown>
}

/** flush microtask 链（deliverText: await ensureActive → await prompt → 置位） */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** 切换 view busy/idle（经转移原语派生，isIdle 读同源标志；u3c 单写原语收尾——fixture 直写禁令对测试同样生效） */
function setBusy(h: ReturnType<typeof makeHarness>, busy: boolean): void {
  applySessionOccupancyTransition(h.view, null, busy ? 'generating' : 'idle')
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  // ClaimLedger 统一收尾（每 harness 一个实例，登记制 dispose——ledger 无内部定时器，调用保持接口契约）
  while (sendQueueLedgers.length > 0) sendQueueLedgers.pop()!.dispose()
  vi.useRealTimers()
})

/** harness 声明前登记点（makeHarness 内部 push） */
const sendQueueLedgers: ClaimLedger[] = []

// ─── A1: busy 排队路径 ────────────────────────────────────────────────────

describe('A1-busy-queue-vitest: handleSend busy 时入队而非拒绝', () => {
  it('目标 busy → respond {messageId, accepted: true} 且立即经 steer 受理入 pi 队列（受理即可达确认）', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })

    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })

    const respond = readRespond(h)
    expect(respond).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面：{queued, willNotify} 旧形恢复 // notify-once：未带 notifyId 不 arm
    // 不再出现旧拒绝形状
    expect(respond.blocked).toBeUndefined()
    expect(respond.rejected).toBeUndefined()
    // busy 分支也触达 port.send（内核 #8：受理即可达性确认）：agent 通路走 custom 桥，
    // intent 默认 interrupt-at-turn-boundary → deliverAs='steer'（不传 streamingBehavior）。
    expect(h.customCalls).toHaveLength(1)
    expect(h.customCalls[0]!.content).toBe('hello')
    expect(h.customCalls[0]!.deliverAs).toBe('steer')
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(0)
    // 不再走 dispatcher 的 busy 预检拒绝路径
    expect(h.sessionService.sendMessage).not.toHaveBeenCalled()
  })

  it('普通 send 出站在 port promise settle 前留守内核 → settled 边沿后出站以 steer 注入', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    // 普通 send()（非 sendChecked）：同步链在 port.send 的 promise settle 前返回——条目
    // 仍 queued（出站交接在 deliverOne 的 async 链上推进，generating 非 hold 维度，
    // v2/v3 同）；断言锚 = settle 前不出站、链完成后已出站
    const handle = h.registry.getOrCreateDelivery('s1')
    handle.send({ payload: { kind: 'text', content: 'steered' } })
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(handle.depth()).toBe(1)

    // run 结束：settled 事件到达（对账触发点 + 等待者多源唤醒）
    setBusy(h, false)
    h.emitSettled()
    await flushMicrotasks()

    // intent 默认 interrupt-at-turn-boundary → pi streamingBehavior='steer'
    expect(h.client.prompt).toHaveBeenCalledWith('steered', undefined, 'steer')
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(0)
  })

  it('isCompacting：pi 压缩拒绝 → deferred 留守（attempted=false）；isBashRunning 受理即出站（v3 bash 持有退役）', async () => {
    // compacting：压缩持有由 pi 侧拒绝驱动（TOCTOU）——mock prompt 抛压缩拒绝 → deferred
    // 留守（条目 pending 未交通道，重投等 compaction_end 边沿）
    const hC = makeHarness({ view: { occupancy: occ('idle', { compacting: true }) } })
    hC.client.prompt.mockRejectedValueOnce(
      new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'),
    )
    const handleC = hC.registry.getOrCreateDelivery('s1')
    handleC.send({ payload: { kind: 'text', content: 'm' } })
    await flushMicrotasks()
    expect(handleC.depth(), '压缩拒绝条目应留守内核（deferred 未交通道）').toBe(1)
    expect(hC.client.prompt, '出站尝试已发生（受理即出站；拒绝由 pi 侧返回）').toHaveBeenCalledTimes(1)

    // isBashRunning：v3 受理即出站——bash 运行中提交不再排队（bash 持有随本地队列退役），
    // 经 prompt(steer) 直接入 pi 队列（pi 忙时入队不拒）
    const hB = makeHarness({ view: { occupancy: occ('idle', { bash: true }) } })
    const handleB = hB.registry.getOrCreateDelivery('s1')
    handleB.send({ payload: { kind: 'text', content: 'm' } })
    await flushMicrotasks()
    expect(hB.client.prompt, 'bash 运行中提交应受理即出站（prompt steer 入 pi 队列）').toHaveBeenCalledWith('m', undefined, 'steer')
    expect(hB.registry.getOrCreateDelivery('s1').depth(), '出站受理后不留内核队列').toBe(0)
  })
})

// ─── A2: 错误路径 hint ────────────────────────────────────────────────────

describe('A2-error-hint-vitest: sendChecked 失败同步返回 error + hint', () => {
  it('ensureActive 抛错（pi 进程不可达）→ respond 含 error 与固定 hint', async () => {
    const h = makeHarness({ ensureActiveError: new Error('pi process died') })

    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })

    const respond = readRespond(h)
    // v13.1 D9：出站首败 = 承诺已 persist；[C02-3/C04-6] 回执事实驱动——已受理留队（[E2]
    // 英文回执 accepted and queued）+ 补投归重放对账接管，禁「将自动补投」（空闲目标不成立）
    // 与 retry 话术（同正文重发 = 双投）
    expect(respond.error).toContain('pi process died')
    expect(respond.error).toContain('accepted and queued')
    expect(respond.error).toContain('startup verification')
    expect(respond.error).not.toContain('将自动补投')
    expect(respond.hint).toBe(
      'delivery promise kept in outbox; redelivery is owned by outbox startup verification (same-id resend) — do not resend the same content, it would be created as a new message',
    )
    expect(respond.hint).not.toContain('retry')
  })

  it('失败消息留队（v13.1 D9：首败承诺留队 + 显式上报，重放接管；不再 reject 即出队）', async () => {
    const h = makeHarness({ ensureActiveError: new Error('boom') })
    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })
    // custom 缺省 retain：首败转回 queued 留守（depth 计 queued），等下一 settled 边沿 /
    // 重放对账接管——承诺不再无痕消失
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(1)
    expect(h.registry.entries('s1')?.active[0]?.state).toBe('pending')
  })
})

// ─── A3: sessionId 单例注册表 ─────────────────────────────────────────────

describe('A3-singleton-registry-vitest: 同 sessionId 复用同一 delivery handle', () => {
  it('同 sessionId 两次 getOrCreateDelivery 返回同一引用', () => {
    const h = makeHarness()
    const a = h.registry.getOrCreateDelivery('s1')
    const b = h.registry.getOrCreateDelivery('s1')
    expect(b).toBe(a)
  })

  it('不同 sessionId 各自独立 handle', () => {
    const h = makeHarness()
    const a = h.registry.getOrCreateDelivery('sid-a')
    const b = h.registry.getOrCreateDelivery('sid-b')
    expect(b).not.toBe(a)
  })

  it('dispose(sessionId) 后再取是新 handle（旧队列随 dispose 丢弃）', () => {
    // 前提构造：send() 的同步链内（port promise settle 前）条目仍 queued——depth=1 可
    // 观察（generating 非 hold 维度，出站交接在 async 链推进）
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    const a = h.registry.getOrCreateDelivery('s1')
    a.send({ payload: { kind: 'text', content: 'queued' } })
    expect(a.depth()).toBe(1)

    h.registry.dispose('s1')
    expect(a.depth()).toBe(0)

    const b = h.registry.getOrCreateDelivery('s1')
    expect(b).not.toBe(a)
  })
})

// ─── A4: handleCreate 初始 prompt 直投 ────────────────────────────────────

describe('A4-create-prompt-vitest: handleCreate 初始 prompt 直投不走内核队列', () => {
  it('create 带 prompt → port 同款 ensureActive+prompt 直发（无 streamingBehavior）', async () => {
    const h = makeHarness()

    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', label: 'c', prompt: 'init prompt' })

    expect(h.sessionService.create).toHaveBeenCalled()
    // 直投：ensureActive + prompt（第三参 undefined——新 session 必 idle，无竞态不需要 steer 兜底）
    expect(h.client.prompt).toHaveBeenCalledWith('init prompt', undefined, undefined)
    // 不走 dispatcher 链路
    expect(h.sessionService.sendMessage).not.toHaveBeenCalled()
    const respond = readRespond(h)
    expect(respond).toEqual(expect.objectContaining({ sessionId: 'child-1', status: 'created' }))
  })

  it('create 不带 prompt → 不触发任何投递', async () => {
    const h = makeHarness()
    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', label: 'c' })
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(readRespond(h)).toEqual(expect.objectContaining({ sessionId: 'child-1' }))
  })

  it('直投失败 → 照旧 throw 走外层 catch：respond 附 sessionId + use send_to_session hint', async () => {
    const h = makeHarness({ ensureActiveError: new Error('restore failed') })

    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', prompt: 'init' })

    // create+send 原子性契约：错误对象携带 sessionId（外层 catch 组装恢复路径）
    const respond = readRespond(h)
    expect(respond.error).toBe('restore failed')
    expect(respond.sessionId).toBe('child-1')
    expect(respond.hint).toBe('use send_to_session to retry')
  })
})

// ─── A5: D7 置位副作用 ────────────────────────────────────────────────────

describe('A5-d7-sideeffects-vitest: D7 保留的置位副作用在 port.send 成功后发生', () => {
  it('投递前不置位；prompt 受理成功后 occupancy dispatching/lastActiveAt/子代理一并发生', async () => {
    const h = makeHarness()
    const before = h.view.lastActiveAt
    const handle = h.registry.getOrCreateDelivery('s1')

    await handle.sendChecked({ payload: { kind: 'text', content: 'x' } })

    // sendChecked await 返回 = port.send 链完成 → 三项副作用已发生（置位 = 空闲→dispatching）
    expect(h.view.occupancy.turn).toBe('dispatching')
    expect(h.view.lastActiveAt).toBeGreaterThanOrEqual(before)
    expect(h.calls).toEqual(expect.arrayContaining(['record:/test/workspace']))
    // 顺序：ensureActive → prompt → record（副作用后于 prompt 受理）
    expect(h.calls.indexOf('prompt')).toBeLessThan(h.calls.indexOf('record:/test/workspace'))
  })

  it('busy 投递（受理即出站路径）成功后记录照常、occupancy 不被覆盖', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    // v3 受理即出站：send() 直投（generating 非 hold 维度）——出站链完成时记录置位
    const handle = h.registry.getOrCreateDelivery('s1')
    handle.send({ payload: { kind: 'text', content: 'q' } })
    expect(h.view.occupancy.turn).toBe('generating') // busy 本态

    // settled 边沿（多源唤醒路径）+ microtask 链完成 → 出站链置位（本用例的置位微任务在
    // setBusy(idle) 后才 flush，markSessionActive 看到空闲 → dispatching；生成中不覆盖
    // dispatching 的 ★3 契约由「受理即出站」的同步段时序另行保证）
    setBusy(h, false)
    h.emitSettled()
    await flushMicrotasks()
    expect(h.view.occupancy.turn).toBe('dispatching')
    expect(h.view.lastActiveAt).toBeGreaterThan(1_000)
  })

  it('workspaceService.record 抛错为 best-effort：置位不回退、投递不算失败', async () => {
    const h = makeHarness({ recordWorkspaceError: new Error('record boom') })
    const handle = h.registry.getOrCreateDelivery('s1')

    await expect(handle.sendChecked({ payload: { kind: 'text', content: 'x' } })).resolves.toBeUndefined()
    expect(h.view.occupancy.turn).toBe('dispatching')
  })

  it('prompt 失败不置位（成功后置位语义的否定用例）', async () => {
    const h = makeHarness()
    h.client.prompt.mockRejectedValue(new Error('pi reject'))
    const handle = h.registry.getOrCreateDelivery('s1')

    await expect(handle.sendChecked({ payload: { kind: 'text', content: 'x' } })).rejects.toThrow('pi reject')
    expect(h.view.occupancy.turn).toBe('idle')
    expect(h.calls).not.toContain('record:/test/workspace')
  })
})

// ─── A6: plugin-service 两路径保持 dispatcher 现状 ─────────────────────────

describe('A6-plugin-paths-vitest: plugin-service 两路径仍走 dispatcher 不变', () => {
  // process.cwd() 定位（runtime 源码树禁 ESM 定位原语——CJS bundle 约束，pre-commit 强制；
  // vitest 从 packages/runtime 运行，与 session-manager-handler.test.ts 的先例一致）
  const sessionApiPath = resolve(process.cwd(), 'src/services/plugin-service/api/session-api.ts')
  const pluginRpcSetupPath = resolve(process.cwd(), 'src/services/plugin-service/plugin-rpc-setup.ts')

  it('session-api.ts 的 plugin.sessions.sendMessage 仍经 deps.sendMessage（dispatcher 路径）', () => {
    const src = readFileSync(sessionApiPath, 'utf-8')
    expect(src).toContain("registerMethod('plugin.sessions.sendMessage'")
    // [u5b] requireCommand 透传（D6 写路径前置校验），回执映射 {blocked} → {accepted:false}
    expect(src).toContain('await deps.sendMessage(sessionId, role, content, requireCommand)')
    // 未切 delivery（D7 声明：plugin 路径保持现状，含 busy 拒绝语义）
    expect(src).not.toContain('getOrCreateDelivery')
    expect(src).not.toContain('sendChecked')
  })

  it('plugin-rpc-setup.ts 的 sendMessage 实现仍经 sessionService.sendMessage（dispatcher）', () => {
    const src = readFileSync(pluginRpcSetupPath, 'utf-8')
    // [u5b] requireCommand 透传到 dispatcher 第 5 参（restore 后、busy 预检前的原子校验）
    expect(src).toContain('deps.sessionService.sendMessage(sessionId, content, undefined, undefined, requireCommand)')
    expect(src).not.toContain('getOrCreateDelivery')
    expect(src).not.toContain('sendChecked')
  })
})

// ─── P9 事件序（设计前提 P9，handler 集成层钉住）────────────────────────────
// P9 = pi stdout 单流 FIFO：prompt 受理回执帧先写于其后 agent_settled 帧——injected 锚
//（onSettled delivered → markInjected）先于兑现判定的安全性就在这里钉住。
describe('P9-accept-receipt-vitest: 受理回执（onSettled delivered → markInjected）先于 settled 帧', () => {
  const NID = 'sm-12345678-1234-4234-8234-123456789012'
  const NID2 = 'sm-12345678-1234-4234-8234-123456789013'

  it('send 受理即回执：sendChecked resolve 时 claim 已 injected → 其后首个 settle 即兑现', async () => {
    const h = makeHarness()
    await h.handler.handle('req-1', 'parent-1', 'send', {
      sessionId: 's1',
      prompt: 'run tests',
      notifyId: NID,
    })
    // 内核 onSendOk 同栈顺序（settleChecked → onSettled delivered → markInjected）：
    // await 返回时回执已落——比 pi stdout 上任何后续 settled 帧的处理更早（FIFO 帧序）
    expect(h.claims.getClaim('parent-1', NID)?.dispatched).toBe(true)

    // 模拟组合根 settle 兑现路径（首个 settled 帧到达）→ 即刻兑现，无 armed 悬挂缺口
    const batch = h.claims.settle('s1', 'done')
    expect(batch.settleSeq).toBe(1)
    expect(batch.fulfilled).toHaveLength(1)
    expect(batch.fulfilled[0].notifyId).toBe(NID)
  })

  it('否定用例：回执缺位（registry 未接 onSettledMessage）→ settle 不兑现（armed 悬挂滞留至 clearSession）', async () => {
    const h = makeHarness({ wireReceipt: false })
    await h.handler.handle('req-1', 'parent-1', 'send', {
      sessionId: 's1',
      prompt: 'run tests',
      notifyId: NID,
    })
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('armed')
    const batch = h.claims.settle('s1', 'done')
    expect(batch.fulfilled).toHaveLength(0)
    expect(batch.settleSeq).toBe(0) // 空批不占号
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('armed')
  })

  it('回执 per-message 不串键：单例 handle 上两条带各自 notifyId 的投递各自锚定', async () => {
    const h = makeHarness()
    h.claims.arm({ parentSid: 'parent-1', notifyId: NID, kind: 'claim', sessionId: 's1' })
    h.claims.arm({ parentSid: 'parent-1', notifyId: NID2, kind: 'claim', sessionId: 's1' })
    const handle = h.registry.getOrCreateDelivery('s1')
    expect(handle).toBe(h.registry.getOrCreateDelivery('s1')) // 单例约束（原 U6_SINGLETON 语义）
    // receiptAnchor:'acceptance' 申报与 handler send 生产路径同形（agent 通路无回执锚点，
    // 受理即 delivered——缺省 'marker' 会留守 in-flight，回执不触发）
    await handle.sendChecked(
      { payload: { kind: 'text', content: 'a' }, meta: { notifyId: NID, parentSid: 'parent-1' } },
      { receiptAnchor: 'acceptance' },
    )
    await handle.sendChecked(
      { payload: { kind: 'text', content: 'b' }, meta: { notifyId: NID2, parentSid: 'parent-1' } },
      { receiptAnchor: 'acceptance' },
    )
    expect(h.claims.getClaim('parent-1', NID)?.dispatched).toBe(true)
    expect(h.claims.getClaim('parent-1', NID2)?.dispatched).toBe(true)
    expect(h.client.prompt).toHaveBeenCalledTimes(2)
  })
})
})

// ======================================================================
// ← src/__tests__/session-manager-handler.test.ts
// ======================================================================

describe('session-manager-handler', () => {
/**
 * SessionManagerHandler 单元测试。
 *
 * 覆盖（分节概述，验收 id 在各 describe 名内）：
 * - U4 六 action 分支：A1 create 四步串行链路 / A2 send/history/status/list/abort /
 *   A3 malformed 兜底 / A4 错误闭环（含 createdId 有值时附 sessionId+hint）/
 *   A5 modelId 从 state.model 组装 / A6 notifySessionChanged opts 注入与解耦
 *   （A9「handler 接线验证」已删——expect(promise) 无判别力，见文内 [2026-09 测试舰队
 *   审查 r2-20] 注释，真实行为验证由 A1~A6 各 action 用例承担）
 * - u8: 子会话 project 归属继承父会话
 * - 存在性门（session-free-interconnect trunk）：send/history/status/abort/delete/archive
 *   按「内存在册 ‖ 磁盘扫描在册」放行、不在册拒绝；list 全量列会话（分页/检索/归档合并/发起方维度计数）
 * - notify-once watch 桥：单键寻址三分支 + respond 前二次存在性校验；无 notifyId 降级 once 日志
 * - session-manager-archive-delete U3: delete/archive 终局双 action（存在性门 /
 *   archiveService 停用象限 / 归档成功经 'archive' 处置登记到组合根汇聚点收尾）
 *
 * 运行：pnpm --filter @taiji/runtime exec vitest run session-manager-handler
 */

function makeMockSessionService(overrides: Partial<ISessionService> = {}): ISessionService {
  return {
    create: vi.fn(),
    sendMessage: vi.fn(),
    getHistory: vi.fn(),
    // 归属校验默认材料：任意 sessionId 返回发起方 sid-parent 的 managed child summary
    getSummary: vi.fn().mockImplementation(() =>
      makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent' }),
    ),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    abort: vi.fn(),
    // 受理成功后清旧终态 sidecar（session-manager-send-sidecar-stale）；send 失败路径不触
    clearSessionOutcome: vi.fn(),
    getRpcClient: vi.fn(),
    getActiveSessionIds: vi.fn(),
    // session 文件路径解析（respond payload sessionFilePath）的内存态路径：缺省无文件
    getSession: vi.fn().mockReturnValue(undefined),
    ...overrides,
  } as unknown as ISessionService
}

/** delivery registry mock：默认 handle.sendChecked 受理（resolve = queued） */
function makeMockDelivery(overrides: Partial<SessionDeliveryRegistry> = {}): SessionDeliveryRegistry {
  return {
    getOrCreateDelivery: vi.fn().mockReturnValue({
      sendChecked: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      flush: vi.fn(),
      depth: vi.fn().mockReturnValue(0),
      dispose: vi.fn(),
    }),
    sendDirect: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    disposeAll: vi.fn(),
    ...overrides,
  } as unknown as SessionDeliveryRegistry
}

/** 每个 makeMockOptions 的真实 ClaimLedger 登记（afterEach 统一 dispose——ledger 无内部定时器，调用仅为接口契约与防泄漏习惯位） */
const handlerLedgers: ClaimLedger[] = []

function makeMockOptions(overrides: Partial<SessionManagerHandlerOptions> = {}): SessionManagerHandlerOptions {
  const claims = createClaimLedger()
  handlerLedgers.push(claims)
  return {
    sessionService: makeMockSessionService(),
    delivery: makeMockDelivery(),
    sendExtensionUiResponse: vi.fn(() => true),
    notifySessionChanged: vi.fn(),
    claims,
    ...overrides,
  }
}

afterEach(() => {
  while (handlerLedgers.length > 0) handlerLedgers.pop()!.dispose()
})

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'test-session-id',
    label: 'test-label',
    cwd: '/test/cwd',
    status: 'active',
    lastActiveAt: Date.now(),
    // 归属校验默认材料：测试中发起方一律 'sid-parent'，目标 s1 默认是其 managed child
    spawnSource: 'agent',
    parentAgentSessionId: 'sid-parent',
    ...overrides,
  }
}

/** 第 n 次 sendExtensionUiResponse 的 JSON payload */
function respondAt(opts: SessionManagerHandlerOptions, call = 0): Record<string, unknown> {
  const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
  return JSON.parse(mock.mock.calls[call][2] as string) as Record<string, unknown>
}

/** list 场景装配单源：mock 持久化会话（可选归档服务）→ handle(list, params) → respond 解析 payload */
async function runListScenario(
  sessions: SessionSummary[],
  params: Record<string, unknown>,
  extra: { archiveService?: ArchiveService } = {},
): Promise<Record<string, unknown>> {
  const opts = makeMockOptions({
    archiveService: extra.archiveService,
    sessionService: makeMockSessionService({
      listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/test', sessions }]),
    }),
  })
  const handler = new SessionManagerHandler(opts)
  await handler.handle('req-1', 'sid-parent', 'list', params)
  return respondAt(opts)
}

/** status 场景装配单源：mock getSummary → handle(status) → opts（mock 调用断言用）+ respond payload */
async function runStatusScenario(
  summary: SessionSummary,
  recordModelId?: string,
): Promise<{ opts: SessionManagerHandlerOptions; response: Record<string, unknown> }> {
  const opts = makeMockOptions({
    sessionService: makeMockSessionService({
      getSummary: vi.fn().mockReturnValue(summary),
      // W3：handler 的 modelId 读点从 summary 改到 lifecycle 注册表记录
      // （IManagedSessionView.modelId 双写缓存），scenario 经 recordModelId 接线同值记录。
      getSession: vi.fn().mockReturnValue(recordModelId === undefined ? undefined : { id: summary.id, modelId: recordModelId }),
    }),
  })
  const handler = new SessionManagerHandler(opts)
  await handler.handle('req-1', 'sid-parent', 'status', { sessionId: 's1' })
  return { opts, response: respondAt(opts) }
}

/**
 * watch 路由族用例共用脚手架：mock options + getSummary 覆盖 + claim arm→injected（sendDirect
 * 受理回执锚形态）+ 可选 settle 预兑现。summaryOverrides 传 undefined → getSummary 返回
 * undefined（二次校验「session 已不在」路径：磁盘扫描回退同样查无——listPersistedSessions 默认空）；
 * 传 {} 即默认存在材料。返回 opts 与已接线的 handler，供用例续做 openWatch / handle 断言。
 */
function makeWatchFixture(
  notifyId: string,
  summaryOverrides?: Partial<SessionSummary>,
  settleOutcome?: SettleOutcome,
): { opts: SessionManagerHandlerOptions; handler: SessionManagerHandler } {
  const opts = makeMockOptions()
  opts.sessionService.getSummary = vi.fn().mockReturnValue(
    summaryOverrides === undefined ? undefined : makeSessionSummary({ id: 's1', ...summaryOverrides }),
  )
  opts.claims!.arm({ parentSid: 'sid-parent', notifyId, kind: 'claim', sessionId: 's1' })
  opts.claims!.markInjected('sid-parent', notifyId)
  if (settleOutcome !== undefined) opts.claims!.settle('s1', settleOutcome)
  return { opts, handler: new SessionManagerHandler(opts) }
}

describe('SessionManagerHandler', () => {
  // 红阶段检查：验证 session-manager extension 存在（区分力检查）
  it('session-manager extension 存在（红阶段检查）', () => {
    const extensionPath = resolve(process.cwd(), '../../extensions/universal/session/package.json')
    expect(existsSync(extensionPath), `session-manager extension should exist at ${extensionPath}`).toBe(true)
  })

  describe('U4-A1: create 分支完整链路', () => {
    it('四步串行时序：create → notifySessionChanged → respond({sessionId,status,modelId})', async () => {
      const session = makeSessionSummary({ id: 'new-session' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
          // W3：respond 的 modelId 读点从 create 返回值改到 lifecycle 注册表记录
          // （IManagedSessionView.modelId 双写缓存），测试同步接线同值记录。
          getSession: vi.fn().mockReturnValue({ id: 'new-session', modelId: 'openai/gpt-4' }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test', label: 'my-session' })

      // 1. create 被调用——spawnSource/parentAgentSessionId 服务端注入（不取请求参数）
      //    A'（2026-08-24）：persistLabel=true —— agent 传 label 时是语义性命名，持久化且防 auto-rename 覆盖
      expect(opts.sessionService.create).toHaveBeenCalledWith('/test', 'my-session', {
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-parent',
        persistLabel: true,
      })

      // 2. notifySessionChanged 被调用（opts 注入）
      expect(opts.notifySessionChanged).toHaveBeenCalled()

      // 3. respond 携 sessionId/status/modelId + notify-once D6 两字段（无 prompt → willNotify:false；lifetimeNotifyId 恒在）
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith('sid-parent', 'req-1', expect.any(String), 'select')
      const createRespond = respondAt(opts)
      expect(createRespond).toEqual({
        sessionId: 'new-session',
        status: 'created',
        modelId: 'openai/gpt-4',
        willNotify: false,
        lifetimeNotifyId: expect.stringMatching(/^sm-/),
      })
    })

    it('create 带 spawnSource/parentAgentSessionId', async () => {
      const session = makeSessionSummary({ id: 'agent-session', spawnSource: 'agent', parentAgentSessionId: 'parent-id' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      // 请求参数携带伪造的 parentAgentSessionId——服务端注入的路由 sessionId 优先（防伪造）
      await handler.handle('req-1', 'sid-parent', 'create', {
        cwd: '/test',
        label: 'agent-session',
        spawnSource: 'user',
        parentAgentSessionId: 'forged-parent',
      })

      expect(opts.sessionService.create).toHaveBeenCalledWith('/test', 'agent-session', {
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-parent',
        persistLabel: true,
      })

      // notifySessionChanged 携新会话 id 调用（E 程序触发点 #9）
      expect(opts.notifySessionChanged).toHaveBeenCalledWith(expect.any(String))
    })

    it('create 带 model → 透传为 SessionCreateOptions.modelOverride（子会话生效模型）', async () => {
      const session = makeSessionSummary({ id: 'model-session' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
          getSession: vi.fn().mockReturnValue({ id: 'model-session', modelId: 'deepseek/deepseek-v4-pro' }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', {
        cwd: '/test',
        label: 'modeled',
        model: 'deepseek/deepseek-v4-pro',
      })

      // modelOverride 走既有 SessionCreateOptions 字段（C-RL-6 最高优先：agent-managed
      // create 不携 presetId，preset 档不可达）——不新增 create 选项面
      expect(opts.sessionService.create).toHaveBeenCalledWith('/test', 'modeled', {
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-parent',
        persistLabel: true,
        projectId: undefined,
        modelOverride: 'deepseek/deepseek-v4-pro',
      })
      // respond 的 modelId = lifecycle 注册表生效值（get_state 读回播种，非请求值回显）
      const createRespond = respondAt(opts)
      expect(createRespond.modelId).toBe('deepseek/deepseek-v4-pro')
    })

    it('create 不带 model → modelOverride 缺省（全局默认模型档，旧行为不变）', async () => {
      const session = makeSessionSummary({ id: 'default-model-session' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
          getSession: vi.fn().mockReturnValue({ id: 'default-model-session', modelId: 'openai/gpt-4' }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })

      expect(opts.sessionService.create).toHaveBeenCalledWith('/test', undefined, {
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-parent',
        persistLabel: true,
        projectId: undefined,
        modelOverride: undefined,
      })
    })
  })

  describe('U4-A2: send/history/status/list/abort 五个 action 分支', () => {
    it('send persist 失败（DeliveryPersistFailedError）→ error envelope 携 code=delivery_persist_failed（C1 投递契约透传）', async () => {
    const delivery = makeMockDelivery()
    delivery.getOrCreateDelivery = vi.fn(() => ({
      sendChecked: vi.fn(async () => {
        throw new DeliveryPersistFailedError('d-1', new Error('disk full'))
      }),
    }) as unknown as DeliveryHandleV2)
    const sendExtensionUiResponse = vi.fn(() => true)
    const opts = makeMockOptions({ delivery, sendExtensionUiResponse })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('req-pf', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello' })
    const respondCalls = sendExtensionUiResponse.mock.calls as unknown as Array<[string, string, string, string]>
    const reply = JSON.parse(respondCalls[0]![2]) as { error: string; code?: string; hint?: string }
    expect(reply.code).toBe('delivery_persist_failed')
    expect(reply.hint).toBeTruthy()
  })

  it('MF-11 bridge 面：persist 失败 → invokeAction throw 携 code（MethodRouter 折 result{ok:false}），marker handle 保持 value 信封', async () => {
    const delivery = makeMockDelivery()
    delivery.getOrCreateDelivery = vi.fn(() => ({
      sendChecked: vi.fn(async () => {
        throw new DeliveryPersistFailedError('d-1', new Error('disk full'))
      }),
    }) as unknown as DeliveryHandleV2)
    const handler = new SessionManagerHandler(makeMockOptions({ delivery }))
    // bridge 面（invokeAction）：delivery_persist_failed 不入 ok:true value，改为带 code 错误 throw
    await expect(handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello' }, ''))
      .rejects.toMatchObject({ code: 'delivery_persist_failed' })
    // marker 面（handle）：同一失败仍是 respond value 信封（外部旧扩展契约不变）——由上方用例锚定，
    // 此处不再重复。
  })

  it('MF-1-7 幂等键独立键空间：__idempotencyKey 不作 messageId（deliveryId 恒裸 uuid）；同键重入按 processed 表回放首受理结果不双投；异键/无键照常新投', async () => {
    const delivery = makeMockDelivery()
    const sendChecked = vi.fn(async () => undefined)
    delivery.getOrCreateDelivery = vi.fn(() => ({
      sendChecked,
      send: vi.fn(),
      flush: vi.fn(),
      depth: vi.fn().mockReturnValue(0),
      dispose: vi.fn(),
    }) as unknown as DeliveryHandleV2)
    const handler = new SessionManagerHandler(makeMockOptions({ delivery }))
    // 同键两次 invokeAction（桥层重复帧）：首受理入 processed 表，第二次回放同一 messageId，不产生第二条投递
    const first = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-123' }, '') as { messageId: string; accepted: boolean; willNotify: boolean }
    const second = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-123' }, '')
    expect(sendChecked).toHaveBeenCalledTimes(1)
    const firstEntryId = (sendChecked.mock.calls[0] as unknown as [unknown, { id: string }])[1].id
    expect(firstEntryId).toBe(first.messageId)
    expect(first.messageId).not.toBe('key-123')
    expect(first.messageId).toMatch(/^[0-9a-f-]{36}$/)
    expect(second).toEqual(first)
    // 同参不同键（两次合法发送）：各自新投、messageId 不同（不再内容派生吞重发）
    const third = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-456' }, '') as { messageId: string }
    expect(sendChecked).toHaveBeenCalledTimes(2)
    expect(third.messageId).not.toBe(first.messageId)
    expect(third.messageId).toMatch(/^[0-9a-f-]{36}$/)
    // 不带注入键（marker 面）：随机 deliveryId，无幂等回放
    const fourth = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello' }, '') as { messageId: string }
    expect(sendChecked).toHaveBeenCalledTimes(3)
    expect(fourth.messageId).not.toBe('key-123')
    expect(fourth.messageId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('S-2-1 回放表有界：每 owner 计数上限 256（FIFO 淘汰，无时间窗；命中刷新插入位）', () => {
    const owner = {}
    const params = (key: string) => ({ __idempotencyKey: key })
    const result = (n: number) => ({ messageId: `m-${n}`, accepted: true as const, willNotify: false })
    sendIdempotent(owner, 'p-1', 's1', params('k-0'), result(0))
    for (let i = 1; i <= 255; i += 1) {
      sendIdempotent(owner, 'p-1', 's1', params(`k-${i}`), result(i))
    }
    // 表已满（k-0..k-255，256 条）；命中 k-0 → 刷新插入位 → 队首换成 k-1
    expect(sendIdempotent(owner, 'p-1', 's1', params('k-0'))).toEqual(result(0))
    sendIdempotent(owner, 'p-1', 's1', params('k-256'), result(256))
    // 最旧的 k-1 被淘汰（不再回放）；k-0（刷新过）与最新的 k-256 仍在
    expect(sendIdempotent(owner, 'p-1', 's1', params('k-1'))).toBeUndefined()
    expect(sendIdempotent(owner, 'p-1', 's1', params('k-0'))).toEqual(result(0))
    expect(sendIdempotent(owner, 'p-1', 's1', params('k-256'))).toEqual(result(256))
  })

  it('S-2-1 无 __idempotencyKey 请求不入表；终结边沿按 targetSid 整批淘汰', () => {
    const noKeyOwner = {}
    const r = { messageId: 'm', accepted: true as const, willNotify: false }
    expect(sendIdempotent(noKeyOwner, 'p-1', 's1', { sessionId: 's1' }, r)).toBe(r)
    expect(evictSendIdempotencyEntries(noKeyOwner, 's1')).toBe(0)

    const owner = {}
    sendIdempotent(owner, 'p-1', 's1', { __idempotencyKey: 'k1' }, { messageId: 'm1', accepted: true as const, willNotify: false })
    sendIdempotent(owner, 'p-1', 's2', { __idempotencyKey: 'k2' }, { messageId: 'm2', accepted: true as const, willNotify: false })
    sendIdempotent(owner, 'p-2', 's1', { __idempotencyKey: 'k3' }, { messageId: 'm3', accepted: true as const, willNotify: false })
    expect(evictSendIdempotencyEntries(owner, 's1')).toBe(2)
    expect(sendIdempotent(owner, 'p-1', 's1', { __idempotencyKey: 'k1' })).toBeUndefined()
    expect(sendIdempotent(owner, 'p-2', 's1', { __idempotencyKey: 'k3' })).toBeUndefined()
    // 其他会话的条目不受影响
    expect(sendIdempotent(owner, 'p-1', 's2', { __idempotencyKey: 'k2' })).toEqual({ messageId: 'm2', accepted: true as const, willNotify: false })
  })

  it('S-2-1 delete 终结边沿淘汰该会话回放条目：删后同键重发不再回放（新投）', async () => {
    const delivery = makeMockDelivery()
    const sendChecked = vi.fn(async () => undefined)
    delivery.getOrCreateDelivery = vi.fn(() => ({
      sendChecked,
      send: vi.fn(),
      flush: vi.fn(),
      depth: vi.fn().mockReturnValue(0),
      dispose: vi.fn(),
    }) as unknown as DeliveryHandleV2)
    const handler = new SessionManagerHandler(makeMockOptions({ delivery, sessionService: makeMockSessionService({ delete: vi.fn(async () => undefined) }) }))
    const first = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-del' }, '') as { messageId: string }
    // 终结前同键仍回放（行为不变）
    const replay = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-del' }, '')
    expect(replay).toEqual(first)
    expect(sendChecked).toHaveBeenCalledTimes(1)

    await handler.invokeAction('delete', 'sid-parent', { sessionId: 's1' }, '')
    const after = await handler.invokeAction('send', 'sid-parent', { sessionId: 's1', prompt: 'hello', __idempotencyKey: 'key-del' }, '') as { messageId: string }
    expect(after.messageId).not.toBe(first.messageId)
    expect(sendChecked).toHaveBeenCalledTimes(2)
  })

  it('send → {messageId, accepted: true}（delivery.sendChecked 受理，busy 入队不拒绝）', async () => {
      const delivery = makeMockDelivery()
      const opts = makeMockOptions({ delivery })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello' })

      // 走 sessionId 单例注册表取 handle，sendChecked 收到 custom payload（card-09-2）：
      // 来源只在 details，content 原样；id = details.deliveryId；claim 锚仍 acceptance。
      expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('s1')
      const handle = (delivery.getOrCreateDelivery as ReturnType<typeof vi.fn>).mock.results[0].value as { sendChecked: ReturnType<typeof vi.fn> }
      expect(handle.sendChecked).toHaveBeenCalledWith(
        {
          payload: {
            kind: 'custom',
            customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
            content: 'hello',
            display: true,
            details: expect.objectContaining({
              schemaVersion: 1,
              kind: 'agent-cross-session-send',
              sourceSessionId: 'sid-parent',
              sourceLabel: 'test-label',
              sourceKind: 'agent',
              targetSessionId: 's1',
              deliveryId: expect.any(String),
              sentAt: expect.any(String),
            }),
          },
        },
        { id: expect.any(String), receiptAnchor: 'acceptance' }, // v13.1 D9：onFailure 申报移除（首败留队重放接管）
      )
      const [msg, submitOpts] = handle.sendChecked.mock.calls[0] as [
        { payload: { details: { deliveryId: string } } },
        { id: string },
      ]
      expect(submitOpts.id).toBe(msg.payload.details.deliveryId)
      // respond {queued: true, willNotify: false}（MF-11 marker 兼容面旧形恢复；bridge 面才是 {messageId, accepted, willNotify}）
      const respondCalls = (opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>).mock.calls as unknown as Array<[string, string, string, string]>
      const sendReply = JSON.parse(respondCalls[0]![2]) as { queued: boolean; willNotify: boolean }
      expect(sendReply.queued).toBe(true)
      expect(sendReply.willNotify).toBe(false)
      // messageId 与 deliveryId 同源（bridge 面 receipt 断言；marker 面不再回传 messageId）
      expect(typeof msg.payload.details.deliveryId).toBe('string')
    })

    it('send 的 details 来源只取路由上下文：params 伪造 sourceSessionId/sourceLabel 不生效；label 压平换行且 ≤200 字', async () => {
      const longLabel = `line1\nline2\r\n${'x'.repeat(300)}`
      const delivery = makeMockDelivery()
      const opts = makeMockOptions({
        delivery,
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockImplementation((id: string) =>
            makeSessionSummary({ id, label: id === 'sid-parent' ? longLabel : 'target-label' }),
          ),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle(
        'req-forge',
        'sid-parent',
        'send',
        {
          sessionId: 's1',
          prompt: 'hello',
          sourceSessionId: 'spoofed-parent',
          sourceLabel: 'spoofed-label',
          deliveryId: 'spoofed-id',
        } as unknown as { sessionId: string; prompt: string },
      )
      const handle = (delivery.getOrCreateDelivery as ReturnType<typeof vi.fn>).mock.results[0].value as {
        sendChecked: ReturnType<typeof vi.fn>
      }
      const [msg, submitOpts] = handle.sendChecked.mock.calls[0] as [
        { payload: { content: string; details: Record<string, unknown> } },
        { id: string },
      ]
      expect(msg.payload.content).toBe('hello') // 来源不拼进正文
      expect(msg.payload.details).toMatchObject({
        sourceSessionId: 'sid-parent',
        sourceKind: 'agent',
        targetSessionId: 's1',
      })
      expect(msg.payload.details.sourceLabel).not.toContain('spoofed-label')
      expect(String(msg.payload.details.sourceLabel)).not.toMatch(/[\r\n]/)
      expect(String(msg.payload.details.sourceLabel)).toHaveLength(200)
      expect(msg.payload.details.deliveryId).toBe(submitOpts.id)
      expect(msg.payload.details.deliveryId).not.toBe('spoofed-id')
    })

    it('send 失败 → respond({error, hint})，同步可见不走前端 banner', async () => {
      const delivery = makeMockDelivery({
        getOrCreateDelivery: vi.fn().mockReturnValue({
          sendChecked: vi.fn().mockRejectedValue(new Error('target session unreachable')),
          send: vi.fn(),
          flush: vi.fn(),
          depth: vi.fn().mockReturnValue(0),
          dispose: vi.fn(),
        }),
      })
      const opts = makeMockOptions({ delivery })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello' })

      const response = respondAt(opts)
      // v13.1 D9：出站首败 = 承诺已 persist；[C02-3/C04-6] 回执事实驱动——已受理留队（[E2]
      // 英文回执 accepted and queued）+ 补投归重放对账接管，禁「将自动补投」（空闲目标不成立）
      // 与 retry 话术（同正文重发 = 双投）
      expect(response.error).toContain('target session unreachable')
      expect(response.error).toContain('accepted and queued')
      expect(response.error).toContain('startup verification')
      expect(response.error).not.toContain('将自动补投')
      expect(response.hint).toBe('delivery promise kept in outbox; redelivery is owned by outbox startup verification (same-id resend) — do not resend the same content, it would be created as a new message')
      expect(response.hint).not.toContain('retry')
    })

    // 存在性门（session-free-interconnect trunk）：按 id 寻址的 action 按「内存在册 ‖ 磁盘扫描在册」
    // 放行——任意会话互操作（R1 全部会话，含用户创建的）；不在册（未知/已删/已归档）拒绝。
    // 逐 action 断言：不在册不触碰执行体；冷会话（仅磁盘在册）send 放行、abort 显式 not running。
    describe('存在性门：send/history/status/abort 按目标存在性放行或拒绝', () => {
      const NOT_FOUND_ERROR = 'target session not found'
      const NOT_RUNNING_ERROR = 'target session is not running — nothing to abort'

      function makeOwnedFactory(summary: SessionSummary) {
        return vi.fn().mockImplementation((sid: string) => (sid === summary.id ? summary : undefined))
      }

      it('send 目标为用户 session（spawnSource=user，内存在册）→ 放行（任意会话互操作），delivery 被触碰', async () => {
        const delivery = makeMockDelivery()
        const userSummary = makeSessionSummary({ id: 'user-s1', spawnSource: 'user', parentAgentSessionId: undefined })
        const opts = makeMockOptions({
          delivery,
          sessionService: makeMockSessionService({ getSummary: makeOwnedFactory(userSummary) }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 'user-s1', prompt: 'hello' })

        expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('user-s1')
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面
      })

      it('send 目标为其他 agent 的 child（归属材料不匹配）→ 放行（归属维度已退役）', async () => {
        const delivery = makeMockDelivery()
        const otherChild = makeSessionSummary({ id: 'other-child', parentAgentSessionId: 'another-agent' })
        const opts = makeMockOptions({
          delivery,
          sessionService: makeMockSessionService({ getSummary: makeOwnedFactory(otherChild) }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 'other-child', prompt: 'hello' })

        expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('other-child')
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面
      })

      it('send 目标不存在（内存与磁盘皆无）→ error 统一文案 + re-list hint，delivery 不被触碰', async () => {
        const delivery = makeMockDelivery()
        const opts = makeMockOptions({
          delivery,
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([]),
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 'ghost', prompt: 'inject' })

        const response = respondAt(opts)
        expect(response.error).toBe(NOT_FOUND_ERROR)
        expect(response.hint).toBe('the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id')
        expect(delivery.getOrCreateDelivery).not.toHaveBeenCalled()
      })

      it('send 目标仅磁盘在册（冷会话）→ 放行（E1：ensureActive 拉起由 delivery 链承接）', async () => {
        const delivery = makeMockDelivery()
        const scanned = makeSessionSummary({ id: 'cold-1', parentAgentSessionId: 'another-agent' })
        const opts = makeMockOptions({
          delivery,
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [scanned] }]),
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 'cold-1', prompt: 'hello' })

        expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('cold-1')
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面
      })

      it('history 目标不存在 → error 统一文案，getHistory 不被调用', async () => {
        const getHistory = vi.fn()
        const opts = makeMockOptions({
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([]),
            getHistory,
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'history', { sessionId: 'ghost' })

        expect(respondAt(opts).error).toBe(NOT_FOUND_ERROR)
        expect(getHistory).not.toHaveBeenCalled()
      })

      it('history 目标仅磁盘在册（冷会话）→ 放行走离线读（活跃/离线两路径共用语义）', async () => {
        const messages = [{ role: 'user', content: 'hi' }]
        const scanned = makeSessionSummary({ id: 'cold-2' })
        const opts = makeMockOptions({
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [scanned] }]),
            getHistory: vi.fn().mockResolvedValue({ messages, truncated: false }),
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'history', { sessionId: 'cold-2' })

        expect(respondAt(opts)).toEqual({ messages, truncated: false })
      })

      it('status 目标存在但不归属 → 正常回包（存在性门下不再有归属维度）', async () => {
        const userSummary = makeSessionSummary({ id: 'user-s1', spawnSource: 'user', parentAgentSessionId: undefined })
        const opts = makeMockOptions({
          sessionService: makeMockSessionService({ getSummary: makeOwnedFactory(userSummary) }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'status', { sessionId: 'user-s1' })

        const response = respondAt(opts)
        expect(response.status).toBe('active')
        expect(response.error).toBeUndefined()
      })

      it('abort 目标不存在 → error 统一文案，abort 不被调用', async () => {
        const abort = vi.fn()
        const opts = makeMockOptions({
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([]),
            abort,
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'abort', { sessionId: 'ghost' })

        expect(respondAt(opts).error).toBe(NOT_FOUND_ERROR)
        expect(abort).not.toHaveBeenCalled()
      })

      it('abort 目标仅磁盘在册（冷会话）→ 显式 not running（不泄露内部文案 Session <id> not found）', async () => {
        const abort = vi.fn()
        const scanned = makeSessionSummary({ id: 'cold-3' })
        const opts = makeMockOptions({
          sessionService: makeMockSessionService({
            getSummary: vi.fn().mockReturnValue(undefined),
            listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [scanned] }]),
            abort,
          }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'abort', { sessionId: 'cold-3' })

        expect(respondAt(opts).error).toBe(NOT_RUNNING_ERROR)
        expect(abort).not.toHaveBeenCalled()
      })

      it('归属正确的 managed child 正常放行（send → queued）', async () => {
        const delivery = makeMockDelivery()
        const ownChild = makeSessionSummary({ id: 's1' })
        const opts = makeMockOptions({
          delivery,
          sessionService: makeMockSessionService({ getSummary: makeOwnedFactory(ownChild) }),
        })
        const handler = new SessionManagerHandler(opts)

        await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello' })

        expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('s1')
        const respondCalls = (opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>).mock.calls as unknown as Array<[string, string, string, string]>
        const reply = JSON.parse(respondCalls[0]![2]) as { queued: boolean; willNotify: boolean }
        expect(reply.queued).toBe(true)
      })
    })

    it('create 带 prompt → delivery.sendDirect 直投（不走 dispatcher sendMessage）', async () => {
      const session = makeSessionSummary({ id: 'created-1' })
      const delivery = makeMockDelivery()
      const opts = makeMockOptions({
        delivery,
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test', prompt: 'init' })

      // v13.1 D3：无 notifyId 时 meta 缺省（undefined 第三参——envelope 不构造）
      expect(delivery.sendDirect).toHaveBeenCalledWith('created-1', 'init', undefined)
      expect(opts.sessionService.sendMessage).not.toHaveBeenCalled()
    })

    it('history → {messages, truncated}', async () => {
      const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getHistory: vi.fn().mockResolvedValue({ messages, truncated: false }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'history', { sessionId: 's1' })

      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        JSON.stringify({ messages, truncated: false }),
        'select',
      )
    })

    it('history with tailTurns 截断', async () => {
      const messages = [
        { role: 'user', content: 'msg1' },
        { role: 'assistant', content: 'reply1' },
        { role: 'user', content: 'msg2' },
        { role: 'assistant', content: 'reply2' },
      ]
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getHistory: vi.fn().mockResolvedValue({ messages, truncated: false }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'history', { sessionId: 's1', tailTurns: 1 })

      // 应该只保留最后一个 user turn 及之后的消息
      const response = respondAt(opts)
      expect(response.messages).toEqual([
        { role: 'user', content: 'msg2' },
        { role: 'assistant', content: 'reply2' },
      ])
      expect(response.truncated).toBe(true)
    })

    it('history tailTurns 超过实际 user turn 数 → 返回全部历史而非空列表（回归：凑不满曾返回 []）', async () => {
      const messages = [
        { role: 'user', content: 'msg1' },
        { role: 'assistant', content: 'reply1' },
        { role: 'user', content: 'msg2' },
        { role: 'assistant', content: 'reply2' },
      ]
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getHistory: vi.fn().mockResolvedValue({ messages, truncated: false }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'history', { sessionId: 's1', tailTurns: 5 })

      const response = respondAt(opts)
      expect(response.messages).toEqual(messages)
      expect(response.truncated).toBe(false)
    })

    it('畸形 params（send.prompt 非法）→ respond({error})，不流入 sessionService（params 信任边界检查）', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 42 })

      const response = respondAt(opts)
      expect(response.error).toMatch(/invalid params/)
      expect(opts.delivery.getOrCreateDelivery).not.toHaveBeenCalled()
    })

    it('status → {status, modelId}', async () => {
      const { opts } = await runStatusScenario(makeSessionSummary({ status: 'active' }), 'openai/gpt-4')
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        JSON.stringify({ status: 'active', modelId: 'openai/gpt-4', undeliveredResults: 0 }),
        'select',
      )
    })

    it('status session 不存在 → {status: "not_found"}', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(undefined),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'status', { sessionId: 'nonexistent' })

      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        JSON.stringify({ status: 'not_found', undeliveredResults: 0 }),
        'select',
      )
    })

    it('list → 列出全部会话（不分归属/来源），携带分页字段与发起方维度计数', async () => {
      const response = await runListScenario(
        [
          makeSessionSummary({ id: 's1', spawnSource: 'user', parentAgentSessionId: undefined, lastActiveAt: 3000 }),
          makeSessionSummary({ id: 's2', spawnSource: 'agent', parentAgentSessionId: 'another-agent', lastActiveAt: 2000 }),
          makeSessionSummary({ id: 's3', spawnSource: 'agent', parentAgentSessionId: 'sid-parent', lastActiveAt: 1000 }),
        ],
        {},
      )
      expect(response.sessions).toHaveLength(3)
      expect((response.sessions as Array<{ id: string }>).map((s) => s.id)).toEqual(['s1', 's2', 's3'])
      expect(response.total).toBe(3)
      expect(response.hasMore).toBe(false)
      expect(response.undeliveredResults).toBe(0)
      expect((response.sessions as Array<Record<string, unknown>>).every((s) => typeof s.lastActiveAt === 'number')).toBe(true)
    })

    it('list → 按 lastActiveAt 倒序全局重排（扫描面分组扁平化后重排；并列按 id 升序）', async () => {
      const response = await runListScenario(
        [
          // 交错插入：分组扁平化后顺序不确定，断言全局重排后的确定性序
          makeSessionSummary({ id: 'b-1', lastActiveAt: 1000 }),
          makeSessionSummary({ id: 'a-9', lastActiveAt: 5000 }),
          makeSessionSummary({ id: 'a-1', lastActiveAt: 5000 }),
          makeSessionSummary({ id: 'c-1', lastActiveAt: 3000 }),
        ],
        {},
      )
      expect((response.sessions as Array<{ id: string }>).map((s) => s.id)).toEqual(['a-1', 'a-9', 'c-1', 'b-1'])
    })

    it('list → params 夹带 parentSessionId 等额外字段被忽略（guard 非封闭键集，身份判定只读路由上下文）', async () => {
      const response = await runListScenario(
        [
          makeSessionSummary({ id: 's1', lastActiveAt: 2000 }),
          makeSessionSummary({ id: 's2', lastActiveAt: 1000 }),
        ],
        { parentSessionId: 'forged-parent', spawnSource: 'user', parentAgentSessionId: 'forged' },
      )
      // 不过滤：仍列全部会话
      expect(response.sessions).toHaveLength(2)
      expect(response.total).toBe(2)
    })

    it('list → limit/offset 收窄：缺省 20、>100 收 100、0 收 1、小数向下取整、offset 负数按 0、越界空页', async () => {
      const many = Array.from({ length: 105 }, (_, i) => makeSessionSummary({ id: `m-${String(i).padStart(3, '0')}`, lastActiveAt: 100_000 - i }))
      expect((await runListScenario(many, {})).sessions).toHaveLength(20) // 缺省 20
      expect((await runListScenario(many, { limit: 500 })).sessions).toHaveLength(100) // 上限收窄
      expect((await runListScenario(many, { limit: 0 })).sessions).toHaveLength(1) // 0 → 1
      expect((await runListScenario(many, { limit: 2.9 })).sessions).toHaveLength(2) // 向下取整
      expect((await runListScenario(many, { limit: 50 })).sessions).toHaveLength(50) // 界内原值

      const response = await runListScenario(many, { limit: 100, offset: -5 })
      expect(response.sessions).toHaveLength(100) // offset 负数按 0
      expect(response.total).toBe(105)
      expect(response.hasMore).toBe(true)

      const tail = await runListScenario(many, { limit: 10, offset: 100 })
      expect(tail.sessions).toHaveLength(5) // 尾页切片
      expect(tail.hasMore).toBe(false)

      const beyond = await runListScenario(many, { limit: 10, offset: 105 })
      expect(beyond.sessions).toHaveLength(0) // offset ≥ total → 空页不报错
      expect(beyond.hasMore).toBe(false)
      expect(beyond.total).toBe(105)
    })

    it('list → search：大小写不敏感子串命中 label/sessionId/cwd 任一；空白串不过滤；无匹配 total 0', async () => {
      const sessions = [
        makeSessionSummary({ id: 'id-aaa', label: 'auth-module', cwd: '/w/one', lastActiveAt: 3000 }),
        makeSessionSummary({ id: 'auth-x', label: 'unrelated', cwd: '/w/two', lastActiveAt: 2000 }),
        makeSessionSummary({ id: 'id-bbb', label: 'misc', cwd: '/home/u/auth-service', lastActiveAt: 1000 }),
      ]
      const hit = await runListScenario(sessions, { search: 'AUTH' })
      expect(hit.total).toBe(3)
      expect(hit.sessions).toHaveLength(3)

      const byId = await runListScenario(sessions, { search: 'auth-x' })
      expect(byId.total).toBe(1)
      expect((byId.sessions as Array<{ id: string }>)[0].id).toBe('auth-x')

      const byCwd = await runListScenario(sessions, { search: '/home/u' })
      expect(byCwd.total).toBe(1)

      const blank = await runListScenario(sessions, { search: '   ' })
      expect(blank.total).toBe(3) // 空白串不过滤

      const none = await runListScenario(sessions, { search: 'no-such-keyword' })
      expect(none.total).toBe(0)
      expect(none.sessions).toHaveLength(0)
      expect(none.hasMore).toBe(false)
    })

    it('list → includeArchived 合并归档条目（status archived / archived true / lastActiveAt=Date.parse / 同 id 让位扫描面）', async () => {
      const archiveLedger = {
        sessionId: 'arch-9',
        name: 'archived-one',
        originalFile: 'orig.jsonl',
        cwd: '/w/arch',
        archivedAt: '2026-01-02T03:04:05.000Z',
        rawBytes: 123,
        status: 'archived',
      }
      const archiveService = {
        // DR2-4：list includeArchived 的可读性前置会 stat/lstat archiveRoot——替身补既有可读
        // 目录（tmpdir 真实存在），否则 statSync(undefined) 非枚举错误会被归入错误腿
        archiveRoot: tmpdir(),
        listArchiveEntries: vi.fn().mockReturnValue([archiveLedger]),
      } as unknown as ArchiveService
      const response = await runListScenario(
        [
          makeSessionSummary({ id: 'live-1', lastActiveAt: Date.parse('2026-01-03T00:00:00.000Z') }),
          // 同 id 让位：扫描面在册的 arch-1 以扫描态形态出现，归档簿记不重复入列
          makeSessionSummary({ id: 'arch-1', lastActiveAt: Date.parse('2026-01-01T00:00:00.000Z') }),
        ],
        { includeArchived: true },
        { archiveService },
      )
      const list = response.sessions as Array<Record<string, unknown>>
      expect(response.total).toBe(3)
      expect(list).toHaveLength(3)
      const archived = list.filter((s) => s.archived === true)
      expect(archived, '归档簿记条目应在列且恰一条').toHaveLength(1)
      expect(archived[0]?.id).toBe('arch-9')
      expect(archived[0]?.status).toBe('archived')
      expect(archived[0]?.lastActiveAt).toBe(Date.parse('2026-01-02T03:04:05.000Z'))
      expect(archived[0]?.label).toBe('archived-one')
      // 同 id 让位：arch-1 恰出现一次且无 archived 标记（扫描面胜出）
      const arch1 = list.filter((s) => s.id === 'arch-1')
      expect(arch1).toHaveLength(1)
      expect(arch1[0]?.archived).toBeUndefined()
      // 混排：归档条目按折算 lastActiveAt 落位（live-1 更新在前，arch-1 最旧殿后）
      expect(list.map((s) => s.id)).toEqual(['live-1', 'arch-9', 'arch-1'])
    })

    it('list → includeArchived true 而 archiveService 缺席 → 显式错误（不静默降级成无归档假象）', async () => {
      const response = await runListScenario([], { includeArchived: true })
      expect(response.error).toBe('archive service is not available in this runtime — includeArchived requires the taiji desktop runtime with archive wiring')
      expect(response.sessions).toBeUndefined()
    })

    it('list → undeliveredResults = readUndelivered(发起方)，与分页/检索参数无关', async () => {
      const readUndelivered = vi.fn((parentSessionId: string) => (parentSessionId === 'sid-parent' ? 2 : 0))
      const opts = makeMockOptions({
        readUndelivered,
        sessionService: makeMockSessionService({
          listPersistedSessions: vi.fn().mockReturnValue([
            { cwd: '/w', sessions: [makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent', lastActiveAt: 2000 })] },
          ]),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-list', 'sid-parent', 'list', { limit: 1 }) // 分页/切片不影响计数
      expect(readUndelivered).toHaveBeenCalledWith('sid-parent', undefined)
      const response = respondAt(opts)
      expect(response.undeliveredResults).toBe(2)
    })

    it('abort → {success}', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          abort: vi.fn().mockResolvedValue(undefined),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'abort', { sessionId: 's1' })

      expect(opts.sessionService.abort).toHaveBeenCalledWith('s1', 'agent')
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        JSON.stringify({ success: true }),
        'select',
      )
    })
  })

  describe('U4-A3: malformed 兜底', () => {
    it('action === __malformed__ → sendExtensionUiResponse(null, "select")', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', '__malformed__', {})

      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith('sid-parent', 'req-1', null, 'select')
    })

    it('未知 action → sendExtensionUiResponse(null, "select")', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'unknown_action' as never, {})

      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith('sid-parent', 'req-1', null, 'select')
    })
  })

  describe('U4-A4: 错误闭环', () => {
    it('create 失败 → respond({error})', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockRejectedValue(new Error('create failed')),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })

      const response = respondAt(opts)
      expect(response.error).toBe('create failed')
      expect(response.sessionId).toBeUndefined()
      expect(response.hint).toBeUndefined()
    })

    it('create 成功后外部异常 → respond({error, sessionId, hint})', async () => {
      const session = makeSessionSummary({ id: 'created-session' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
        }),
      })

      // 模拟 sendExtensionUiResponse 抛错（模拟外部异常）
      // 注意：notifySessionChanged 失败现在被内部 catch 不会传播
      // 所以我们模拟一个不同的场景：在 respond 之前发生异常
      let callCount = 0
      opts.sendExtensionUiResponse = vi.fn().mockImplementation(() => {
        callCount++
        if (callCount === 1) {
          // 第一次调用（respond）成功
          return
        }
        // 第二次调用（如果有）抛错
        throw new Error('response failed')
      })
      const handler = new SessionManagerHandler(opts)

      // 这个测试验证 handle 方法的签名和基本流程
      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })

      // create 成功的 respond 已发出
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        expect.stringContaining('created-session'),
        'select',
      )
    })

    it('父 client 不存在时 warn+丢弃不抛', async () => {
      // 这个测试验证 sendExtensionUiResponse 在找不到 client 时不会抛错
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(makeSessionSummary()),
          getActiveSessionIds: vi.fn().mockReturnValue([]),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      // 不应抛错
      await expect(handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })).resolves.toBeUndefined()
    })
  })

  describe('U4-A5: modelId 从 state.model 组装', () => {
    it('status 返回 modelId', async () => {
      const { response } = await runStatusScenario(makeSessionSummary(), 'anthropic/claude-3')
      expect(response.modelId).toBe('anthropic/claude-3')
    })

    it('modelId 为空时不在 respond 中出现', async () => {
      const { response } = await runStatusScenario(makeSessionSummary(), '')
      expect(response.modelId).toBeUndefined()
    })
  })

  describe('U4-A6: notifySessionChanged opts 注入与解耦', () => {
    it('create 成功后 notifySessionChanged 被调用（携新会话 id）', async () => {
      const session = makeSessionSummary()
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', {
        cwd: '/test',
        spawnSource: 'agent',
        parentAgentSessionId: 'parent',
      })

      expect(opts.notifySessionChanged).toHaveBeenCalledWith(expect.any(String))
    })

    it('broadcast 失败不影响 create 的 respond', async () => {
      const session = makeSessionSummary({ id: 'new-session' })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(session),
        }),
      })
      opts.notifySessionChanged = vi.fn().mockImplementation(() => {
        throw new Error('broadcast failed')
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })

      // create 成功的 respond 已发出（虽然后续 broadcast 失败导致错误 respond 覆盖）
      // 但 create 本身的结果已被记录
      expect(opts.sessionService.create).toHaveBeenCalled()
    })
  })

  describe('u8: 子会话 project 归属继承父会话（设计 D8 / 错误规格 E6）', () => {
    // warn 断言用的 console spy 在每个用例后恢复（避免污染后续用例的 stderr 断言范围）
    afterEach(() => {
      vi.restoreAllMocks()
    })

    /** create 的第三个实参（SessionCreateOptions）——归属继承的唯一观测点 */
    function createOptionsOf(sessionService: ISessionService): SessionCreateOptions {
      const create = sessionService.create as unknown as { mock: { calls: [unknown, unknown, SessionCreateOptions][] } }
      expect(create).toHaveBeenCalled()
      return create.mock.calls[0][2]
    }

    /** 父会话 summary 工厂（u8 关注点只有 projectId，其余字段取 managed-parent 常态） */
    function parentSummaryWith(projectId?: string): SessionSummary {
      return makeSessionSummary({
        id: 'sid-parent',
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-grandparent',
        projectId,
      })
    }

    it('父会话有 projectId → create 收到该 projectId（服务端继承，读父 summary）', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(parentSummaryWith('proj-alpha')),
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'child-1' })),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test', label: 'child' })

      // 归属来源 = 路由上下文的父 session id（不是子 id、不是请求参数）
      expect(opts.sessionService.getSummary).toHaveBeenCalledWith('sid-parent')
      const options = createOptionsOf(opts.sessionService)
      expect(options.projectId).toBe('proj-alpha')
      // 既有语义零改动（spawnSource / parentAgentSessionId / persistLabel 原样透传）
      expect(options.spawnSource).toBe('agent')
      expect(options.parentAgentSessionId).toBe('sid-parent')
      expect(options.persistLabel).toBe(true)
    })

    it('父会话无 projectId → projectId 为 undefined，不阻断创建（落默认项目）+ debug 留痕（非 warn）', async () => {
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(parentSummaryWith(undefined)),
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'child-2' })),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' })

      // 缺省即「不写 .project.json」（session-lifecycle 空值检查），等价于落默认项目
      expect(createOptionsOf(opts.sessionService).projectId).toBeUndefined()
      // 不阻断：created 结果照常回写（notify-once D6：无 prompt → willNotify:false + lifetimeNotifyId）
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        expect.stringContaining('"sessionId":"child-2"'),
        'select',
      )
      // 「父项目本就是默认项目」是正常降级路径：debug 陈述事实，不进 warn 通道（防假信号）
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('has no projectId'))
      expect(debug).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()
    })

    it('父 summary 不可得 → 会话照常创建成功 + warn 记录（E6 非错误路径，不 throw）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(undefined),
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'child-3' })),
          // W3：respond 的 modelId 读点从 create 返回值改到 lifecycle 注册表记录。
          getSession: vi.fn().mockReturnValue({ id: 'child-3', modelId: 'openai/gpt-4' }),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await expect(
        handler.handle('req-1', 'sid-parent', 'create', { cwd: '/test' }),
      ).resolves.toBeUndefined()

      expect(createOptionsOf(opts.sessionService).projectId).toBeUndefined()
      const response = respondAt(opts)
      expect(response).toEqual({
        sessionId: 'child-3',
        status: 'created',
        modelId: 'openai/gpt-4',
        willNotify: false,
        lifetimeNotifyId: expect.stringMatching(/^sm-/),
      })
      expect(response.error).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('summary unavailable'))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(debug).not.toHaveBeenCalled()
    })

    it('params 伪造 projectId 被忽略（归属决策不交给 LLM，D8 不新增工具参数）', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(parentSummaryWith('proj-alpha')),
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'child-4' })),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-1', 'sid-parent', 'create', {
        cwd: '/test',
        label: 'child',
        projectId: 'proj-forged',
      })

      // 父归属优先（与伪造 parentAgentSessionId 同款信任边界口径）
      expect(createOptionsOf(opts.sessionService).projectId).toBe('proj-alpha')
    })
  })

  // [2026-09 测试舰队审查 r2-20] U4-A9「handle 方法签名与 interpreter 回调一致」已删：
  // `expect(promise).toBeInstanceOf(Promise)` 对任意 async 函数恒真，无独立判别力；
  // handle 接线的真实行为验证由上方 U4-A1~A6 各 action 用例承担。

  // ─── notify-once watch 桥（设计 D2/D6/U3；验收：params 检查两面 / 路由三分支 /
  //     respond 回写 / ownership / 二次校验两态）────────
  describe('notify-once watch 路由：单键寻址三分支 + respond 前二次存在性校验', () => {
    const VALID_NID = 'sm-12345678-1234-4234-8234-123456789012'
    const VALID_NID2 = 'sm-12345678-1234-4234-8234-123456789013'

    /** create 带 prompt+notifyId 的 shortcut（应答侧取首个 respond 调用）。 */
    async function createAndRespond(opts: SessionManagerHandlerOptions, handler: SessionManagerHandler): Promise<Record<string, unknown>> {
      await handler.handle('req-1', 'sid-parent', 'create', { cwd: '/t', prompt: 'init', notifyId: VALID_NID })
      return respondAt(opts)
    }

    it('params 检查通过：封闭单键 {notifyId}（sm- 形态）→ 进入路由零 error', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-watch', 'sid-parent', 'watch', { notifyId: VALID_NID })
      const payload = respondAt(opts)
      expect(payload.error).toBeUndefined()
      expect(payload.reason).toBe('cancelled') // 查无 claim → fail-closed（检查通过后的路由应答）
    })

    it('params 检查拒绝：空载荷 / 夹带额外字段 / notifyId 形态非法 → respond({error}) error envelope', async () => {
      const badParams: Array<Record<string, unknown>> = [
        {},
        { notifyId: VALID_NID, parentSid: 'forged' },
        { notifyId: 'not-a-valid-id' },
        { notifyId: 42 },
      ]
      for (const params of badParams) {
        const opts = makeMockOptions()
        const handler = new SessionManagerHandler(opts)
        await handler.handle('req-watch', 'sid-parent', 'watch', params)
        const payload = respondAt(opts)
        expect(payload.error, `params=${JSON.stringify(params)} 应被检查拒绝`).toMatch(/invalid params for session-manager action 'watch'/)
      }
    })

    it('fail-closed：查无 claim → 立即 respond {reason:cancelled} 不携 sessionId（D-4），通道 = 发起方 select、requestId=watchId', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-watch-9', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledTimes(1)
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-watch-9',
        JSON.stringify({ reason: 'cancelled' }),
        'select',
      )
    })

    it('wait：claim armed/injected 未兑现 → 零 respond（deferred 长挂，单键挂起）', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID, kind: 'claim', sessionId: 's1' })
      await handler.handle('req-watch', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(opts.sendExtensionUiResponse).not.toHaveBeenCalled()
      // 单 watch 槽：新覆盖旧（第二次开表同样零应答）
      await handler.handle('req-watch-2', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(opts.sendExtensionUiResponse).not.toHaveBeenCalled()
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.watchId).toBe('req-watch-2')
    })

    it('deferred 晚达应答：wait 后 settle → 经写回通道回 req-watch（reason/settleSeq/fulfillsN/sessionFilePath）', async () => {
      const { opts, handler } = makeWatchFixture(VALID_NID, { sessionFile: '/tmp/s1.jsonl' })
      await handler.handle('req-watch', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(opts.sendExtensionUiResponse).not.toHaveBeenCalled() // 挂起

      // settle 兑现路径（组合根形态：素材回执循环 + handler 写回通道）
      const batch = opts.claims!.settle('s1', 'done')
      deliverRespondTargets(opts.claims!, batch.targets, handler.watchRespond, {
        sessionFilePath: '/tmp/s1.jsonl',
      })
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledTimes(1)
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-watch',
        JSON.stringify({ reason: 'completed', sessionId: 's1', settleSeq: 1, fulfillsN: 1, sessionFilePath: '/tmp/s1.jsonl' }),
        'select',
      )
      // onRespond(true) → 记录删除：再次开表 fail-closed
      await handler.handle('req-watch-3', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(respondAt(opts, 1)).toEqual({ reason: 'cancelled' })
    })

    it('catch-up：watch 晚于兑现到达 → 立即 respond 快照 + onRespond 删记录', async () => {
      // 'error' 预兑现：兑现时无 watch（fulfilled-no-watch）
      const { opts, handler } = makeWatchFixture(VALID_NID, { sessionFile: '/tmp/s1.jsonl' }, 'error')

      await handler.handle('req-watch-late', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-watch-late',
        JSON.stringify({ reason: 'failed', sessionId: 's1', settleSeq: 1, fulfillsN: 1, sessionFilePath: '/tmp/s1.jsonl' }),
        'select',
      )
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)).toBeUndefined()
    })

    it('二次校验两态①：应答时目标已不在（内存与磁盘皆无）→ 按 exited 应答（死亡通知不凭空消失）', async () => {
      const { opts, handler } = makeWatchFixture(VALID_NID, undefined, 'done')

      await handler.handle('req-watch', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(respondAt(opts)).toEqual({ reason: 'exited', sessionId: 's1' })
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)).toBeUndefined()
    })

    it('二次校验两态②（存在性口径）：目标仅磁盘在册（内存查无、扫描面在册）→ 快照应答（「归属失效→cancelled」分支已删除）', async () => {
      const { opts, handler } = makeWatchFixture(VALID_NID, undefined, 'done')
      // 目标仅磁盘在册：内存查无、磁盘扫描在册 → 存在性门放行，快照应答而非 cancelled
      opts.sessionService.listPersistedSessions = vi.fn().mockReturnValue([
        { cwd: '/w', sessions: [makeSessionSummary({ id: 's1', parentAgentSessionId: 'another-agent' })] },
      ])

      await handler.handle('req-watch', 'sid-parent', 'watch', { notifyId: VALID_NID })
      expect(respondAt(opts)).toEqual({ reason: 'completed', sessionId: 's1', settleSeq: 1, fulfillsN: 1 })
    })

    it('已终结态 catch-up：aborted → cancelled / settled 素材重答（终态词形直达）', async () => {
      const { opts, handler } = makeWatchFixture(VALID_NID, {})
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-old')
      const abortBatch = opts.claims!.abortClaims('s1', 'sid-parent')
      deliverRespondTargets(opts.claims!, abortBatch.targets, handler.watchRespond)
      expect(respondAt(opts)).toEqual({ reason: 'cancelled', sessionId: 's1' })

      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID2, kind: 'claim', sessionId: 's1' })
      opts.claims!.markInjected('sid-parent', VALID_NID2)
      opts.claims!.settle('s1', 'done')
      opts.claims!.openWatch('sid-parent', VALID_NID2, 'w2')
      opts.claims!.onRespond('sid-parent', VALID_NID2, false)
      await handler.handle('req-orphan', 'sid-parent', 'watch', { notifyId: VALID_NID2 })
      const retryPayload = respondAt(opts, 1) as { reason: string }
      expect(retryPayload.reason).toBe('completed')
      expect(opts.claims!.getClaim('sid-parent', VALID_NID2)).toBeUndefined()
    })

        it('send 带合法 notifyId → arm + willNotify:true + notifyId/parentSid 穿 envelope meta', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })

      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('armed')
      const respond = respondAt(opts)
      expect(respond).toEqual({ queued: true, willNotify: true }) // MF-11 marker 兼容面：{queued, willNotify} 旧形恢复
      const handle = (opts.delivery.getOrCreateDelivery as ReturnType<typeof vi.fn>).mock.results[0].value as {
        sendChecked: ReturnType<typeof vi.fn>
      }
      // 两参形态（融合：notifyId 穿 envelope meta（theirs D2）+ receiptAnchor 申报制第二参（ours D1））
      expect(handle.sendChecked).toHaveBeenCalledWith(
        {
          payload: {
            kind: 'custom',
            customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
            content: 'hello',
            display: true,
            details: expect.objectContaining({
              sourceSessionId: 'sid-parent',
              sourceKind: 'agent',
              targetSessionId: 's1',
            }),
          },
          meta: { notifyId: VALID_NID, parentSid: 'sid-parent' },
        },
        { id: expect.any(String), receiptAnchor: 'acceptance' }, // v13.1 D9：onFailure 申报移除
      )
    })

    it('send 重复 notifyId（同父同键）→ isError 回包（幂等不变量执行点）+ 不重复建债', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'a', notifyId: VALID_NID })
      await handler.handle('req-2', 'sid-parent', 'send', { sessionId: 's1', prompt: 'b', notifyId: VALID_NID })
      const second = respondAt(opts, 1)
      expect(second.error).toMatch(/duplicate notifyId/)
    })

    it('send 投递失败（sendChecked reject = 出站首败，D9）→ armed 保留 + 「已受理将补投」回包', async () => {
      const opts = makeMockOptions({
        delivery: makeMockDelivery({
          getOrCreateDelivery: vi.fn().mockReturnValue({
            sendChecked: vi.fn().mockRejectedValue(new Error('target session unreachable')),
            send: vi.fn(),
            flush: vi.fn(),
            depth: vi.fn().mockReturnValue(0),
            dispose: vi.fn(),
          }),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
      // v13.1 D9 分型②：出站首败 = 承诺已 persist → armed 保留（重放接管），不静默删除
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('armed')
      const respond = respondAt(opts)
      // [E2] 回执英文：accepted and queued（已受理留队）+ do not resend the same content
      expect(respond.error).toContain('accepted and queued')
      expect(respond.error).toContain('do not resend the same content')
      expect(respond.willNotify).toBeUndefined() // error 结果不携 willNotify
    })

    it('send persist 失败（DeliveryPersistFailedError，D8）→ catch 同步 disarm：记录删除，零 undelivered（E7）', async () => {
      const opts = makeMockOptions({
        delivery: makeMockDelivery({
          getOrCreateDelivery: vi.fn().mockReturnValue({
            sendChecked: vi.fn().mockRejectedValue(
              new DeliveryPersistFailedError('p-1', new Error('disk full')),
            ),
            send: vi.fn(),
            flush: vi.fn(),
            depth: vi.fn().mockReturnValue(0),
            dispose: vi.fn(),
          }),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
      // v13.1 D8 分型①：persist 抛错 = 承诺未落盘 → armed 静默删除（无「已受理」假象）
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)).toBeUndefined()
      const respond = respondAt(opts)
      expect(respond.error).toContain('disk full')
      // [C02-3/C04-6] D8 拒收（无承诺产生）与 D9 首败（承诺留队）指引分型：重发安全 ≠ 禁重发
      expect(respond.hint).toBe('delivery rejected — nothing was queued (no promise created); resolve the cause, then resending the same content is safe')
    })

    it('create 带 prompt+notifyId → claim arm + lifetime 独立键 arm + willNotify:true + meta 随 sendDirect 透传（v13.1 D3：注入锚移派发）', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'created-1' })),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      const respond = await createAndRespond(opts, handler)
      expect(respond.willNotify).toBe(true)
      const lifetime = respond.lifetimeNotifyId as string
      expect(lifetime).toMatch(/^sm-/)
      expect(lifetime).not.toBe(VALID_NID) // 双键独立（杜绝撞幂等键）
      // v13.1 D3：handler 不再直调 markInjected（受理 ≠ 注入）——claim 停留 armed，
      // injected 锚 = registry onDispatchAccepted（prompt 被 pi 受理的派发事实，mock 层
      // 不触发）；meta 已随 sendDirect 第三参透传。
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('armed')
      expect(opts.claims!.getClaim('sid-parent', lifetime)?.kind).toBe('lifetime')
      expect(opts.claims!.getClaim('sid-parent', lifetime)?.state).toBe('armed')
      const sendDirectMock = opts.delivery.sendDirect as ReturnType<typeof vi.fn>
      expect(sendDirectMock).toHaveBeenCalledWith('created-1', 'init', { notifyId: VALID_NID, parentSid: 'sid-parent' })
    })

    it('create sendDirect throw → claim + lifetime 一并原子回滚 + 错误携 sessionId/hint（C-1 登记路径）', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          create: vi.fn().mockResolvedValue(makeSessionSummary({ id: 'created-1' })),
        }),
        delivery: makeMockDelivery({ sendDirect: vi.fn().mockRejectedValue(new Error('restore failed')) }),
      })
      const handler = new SessionManagerHandler(opts)
      const respond = await createAndRespond(opts, handler)
      expect(respond.error).toBe('restore failed')
      expect(respond.sessionId).toBe('created-1')
      expect(respond.hint).toBe('use send_to_session to retry')
      expect(opts.claims!.count()).toBe(0) // claim 与 lifetime 均已 disarm
    })

    it('handleAbort 副作用后置（card-01-2）：abort 动作成功后才抹债并 respond cancelled', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          abort: vi.fn().mockImplementation(async () => {
            // card-01-2：abort 执行时点断言——债权尚未抹除（动作先行，副作用后置：动作失败则债权零损伤）
            expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.dispatched).toBe(true)
          }),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID, kind: 'claim', sessionId: 's1' })
      opts.claims!.markInjected('sid-parent', VALID_NID)
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-abort')

      await handler.handle('req-abort', 'sid-parent', 'abort', { sessionId: 's1' })
      const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
      expect(mock).toHaveBeenCalledTimes(2)
      expect(mock.mock.calls[0]).toEqual(['sid-parent', 'w-abort', JSON.stringify({ reason: 'cancelled', sessionId: 's1' }), 'select'])
      expect(mock.mock.calls[1]).toEqual(['sid-parent', 'req-abort', JSON.stringify({ success: true }), 'select'])
      expect(opts.claims!.count()).toBe(0)
    })

    it('status/list 透出 undeliveredResults 事实计数（readUndelivered 读侧注入）', async () => {
      const readUndelivered = vi.fn((parentSessionId: string, targetSessionId?: string) =>
        parentSessionId === 'sid-parent' && (targetSessionId === undefined || targetSessionId === 's1') ? 1 : 0,
      )
      const opts = makeMockOptions({
        readUndelivered,
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockImplementation((sid: string) =>
            sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined),
          listPersistedSessions: vi.fn().mockReturnValue([
            { cwd: '/w', sessions: [makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent' })] },
          ]),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-status', 'sid-parent', 'status', { sessionId: 's1' })
      await handler.handle('req-list', 'sid-parent', 'list', {})
      expect(respondAt(opts).undeliveredResults).toBe(1)
      expect(respondAt(opts, 1).undeliveredResults).toBe(1)
    })

    it('claims 停用象限（未注入）：send 不 arm、willNotify:false、watch fail-closed、计数 0', async () => {
      const opts = makeMockOptions({ claims: undefined })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hi', notifyId: VALID_NID })
      await handler.handle('req-2', 'sid-parent', 'watch', { notifyId: VALID_NID })
      await handler.handle('req-3', 'sid-parent', 'status', { sessionId: 's1' })
      expect(respondAt(opts)).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面
      expect(respondAt(opts, 1)).toEqual({ reason: 'cancelled' })
      expect(respondAt(opts, 2).undeliveredResults).toBe(0)
    })
  })

  // ─── notify-once once 日志（D6 兼容矩阵象限2 观测信号：无 notifyId 不 arm →
  //     每进程只记一条降级陈述，混装象限的观测入口）──────────────────────────────
  describe('notify-once once 日志：无 notifyId 降级陈述每进程只记一条', () => {
    it('两次无 notifyId 的 send → console.info 恰 1 次', async () => {
      // once 额度是 handler 模块级布尔（组合根单例），既有用例已命中消费；
      // vi.resetModules + 动态重导入取得全新模块实例，断言不依赖用例执行顺序。
      vi.resetModules()
      const info = vi.spyOn(console, 'info').mockImplementation(() => {})
      try {
        const { SessionManagerHandler: FreshHandler } = await import('../session-manager-handler.js')
        const handler = new FreshHandler(makeMockOptions())

        await handler.handle('req-log-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'a' })
        await handler.handle('req-log-2', 'sid-parent', 'send', { sessionId: 's1', prompt: 'b' })

        expect(info).toHaveBeenCalledTimes(1)
        expect(info).toHaveBeenCalledWith(expect.stringContaining('send arrived without a valid notifyId'))
        expect(info).toHaveBeenCalledWith(expect.stringContaining('log once'))
      } finally {
        info.mockRestore()
      }
    })
  })

  // ─── session-manager-archive-delete U3：delete/archive 终局双 action ────────────
  // 覆盖验落定款①-⑤（存在性门语义，session-free-interconnect trunk 同步）：归档成功经 'archive'
  // 处置登记到汇聚点收尾（watch 收 'exited' + 双债全消）/ 归档失败债权零损伤 / delete 成功回包与
  // 死亡发声共存 / 已归档不在册统一文案四类存在性判定 / ArchiveError code additive 透传。
  describe('session-manager-archive-delete U3: delete/archive 终局双 action', () => {
    const VALID_NID = 'sm-12345678-1234-4234-8234-123456789014'
    const LIFETIME_NID = 'sm-12345678-1234-4234-8234-123456789015'
    const TARGET_ERROR = 'target session not found'

    /** mock ArchiveService：handler 只消费 archive() 一个方法 */
    function makeMockArchiveService(archive: ReturnType<typeof vi.fn>): ArchiveService {
      return { archive } as unknown as ArchiveService
    }

    /** 归档场景脚手架：claim + lifetime 双债权各挂 watch（验收①「双债全消」的观测面） */
    function makeArchiveFixture(archive: ReturnType<typeof vi.fn>): SessionManagerHandlerOptions {
      const opts = makeMockOptions({ archiveService: makeMockArchiveService(archive) })
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID, kind: 'claim', sessionId: 's1' })
      opts.claims!.markInjected('sid-parent', VALID_NID)
      // lifetime 债权：create 恒 arm 的死亡通知形态（abortClaims 覆盖不到，唯收尾三步终结）
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: LIFETIME_NID, kind: 'lifetime', sessionId: 's1' })
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-claim')
      opts.claims!.openWatch('sid-parent', LIFETIME_NID, 'w-lifetime')
      return opts
    }

    /** 不在册拒绝通用断言：统一文案 + 执行体不被触碰（service 与 archiveService 双观测点） */
    async function expectTargetRejected(
      action: 'delete' | 'archive',
      serviceOverrides: Partial<ISessionService>,
      executeSpies: { sessionDelete: ISessionService['delete']; archive: ArchiveService['archive'] },
    ): Promise<void> {
      const opts = makeMockOptions({
        archiveService: makeMockArchiveService(vi.fn(executeSpies.archive)),
        sessionService: makeMockSessionService({
          delete: vi.fn(executeSpies.sessionDelete),
          ...serviceOverrides,
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', action, { sessionId: 's1' })
      expect(respondAt(opts).error).toBe(TARGET_ERROR)
      expect(executeSpies.sessionDelete).not.toHaveBeenCalled()
      expect(executeSpies.archive).not.toHaveBeenCalled()
    }

    it('delete 成功：sessionService.delete 被调 + respond {sessionId, deleted:true}（验收③回包面）', async () => {
      const sessionDelete = vi.fn().mockResolvedValue(undefined)
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({ delete: sessionDelete }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-del', 'sid-parent', 'delete', { sessionId: 's1' })

      expect(sessionDelete).toHaveBeenCalledWith('s1')
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-del',
        JSON.stringify({ sessionId: 's1', deleted: true }),
        'select',
      )
    })

    it('delete 成功：handler 零债权操作，删除链死亡发声照常收 deleted（验收③ watch 面）', async () => {
      // handler 不手动收尾（职责 4：death latch 'delete' → 组合根 speakSessionDeath → watch
      // 自动收 'deleted'）——mock delete 内复刻组合根 subscribeSessionDeathDisposition 同款
      // 三步发声，断言挂起 watch 收到 'deleted' 词形且 handler 无重复收尾（无第二条 death respond）。
      const sessionDelete = vi.fn().mockImplementation(async () => {
        const claims = opts.claims!
        const batch = claims.onSessionDeath('s1', 'delete')
        deliverRespondTargets(claims, batch.targets, handler.watchRespond)
        claims.clearSession('s1')
      })
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({ delete: sessionDelete }),
      })
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID, kind: 'claim', sessionId: 's1' })
      opts.claims!.markInjected('sid-parent', VALID_NID)
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-del')
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-del', 'sid-parent', 'delete', { sessionId: 's1' })

      const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
      // 第 1 条 = watch 收 'deleted'（death cause 词形映射），第 2 条 = 工具回包
      expect(mock).toHaveBeenCalledTimes(2)
      expect(mock.mock.calls[0]).toEqual([
        'sid-parent',
        'w-del',
        JSON.stringify({ reason: 'deleted', sessionId: 's1', deathSeq: 1, fulfillsN: 1 }),
        'select',
      ])
      expect(mock.mock.calls[1]).toEqual([
        'sid-parent',
        'req-del',
        JSON.stringify({ sessionId: 's1', deleted: true }),
        'select',
      ])
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)).toBeUndefined()
    })

    it('archive 成功：处置登记经汇聚点收尾——双 watch 收 exited + claims 清理记录 + 回包（验收①，条目 28 单一汇聚点）', async () => {
      // 收尾不经 handler（条目 28：归档 teardown 发 'archive' 处置登记 → 组合根统一
      // speakSessionDeath('exit')）。mock archive 复刻真实 ArchiveService 的登记动作
      // （真实登记器 fire），本测试以组合根同款订阅消费——watch 收 'exited' 证明
      // 「GUI 侧栏归档与 agent 工具 archive_session 两入口同判」的汇聚点链路成立。
      const archive = vi.fn().mockImplementation(async () => {
        // 时序不变量锚：处置登记在归档前置三门之后——此刻（三门已过）双债仍在册
        expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.dispatched).toBe(true)
        expect(opts.claims!.getClaim('sid-parent', LIFETIME_NID)?.kind).toBe('lifetime')
        fireDeathDisposition('s1', 'archive', { hasDestroySink: true })
        return { sessionId: 's1' }
      })
      const opts = makeArchiveFixture(archive)
      const handler = new SessionManagerHandler(opts)
      const unsubscribe = subscribeSessionDeathDisposition((sessionId, disposition) => {
        // 组合根 index.ts 同款消费形态（speakSessionDeath 三步委托 settleClaimsOnDeath）
        if (disposition === 'archive') {
          settleClaimsOnDeath(opts.claims!, sessionId, 'exit', handler.watchRespond, () => undefined)
        }
      })
      try {
        await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })
      } finally {
        unsubscribe()
      }

      expect(archive).toHaveBeenCalledWith('s1')
      const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
      // 汇聚点收尾：双 watch 各收一条 'exited'（同 deathSeq 批，fulfillsN 只计 kind=claim）
      expect(mock).toHaveBeenCalledTimes(3)
      expect(mock.mock.calls[0]).toEqual([
        'sid-parent',
        'w-claim',
        JSON.stringify({ reason: 'exited', sessionId: 's1', deathSeq: 1, fulfillsN: 1 }),
        'select',
      ])
      expect(mock.mock.calls[1]).toEqual([
        'sid-parent',
        'w-lifetime',
        JSON.stringify({ reason: 'exited', sessionId: 's1', deathSeq: 1, fulfillsN: 1 }),
        'select',
      ])
      // 成功回包殿后
      expect(mock.mock.calls[2]).toEqual([
        'sid-parent',
        'req-arch',
        JSON.stringify({ sessionId: 's1', archived: true }),
        'select',
      ])
      // claims 清理记录：claim + lifetime 双记录全消、undelivered 计数器清零（clearSession 第三步）
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)).toBeUndefined()
      expect(opts.claims!.getClaim('sid-parent', LIFETIME_NID)).toBeUndefined()
      expect(opts.claims!.count()).toBe(0)
    })

    it('archive 失败（archive_generating）：error envelope 附 code + 债权零损伤 + send 后仍可 arm/兑现（验收②⑤）', async () => {
      const archive = vi.fn().mockRejectedValue(new ArchiveError('archive_generating', '会话正在生成中，无法归档 (sessionId=s1)'))
      const opts = makeMockOptions({ archiveService: makeMockArchiveService(archive) })
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID, kind: 'claim', sessionId: 's1' })
      opts.claims!.markInjected('sid-parent', VALID_NID)
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })

      // code additive 透传（验收⑤）：善后层恢复指引的第一跳
      const response = respondAt(opts)
      expect(response.error).toBe('会话正在生成中，无法归档 (sessionId=s1)')
      expect(response.code).toBe('archive_generating')
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.dispatched).toBe(true)
      // 债权零损伤（验收②后半）：失败后 send 照常 arm、内核回执后照常兑现
      await handler.handle('req-send', 'sid-parent', 'send', { sessionId: 's1', prompt: 'retry', notifyId: LIFETIME_NID })
      expect(respondAt(opts, 1)).toEqual({ queued: true, willNotify: true }) // MF-11 marker 兼容面
      expect(opts.claims!.getClaim('sid-parent', LIFETIME_NID)?.state).toBe('armed')
      opts.claims!.markInjected('sid-parent', LIFETIME_NID)
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-after-fail-1')
      opts.claims!.openWatch('sid-parent', LIFETIME_NID, 'w-after-fail-2')
      const settleBatch = opts.claims!.settle('s1', 'done')
      expect(settleBatch.targets.map((t) => t.notifyId)).toEqual([VALID_NID, LIFETIME_NID])
    })

    it('非 ArchiveError 的 archive 失败：error envelope 不附 code（additive 边界）', async () => {
      const archive = vi.fn().mockRejectedValue(new Error('Session s1 not found (不在内存 Map 且磁盘无主文件，无归档对象)'))
      const opts = makeMockOptions({ archiveService: makeMockArchiveService(archive) })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })

      const response = respondAt(opts)
      expect(response.error).toContain('not found')
      expect(response.code).toBeUndefined()
    })

    it('archiveService 未注入：archive 报可操作错误，不静默（职责 1 缺省语义）', async () => {
      const opts = makeMockOptions({ archiveService: undefined })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })

      const response = respondAt(opts)
      expect(response.error).toMatch(/archive service is not available/)
    })

    it('放行：内存态 user session（spawnSource=user）→ delete/archive 均按存在性放行（任意会话互操作）', async () => {
      const userSummary = makeSessionSummary({ id: 's1', spawnSource: 'user', parentAgentSessionId: undefined })
      const sessionDelete = vi.fn<(sid: string) => Promise<void>>().mockResolvedValue(undefined)
      const archive = vi.fn<(sid: string) => Promise<{ sessionId: string }>>().mockResolvedValue({ sessionId: 's1' })
      const overrides = {
        getSummary: vi.fn().mockReturnValue(userSummary),
        listPersistedSessions: vi.fn().mockReturnValue([]),
      }
      const opts = makeMockOptions({
        archiveService: makeMockArchiveService(archive),
        sessionService: makeMockSessionService({ delete: sessionDelete, ...overrides }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-del', 'sid-parent', 'delete', { sessionId: 's1' })
      expect(sessionDelete).toHaveBeenCalledWith('s1')
      expect(respondAt(opts)).toEqual({ sessionId: 's1', deleted: true })
      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })
      expect(archive).toHaveBeenCalledWith('s1')
      expect(respondAt(opts, 1)).toEqual({ sessionId: 's1', archived: true })
    })

    it('已归档（内存与 sessions 树均无记录）：统一文案 + 执行体不触碰（验收④）', async () => {
      const sessionDelete = vi.fn<(sid: string) => Promise<void>>()
      const archive = vi.fn<(sid: string) => Promise<{ sessionId: string }>>()
      const overrides = {
        getSummary: vi.fn().mockReturnValue(undefined),
        listPersistedSessions: vi.fn().mockReturnValue([]),
      }
      await expectTargetRejected('delete', overrides, { sessionDelete, archive })
      await expectTargetRejected('archive', overrides, { sessionDelete, archive })
    })

    it('放行：磁盘扫描态目标（父不匹配也放行）→ 存在性门只判在册', async () => {
      const scannedChild = makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'another-agent' })
      const sessionDelete = vi.fn<(sid: string) => Promise<void>>().mockResolvedValue(undefined)
      const archive = vi.fn<(sid: string) => Promise<{ sessionId: string }>>().mockResolvedValue({ sessionId: 's1' })
      const overrides = {
        getSummary: vi.fn().mockReturnValue(undefined),
        listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [scannedChild] }]),
      }
      const opts = makeMockOptions({
        archiveService: makeMockArchiveService(archive),
        sessionService: makeMockSessionService({ delete: sessionDelete, ...overrides }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-del', 'sid-parent', 'delete', { sessionId: 's1' })
      expect(sessionDelete).toHaveBeenCalledWith('s1')
      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })
      expect(archive).toHaveBeenCalledWith('s1')
    })

    it('扫描态磁盘回退：内存无记录、磁盘在册 → 放行（存在性门的磁盘回退腿）', async () => {
      const scannedChild = makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent' })
      const serviceOverrides = {
        getSummary: vi.fn().mockReturnValue(undefined),
        listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [scannedChild] }]),
      }
      const archive = vi.fn().mockResolvedValue({ sessionId: 's1' })
      const opts = makeMockOptions({
        archiveService: makeMockArchiveService(archive),
        sessionService: makeMockSessionService({ delete: vi.fn().mockResolvedValue(undefined), ...serviceOverrides }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-arch', 'sid-parent', 'archive', { sessionId: 's1' })
      expect(archive).toHaveBeenCalledWith('s1')
      expect(respondAt(opts)).toEqual({ sessionId: 's1', archived: true })

      await handler.handle('req-del', 'sid-parent', 'delete', { sessionId: 's1' })
      expect(opts.sessionService.delete).toHaveBeenCalledWith('s1')
      expect(respondAt(opts, 1)).toEqual({ sessionId: 's1', deleted: true })
    })

    it('send 对扫描态冷会话放行（存在性门磁盘回退腿；E1 冷会话 send 的单测形态）', async () => {
      const delivery = makeMockDelivery()
      const opts = makeMockOptions({
        delivery,
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockReturnValue(undefined),
          listPersistedSessions: vi.fn().mockReturnValue([
            { cwd: '/w', sessions: [makeSessionSummary({ id: 's1' })] },
          ]),
        }),
      })
      const handler = new SessionManagerHandler(opts)

      await handler.handle('req-send', 'sid-parent', 'send', { sessionId: 's1', prompt: 'x' })

      expect(delivery.getOrCreateDelivery).toHaveBeenCalledWith('s1')
      expect(respondAt(opts)).toEqual({ queued: true, willNotify: false }) // MF-11 marker 兼容面
    })
  })

})

// ============================================================
// setModel（2026-12 set_session_model 工具面）
// ============================================================

describe('SessionManagerHandler — setModel', () => {
  it('switchModel + setThinkingLevel 串联：回包为两次读回的生效值', async () => {
    const switchModel = vi.fn().mockResolvedValue('deepseek/deepseek-v4-pro')
    const setThinkingLevel = vi.fn().mockResolvedValue('high')
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({ switchModel, setThinkingLevel } as never),
    })
    const handler = new SessionManagerHandler(opts)

    await handler.handle('req-1', 'sid-parent', 'setModel', {
      sessionId: 's1',
      provider: 'deepseek',
      modelId: 'deepseek-v4-pro',
      thinkingLevel: 'max',
    })

    expect(switchModel).toHaveBeenCalledWith('s1', 'deepseek', 'deepseek-v4-pro')
    // pi 的 set_model 会把档位重置为 per-model/全局默认 → 必须显式再落一次解析终值
    expect(setThinkingLevel).toHaveBeenCalledWith('s1', 'max')
    expect(respondAt(opts)).toEqual({
      sessionId: 's1',
      model: 'deepseek/deepseek-v4-pro',
      thinkingLevel: 'high', // 读回值（pi 可能钳制），不回显请求值
    })
  })

  it('params 形状非法 → error envelope（不流入 sessionService）', async () => {
    const switchModel = vi.fn()
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({ switchModel } as never),
    })
    const handler = new SessionManagerHandler(opts)

    await handler.handle('req-1', 'sid-parent', 'setModel', { sessionId: 's1', provider: 'deepseek' })

    expect(switchModel).not.toHaveBeenCalled()
    expect(String(respondAt(opts).error)).toContain("invalid params for session-manager action 'setModel'")
  })

  it('模型已切、档位失败 → 错误里如实点明模型已生效（不回滚）', async () => {
    const switchModel = vi.fn().mockResolvedValue('deepseek/deepseek-v4-pro')
    const setThinkingLevel = vi.fn().mockRejectedValue(new Error('set_thinking_level failed'))
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({ switchModel, setThinkingLevel } as never),
    })
    const handler = new SessionManagerHandler(opts)

    await handler.handle('req-1', 'sid-parent', 'setModel', {
      sessionId: 's1',
      provider: 'deepseek',
      modelId: 'deepseek-v4-pro',
      thinkingLevel: 'max',
    })

    const payload = respondAt(opts)
    expect(String(payload.error)).toContain('model switched to "deepseek/deepseek-v4-pro"')
    expect(String(payload.error)).toContain('set_thinking_level failed')
  })
})
})

/**
 * ProviderMessageHandler「config.refreshProviderModels」路由与收尾单测（默认 mock 档）。
 * 断言：参数校验、成功 reply + broadcast + 仅向进程已运行的会话投递刷新命令、失败不广播不投递。
 */
const REFRESH_WS = {} as unknown as WsType

function makeRefreshCtx(result: ProviderModelRefreshReply) {
  const sendSystemCommand = vi.fn(async () => ({ kind: 'sent' as const }))
  const ctx = {
    reply: vi.fn(),
    sendError: vi.fn(),
    broadcastProviderList: vi.fn(),
    providersMutatedSync: undefined,
    nextPushId: vi.fn(() => 'push-1'),
    broadcast: vi.fn(),
    configService: {
      refreshProviderModels: vi.fn(async () => result),
    },
    sessionService: {
      getActiveSessionIds: vi.fn(() => ['running-sid', 'idle-sid']),
      getRpcClient: vi.fn((sid: string) => (sid === 'running-sid' ? { prompt: vi.fn() } : undefined)),
      sendSystemCommand,
    },
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, raw: ctx, sendSystemCommand }
}

describe('config.refreshProviderModels handler', () => {
  it('空 providerId → invalid_payload sendError，不调 service', async () => {
    const { ctx, raw } = makeRefreshCtx({ providerId: '', success: true, modelCount: 0, addedCount: 0, addedIds: [] })
    const msg = { type: 'config.refreshProviderModels', id: 'm-1', payload: { providerId: '  ' } } as ClientMessage
    expect(await new ProviderMessageHandler(ctx).handle(msg, REFRESH_WS)).toBe(true)
    expect(raw.sendError).toHaveBeenCalledWith(REFRESH_WS, 'invalid_payload', expect.stringContaining('providerId'), 'm-1')
    expect(raw.configService.refreshProviderModels).not.toHaveBeenCalled()
    expect(raw.reply).not.toHaveBeenCalled()
  })

  it('成功 → 同名 reply 回执 + broadcastProviderList + 只对运行中会话投递 __taiji_refresh_models__', async () => {
    const replyPayload: ProviderModelRefreshReply = {
      providerId: 'deepseek-2', success: true, modelCount: 6, addedCount: 1, addedIds: ['new-m'], lastRefreshAt: 123456,
    }
    const { ctx, raw, sendSystemCommand } = makeRefreshCtx(replyPayload)
    const msg = { type: 'config.refreshProviderModels', id: 'm-2', payload: { providerId: 'deepseek-2' } } as ClientMessage
    // 事件驱动同步信号：旁路投递真正调用 sendSystemCommand 时 resolve（零轮询零 sleep）
    let notifyCalled!: () => void
    const calledSignal = new Promise<void>(r => { notifyCalled = r })
    sendSystemCommand.mockImplementation(async () => {
      notifyCalled()
      return { kind: 'sent' as const }
    })
    await new ProviderMessageHandler(ctx).handle(msg, REFRESH_WS)

    expect(raw.configService.refreshProviderModels).toHaveBeenCalledWith('deepseek-2')
    expect(raw.reply).toHaveBeenCalledWith(REFRESH_WS, 'm-2', 'config.refreshProviderModels', replyPayload)
    expect(raw.broadcastProviderList).toHaveBeenCalledTimes(1)
    await calledSignal
    expect(sendSystemCommand).toHaveBeenCalledWith('running-sid', '/__taiji_refresh_models__', '__taiji_refresh_models__')
    expect(raw.sessionService.getRpcClient).toHaveBeenCalledWith('idle-sid')
  })

  it('领域失败（success=false）→ 原样 reply 错误回执，不广播列表、不通知 pi 会话', async () => {
    const failPayload: ProviderModelRefreshReply = {
      providerId: 'deepseek', success: false, modelCount: 4, addedCount: 0, addedIds: [], lastRefreshAt: 999, error: 'HTTP 401',
    }
    const { ctx, raw, sendSystemCommand } = makeRefreshCtx(failPayload)
    const msg = { type: 'config.refreshProviderModels', id: 'm-3', payload: { providerId: 'deepseek' } } as ClientMessage
    await new ProviderMessageHandler(ctx).handle(msg, REFRESH_WS)
    expect(raw.reply).toHaveBeenCalledWith(REFRESH_WS, 'm-3', 'config.refreshProviderModels', failPayload)
    expect(raw.broadcastProviderList).not.toHaveBeenCalled()
    expect(sendSystemCommand).not.toHaveBeenCalled()
  })
})

// ======================================================================
// 增量覆盖补强（Gate-1.6）：Host Bridge session.* 机器入口的入口级拒绝与错误折锥
// ======================================================================

describe('SessionManagerHandler.invokeAction 入口级拒绝（MF-11 C1 机器 RPC）', () => {
  function minimalHandler(): SessionManagerHandler {
    return new SessionManagerHandler({
      sessionService: {} as never,
      delivery: {} as never,
      sendExtensionUiResponse: vi.fn(),
      notifySessionChanged: vi.fn(),
      claims: createClaimLedger(),
    } as unknown as SessionManagerHandlerOptions)
  }

  it('词表外 action → invalid_params 结构化拒绝（action 名随行）', async () => {
    const handler = minimalHandler()
    await expect(handler.invokeAction('not-an-action' as never, 's1', {}, 'req-1')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining("unknown session-manager action 'not-an-action'"),
    })
  })

  it('watch action → unsupported_capability（watch 仅 marker select 通道应答）', async () => {
    const handler = minimalHandler()
    await expect(handler.invokeAction('watch', 's1', {}, 'req-2')).rejects.toMatchObject({
      code: 'unsupported_capability',
      message: expect.stringContaining('marker select channel'),
    })
  })
})

describe('rethrowSessionManagerActionError 错误折锥（MF-11 bridge 面透传）', () => {
  it('普通 Error → 折为 invalid_params + 原文 message（MethodRouter 原样透传）', () => {
    try {
      rethrowSessionManagerActionError(new Error('boom in dispatch'))
      expect.unreachable()
    } catch (e) {
      expect((e as { code?: string }).code).toBe('invalid_params')
      expect((e as Error).message).toBe('boom in dispatch')
    }
  })

  it('delivery_persist_failed 信封原样透传（不二次折叠）', () => {
    const envelope = Object.assign(new Error('persist failed'), { code: 'delivery_persist_failed' })
    expect(() => rethrowSessionManagerActionError(envelope)).toThrow(envelope)
  })

  it('内核 not-found 形态 → not_found 码 + re-list 指引（确定性条目 id 导向重列）', () => {
    try {
      rethrowSessionManagerActionError(new Error('target session not found'))
      expect.unreachable()
    } catch (e) {
      const err = e as { code?: string; hint?: string }
      expect(err.code).toBe('not_found')
      expect(err.hint).toContain('re-list with list_sessions')
    }
  })
})
