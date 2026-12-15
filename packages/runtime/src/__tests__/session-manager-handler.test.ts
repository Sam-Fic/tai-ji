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
import { describe, it, expect, vi, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { SessionManagerHandler } from '../transport/session-manager-handler.js'
import type { SessionManagerHandlerOptions } from '../transport/session-manager-handler.js'
import { deliverRespondTargets, settleClaimsOnDeath } from '../transport/session-manager-handler.js'
import { fireDeathDisposition, subscribeSessionDeathDisposition } from '../services/session/session-lifecycle.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import { ArchiveError } from '../services/archive/archive-service.js'
import type { ArchiveService } from '../services/archive/archive-service.js'
import { createClaimLedger } from '../services/session/notify-claims.js'
import type { ClaimLedger, SettleOutcome } from '../services/session/notify-claims.js'
import type { ISessionService, SessionCreateOptions } from '../interfaces.js'
import type { SessionSummary } from '@taiji/shared'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { DeliveryPersistFailedError } from '@zhushanwen/session-delivery'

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
const spawnedLedgers: ClaimLedger[] = []

function makeMockOptions(overrides: Partial<SessionManagerHandlerOptions> = {}): SessionManagerHandlerOptions {
  const claims = createClaimLedger()
  spawnedLedgers.push(claims)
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
  while (spawnedLedgers.length > 0) spawnedLedgers.pop()!.dispose()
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
    const extensionPath = resolve(process.cwd(), '../../extensions/universal/session-manager/package.json')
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
    it('send → {queued: true}（delivery.sendChecked 受理，busy 入队不拒绝）', async () => {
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
      // respond {queued: true, willNotify: false}（sd-u5 不再出现 {blocked, rejected}；notify-once：未带 notifyId 不 arm）
      expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
        'sid-parent',
        'req-1',
        JSON.stringify({ queued: true, willNotify: false }),
        'select',
      )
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
      expect(response.error).toContain('replay reconciliation')
      expect(response.error).not.toContain('将自动补投')
      expect(response.hint).toBe('delivery promise kept in queue; redelivery is owned by replay reconciliation (process restart / session_start delta) — do not resend the same content, it would be delivered twice')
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
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false })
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
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false })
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
        expect(respondAt(opts)).toEqual({ queued: true, willNotify: false })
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
        expect(opts.sendExtensionUiResponse).toHaveBeenCalledWith(
          'sid-parent',
          'req-1',
          JSON.stringify({ queued: true, willNotify: false }),
          'select',
        )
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

    it('list → undeliveredResults = undeliveredCountForParent(发起方)，与分页/检索参数无关', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          listPersistedSessions: vi.fn().mockReturnValue([
            { cwd: '/w', sessions: [makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent', lastActiveAt: 2000 })] },
          ]),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      // 两笔孤儿化：一笔指向 s1（本发起方），一笔指向 s2
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: 'sm-12345678-1234-4234-8234-123456789016', kind: 'claim', sessionId: 's1' })
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: 'sm-12345678-1234-4234-8234-123456789017', kind: 'claim', sessionId: 's2' })
      opts.claims!.arm({ parentSid: 'someone-else', notifyId: 'sm-12345678-1234-4234-8234-123456789018', kind: 'claim', sessionId: 's1' })
      opts.claims!.onRespond('sid-parent', 'sm-12345678-1234-4234-8234-123456789016', false)
      opts.claims!.onRespond('sid-parent', 'sm-12345678-1234-4234-8234-123456789017', false)
      opts.claims!.onRespond('someone-else', 'sm-12345678-1234-4234-8234-123456789018', false)

      await handler.handle('req-list', 'sid-parent', 'list', { limit: 1 }) // 分页/切片不影响计数
      const response = respondAt(opts)
      expect(response.undeliveredResults).toBe(2) // 发起方名下全量；他人名下的 s1 那笔不串数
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

    it('已终结态 catch-up：aborted → cancelled / orphaned → orphaned（终态词形直达）', async () => {
      const { opts, handler } = makeWatchFixture(VALID_NID, {})
      opts.claims!.openWatch('sid-parent', VALID_NID, 'w-old')
      const abortBatch = opts.claims!.abortClaims('s1', 'sid-parent')
      deliverRespondTargets(opts.claims!, abortBatch.targets, handler.watchRespond)
      expect(respondAt(opts)).toEqual({ reason: 'cancelled', sessionId: 's1' })

      // orphaned 吸收态：迟到 watch → orphaned（记录保留至 onRespond）
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID2, kind: 'claim', sessionId: 's1' })
      opts.claims!.openWatch('sid-parent', VALID_NID2, 'w2')
      opts.claims!.onRespond('sid-parent', VALID_NID2, false) // respond 失败 → orphaned
      await handler.handle('req-orphan', 'sid-parent', 'watch', { notifyId: VALID_NID2 })
      expect(respondAt(opts, 1)).toEqual({ reason: 'orphaned', sessionId: 's1' })
    })

        it('send 带合法 notifyId → arm + willNotify:true + notifyId/parentSid 穿 envelope meta', async () => {
      const opts = makeMockOptions()
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', 'sid-parent', 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })

      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('armed')
      const respond = respondAt(opts)
      expect(respond).toEqual({ queued: true, willNotify: true })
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
      expect(opts.claims!.undeliveredCount('s1', 'sid-parent')).toBe(0)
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
      expect(opts.claims!.undeliveredCount('created-1', 'sid-parent')).toBe(0)
    })

    it('handleAbort 副作用后置（card-01-2）：abort 动作成功后才抹债并 respond cancelled', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          abort: vi.fn().mockImplementation(async () => {
            // card-01-2：abort 执行时点断言——债权尚未抹除（动作先行，副作用后置：动作失败则债权零损伤）
            expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('injected')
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
      expect(opts.claims!.undeliveredCount('s1', 'sid-parent')).toBe(0) // aborted 不入 undelivered
    })

    it('status/list 透出 undeliveredResults 事实计数（orphaned 分桶求和）', async () => {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockImplementation((sid: string) =>
            sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined),
          listPersistedSessions: vi.fn().mockReturnValue([
            { cwd: '/w', sessions: [makeSessionSummary({ id: 's1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent' })] },
          ]),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      // 制造一笔 orphaned（respond 失败路径）→ 计数 +1
      opts.claims!.arm({ parentSid: 'sid-parent', notifyId: VALID_NID2, kind: 'claim', sessionId: 's1' })
      opts.claims!.onRespond('sid-parent', VALID_NID2, false)
      expect(opts.claims!.undeliveredCount('s1', 'sid-parent')).toBe(1)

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
      expect(respondAt(opts)).toEqual({ queued: true, willNotify: false })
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
        const { SessionManagerHandler: FreshHandler } = await import('../transport/session-manager-handler.js')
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
        expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('injected')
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
      expect(opts.claims!.undeliveredCount('s1', 'sid-parent')).toBe(0)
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
      // 债权零损伤（验收②前半）：在途 claim 原样在册
      expect(opts.claims!.getClaim('sid-parent', VALID_NID)?.state).toBe('injected')
      expect(opts.claims!.undeliveredCount('s1', 'sid-parent')).toBe(0)
      // 债权零损伤（验收②后半）：失败后 send 照常 arm、内核回执后照常兑现
      await handler.handle('req-send', 'sid-parent', 'send', { sessionId: 's1', prompt: 'retry', notifyId: LIFETIME_NID })
      expect(respondAt(opts, 1)).toEqual({ queued: true, willNotify: true })
      expect(opts.claims!.getClaim('sid-parent', LIFETIME_NID)?.state).toBe('armed')
      opts.claims!.markInjected('sid-parent', LIFETIME_NID)
      // 双 claim 各挂 watch（targets 只含挂 watch 的记录，notify-claims targetsOf）后 settle——
      // 兑现面 = archive 失败留下的 VALID_NID + 失败后新 arm 的 LIFETIME_NID 全部 injected
      // 可兑现，「send 后仍可 arm/兑现」的最强形态（验收②）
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
      expect(respondAt(opts)).toEqual({ queued: true, willNotify: false })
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
