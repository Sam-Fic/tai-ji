/**
 * SessionMessageHandler 测试（P5 落盘合并：bundle + subscribe 轻量订阅/回放过滤 + error envelope/路由主文件）。
 *
 * 来源：
 * - src/transport/__tests__/session-message-handler-bundle.test.ts
 * - src/transport/__tests__/session-message-handler-subscribe.test.ts
 * - test/session-message-handler.test.ts
 *
 * subscribe 段重名顶层标识符已分名（SUB_SID / msgSub）；用例名与断言语义逐字保持。
 */
import { BackgroundTaskService, type BackgroundTaskOutputWatcher } from '../../services/background-task/background-task-service.js'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { SessionMessageHandler } from '../session-message-handler.js'
import type { SessionHandlerContext } from '../session-message-handler.js'
import { errorWithCode, MODEL_NOT_CONFIGURED, SESSION_NOT_FOUND, RESTORE_FAILED } from '../../utils/errors.js'
import { makeSessionServiceEnv } from '../../services/session/__tests__/helpers/session-service-test-env.js'
import { DELIVERY_PREVIEW_MAX_CHARS } from '@taiji/shared'
import type { ClientMessage, ConfirmedEntry, Message, ServerMessage } from '@taiji/shared'
import { SessionDeliveryTopic, deliveryPreview, stripDeliveryMarkers } from '../session-delivery-topic.js'
import { createSessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import type { SessionDeliveryDeps, SessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import { MessageBus, topicOf } from '../../services/message-bus/message-bus.js'
import type { BusClient } from '../../services/message-bus/types.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import type { IPiEngine } from '../../services/ports/pi-engine.js'
import type { SkillInjector, SkillInjectionResult } from '../../services/session/skill-injector.js'
import type { DeliveryHandleV2 } from '@zhushanwen/session-delivery'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { EditResendOutcome } from '../../services/session/edit-resend-orchestrator.js'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../../services/ports/session-chat-log.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'


/** 有状态内存 outbox store 替身（裸 registry 装配用；save 后 load 必须回读同态）。 */
function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符因外层 describe 作用域隔离。

// ======================================================================
// ← src/transport/__tests__/session-message-handler-client-uuid.test.ts
// ======================================================================

describe('session-message-handler-client-uuid', () => {
/**
 * 签发入口 messageId 形态校验单测（[消息域重构] wire 字段收口：runtime WS handler 边界 fail-closed，
 * registry isDeliveryClientId 单点谓词——裸 uuid 新单形态 + legacy `u-<uuid>` 前缀只读
 * 兼容，严格小写（与 isMessageId 同口径，大写 hex 不接受）。
 *
 * 覆盖四入口的拒绝面与放行面：
 * - session.editAndResend：畸形 messageId → invalid_payload，编排零调用（树操作/受理之前）
 * - delivery.submit：sessionId/content 缺失或空 → invalid_payload（[消息域重构] 载荷无 id 字段，身份由 registry 签发）
 * - message.send：畸形 clientUuid → invalid_payload；缺省（undefined）放行（可选字段）；
 *   裸 uuid 新形态放行（消息身份契约换源后的产生形态）
 *   合法 u- 形态放行（R2-08 wave-4：放行面与拒绝面同测，闭合过拒变异体）
 *
 * 不覆盖：非 string / 空串等既有 invalid_payload 分支（各 handler 原有单测已锁）；
 * 查找入口（delivery.cancel/peek/edit/resync）与 targetId 不套谓词（ADR-0076 双 id 空间，
 * P-06-03 分析结论——内核收养 id m- 形态会误拒，无新校验即无回归面）。
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + service 桩）；不触真实
 * 注册表与 pi。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-client-uuid.test.ts
 */




const SID = 'sess-client-uuid-guard'
const GOOD_UUID = 'u-aaaaaaa1-1111-4111-8111-111111111111'
const GOOD_BARE_UUID = GOOD_UUID.slice(2) // 裸 uuid = 新单形态 wire 产生集
const BAD_UUIDS = [
  '../etc/passwd',
  'u-',
  'u-aaaaaaa1-1111-4111-8111-1111111111', // 35 位缺段
  `u-${GOOD_UUID.slice(2)}-extra`, // 超长
  'not-a-uuid',
  'm-lz3k00-7', // 内核收养 id 形态（查找域 id，不是签发 clientUuid）
]

interface ErrorFrame { // oe-exempt:20261201:test:测试替身数据形状（sendError 捕获帧的单文件局部形状，非架构契约）
  code: string
  message: string
  id?: string
  details?: Record<string, unknown>
}

type Errors = ErrorFrame[]

function makeHandler(service: Record<string, unknown>): { handler: SessionMessageHandler; errors: Errors; replies: { type: string; payload: Record<string, unknown> }[] } {
  const errors: Errors = []
  const replies: { type: string; payload: Record<string, unknown> }[] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    sessionService: service as unknown as SessionHandlerContext['sessionService'],
    deliveryRegistry: {},
  }
  return { handler: new SessionMessageHandler(ctx as unknown as SessionHandlerContext), errors, replies }
}

async function call(handler: SessionMessageHandler, m: ClientMessage): Promise<void> {
  await handler.handleSessionMessage(m, {} as never)
}

describe('签发入口 messageId 形态校验（[消息域重构] wire 字段收口）', () => {
  it('session.editAndResend：畸形形态全闭集 → invalid_payload，编排零调用', async () => {
    const editAndResend = vi.fn()
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ editAndResend })
      await call(handler, { type: 'session.editAndResend', id: 'm1', payload: { sessionId: SID, targetId: GOOD_UUID, content: 'E', messageId: bad } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    expect(editAndResend).not.toHaveBeenCalled()
  })

  it('delivery.submit：sessionId/content 缺失或空 → invalid_payload，受理入口零调用（[消息域重构] 载荷无 id 字段——身份由 registry 签发，无 id 形态校验面）', async () => {
    const sendMessage = vi.fn(async () => ({ blocked: false, receipt: { messageId: GOOD_BARE_UUID, clientUuid: GOOD_BARE_UUID, state: 'pending', lane: 'direct' } }))
    for (const bad of [{ content: 'E' }, { sessionId: SID }, { sessionId: '', content: 'E' }]) {
      const { handler, errors } = makeHandler({ sendMessage })
      await call(handler, { type: 'delivery.submit', id: 'm1', payload: bad } as unknown as ClientMessage)
      expect(errors, JSON.stringify(bad)).toHaveLength(1)
      expect(errors[0]?.code, JSON.stringify(bad)).toBe('invalid_payload')
    }
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('message.send：畸形形态 → invalid_payload，受理入口零调用；缺省 clientUuid 放行', async () => {
    const sendMessage = vi.fn(async () => ({ blocked: false, receipt: { messageId: 'aaaaaaa1-1111-4111-8111-111111111111', clientUuid: 'aaaaaaa1-1111-4111-8111-111111111111', state: 'pending', lane: 'direct' } }))
    for (const bad of BAD_UUIDS) {
      const { handler, errors } = makeHandler({ sendMessage })
      await call(handler, { type: 'message.send', id: 'm1', payload: { sessionId: SID, content: 'E', clientUuid: bad } } as unknown as ClientMessage)
      expect(errors, bad).toHaveLength(1)
      expect(errors[0]?.code, bad).toBe('invalid_payload')
    }
    // 可选字段：缺省 = undefined 放行（无 clientUuid 提交走内核收养发号，既有语义）
    const okHarness = makeHandler({ sendMessage })
    await call(okHarness.handler, { type: 'message.send', id: 'm2', payload: { sessionId: SID, content: 'E' } } as unknown as ClientMessage)
    expect(okHarness.errors).toHaveLength(0)
    expect(okHarness.replies).toHaveLength(1)
    expect(sendMessage).toHaveBeenCalledWith(SID, 'E', undefined, undefined)
    // 裸 uuid（新单形态）放行：消息身份契约换源后的 wire 产生集（messageId 即 clientUuid）
    const bareHarness = makeHandler({ sendMessage })
    await call(bareHarness.handler, { type: 'message.send', id: 'm3', payload: { sessionId: SID, content: 'E', clientUuid: GOOD_BARE_UUID } } as unknown as ClientMessage)
    expect(bareHarness.errors).toHaveLength(0)
    expect(bareHarness.replies).toHaveLength(1)
    expect(sendMessage).toHaveBeenCalledWith(SID, 'E', undefined, GOOD_BARE_UUID)
  })

})
})

// ======================================================================
// ← src/transport/__tests__/session-message-handler-delivery.test.ts
// ======================================================================

describe('session-message-handler-delivery', () => {
/**
 * delivery.* 四 RPC + session.delivery state topic 装配测试（投递所有权内核 u3a；设计 §3.3
 * D5/D7/D9②、§3.4 错误规格表、§4 V5 断连重连重放）。
 *
 * 覆盖：
 * - handles/routes 认领 delivery.submit / cancel / drain / resync（协议配对用例面）
 * - submit：reply 形态（messageId + 帧四态之一 + lane）+ 帧发布（条目可见、preview 剥投递
 *   标记 + 截断）+ 内核状态迁移经 onChange 跟随（queued → in-flight）
 * - 持有态（compacting）：lane/state 双 queued（V9 队列态可撤的帧形态前提）
 * - 帧数据源 = 内核 entries() **派生视图**（D9②/D5③）：cancelled 不映射、delivered 派生视图、
 *   tombstone 元数据不泄漏；真实内核锁定「以 entries(options) 派生视图形态调用」（防误用全量视图）
 * - 变更驱动（onChange）而非轮询：无变更推进 60s 零新帧（负断言）
 * - 帧单发收敛（msg-pipeline-debloat D4-4）：订阅首配快照恰好一帧（约束 7 主动拉取面）+
 *   同一状态变更恰好一帧（RPC 入口不重发）+ 无变更零帧——「网络面板无常态重复 delivery
 *   帧」验收（S3 场景④）的单测等价
 * - state topic last-value（真实 MessageBus）：同 session 多帧 stateSnapshot 只留最新 +
 *   不入 ring + topicOf('session.delivery') === 'state'（登记表锁）
 * - session.subscribe reply 的 stateSnapshot 含 delivery 帧（切 session/重连恢复装配侧，V5）
 * - cancel：queued 可撤（cancelled:true + 全文回草稿、剥标记）+ 不可撤分支（cancelled:false
 *   + reason，不谎报，§3.4）
 * - drain：发送序全量取回 + 帧空条目集形态（entries: []）
 * - resync：deduped 命中已送达条目 + reply 不携带条目（单源防分叉）+ 存留状态经帧恢复
 * - 防御路径：注册表未注入 → delivery_unsupported；字段校验 → invalid_payload
 * - releaseDeliveryTopic（session 销毁清理）解绑后不再发帧
 *
 * Mock 边界：真实 SessionDeliveryRegistry（组合根同构 deps：mock session view + mock pi
 * 句柄 + 真实 MessageBus 实例）；不触真实数据目录（无 fs 面）；真 pi 不拉起。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-delivery.test.ts
 */













// ── 常量 / 装置 ───────────────────────────────────────────────────

const SID = 'sess-delivery-1'
const SID_UNKNOWN = 'sess-delivery-unknown'
// [消息域重构] wire 载荷无 id 字段，messageId 由 registry 签发（submit 受理即签发，回执返回）
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const UUID_C = '33333333-3333-4333-8333-333333333333'
const UUID_UNKNOWN = '99999999-9999-4999-8999-999999999999'

/** 富内容消息形态（core u3b：prompt 文本 + msg-id-mapper 的 u- 标记）——预览必须剥掉。 */
const MARKED_CONTENT = `PLEASE_DELIVER_${'X'.repeat(120)}\n<!--taiji:msg:${UUID_A}-->`

function makeSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: SID,
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    ...overrides,
  }
}

interface Harness {
  handler: SessionMessageHandler
  registry: SessionDeliveryRegistry
  bus: MessageBus
  session: IManagedSessionView
  promptFn: ReturnType<typeof vi.fn>
  /** 真实 registry 装配用的 mock pi client（clearQueue 收回集可控注入，peek/edit 用例用）。 */
  piClient: { clearQueue: ReturnType<typeof vi.fn> }
  /** 真实内核句柄（registry 装配）。 */
  handle: DeliveryHandleV2
  sent: ServerMessage[]
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { code: string; message: string; id?: string; details?: Record<string, unknown> }[]
  flush: () => Promise<void>
  frames: () => ServerMessage<'session.delivery'>[]
  lastFrame: () => ServerMessage<'session.delivery'> | undefined
  frameUuids: () => string[]
  attachSubscriber: () => BusClient
  /** sessionService.sendMessage 桩（受理入口组合点断言用，must-fix ①）。 */
  sendMessageSpy: ReturnType<typeof vi.fn>
  /** pi 事件注入点（message_end 等回执；经 watchClient 收集的 handler 广播）。 */
  emitPiEvent: (event: unknown) => void
}

function makeHarness(
  opts: {
    session?: Partial<IManagedSessionView>
    withRegistry?: boolean
    withBus?: boolean
    /** 覆盖 sessionService.sendMessage（hook 场景注入；缺省 = 委托注册表的直通桩）。 */
    sendMessage?: SessionHandlerContext['sessionService']['sendMessage']
  } = {},
): Harness {
  const session = makeSession(opts.session)
  const promptCalls: unknown[][] = []
  const promptFn = vi.fn(async (...args: unknown[]) => {
    promptCalls.push(args)
  })
  const piClient = {
    prompt: promptFn,
    touchActivity: vi.fn(),
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
  }
  const eventListeners: Array<(e: unknown) => void> = []
  ;(piClient as unknown as { onEvent: unknown }).onEvent = vi.fn((cb: (e: unknown) => void) => {
    eventListeners.push(cb)
    return () => {
      const i = eventListeners.indexOf(cb)
      if (i >= 0) eventListeners.splice(i, 1)
    }
  })
  const bus = new MessageBus()
  const sent: ServerMessage[] = []
  const outboxStates = new Map<string, OutboxState>()
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === SID ? session : undefined),
    ensureActive: async () => piClient as unknown as IPiEngine,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => bus,
    outboxStore: {
      load: (sid) => outboxStates.get(sid) ?? createEmptyOutboxState(),
      save: (sid, state) => {
        outboxStates.set(sid, state)
      },
    },
  }
  const injector = {
    inject: vi.fn(async (_c: IPiEngine, text: string): Promise<SkillInjectionResult> => ({ text, notices: [] })),
  } as unknown as SkillInjector
  const registry = createSessionDeliveryRegistry(deps, injector)
  const handle = registry.getOrCreateDelivery(SID)

  // sessionService.sendMessage 直通桩（must-fix ①：delivery.submit 受理入口经它走
  // 「touch + BeforeSend hook + 内核提交」组合点；hook 语义在 dispatcher 测试覆盖，
  // 此处缺省仅复刻组合点的内核提交路径，供既有受理/帧用例沿用）
  const sendMessageSpy = vi.fn(
    opts.sendMessage ??
      (async (sid: string, content: string, images?: Array<{ data: string; mimeType: string }>, clientUuid?: string) => {
        const result = registry.submit(sid, { content, images, clientUuid })
        return { blocked: false, receipt: result }
      }),
  )

  const replies: Harness['replies'] = []
  const errors: Harness['errors'] = []
  let pushSeq = 0
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    sessionService: { sendMessage: sendMessageSpy } as unknown as SessionHandlerContext['sessionService'],
    nextPushId: vi.fn(() => {
      pushSeq += 1
      return `push-${pushSeq}`
    }),
    // 摘要增量通知 spy（ctx 现行必选成员；曾残留已退役的 broadcastSessionList: vi.fn() 死重）
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    ...(opts.withRegistry === false ? {} : { deliveryRegistry: registry }),
    ...(opts.withBus === false ? {} : { messageBus: bus }),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)

  const frames = (): ServerMessage<'session.delivery'>[] =>
    sent.filter((m): m is ServerMessage<'session.delivery'> => m.type === 'session.delivery')

  return {
    handler,
    registry,
    bus,
    session,
    promptFn,
    piClient,
    handle,
    sent,
    replies,
    errors,
    sendMessageSpy,
    /** 推进一帧 pi 事件（message_end 等回执注入点；经 watchClient 收集的 handler 广播）。 */
    emitPiEvent: (event: unknown): void => {
      for (const cb of [...eventListeners]) cb(event)
    },
    flush: async () => {
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
    },
    frames,
    lastFrame: () => frames()[frames().length - 1],
    frameUuids: () => {
      const entries = frames()[frames().length - 1]?.payload.entries ?? []
      return entries.map((e) => e.messageId)
    },
    attachSubscriber: () => {
      const client: BusClient = {
        readyState: 1,
        send: (raw: string) => {
          sent.push(JSON.parse(raw) as ServerMessage)
        },
      }
      return client
    },
  }
}

function msg(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

const WS = {} as never

/**
 * 经真实入口装配该 session 的订阅（renderer 时序，msg-pipeline-debloat D4-4 后唯一装配侧）：
 * session.subscribe 触发 handleSessionSubscribe → sync（onChange 装配 + 首配快照帧入
 * reply 的 stateSnapshot，不走广播）→ bus.subscribe（后续 onChange 帧广播到 harness.sent）。
 * handler 体无 await 点，同步完成。
 */
function subscribeLive(h: Harness): void {
  const client = h.attachSubscriber()
  void h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
}

/** 最后一条指定 type 的 reply payload。 */
function replyOf(h: Harness, type: string): Record<string, unknown> | undefined {
  const hits = h.replies.filter((r) => r.type === type)
  return hits[hits.length - 1]?.payload
}

function frameEntries(h: Harness): ServerMessage<'session.delivery'>['payload']['entries'] {
  return h.lastFrame()?.payload.entries ?? []
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// ── 协议范围：RPC 认领 ──────────────────────────────────────────────

describe('delivery 域 RPC 认领（D5 四 RPC）', () => {
  it('handles 认领 delivery.submit / cancel / drain / resync', () => {
    const h = makeHarness()
    expect(h.handler.handles).toEqual(
      expect.arrayContaining(['delivery.submit', 'delivery.cancel', 'delivery.drain', 'delivery.resync']),
    )
  })
})

// ── delivery.submit ──────────────────────────────────────────────

describe('delivery.submit 受理 + 帧装配（D1/D5/D9②）', () => {
  it('idle session：reply {messageId=签发 id, state=queued, lane=direct} + 帧含该条目（lane=direct）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT }),
      WS,
    )

    expect(h.errors).toHaveLength(0)
    const reply = replyOf(h, 'delivery.submit') as { messageId: string; state: string; lane: string } | undefined
    // [消息域重构] wire messageId = registry 签发领域 id（回执返回，请求载荷不带 id）
    expect(reply?.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(reply?.state).toBe('queued')
    expect(reply?.lane).toBe('direct')
    // 用户可见断言：队列区唯一数据源帧里出现该条目（messageId = 签发 id，可撤/可编辑）；
    // intent = B1 透传（缺省提交按内核缺省定型 interrupt-at-turn-boundary）
    expect(frameEntries(h)).toEqual([{ messageId: reply?.messageId, preview: expect.any(String), state: 'queued', lane: 'direct', intent: 'interrupt-at-turn-boundary' }])
  })

  it('preview = 展示派生视图：剥除投递标记（双形态）+ 按 DELIVERY_PREVIEW_MAX_CHARS 截断，禁止当全文', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT }),
      WS,
    )

    const preview = frameEntries(h)[0]?.preview ?? ''
    expect(preview).toContain('PLEASE_DELIVER_')
    expect(preview).not.toContain('taiji:msg')
    expect(preview.length).toBe(DELIVERY_PREVIEW_MAX_CHARS)
  })

  it('变更驱动跟随内核迁移：受理后在途 → 帧 state=in-flight（onChange 装配生效）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello' }),
      WS,
    )
    expect(frameEntries(h)[0]?.state).toBe('queued')

    await h.flush() // 内核 port.send 受理完成 → attempted
    expect(h.promptFn).toHaveBeenCalledTimes(1)
    expect(frameEntries(h)[0]?.state).toBe('delivering')
  })

  it('持有态（compacting 中）：pi 压缩拒绝 → deferred 留守，帧 state=queued（V9 队列态可撤的帧形态）', async () => {
    const h = makeHarness({
      session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } },
    })
    // 压缩持有由 pi 侧拒绝驱动（TOCTOU）：mock prompt 抛压缩拒绝 → deferred 留守
    h.promptFn.mockRejectedValueOnce(new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'))
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello' }),
      WS,
    )
    await h.flush()

    expect(replyOf(h, 'delivery.submit')).toEqual({ messageId: expect.any(String), state: 'queued', lane: 'queued' })
    expect(frameEntries(h)[0]).toEqual({ messageId: expect.any(String), preview: 'hello', state: 'queued', lane: 'queued', intent: 'interrupt-at-turn-boundary' })
  })

  it('生成中（generating）：lane=steer（lane 判定单一实现归 runtime 内核，D1）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello' }),
      WS,
    )

    expect(replyOf(h, 'delivery.submit')).toMatchObject({ lane: 'steer' })
    expect(frameEntries(h)[0]?.lane).toBe('steer')
  })
})

// ── delivery.submit × BeforeSend hook（must-fix ①：受理入口接入组合点） ──

describe('delivery.submit × BeforeSend hook（hook 属受理阶段：veto 不进内核 / 回执经组合点透传）', () => {
  it('受理经 sessionService.sendMessage 组合点（payload 原样透传，不旁路第二个提交通道）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello' }),
      WS,
    )

    expect(h.sendMessageSpy).toHaveBeenCalledWith(SID, 'hello', undefined, undefined, undefined, undefined)
    expect(replyOf(h, 'delivery.submit')).toMatchObject({ messageId: expect.any(String) })
  })

  it('hook 否决 → error envelope（message_blocked，带请求 id）+ 零受理（帧无条目、无 reply）', async () => {
    const h = makeHarness({
      sendMessage: vi.fn(async () => ({ blocked: true })),
    })
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: '被拦的消息' }, 'req-blocked'),
      WS,
    )

    // dispatcher 契约：blocked 前已广播 message.error（错误气泡）；此处 error envelope
    // 让 renderer 回滚乐观气泡（与 message.send blocked 先例同构）
    expect(h.errors).toEqual([
      { code: 'message_blocked', message: 'Message blocked by plugin hook', id: 'req-blocked', details: { sessionId: SID } },
    ])
    expect(replyOf(h, 'delivery.submit')).toBeUndefined()
    expect(frameEntries(h)).toEqual([])
  })

  it('组合点无回执（装配异常）→ delivery_unsupported error envelope，不谎报受理', async () => {
    const h = makeHarness({
      sendMessage: vi.fn(async () => ({ blocked: false })),
    })

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello' }),
      WS,
    )

    expect(h.errors[0]?.code).toBe('delivery_unsupported')
    expect(replyOf(h, 'delivery.submit')).toBeUndefined()
  })
})

// ── 帧数据源 = 派生视图（D9②/D5③） ───────────────────────────────

/** 这组用例的最小 pi client（真实内核 pump 路径：prompt/clearQueue/getEntries 桩，ensureActive 返回）。 */
function makePiClient() {
  return {
    prompt: vi.fn(async () => ({})),
    touchActivity: vi.fn(),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
  }
}

describe('帧数据源 = 内核派生视图（两态收敛：delivered 入帧 / 离场条目结构性缺席）', () => {
  it('活跃全量 + delivered 映射 + 撤销离场不映射（真实内核同帧）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    // 压缩拒绝（恒拒）→ 条目 deferred 留守（attempted=false）→ 帧 state=queued
    h.promptFn.mockRejectedValue(new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'))
    subscribeLive(h)

    const ids: string[] = []
    for (const [uuid, content] of [[UUID_A, 'msg-A'], [UUID_B, 'msg-B'], [UUID_C, 'msg-C']] as const) {
      await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content }), WS)
      ids.push((replyOf(h, 'delivery.submit') as { messageId: string }).messageId)
    }
    await h.flush()
    const [idA, idB, idC] = ids as [string, string, string]
    // A → 撤销离场；B → delivered（送达回执，直接经内核句柄驱动）
    expect(h.handle.confirmDelivered(idB)).toBe(true)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: idA }), WS)

    const entries = frameEntries(h)
    // 内核派生视图序：活跃条目（FIFO）在前、delivered 窗口在后；离场条目结构性缺席
    expect(entries.map((e) => [e.messageId, e.state])).toEqual([
      [idC, 'queued'],
      [idB, 'delivered'],
    ])
    // 帧条目字段集 = D5 四字段 + B1 intent 透传
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(['intent', 'lane', 'messageId', 'preview', 'state'])
    // 撤销与送达都已离场（活跃集只剩 C）
    expect(h.registry.entries(SID)?.active.map((e) => e.id)).toEqual([idC])
  })

  it('装配以 entries(options) 派生视图形态调用（真实内核双视图分流：全量视图的 tombstone 不入帧）', async () => {
    const bus = new MessageBus()
    const sent: ServerMessage[] = []
    const client = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw) as ServerMessage) } as BusClient
    bus.subscribe(SID, client)

    const registry = createSessionDeliveryRegistry(
      {
        getSession: () => makeSession(),
        ensureActive: async () => makePiClient() as unknown as IPiEngine,
        subscribeAgentSettled: () => () => {},
        recordWorkspace: vi.fn(),
        getMessageBus: () => bus,
        outboxStore: memOutboxStore(),
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    const handle = registry.getOrCreateDelivery(SID)
    // 真实内核制造离场条目：queued 提交即本地撤销（活跃集清空，派生视图不映射）
    const seeded = registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
    await registry.cancel(SID, seeded.messageId)

    const projectionSpy = vi.spyOn(handle, 'projection')
    const topic = new SessionDeliveryTopic({ getRegistry: () => registry, getBus: () => bus, nextPushId: () => 'push-t' })
    topic.sync(SID)

    // 派生视图形态锁定：topic 以 projection() 派生视图装配帧（[MF-1-13] 拆名后派生视图专用入口，
    // 存在性判定走 registry.getDelivery 非创建性查询，不触达全量视图）
    expect(projectionSpy).toHaveBeenCalled()
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames).toHaveLength(1)
    // 双视图分流：full 视图外无离场残留，帧条目为空（撤销后不映射、不泄漏）
    expect(registry.entries(SID)?.active ?? []).toHaveLength(0)
    expect(frames[0]?.payload.entries).toEqual([])
    registry.disposeAll()
  })

  it('首订阅早于运行时创建：sync 早退后靠 onRuntimeCreated 创建事件补接线（chat-flow-consistency D3 缺口回归）', async () => {
    const bus = new MessageBus()
    const sent: ServerMessage[] = []
    const client = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw) as ServerMessage) } as BusClient
    bus.subscribe(SID, client)

    const registry = createSessionDeliveryRegistry(
      {
        getSession: () => makeSession(),
        ensureActive: async () => makePiClient() as unknown as IPiEngine,
        subscribeAgentSettled: () => () => {},
        recordWorkspace: vi.fn(),
        getMessageBus: () => bus,
        outboxStore: memOutboxStore(),
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    const topic = new SessionDeliveryTopic({ getRegistry: () => registry, getBus: () => bus, nextPushId: () => 'push-t' })
    // 建会即订阅形态：运行时尚不存在，sync 早退、零帧
    topic.sync(SID)
    expect(sent.filter((m) => m.type === 'session.delivery')).toHaveLength(0)

    // 首个 delivery.submit 建运行时 → 创建事件补接线（无需再次 subscribe）→ onChange 发帧
    const seeded = registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
    await vi.advanceTimersByTimeAsync(1)
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames.length).toBeGreaterThanOrEqual(1)
    expect(frames[frames.length - 1]?.payload.entries.map((e) => e.messageId)).toContain(seeded.messageId)
    registry.disposeAll()
  })

  it('变更驱动而非轮询：无内核变更时推进 60s 零新帧（onChange 订阅侧）', async () => {
    const bus = new MessageBus()
    const sent: ServerMessage[] = []
    const client = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw) as ServerMessage) } as BusClient
    bus.subscribe(SID, client)

    const registry = createSessionDeliveryRegistry(
      {
        getSession: () => makeSession(),
        ensureActive: async () => makePiClient() as unknown as IPiEngine,
        subscribeAgentSettled: () => () => {},
        recordWorkspace: vi.fn(),
        getMessageBus: () => bus,
        outboxStore: memOutboxStore(),
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    registry.getOrCreateDelivery(SID)
    // 提交先于 sync（onChange 尚未接线）——首帧只能来自 sync 的全量快照发布
    const seededA = registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
    // 先冲掉提交链微任务（受理 → in-flight 迁移），内核进入稳态再推进时间：
    // 否则积压条目会在后续时间推进窗口内被消费产生合法变更帧，污染断言基线
    await vi.advanceTimersByTimeAsync(1)

    const topic = new SessionDeliveryTopic({ getRegistry: () => registry, getBus: () => bus, nextPushId: () => 'push-t' })
    topic.sync(SID)
    const afterSync = sent.filter((m) => m.type === 'session.delivery').length
    expect(afterSync).toBe(1)

    vi.advanceTimersByTime(60_000)
    expect(sent.filter((m) => m.type === 'session.delivery')).toHaveLength(1) // 稳态无变更 → 无帧（非轮询）

    // 内核变更 → onChange 驱动新帧（新值；含排队提交 + 在途迁移，帧数随变更数增长）
    const seeddB = registry.submit(SID, { content: 'msg-B', clientUuid: UUID_B })
    await vi.advanceTimersByTimeAsync(1)
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames.length).toBeGreaterThanOrEqual(2)
    expect(frames[frames.length - 1]?.payload.entries.map((e) => e.messageId)).toContain(seeddB.messageId)

    // release 后本 topic 退订 + 内核变更不再发帧（session 销毁清理语义）
    topic.release(SID)
    registry.submit(SID, { content: 'msg-C', clientUuid: UUID_C })
    await vi.advanceTimersByTimeAsync(1)
    expect(sent.filter((m) => m.type === 'session.delivery')).toHaveLength(frames.length)
    registry.disposeAll()
  })
})

// ── state topic last-value + 重连恢复（真实 MessageBus） ───────────

describe('session.delivery state topic（D5：last-value / 不入 ring / 重连恢复）', () => {
  it('topic 登记为 state 类（登记表锁：last-value 语义的结构前提）', () => {
    expect(topicOf('session.delivery')).toBe('state')
  })

  it('last-value：同 session 多帧只留最新（stateSnapshot 单条）+ 不入 ring', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    // 先经真实入口装配（D4-4 后帧只经 onChange 产生，last-value 收敛才有帧可收敛）
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B' }), WS)
    const activeIds = h.registry.entries(SID)?.active.map((e) => e.id) ?? []
    expect(activeIds).toHaveLength(2)

    const snapshot = h.bus.subscribe(SID, h.attachSubscriber())
    const deliveryFrames = snapshot.stateSnapshot.filter((m) => m.type === 'session.delivery')
    expect(deliveryFrames).toHaveLength(1)
    expect((deliveryFrames[0]?.payload as ServerMessage<'session.delivery'>['payload']).entries.map((e) => e.messageId)).toEqual(activeIds)
    // state 类不入 ring：ring 里没有 delivery 帧（重连恢复靠 stateSnapshot 回放而非回放窗口）
    expect(snapshot.snapshot.some((m) => m.type === 'session.delivery')).toBe(false)
  })

  it('session.subscribe reply 的 stateSnapshot 含 delivery 帧（切 session/重连队列区恢复装配侧，V5）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), WS)

    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frame = payload?.stateSnapshot.find((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'> | undefined
    expect(frame?.payload.entries.map((e) => e.messageId)).toEqual([idA])
  })
})

// ── delivery.cancel（V9/V10） ────────────────────────────────────

describe('delivery.cancel（V9/V10：queued 可撤 / 不可撤不谎报）', () => {
  it('queued 撤销成功：cancelled:true + 全文回草稿（剥标记）+ 帧移除该条目', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    expect(frameUuidsOf(h)).toEqual([idA])
    h.piClient.clearQueue.mockResolvedValue({ steering: [h.promptFn.mock.calls[0]![0] as string], followUp: [] })

    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: idA }), WS)

    const reply = replyOf(h, 'delivery.cancel')
    expect(reply?.cancelled).toBe(true)
    expect(reply?.content).toContain('PLEASE_DELIVER_')
    expect(reply?.content).not.toContain('taiji:msg')
    expect(frameEntries(h)).toEqual([]) // 撤销后帧同步移除（队列区隐去）
  })

  it('[S5] 带尾换行的排队消息 cancel 回草稿：尾换行保留（D5-3/P5 剥除不动其他字符）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    // 用户原文以换行结尾（多行输入末尾空行）：内核尾附标记后 cancel → 草稿须保留该尾换行
    const rawContent = '第一段\n\n'
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: rawContent }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    h.piClient.clearQueue.mockResolvedValue({ steering: [h.promptFn.mock.calls[0]![0] as string], followUp: [] })
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: idA }), WS)

    const reply = replyOf(h, 'delivery.cancel')
    expect(reply?.cancelled).toBe(true)
    expect(reply?.content).toBe(rawContent) // 剥标记与连接换行后 = 原文逐字（含尾换行）
    expect(reply?.content).not.toContain('taiji:msg')
  })

  it('不可撤（未知 uuid）：cancelled:false + reason，条目不动（§3.4 反馈面，不谎报成功）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: UUID_UNKNOWN }), WS)

    const reply = replyOf(h, 'delivery.cancel')
    expect(reply?.cancelled).toBe(false)
    // reason 为非空人类可读原因（文案 SSOT 在 registry 侧，transport 只透传——不断言具体措辞）
    expect(typeof reply?.reason).toBe('string')
    expect((reply?.reason as string).length).toBeGreaterThan(0)
    expect(reply?.content).toBeUndefined()
    expect(frameUuidsOf(h)).toEqual([idA])
  })
})

// ── delivery.drain（V11 forceQuit） ──────────────────────────────

describe('delivery.drain（V11：全量回收回草稿 + 空条目集帧形态）', () => {
  it('返回全部条目全文（发送序，剥标记）+ 帧 entries: []', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'first' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'second' }), WS)
    const ids = h.registry.entries(SID)?.active.map((e) => e.id) ?? []

    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)

    const reply = replyOf(h, 'delivery.drain') as { sessionId: string; entries: { messageId: string; content: string }[] }
    expect(reply.sessionId).toBe(SID)
    expect(reply.entries.map((e) => [e.messageId, e.content])).toEqual([
      [ids[0], 'first'],
      [ids[1], 'second'],
    ])
    expect(reply.entries.every((e) => !e.content.includes('taiji:msg'))).toBe(true)
    // 空条目集形态（稳态帧：队列已清空，renderer 队列区整段隐去）
    expect(frameEntries(h)).toEqual([])
  })
})

// ── delivery.resync（D5：断连重报判重） ──────────────────────────

describe('delivery.resync（消息域收敛：返回当前 pending 投影）', () => {
  it('deduped = 当前仍 pending 的条目 id 投影（状态权威源 = session.delivery 全量快照帧）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    expect(h.handle.confirmDelivered(idA)).toBe(true) // 送达回执（条目离场入 delivered 窗口）
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, messageIds: [idA, UUID_UNKNOWN] }), WS)

    const reply = replyOf(h, 'delivery.resync') as { sessionId: string; deduped: string[] }
    expect(reply.sessionId).toBe(SID)
    expect(reply.deduped).toEqual([]) // 无仍 pending 条目（对账/判重语义退役，重连对账经帧）
    expect(Object.keys(reply)).toEqual(['sessionId', 'deduped']) // 条目权威在帧，reply 不复述
    // 存留条目（delivered 窗口内）经 onChange 帧可见（confirmDelivered 变更单发）
    expect(frameEntries(h).map((e) => [e.messageId, e.state])).toEqual([[idA, 'delivered']])
  })

  it('仍 pending 条目 → deduped 含其 id（held 场景无迁移噪声）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    h.promptFn.mockRejectedValueOnce(new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'))
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, messageIds: [] }), WS)

    expect(replyOf(h, 'delivery.resync')).toEqual({ sessionId: SID, deduped: [idA] })
  })
})

// ── delivery.peek / delivery.edit（chat-flow-consistency D6：✎ 编辑预填 + 原位替换）──
//
// handler 层只做「payload 校验 → 委托 registry → reply」（lane 判定 / 收回 / 判重全在
// registry，D1 单一判定源，分支语义归 session-delivery-registry 测试）：
// - peek：queued 条目全文取回（剥出站标记，用户侧文本）+ 未知条目 found:false + 字段校验
// - edit：queued 直接替换（edited:true）+ 空 content 拒绝 + registry 未注入防御

describe('delivery.peek / delivery.edit（D6：handler 委托接线）', () => {
  it('handles 认领 delivery.peek / delivery.edit（协议配对）', () => {
    const h = makeHarness()
    expect(h.handler.handles).toEqual(expect.arrayContaining(['delivery.peek', 'delivery.edit']))
  })

  it('peek 命中 queued 条目：全文剥标记返回（用户侧文本，cancel reply 同口径）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, messageId: idA }), WS)

    const reply = replyOf(h, 'delivery.peek') as { messageId: string; found: boolean; content?: string }
    expect(reply.messageId).toBe(idA)
    expect(reply.found).toBe(true)
    // content 剥出站裸标记（单点剥离 stripDeliveryMarkers），preview 截断不适用于全文通道
    expect(reply.content).toBe(stripDeliveryMarkers(MARKED_CONTENT))
  })

  it('peek 未知条目：found:false（条目不在内核活跃集，renderer 提示后放弃预填）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, messageId: UUID_UNKNOWN }), WS)

    const reply = replyOf(h, 'delivery.peek') as { messageId: string; found: boolean }
    expect(reply).toEqual({ messageId: UUID_UNKNOWN, found: false })
  })

  it('edit 未交通道条目（deferred 留守）：edited:true 透传（原位替换语义归 session-delivery-edit 测试）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    // 压缩拒绝 → deferred 留守（条目未交通道，attempted=false → 可原位替换）
    h.promptFn.mockRejectedValue(new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'))
    subscribeLive(h)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    await h.flush()
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, messageId: idA, content: 'after' }), WS)

    // handler 契约 = registry outcome 原样 reply（messageId + edited）；替换后的重投
    // 文本/时序是 registry 内核语义（session-delivery-edit.test.ts 已锁定），此处不重复断言
    const reply = replyOf(h, 'delivery.edit') as { messageId: string; edited: boolean }
    expect(reply).toEqual({ messageId: idA, edited: true })
  })

  it('字段校验：peek 缺 messageId / edit 空 content → invalid_payload（不静默吞）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID }), WS)
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, messageId: UUID_A, content: '  ' }), WS)

    expect(h.errors).toHaveLength(2)
    for (const e of h.errors) {
      expect(e.code).toBe('invalid_payload')
      expect(e.details).toMatchObject({ sessionId: SID })
    }
    expect(h.replies.filter((r) => r.type === 'delivery.peek' || r.type === 'delivery.edit')).toHaveLength(0)
  })

  it('registry 未注入：peek / edit 各报 delivery_unsupported（可选注册表防御分支）', async () => {
    const h = makeHarness({ withRegistry: false })
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, messageId: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, messageId: UUID_A, content: 'x' }), WS)

    expect(h.errors).toHaveLength(2)
    for (const e of h.errors) expect(e.code).toBe('delivery_unsupported')
  })
})

// ── 帧单发收敛（msg-pipeline-debloat D4-4） ──────────────────────
//
// S3 场景④「网络面板无常态重复 delivery 帧」的单测等价：帧序列断言——
// 同一状态变更恰好一帧（onChange 单发）、订阅首配快照恰好一帧（约束 7 主动拉取面，
// 保留半边）、无内核变更零帧。held 场景（compacting）不 pump，变更帧数确定无迁移噪声。

describe('帧单发收敛（D4-4：首配快照一次 + 同一变更恰好一帧 + 无变更零帧）', () => {
  // held 场景（compacting）不 pump，变更帧数确定无迁移噪声；类型标注保留字面量推断
  const held: Parameters<typeof makeHarness>[0] = {
    session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } },
  }

  it('订阅首配快照恰好一帧：订阅前的内核变更不丢（全量派生视图补齐），且订阅前零帧白发', async () => {
    const h = makeHarness(held)
    // 订阅前提交：onChange 未装配、bus 无订阅者 → 零帧（不白发），事实由首配快照覆盖
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    expect(h.frames()).toHaveLength(0)

    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), h.attachSubscriber() as never)
    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frames = payload?.stateSnapshot.filter((m) => m.type === 'session.delivery') ?? []
    expect(frames).toHaveLength(1)
    expect((frames[0] as ServerMessage<'session.delivery'>).payload.entries.map((e) => e.messageId)).toEqual([idA])
  })

  it('同一状态变更恰好一帧：submit 受理只产一帧（RPC 入口 sync 幂等重发半边已删）', async () => {
    const h = makeHarness(held)
    subscribeLive(h)
    // 首配空帧走 reply 的 stateSnapshot（bus.subscribe 注册在 sync 发布之后），广播从零起算
    expect(h.frames()).toHaveLength(0)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)

    // 条目创建（内核变更 1 次）→ onChange 恰好 1 帧；旧实现此处 sync 再发一帧 = 双发
    expect(h.frames()).toHaveLength(1)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    expect(frameEntries(h).map((e) => [e.messageId, e.state])).toEqual([[idA, 'queued']])
  })

  it('cancel / drain 经 onChange 单发：每次真实内核变更恰好一帧 + RPC 应答零额外帧', async () => {
    const h = makeHarness(held)
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    const afterSubmit = h.frames().length
    expect(afterSubmit).toBeGreaterThanOrEqual(1)

    h.piClient.clearQueue.mockResolvedValue({ steering: [h.promptFn.mock.calls[0]![0] as string], followUp: [] })
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: idA }), WS)
    // 条目离场（1 次内核变更）→ 恰好多 1 帧且条目消失
    expect(h.frames().length).toBe(afterSubmit + 1)
    expect(frameEntries(h)).toEqual([])
    const afterCancel = h.frames().length

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'C' }), WS)
    expect(h.frames().length).toBeGreaterThan(afterCancel)
    expect(frameEntries(h).length).toBe(2)

    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)
    // 全量回收：两条目各一帧离场变更；drain reply 本身不产帧
    expect(frameEntries(h)).toEqual([])
    expect(h.registry.entries(SID)?.active ?? []).toHaveLength(0)
  })

  it('无变更零帧：resync 无内核变更 → 零新帧', async () => {
    const h = makeHarness(held)
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    expect(h.handle.confirmDelivered(idA)).toBe(true)
    const beforeResync = h.frames().length
    expect(beforeResync).toBeGreaterThanOrEqual(2) // 创建 + delivered 回执，各自一帧

    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, messageIds: [idA] }), WS)
    expect(h.frames().length).toBe(beforeResync)
    // reply 照常（投影直达），帧面零扰动——「无变更不重发」锁死
    expect(replyOf(h, 'delivery.resync')).toEqual({ sessionId: SID, deduped: [] })
  })
})

// ── 防御路径（错误规格 §3.4 / 组合根缺省装配） ────────────────────

describe('delivery 域防御路径', () => {
  it('注册表未注入（测试最小 mock 形态）→ 四 RPC 各报 delivery_unsupported + sessionId', async () => {
    const h = makeHarness({ withRegistry: false })

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'x' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, messageId: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, messageIds: [] }), WS)

    expect(h.errors.map((e) => e.code)).toEqual([
      'delivery_unsupported',
      'delivery_unsupported',
      'delivery_unsupported',
      'delivery_unsupported',
    ])
    expect(h.errors[0]?.details?.sessionId).toBe(SID)
    expect(h.replies).toHaveLength(0)
  })

  it('字段校验：resync 缺 sessionId → invalid_payload（不静默吞）；submit 载荷无 id 字段合法受理（[消息域重构] 身份由 registry 签发）', async () => {
    const h = makeHarness()

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'x' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: '' }), WS)

    // submit 合法受理（reply 到达）；resync 非法 → invalid_payload
    expect(h.errors.map((e) => e.code)).toEqual(['invalid_payload'])
    expect(h.replies.some((r) => r.type === 'delivery.submit')).toBe(true)
  })

  it('releaseDeliveryTopic（session 销毁清理）：解绑后不再发帧；重装收敛到 session.subscribe 唯一入口（D4-4）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A' }), WS)
    const idA = (replyOf(h, 'delivery.submit') as { messageId: string }).messageId
    const afterSubmit = h.frames().length
    h.handler.releaseDeliveryTopic(SID)

    // 解绑后内核变更（不经 RPC）：不再发帧（订阅已释放）。确认走 message_end 事件
    // （outbox 单槽同步写入，flushOutbox 不再重投该记录）
    h.emitPiEvent({
      type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: `A <!--taiji:msg:${idA}-->` }] },
    })
    expect(h.frames().length).toBe(afterSubmit)

    // delivery.* RPC 不再是装配入口（D4-4）：submit 照常受理、但零帧（无 onChange 订阅）
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B' }), WS)
    expect(h.errors).toHaveLength(0)
    expect(h.frames().length).toBe(afterSubmit)

    // session.subscribe 重装 + 首配快照发布最新派生视图（自愈，无需外部重新接线）；
    // 确认过的 A 已离场（outbox 单槽不在 flushOutbox 重投面），快照 = B + A(delivered 窗口)
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), h.attachSubscriber() as never)
    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frames = payload?.stateSnapshot.filter((m) => m.type === 'session.delivery') ?? []
    expect(frames).toHaveLength(1)
    const activeIds = h.registry.entries(SID)?.active.map((e) => e.id) ?? []
    expect(
      (frames[0] as ServerMessage<'session.delivery'>).payload.entries.map((e) => [e.messageId, e.state]),
    ).toEqual([
      ...activeIds.map((id) => [id, 'queued'] as [string, string]),
      [idA, 'delivered'],
    ])
  })
})

// ── 纯函数部分（帧 DTO 装配） ───────────────────────────────────────

describe('帧 DTO 装配纯函数', () => {
  it('stripDeliveryMarkers 剥标记 + 紧邻连接符（shared 唯一实现再导出，草稿恢复/预览共用）', () => {
    expect(stripDeliveryMarkers(`你好\n<!--taiji:msg:11111111-1111-4111-8111-111111111111-->`)).toBe('你好')
    expect(stripDeliveryMarkers(`你好 <!--taiji:msg:${UUID_A}-->`)).toBe('你好')
    expect(stripDeliveryMarkers('无标记')).toBe('无标记')
  })

  it('[S5/P5] 剥除不动其他字符：用户原文尾换行保留（不 trimEnd）；宽松形态剥 m- 收养标记', () => {
    // cancel/drain 回草稿口径（msg-pipeline-debloat D5-3/P5）：原文自身的尾随换行不丢
    expect(stripDeliveryMarkers(`首行\n尾行\n\n<!--taiji:msg:${UUID_A}-->`)).toBe('首行\n尾行\n')
    // 宽松剥除面（ADR-0077）：m- 收养条目标记 / 残缺形态同样剥净（统一实现不收严）
    expect(stripDeliveryMarkers(`agent 回流\n<!--taiji:msg:m-lz3k00-7-->`)).toBe('agent 回流')
    expect(stripDeliveryMarkers(`残缺\n<!--taiji:msg:whatever-->`)).toBe('残缺')
  })

  it('deliveryPreview 截断 + 剥标记（值 SSOT = @taiji/shared DELIVERY_PREVIEW_MAX_CHARS）', () => {
    expect(DELIVERY_PREVIEW_MAX_CHARS).toBe(80)
    expect(deliveryPreview(`  ${'y'.repeat(200)}  `)).toBe('y'.repeat(80))
    expect(deliveryPreview(`hi\n<!--taiji:msg:whatever-->`)).toBe('hi')
  })
})

// ── 局部辅助（依赖 Harness 的方法封装，保持用例体短） ──────────────

function frameUuidsOf(h: Harness): string[] {
  return frameEntries(h).map((e) => e.messageId)
}
})

// ======================================================================
// ← src/transport/__tests__/session-message-handler-edit-resend.test.ts
// ======================================================================

describe('session-message-handler-edit-resend', () => {
/**
 * session.editAndResend handler 的 outcome→reply/envelope 映射单测（P-07-7 wave-1 部分修复：
 * handler 层映射面补 case——原覆盖缺口由 seam 探针 c07-handler-seam 实证形态，本套件把该
 * 形态落成 vitest 单测进回归线；不进 acceptance 表）。
 *
 * 覆盖：
 * - invalid_payload（四必填字段校验）
 * - edit_resend_unsupported（sessionService 转发缺席防御分支）
 * - 成功臂：reply submit 映射（frameStateOf/frameLaneOf、isCommand 透传）+ segments 快照登记
 * - 领域失败臂七码（busy / no-mapping / extension-missing / nav-failed / pi-reclaimed /
 *   workflow-running / content-blocked）reply 透传 + reason 短句（P-05-04）
 * - envelope 三码：message_blocked（hook 否决）/ delivery_unsupported（内核未接线）/
 *   edit_resend_failed（编排抛错兜底）
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + sessionService.editAndResend
 * 可控桩）；不触真实注册表与 pi（segments 登记用 attachSegments spy）。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-edit-resend.test.ts
 */





const SID = 'sess-edit-resend-handler'
const TARGET = 'u-44444444-4444-4444-8444-444444444444'
const DRAFT_UUID = '55555555-5555-4555-8555-555555555555'

interface Harness { // oe-exempt:20261201:test:测试 harness 参数包（单文件局部，非架构契约）
  handler: SessionMessageHandler
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { code: string; message: string; id?: string; details?: Record<string, unknown> }[]
  editAndResend: ReturnType<typeof vi.fn>
  attachSegments: ReturnType<typeof vi.fn>
}

function makeHarness(outcome?: EditResendOutcome | Error): Harness {
  const replies: Harness['replies'] = []
  const errors: Harness['errors'] = []
  const editAndResend = vi.fn(async (): Promise<EditResendOutcome> => {
    if (outcome instanceof Error) throw outcome
    return outcome ?? { ok: true, receipt: { messageId: DRAFT_UUID, clientUuid: DRAFT_UUID, state: 'pending', lane: 'direct' } }
  })
  const attachSegments = vi.fn()
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    sessionService: { editAndResend } as unknown as SessionHandlerContext['sessionService'],
    deliveryRegistry: { attachSegments },
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return { handler, replies, errors, editAndResend, attachSegments }
}

function msg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type: 'session.editAndResend', payload, id } as unknown as ClientMessage
}

const WS = {} as never
const BASE_PAYLOAD = { sessionId: SID, targetId: TARGET, content: '编辑后的文本', messageId: DRAFT_UUID }

async function runEdit(h: Harness, payload: Record<string, unknown> = BASE_PAYLOAD): Promise<void> {
  await h.handler.handleSessionMessage(msg(payload), WS)
}

describe('session.editAndResend handler：payload 校验与装配防御', () => {
  it('缺必填字段（content 空）→ invalid_payload envelope，编排零调用', async () => {
    const h = makeHarness()
    await runEdit(h, { ...BASE_PAYLOAD, content: '' })
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('invalid_payload')
    expect(h.editAndResend).not.toHaveBeenCalled()
  })

  it('sessionService.editAndResend 缺席（最小 mock 装配）→ edit_resend_unsupported envelope', async () => {
    const h = makeHarness()
    ;(h.handler as unknown as { ctx: SessionHandlerContext }).ctx.sessionService.editAndResend = undefined
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('edit_resend_unsupported')
  })
})

describe('成功臂映射', () => {
  it('ok:true → reply edited:true + submit（签发 id 映射）+ segments 快照登记', async () => {
    const h = makeHarness({ ok: true, receipt: { messageId: DRAFT_UUID, clientUuid: DRAFT_UUID, state: 'pending', lane: 'direct' } })
    const segments = [{ type: 'text', text: '编辑后的文本' }]
    await runEdit(h, { ...BASE_PAYLOAD, segments })
    expect(h.errors).toHaveLength(0)
    expect(h.replies).toHaveLength(1)
    expect(h.replies[0]?.type).toBe('session.editAndResend')
    expect(h.replies[0]?.payload).toEqual({
      sessionId: SID,
      edited: true,
      submit: { messageId: DRAFT_UUID, state: 'queued', lane: 'direct' },
    })
    expect(h.attachSegments).toHaveBeenCalledWith(SID, DRAFT_UUID, segments)
  })

  it('isCommand 回执透传；segments 缺省零登记', async () => {
    const h = makeHarness({ ok: true, receipt: { messageId: DRAFT_UUID, clientUuid: DRAFT_UUID, state: 'delivered', lane: 'steer', isCommand: true } })
    await runEdit(h)
    expect(h.replies[0]?.payload).toEqual({
      sessionId: SID,
      edited: true,
      submit: { messageId: DRAFT_UUID, state: 'delivered', lane: 'steer', isCommand: true },
    })
    expect(h.attachSegments).not.toHaveBeenCalled()
  })
})

describe('领域失败臂（七码 reply + reason 透传）', () => {
  const cases: Array<{ error: string; reason: string }> = [
    { error: 'busy', reason: 'session busy (occupancy)' },
    { error: 'no-mapping', reason: 'target not on active chain' },
    { error: 'extension-missing', reason: 'nav command outcome: extension-missing' },
    { error: 'nav-failed', reason: 'verify: target still on active chain' },
    { error: 'pi-reclaimed', reason: 'ensureActive failed' },
    { error: 'workflow-running', reason: 'session has a running workflow' },
    { error: 'content-blocked', reason: 'edited text starts with "/" (command form rejected)' },
  ]
  for (const { error, reason } of cases) {
    it(`${error} → reply edited:false（领域回执不走 envelope），reason 透传`, async () => {
      const h = makeHarness({ ok: false, error: error as never, reason })
      await runEdit(h)
      expect(h.errors).toHaveLength(0)
      expect(h.replies).toHaveLength(1)
      expect(h.replies[0]?.type).toBe('session.editAndResend')
      expect(h.replies[0]?.payload).toEqual({ sessionId: SID, edited: false, error, reason })
    })
  }
})

describe('envelope 三码（runtime 内部标记码翻译）', () => {
  it("blocked → message_blocked envelope（hook 否决，dispatcher 已广播错误气泡）", async () => {
    const h = makeHarness({ ok: false, error: 'blocked', reason: 'blocked by plugin hook' })
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('message_blocked')
  })

  it('kernel-unwired → delivery_unsupported envelope（组合根异常形态）', async () => {
    const h = makeHarness({ ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' })
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('delivery_unsupported')
  })

  it('编排 throw → edit_resend_failed envelope（reportFailure 兜底）', async () => {
    const h = makeHarness(new Error('probe: orchestrator threw'))
    await runEdit(h)
    expect(h.replies).toHaveLength(0)
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]?.code).toBe('edit_resend_failed')
  })
})
})

// ======================================================================
// ← E 程序触发点 #1/#4/#7：create/delete/setProject 后摘要增量通知接线
// ======================================================================

describe('session-message-handler E 程序触发点（create/delete/setProject）', () => {
/**
 * 触发点接线单测：三个 handler 流程的 reply 成功臂后必须发出对应摘要通知
 * （#1 create → notifySessionChanged / #4 delete → notifySessionRemoved('deleted') /
 * #7 setProject → notifySessionChanged）。Mock 边界：SessionHandlerContext 窄替身
 * （reply/sendError 捕获 + sessionService 三方法桩 + 通知 spy）；不触真实注册表与 pi。
 */
const SID_TP = 'sess-trigger-points'

function makeTpHarness(service: Record<string, unknown>) {
  const replies: { type: string; payload: Record<string, unknown> }[] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ type, payload })
    }),
    sendError: vi.fn(),
    sessionService: service as unknown as SessionHandlerContext['sessionService'],
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return { handler, replies, ctx }
}

const WS_TP = {} as never

async function callTp(handler: SessionMessageHandler, m: ClientMessage): Promise<void> {
  await handler.handleSessionMessage(m, WS_TP)
}

it('#1 create 成功臂 → reply session.created 后 notifySessionChanged(新会话 id)', async () => {
  // handler 只读 session.id（摘要通知入参）；最小形态即可
  const created = { id: 'sess-new-1' }
  const create = vi.fn(async () => created)
  const { handler, replies, ctx } = makeTpHarness({ create })
  await callTp(handler, { type: 'session.create', id: 'm1', payload: { cwd: '/proj', label: 'n1' } } as unknown as ClientMessage)
  expect(create).toHaveBeenCalledWith('/proj', 'n1', expect.objectContaining({ clientUuid: undefined }))
  expect(replies).toHaveLength(1)
  expect(replies[0]?.type).toBe('session.created')
  expect(ctx.notifySessionChanged).toHaveBeenCalledTimes(1)
  expect(ctx.notifySessionChanged).toHaveBeenCalledWith('sess-new-1')
})

it('#4 delete 成功臂 → reply session.deleted 后 notifySessionRemoved(sid, deleted)', async () => {
  const del = vi.fn(async () => undefined)
  const { handler, replies, ctx } = makeTpHarness({ delete: del })
  await callTp(handler, { type: 'session.delete', id: 'm2', payload: { sessionId: SID_TP } } as unknown as ClientMessage)
  expect(del).toHaveBeenCalledWith(SID_TP)
  expect(replies).toHaveLength(1)
  expect(replies[0]?.type).toBe('session.deleted')
  expect(replies[0]?.payload).toEqual({ sessionId: SID_TP })
  expect(ctx.notifySessionRemoved).toHaveBeenCalledTimes(1)
  expect(ctx.notifySessionRemoved).toHaveBeenCalledWith(SID_TP, 'deleted')
})

it('#7 setProject 成功臂 → reply session.setProject 后 notifySessionChanged(sid)', async () => {
  const setProject = vi.fn(async () => undefined)
  const { handler, replies, ctx } = makeTpHarness({ setProject })
  await callTp(handler, { type: 'session.setProject', id: 'm3', payload: { sessionId: SID_TP, projectId: 'proj-x' } } as unknown as ClientMessage)
  expect(setProject).toHaveBeenCalledWith(SID_TP, 'proj-x')
  expect(replies).toHaveLength(1)
  expect(replies[0]?.type).toBe('session.setProject')
  expect(replies[0]?.payload).toEqual({ sessionId: SID_TP, projectId: 'proj-x' })
  expect(ctx.notifySessionChanged).toHaveBeenCalledTimes(1)
  expect(ctx.notifySessionChanged).toHaveBeenCalledWith(SID_TP)
})

it('通知在 reply 之后（P-notify 时序：前端 pending 先 resolve，随后摘要增量到达）', async () => {
  const created = { id: 'sess-order-1' }
  const create = vi.fn(async () => created)
  const { handler, ctx } = makeTpHarness({ create })
  await callTp(handler, { type: 'session.create', id: 'm4', payload: { cwd: '/proj' } } as unknown as ClientMessage)
  const replyOrder = (ctx.reply as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
  const notifyOrder = (ctx.notifySessionChanged as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
  expect(replyOrder).toBeDefined()
  expect(notifyOrder).toBeDefined()
  expect(replyOrder).toBeLessThan(notifyOrder)
})
})


// ======================================================================
// ← src/transport/__tests__/session-message-handler-subscribe.test.ts
// ======================================================================
/**
 * session.subscribe 装配行为单测（E7 轻量订阅 + 完整订阅零回归，frontend-incremental-impl 20261213 挂点 5）。
 *
 * 覆盖：
 * - includeSnapshot:false：reply 只带空 snapshot + stateSnapshot/lastSeq/gap:false，
 *   不携带 messages/entries/inflight/watermark/pathVersion 等消息体字段；
 *   chatLog.snapshot（文件读装配）与 verifyLeafAfterReply 均跳过；bus.subscribe +
 *   registerSubscriber 照常登记（后续 live publish 直达订阅 ws）；会话存在性门保留。
 * - 缺省 / 显式 includeSnapshot:true：行为与现状完全一致（快照装配查询、entries 装配、
 *   文件即日志头字段、reply 后 leaf 核对、订阅登记）。
 *
 * Mock 边界：SessionHandlerContext 窄替身（reply/sendError 捕获 + chatLog 桩 + 真实
 * MessageBus）；不触真实 sessionService 门面与 pi。运行：
 * cd packages/runtime && npx vitest run src/transport/__tests__/session-message-handler-subscribe.test.ts
 */

const SUB_SID = 'sess-subscribe-light'

function makeUserMessage(id: string): Message {
  return { id, role: 'user', content: 'hi', status: 'complete', timestamp: 1 }
}

function makeCut(): ChatLogSnapshotView {
  return {
    watermark: 7,
    pathVersion: { instance: 'inst-1', n: 2 },
    leafEntryId: 'leaf-7',
    windowStartOrdinal: 0,
    truncated: false,
    loadedTurns: 3,
    totalTurnsEstimate: 5,
    messages: [makeUserMessage('m-1')],
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    noticeDiagnostics: { droppedCount: 0, droppedBytes: 0, budgetBytes: 0 },
    fileChanges: [],
  }
}

type ReplyFrame = {
  type: string
  payload: Record<string, unknown>
}

function makeCtx(opts: { chatLog?: SessionChatLogPort; exists?: boolean; pendingIds?: ReadonlySet<string> } = {}): {
  handler: SessionMessageHandler
  bus: MessageBus
  replies: ReplyFrame[]
  errors: Array<{ code: string; message: string }>
  sent: ServerMessage[]
  ws: BusClient
  registerSubscriberSpy: ReturnType<typeof vi.fn>
} {
  const bus = new MessageBus()
  const replies: ReplyFrame[] = []
  const errors: Array<{ code: string; message: string }> = []
  const sent: ServerMessage[] = []
  const ws: BusClient = {
    readyState: 1,
    send: (raw: string) => {
      sent.push(JSON.parse(raw) as ServerMessage)
    },
  }
  const registerSubscriberSpy = vi.fn()
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    }),
    sessionService: {
      sessionExists: () => opts.exists ?? true,
      ...(opts.chatLog !== undefined ? { chatLog: opts.chatLog } : {}),
    } as unknown as SessionHandlerContext['sessionService'],
    nextPushId: () => 'push-1',
    messageBus: bus,
    // 挂起 UI 请求 id 集（fix-mobile-ask-user）：extension.dialog 回放过滤数据源；未传 = ctx
    // 未注入（最小 mock 形态），此时回放视挂起集为空（无登记即无证据挂起，dialog 帧不回放）
    ...(opts.pendingIds !== undefined ? { extensionPendingRequestIds: () => opts.pendingIds } : {}),
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  bus.registerSubscriber = registerSubscriberSpy as unknown as MessageBus['registerSubscriber']
  return { handler, bus, replies, errors, sent, ws, registerSubscriberSpy }
}

function msgSub(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

function lastReplyOf(replies: ReplyFrame[], type: string): Record<string, unknown> | undefined {
  const hits = replies.filter((r) => r.type === type)
  return hits[hits.length - 1]?.payload
}

describe('session.subscribe 轻量订阅（E7 includeSnapshot）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('includeSnapshot:false：reply 只带空 snapshot + stateSnapshot/lastSeq，不携带消息体字段，跳过文件读装配', async () => {
    const snapshotSpy = vi.fn(() => makeCut())
    const verifySpy = vi.fn()
    const chatLog = { snapshot: snapshotSpy, verifyLeafAfterReply: verifySpy } as unknown as SessionChatLogPort
    const { handler, bus, replies, sent, ws, registerSubscriberSpy } = makeCtx({ chatLog })
    // 预置一条 state 帧（last-value 入 bus 快照）：轻量 reply 的 stateSnapshot 应携带
    bus.publish(SUB_SID, { type: 'session.commands', payload: { sessionId: SUB_SID, commands: [] }, id: 'push-0' } as ServerMessage)

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID, includeSnapshot: false }), ws as never)

    const reply = lastReplyOf(replies, 'session.subscribe')
    expect(reply).toBeDefined()
    expect(reply?.snapshot).toEqual([])
    expect(reply?.gap).toBe(false)
    expect(typeof reply?.lastSeq).toBe('number')
    expect((reply?.lastSeq as number)).toBeGreaterThan(0)
    const stateSnapshot = (reply?.stateSnapshot ?? []) as ServerMessage[]
    expect(stateSnapshot.some((m) => m.type === 'session.commands')).toBe(true)
    // 消息体与文件日志头字段一律不携带（E7 契约：只订状态/生命周期帧）
    expect(reply).not.toHaveProperty('messages')
    expect(reply).not.toHaveProperty('entries')
    expect(reply).not.toHaveProperty('inflight')
    expect(reply).not.toHaveProperty('watermark')
    expect(reply).not.toHaveProperty('pathVersion')
    expect(reply).not.toHaveProperty('leafEntryId')
    expect(reply).not.toHaveProperty('windowStartOrdinal')
    expect(reply).not.toHaveProperty('pending')
    expect(reply).not.toHaveProperty('notices')
    expect(reply).not.toHaveProperty('fileChanges')
    // 快照装配（文件读）与 reply 后 leaf 核对均跳过
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(verifySpy).not.toHaveBeenCalled()
    // 订阅登记照常：bus.subscribe + registerSubscriber(lastSeq)
    expect(registerSubscriberSpy).toHaveBeenCalledWith(SUB_SID, ws, expect.any(Number))
    // 实时订阅仍生效：后续 publish（state 类帧照常广播 live 订阅者）直达订阅 ws
    sent.length = 0
    bus.publish(SUB_SID, { type: 'session.occupancy', payload: { sessionId: SUB_SID, turn: 'idle', compacting: false, bash: false, handingOff: false }, id: 'push-live' } as ServerMessage)
    expect(sent.some((m) => m.type === 'session.occupancy')).toBe(true)
  })

  it('includeSnapshot:false 仍走会话存在性门（未知 id → session_not_found，不订阅）', async () => {
    const snapshotSpy = vi.fn(() => makeCut())
    const chatLog = { snapshot: snapshotSpy } as unknown as SessionChatLogPort
    const { handler, replies, errors } = makeCtx({ chatLog, exists: false })

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID, includeSnapshot: false }), 'ws' as never)

    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('session_not_found')
    expect(lastReplyOf(replies, 'session.subscribe')).toBeUndefined()
    expect(snapshotSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['缺省（不带 includeSnapshot）', {}],
    ['显式 includeSnapshot:true', { includeSnapshot: true }],
  ])('%s：行为与现状一致（快照装配 + entries + 文件日志头字段 + leaf 核对）', async (_name, extra) => {
    const entries: ConfirmedEntry[] = [{ ordinal: 5, entryId: 'e-5' }]
    const snapshotSpy = vi.fn(() => makeCut())
    const entriesSinceSpy = vi.fn(() => entries)
    const verifySpy = vi.fn()
    const chatLog = { snapshot: snapshotSpy, entriesSince: entriesSinceSpy, verifyLeafAfterReply: verifySpy } as unknown as SessionChatLogPort
    const { handler, replies, ws, registerSubscriberSpy } = makeCtx({ chatLog })

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID, ...extra }), ws as never)

    expect(snapshotSpy).toHaveBeenCalledWith(SUB_SID, { includeOversizeBodies: false, checkIdentity: true })
    const reply = lastReplyOf(replies, 'session.subscribe')
    expect(reply).toBeDefined()
    // 文件即日志头字段（cut 装配）与 entries 段照常下发
    expect(reply?.watermark).toBe(7)
    expect(reply?.pathVersion).toEqual({ instance: 'inst-1', n: 2 })
    expect(reply?.leafEntryId).toBe('leaf-7')
    expect(reply?.messages).toEqual([makeUserMessage('m-1')])
    expect(reply?.entries).toEqual(entries)
    expect(reply?.inflight).toEqual({ state: 'known-empty', openMessages: [], blocks: [], tools: [] })
    expect(verifySpy).toHaveBeenCalledWith(SUB_SID, expect.objectContaining({ watermark: 7 }), undefined)
    expect(registerSubscriberSpy).toHaveBeenCalledWith(SUB_SID, ws, expect.any(Number))
  })
})

/**
 * extension.dialog 回放过滤（fix-mobile-ask-user）：单一事实源 = 挂起单表。
 *
 * 根因链：作答只摘挂起表（handleExtensionUiResponse → removeRequest）、不发「已作答」帧，
 * ring 中的历史请求帧永不清除；mobile 重载首次订阅不带 fromSeq → 全量回放原样重发已作答帧，
 * 经 core 回放管线（route-inbound crossSession + companion-bridge 无条件 ingest）→ 已作答
 * 卡片复弹。修复 = subscribedWindow 回放窗口按当前挂起表判定 dialog 帧去留（与 seq 无关，
 * 增量/全量两模式同样适用）。Mock 边界：真实 MessageBus（内存 ring）+ chatLog 桩，同步逻辑
 * 断言，无真进程 / 真 IO / timer。
 */
describe('session.subscribe 回放过滤（extension.dialog 按挂起表判定，fix-mobile-ask-user）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  function publishDialog(bus: MessageBus, requestId: string): void {
    bus.publish(SUB_SID, {
      type: 'extension.dialog',
      payload: { sessionId: SUB_SID, requestId, dialogKind: 'select', title: `dialog-${requestId}` },
      id: `push-${requestId}`,
    } as ServerMessage)
  }

  function publishStatus(bus: MessageBus, text: string): void {
    bus.publish(SUB_SID, { type: 'message.status', payload: { sessionId: SUB_SID, status: text }, id: `push-${text}` } as ServerMessage)
  }

  function snapshotOf(reply: Record<string, unknown> | undefined): ServerMessage[] {
    return (reply?.snapshot ?? []) as ServerMessage[]
  }

  it('无 fromSeq 全量回放：ring 含已作答+挂起两条 dialog 帧，只回放挂起那条', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-pending']) })
    publishDialog(bus, 'r-answered')
    publishDialog(bus, 'r-pending')
    publishStatus(bus, 'streaming')

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    const dialogRequestIds = snapshot
      .filter((m) => m.type === 'extension.dialog')
      .map((m) => (m.payload as { requestId: string }).requestId)
    // 已作答帧剔除、挂起帧保留
    expect(dialogRequestIds).toEqual(['r-pending'])
    expect(snapshot.map((m) => m.type)).toEqual(['extension.dialog', 'message.status'])
  })

  it('fromSeq 增量模式同样按挂起表过滤（seq > fromSeq 的已作答 dialog 帧被剔除）', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-pending']) })
    publishDialog(bus, 'r-answered-1') // seq 1（fromSeq 基准）
    publishDialog(bus, 'r-answered-2') // seq 2：seq 过滤后仍在候选集，靠挂起表过滤剔除
    publishDialog(bus, 'r-pending') // seq 3
    publishStatus(bus, 'streaming') // seq 4

    // fromSeq = 1：seq 过滤只剔除 seq 1，已作答 seq 2 帧必须由挂起表过滤剔除
    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID, fromSeq: 1 }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    const dialogRequestIds = snapshot
      .filter((m) => m.type === 'extension.dialog')
      .map((m) => (m.payload as { requestId: string }).requestId)
    expect(dialogRequestIds).toEqual(['r-pending'])
    expect(snapshot.map((m) => m.type)).toEqual(['extension.dialog', 'message.status'])
  })

  it('非 dialog 帧不受挂起集影响（挂起集为空时非 dialog 帧仍全量回放）', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set<string>() })
    publishDialog(bus, 'r-stale')
    publishStatus(bus, 'streaming')
    bus.publish(SUB_SID, { type: 'session.restored', payload: { sessionId: SUB_SID }, id: 'push-restored' } as ServerMessage)

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    // dialog 帧无登记不回放；非 dialog stream 帧全部保留
    expect(snapshot.map((m) => m.type)).toEqual(['message.status', 'session.restored'])
  })

  it('挂起集含该 requestId 时 dialog 帧保留', async () => {
    const chatLog = { snapshot: vi.fn(() => makeCut()), entriesSince: vi.fn(() => []), verifyLeafAfterReply: vi.fn() } as unknown as SessionChatLogPort
    const { handler, bus, replies, ws } = makeCtx({ chatLog, pendingIds: new Set(['r-kept']) })
    publishDialog(bus, 'r-kept')

    await handler.handleSessionMessage(msgSub('session.subscribe', { sessionId: SUB_SID }), ws as never)

    const snapshot = snapshotOf(lastReplyOf(replies, 'session.subscribe'))
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]?.type).toBe('extension.dialog')
    expect((snapshot[0]?.payload as { requestId: string }).requestId).toBe('r-kept')
  })
})


// ======================================================================
// ← test/session-message-handler.test.ts
// ======================================================================
/**
 * SessionMessageHandler 合并测试（cluster runtime-C04：8 文件折叠）。
 *
 * 来源（分节注释见内）：
 * - session-message-handler（原主文件：error envelope 回归）
 * - session-message-handler-bash / -handoff / -image-routes / -switch-reply
 * - fetch-current-prompt（fetchCurrentSystemPrompt 链路；顶层 beforeEach/afterEach
 *   为该节引入的通用 mock 清理，保留在顶层无语义冲突）
 * - session-message-handler-dispatch（W1 表驱动路由）/ -error-code
 *
 * 运行：cd packages/runtime && npx vitest run test/session-message-handler.test.ts
 */
// ════════════════ 来源: session-message-handler.test.ts（原主文件）════════════════
function makeHandler(sessionOverrides: Record<string, ReturnType<typeof vi.fn>> = {}, ctxOverrides: Record<string, unknown> = {}) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    sendMessage: vi.fn().mockResolvedValue({ blocked: false }),
    ensureActive: vi.fn().mockResolvedValue(undefined),
    compactBackground: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue([]),
    getSummary: vi.fn().mockReturnValue(undefined),
    restoreSession: vi.fn().mockResolvedValue({ id: 's1' }),
    deleteByCwd: vi.fn().mockResolvedValue({ cwd: '', deleted: [], failed: [] }),
    ...sessionOverrides,
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService,
    nextPushId: vi.fn().mockReturnValue('p1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    ...ctxOverrides,
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}

function msg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never
const enoent = Object.assign(new Error('no such file'), { code: 'ENOENT' })

describe('SessionMessageHandler — error envelope 回归', () => {
  describe('message.send', () => {
    it('blocked (hook拦截/prompt失败) → sendError(message_blocked) + 不 reply success', async () => {
      const { cap, handler } = makeHandler({ sendMessage: vi.fn().mockResolvedValue({ blocked: true }) })
      await handler.handleSessionMessage(msg('message.send', { sessionId: 's1', content: 'hi' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: 'message_blocked', details: { sessionId: 's1' } })
      expect(cap.replies).toHaveLength(0) // 关键：不得 reply success，否则 pending.resolve 误判成功
    })

    it('未 blocked → reply message.status sent', async () => {
      const { cap, handler } = makeHandler()
      await handler.handleSessionMessage(msg('message.send', { sessionId: 's1', content: 'hi' }), WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'message.status', payload: { status: 'sent' } })
      expect(cap.errors).toHaveLength(0)
    })
  })

  // [MF-1-8 退役] message.steer / message.follow_up 路由已删除（u5a 退役条件兑现）：
  // 发送统一收敛 delivery.submit，error envelope 用例随路由一并退役。

  describe('session.compactBackground', () => {
    it('ensureActive 失败 → sendError(compact_start_failed)', async () => {
      const { cap, handler } = makeHandler({ ensureActive: vi.fn().mockRejectedValue(new Error('restore fail')) })
      await handler.handleSessionCompactBackground(msg('session.compactBackground', { sessionId: 's1' }) as never, WS)
      expect(cap.errors[0]).toMatchObject({ code: 'compact_start_failed', id: 'm1' })
      expect(cap.replies).toHaveLength(0)
    })
    it('compactBackground 失败（session 无活跃进程）→ sendError(compact_start_failed)', async () => {
      const { cap, handler } = makeHandler({ compactBackground: vi.fn().mockRejectedValue(new Error('Session s1 not found')) })
      await handler.handleSessionCompactBackground(msg('session.compactBackground', { sessionId: 's1' }) as never, WS)
      expect(cap.errors[0]).toMatchObject({ code: 'compact_start_failed' })
    })
    it('成功 → reply session.compactBackground 受理 ack（触发即回执，不等压缩全程）', async () => {
      const { cap, handler } = makeHandler()
      await handler.handleSessionCompactBackground(
        msg('session.compactBackground', { sessionId: 's1', customInstructions: '保留关键决策' }) as never,
        WS,
      )
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.compactBackground', payload: { sessionId: 's1' } })
      expect(cap.errors).toHaveLength(0)
    })
  })

  describe('session.getSubagents — batchInProgress 透传（U1-lite D10）', () => {
    it('getSubagents reply payload 携带 batchInProgress（机制半边透传，呈现半边归 u-m2）', async () => {
      const { cap, handler } = makeHandler({
        getSubagents: vi.fn().mockResolvedValue({ records: [], oversize: false, found: true, batchInProgress: false }),
      })
      await handler.handleSessionMessage(msg('session.getSubagents', { sessionId: 's1' }), WS)
      expect(cap.replies[0]).toMatchObject({
        id: 'm1',
        type: 'session.subagents',
        payload: { sessionId: 's1', subagents: [], oversize: false, found: true, batchInProgress: false },
      })
    })
  })

  describe('session.switch auto-restore', () => {
    it('ENOENT → sendError(file_not_found)', async () => {
      const { cap, handler } = makeHandler({
        getSummary: vi.fn().mockReturnValue(undefined),
        ensureActive: vi.fn().mockRejectedValue(enoent),
      })
      await handler.handleSessionMessage(msg('session.switch', { sessionId: 's1' }), WS)
      expect(cap.errors[0]).toMatchObject({ code: 'file_not_found', id: 'm1' })
    })
    it('普通失败 → sendError(not_found)', async () => {
      const { cap, handler } = makeHandler({
        getSummary: vi.fn().mockReturnValue(undefined),
        ensureActive: vi.fn().mockRejectedValue(new Error('other')),
      })
      await handler.handleSessionMessage(msg('session.switch', { sessionId: 's1' }), WS)
      expect(cap.errors[0].code).toBe('not_found')
    })
  })

  describe('session.workflowAction（next 控制面薄转发）+ session.subagentAction（扩展 slash command 转发）', () => {
    const RUN = 'wf-17000000-0000-4000-8000-000000000001'
    it('workflowAction 四动词 → control.action 薄转发 + reply session.workflowActionDone', async () => {
      const action = vi.fn().mockResolvedValue(undefined)
      const { cap, handler } = makeHandler({}, { workflowNext: { action, list: vi.fn() } })
      await handler.handleSessionMessage(msg('session.workflowAction', { sessionId: 's1', action: 'stop', runId: RUN }), WS)
      expect(action).toHaveBeenCalledWith('s1', 'stop', RUN, undefined)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.workflowActionDone', payload: { sessionId: 's1', action: 'stop', runId: RUN } })
      expect(cap.errors).toHaveLength(0)
      await handler.handleSessionMessage(msg('session.workflowAction', { sessionId: 's1', action: 'resume', runId: RUN }), WS)
      expect(action).toHaveBeenLastCalledWith('s1', 'resume', RUN, undefined)
      expect(cap.replies[1]).toMatchObject({ id: 'm1', type: 'session.workflowActionDone', payload: { sessionId: 's1', action: 'resume', runId: RUN } })
    })

    it('workflowAction 回执拒绝（control.action 抛带 code Error）→ handler 原样上抛由 server 中央 catch 转 error envelope（不回成功 reply）', async () => {
      const failure = Object.assign(new Error('run already settled'), { code: 'already_terminal' })
      const action = vi.fn().mockRejectedValue(failure)
      const { cap, handler } = makeHandler({}, { workflowNext: { action, list: vi.fn() } })
      await expect(handler.handleSessionMessage(msg('session.workflowAction', { sessionId: 's1', action: 'stop', runId: RUN }), WS)).rejects.toBe(failure)
      expect(cap.replies).toHaveLength(0)
      expect(cap.errors).toHaveLength(0) // handler 内不直发，统一交 server.ts 中央 catch 透传 code
    })

    it('workflowAction 端口未注入（ctx.workflowNext 缺省）→ workflow_next_unsupported error envelope', async () => {
      const { cap, handler } = makeHandler({})
      await handler.handleSessionMessage(msg('session.workflowAction', { sessionId: 's1', action: 'stop', runId: RUN }), WS)
      expect(cap.replies).toHaveLength(0)
      expect(cap.errors[0]).toMatchObject({ code: 'workflow_next_unsupported', id: 'm1' })
    })

    it('subagentAction 成功 → reply session.subagentActionDone', async () => {
      const { cap, handler } = makeHandler({ subagentAction: vi.fn().mockResolvedValue(undefined) })
      await handler.handleSessionMessage(msg('session.subagentAction', { sessionId: 's1', action: 'cancel', subagentId: 'bg-1' }), WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.subagentActionDone', payload: { sessionId: 's1', action: 'cancel', subagentId: 'bg-1' } })
      expect(cap.errors).toHaveLength(0)
    })

    it('subagentAction 失败 → 抛出（由 server.ts 外层 catch 转 sendError，handler 内不包裹）', async () => {
      const { cap, handler } = makeHandler({ subagentAction: vi.fn().mockRejectedValue(new Error('session not active')) })
      await expect(handler.handleSessionMessage(msg('session.subagentAction', { sessionId: 's1', action: 'cancel', subagentId: 'bg-1' }), WS)).rejects.toThrow('session not active')
      // handler 内不 sendError 也不 reply（由 server.ts 外层 catch 处理）
      expect(cap.replies).toHaveLength(0)
    })
  })

  describe('session.forceQuit（强杀 pi 进程）', () => {
    // reply message.status ack 契约（与 message.abort 对称）：缺失会让 renderer pending.register(msg.id) 永挂。
    it('成功 → reply message.status {status:"force_quit"} ack', async () => {
      const { cap, handler, ctx } = makeHandler({ forceQuit: vi.fn().mockResolvedValue(undefined) })
      await handler.handleSessionMessage(msg('session.forceQuit', { sessionId: 's1' }), WS)
      expect((ctx.sessionService as Record<string, unknown>).forceQuit).toHaveBeenCalledWith('s1')
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'message.status', payload: { sessionId: 's1', status: 'force_quit' } })
      expect(cap.errors).toHaveLength(0)
    })

    it('forceQuit 抛错 → 异常上抛（由 server.ts 外层 catch 转 sendError），不 reply', async () => {
      const { cap, handler } = makeHandler({ forceQuit: vi.fn().mockRejectedValue(new Error('kill failed')) })
      await expect(handler.handleSessionMessage(msg('session.forceQuit', { sessionId: 's1' }), WS)).rejects.toThrow('kill failed')
      expect(cap.replies).toHaveLength(0)
    })
  })

  // ── session.deleteByCwd（自 session-message-handler-deletebycwd.test.ts 并入）────────
  // D6a（integrity-hardening §3.6）后契约：handler 不再逐个直接调 clearExtensionTimeoutsForSession
  // ——挂起 UI 请求清理已汇聚到 onSessionDestroyed 回调（见 server-destroyed-converged-cleanup.test.ts）。
  // 本 describe 锁定路由行为（deleteByCwd 调用 / reply / broadcast / invalid_payload 检查）。
  describe('session.deleteByCwd', () => {
    it('W1TC4 正常 deleteByCwd + reply + notifySessionsRemoved（清理经 onSessionDestroyed 汇聚点，不经 handler）', async () => {
      const { cap, handler, ctx } = makeHandler({
        deleteByCwd: vi.fn().mockResolvedValue({ cwd: '/p', deleted: ['s1', 's3'], failed: [] }),
      })
      await handler.handleSessionMessage(msg('session.deleteByCwd', { cwd: '/p' }), WS)

      // deleteByCwd 调用参数透传
      expect(ctx.sessionService.deleteByCwd).toHaveBeenCalledWith('/p')
      // reply 1 次，payload 透传 BatchDeleteResult
      expect(cap.replies).toHaveLength(1)
      expect(cap.replies[0]).toMatchObject({
        id: 'm1',
        type: 'session.deletedByCwd',
        payload: { cwd: '/p', deleted: ['s1', 's3'], failed: [] },
      })
      // notifySessionsRemoved 1 次（按 deleted 清单）
      expect(ctx.notifySessionsRemoved).toHaveBeenCalledTimes(1)
      expect(ctx.notifySessionsRemoved).toHaveBeenCalledWith(['s1', 's3'], 'deleteByCwd')
    })

    it('W1TC5 部分失败 → reply 含 failed 数组（清理语义同上，经汇聚点）', async () => {
      const { cap, handler, ctx } = makeHandler({
        deleteByCwd: vi.fn().mockResolvedValue({
          cwd: '/p',
          deleted: ['s1'],
          failed: [{ sessionId: 's2', error: 'EPERM' }],
        }),
      })
      await handler.handleSessionMessage(msg('session.deleteByCwd', { cwd: '/p' }), WS)

      expect(cap.replies[0].payload).toEqual({
        cwd: '/p',
        deleted: ['s1'],
        failed: [{ sessionId: 's2', error: 'EPERM' }],
      })
      expect(ctx.notifySessionsRemoved).toHaveBeenCalledTimes(1)
    })

    it('W1TC6 空 cwd → sendError invalid_payload（不调 deleteByCwd）', async () => {
      const { cap, handler, ctx } = makeHandler({
        deleteByCwd: vi.fn().mockResolvedValue({ cwd: '', deleted: [], failed: [] }),
      })
      await handler.handleSessionMessage(msg('session.deleteByCwd', { cwd: '' }), WS)

      expect(ctx.sessionService.deleteByCwd).not.toHaveBeenCalled()
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'invalid_payload',
        message: 'session.deleteByCwd requires a non-empty "cwd" string',
      })
      expect(cap.replies).toHaveLength(0)
    })
  })
})

// ════════════════ 来源: session-message-handler-bash.test.ts ════════════════
// ---- 原文件头注释 ----
// SessionMessageHandler bash 请求路由测试（composer-bash-execute W1）。
// 锁定 message.bash / message.abortBash 的 ack 路由（回执契约 = bash 投递可靠性，dmg-r1-2）：
// - T11: message.bash 正常 → 调 sendBash(sid, cmd, excludeFromContext) → reply message.status{settled}
// - T12: sendBash 返回 settled+error（执行失败）→ reply 携带 error（失败不得伪装成无 error 成功回执，
// 也不再走 error envelope——error envelope 会让 pending.reject，消费方拿不到执行状态）
// - T13: message.bash 被预检拒绝（回执 rejected）→ reply message.status{rejected}
// - T14: message.abortBash → 调 abortBash(sid) → reply message.status{aborted}
// mock 模式参考 test/session-message-handler.test.ts（makeHandler + Captured reply/error）。
// /

function makeBashHandler(sessionOverrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    sendBash: vi.fn().mockResolvedValue({ status: 'settled' }),
    // P6 断言④回执真实化：abortBash 返回 { sent }，默认 sent=true（abort_bash 发出且 pi 确认）
    abortBash: vi.fn().mockResolvedValue({ sent: true }),
    // 其他方法 stub（handler 构造可能引用，保留最小实现避免 NPE）
    sendMessage: vi.fn().mockResolvedValue({ blocked: false }),
    ensureActive: vi.fn().mockResolvedValue(undefined),
    ...sessionOverrides,
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService,
    nextPushId: vi.fn().mockReturnValue('p1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}


describe('SessionMessageHandler —— message.bash 路由', () => {
  // T11: 正常路径 → sendBash 调用 + reply 回执 settled
  it('T11: message.bash → 调 sendBash(sid, cmd, excludeFromContext) + reply message.status{settled}', async () => {
    const { ctx, cap, handler } = makeBashHandler()
    await handler.handleSessionMessage(
      msg('message.bash', { sessionId: 's1', command: 'ls', excludeFromContext: false }),
      WS,
    )

    // sendBash 被调，参数透传
    expect(ctx.sessionService.sendBash).toHaveBeenCalledWith('s1', 'ls', false)
    // reply 回执 settled（成功回执不带 error）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'settled' },
    })
    expect(cap.replies[0]!.payload.error).toBeUndefined()
    // 无 error envelope
    expect(cap.errors).toHaveLength(0)
  })

  // T12: 执行失败（回执 settled+error）→ reply 携带 error（失败不得伪装成无 error 成功回执）
  it('T12: sendBash 返回 settled+error（执行失败）→ reply 携带 error，不走 error envelope（消费方据回执判定，不再误判双执行）', async () => {
    const { ctx, cap, handler } = makeBashHandler({
      sendBash: vi.fn().mockResolvedValue({ status: 'settled', error: 'Bash execution failed' }),
    })
    await handler.handleSessionMessage(
      msg('message.bash', { sessionId: 's1', command: 'git status' }),
      WS,
    )

    // 回执携带执行状态 + 失败原因（消费方拿到 status 才能安全判定是否恢复草稿）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'settled', error: 'Bash execution failed' },
    })
    // 不得伪装成无 error 的成功回执
    expect(cap.replies[0]!.payload.error).toBeDefined()
    // 不走 error envelope（error envelope 会让 pending.reject，回执状态就丢了）
    expect(cap.errors).toHaveLength(0)
  })

  // T13: rejected（预检拒绝/未执行）→ reply 回执 rejected
  it('T13: sendBash 返回回执 rejected → reply message.status{rejected}', async () => {
    const { cap, handler } = makeBashHandler({
      sendBash: vi.fn().mockResolvedValue({ status: 'rejected' }),
    })
    await handler.handleSessionMessage(
      msg('message.bash', { sessionId: 's1', command: 'ls' }),
      WS,
    )

    expect(cap.replies[0]).toMatchObject({
      type: 'message.status',
      payload: { sessionId: 's1', status: 'rejected' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  // T12b: restore 失败（回执 rejected+error）→ reply 携带 error，未执行语义不变
  it('T12b: sendBash 返回 rejected+error（restore 失败）→ reply status{rejected}+error（未执行，可恢复草稿）', async () => {
    const { cap, handler } = makeBashHandler({
      sendBash: vi.fn().mockResolvedValue({ status: 'rejected', error: 'Failed to restore session: boom' }),
    })
    await handler.handleSessionMessage(
      msg('message.bash', { sessionId: 's1', command: 'ls' }),
      WS,
    )

    expect(cap.replies[0]).toMatchObject({
      type: 'message.status',
      payload: { sessionId: 's1', status: 'rejected', error: 'Failed to restore session: boom' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  // T11b: excludeFromContext 透传给 sendBash（undefined 时走 pi 默认）
  it('T11b: message.bash 不带 excludeFromContext → sendBash 第三参为 undefined', async () => {
    const { ctx, handler } = makeBashHandler()
    await handler.handleSessionMessage(
      msg('message.bash', { sessionId: 's1', command: 'pwd' }),
      WS,
    )
    expect(ctx.sessionService.sendBash).toHaveBeenCalledWith('s1', 'pwd', undefined)
  })
})

describe('SessionMessageHandler —— message.abortBash 路由', () => {
  // T14: abortBash（sent=true，abort_bash 已发出且 pi 确认）→ reply status{aborted}
  it('T14: message.abortBash → 调 abortBash(sid) + reply message.status{aborted}', async () => {
    const { ctx, cap, handler } = makeBashHandler()
    await handler.handleSessionMessage(
      msg('message.abortBash', { sessionId: 's1' }),
      WS,
    )

    // abortBash 被调
    expect(ctx.sessionService.abortBash).toHaveBeenCalledWith('s1')
    // reply status{aborted}
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'aborted' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  // T14b（P6 断言④回执真实化）：sent=false（检查短路无 bash 可取消 / abort_bash 发送失败）
  // → 不得谎报 aborted，走 error envelope（renderer useChat.abortBash catch → markStreamingBashError 内联兜底）
  it('T14b: abortBash 返回 {sent:false} → sendError(abort_bash_not_sent)，不得回 message.status{aborted}', async () => {
    const { cap, handler } = makeBashHandler({
      abortBash: vi.fn().mockResolvedValue({ sent: false }),
    })
    await handler.handleSessionMessage(
      msg('message.abortBash', { sessionId: 's1' }),
      WS,
    )

    // 不得回 aborted（未发送 abort 时谎报已取消 = P6 实证缺口）
    const abortedReply = cap.replies.find((r) => r.payload.status === 'aborted')
    expect(abortedReply).toBeUndefined()
    expect(cap.replies).toHaveLength(0)
    // error envelope（诚实报错）
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'abort_bash_not_sent',
      details: { sessionId: 's1' },
    })
  })
})

// ════════════════ 来源: session-message-handler-handoff.test.ts ════════════════
// ---- 原文件头注释 ----
// SessionMessageHandler handoff abort 路由测试（agent-driven wave2）。
// 锁定 session.abortHandoff 的 ack / 广播 / 错误路由（W1：abortHandoff 返回 boolean）：
// - TC3: 正常路径 → abortHandoff(sid) resolve(true) → broadcast handoffAborted + reply message.status{aborted}
// - TC3b: no-op 路径 → abortHandoff(sid) resolve(false)（无 inflight）→ 不广播，但仍 reply ack
// - TC4: handoffService 未注入（undefined）→ sendError('handoff_unsupported')，不 reply / broadcast
// - TC5: abortHandoff reject → sendError('handoff_failed')，不 reply / broadcast
// mock 模式参考 session-message-handler-bash.test.ts（makeHandler + Captured reply/error/broadcast）。
// /

interface MakeHandlerOpts {
  handoffService?: { abortHandoff: ReturnType<typeof vi.fn> } | undefined
}

function makeHandoffHandler(opts: MakeHandlerOpts = {}) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    // stub（handler 构造可能引用，保留最小实现避免 NPE）
    ensureActive: vi.fn().mockResolvedValue(undefined),
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    broadcast: vi.fn((msg: ServerMessage) => {
      cap.broadcasts.push(msg)
    }),
    sessionService,
    handoffService: opts.handoffService,
    nextPushId: vi.fn().mockReturnValue('push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}

function msgReq(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


describe('SessionMessageHandler —— session.abortHandoff 路由', () => {
  // TC3: 主路径 → abortHandoff resolve(true) → broadcast handoffAborted + reply message.status{aborted}
  // W1：abortHandoff 返回 boolean，true=真正中断才广播；本用例 inflight 存在 → true。
  it('TC3: session.abortHandoff（true）→ 调 abortHandoff(sid) + broadcast session.handoffAborted + reply message.status{aborted}', async () => {
    const abortHandoff = vi.fn().mockResolvedValue(true)
    const { ctx, cap, handler } = makeHandoffHandler({ handoffService: { abortHandoff } })
    await handler.handleSessionMessage(
      msgReq('session.abortHandoff', { sessionId: 's1' }),
      WS,
    )

    // abortHandoff 被调一次，参数透传
    expect(abortHandoff).toHaveBeenCalledTimes(1)
    expect(abortHandoff).toHaveBeenCalledWith('s1')
    // broadcast session.handoffAborted
    expect(cap.broadcasts).toHaveLength(1)
    expect(cap.broadcasts[0]).toMatchObject({
      type: 'session.handoffAborted',
      id: 'push-1',
      payload: { srcSessionId: 's1' },
    })
    // reply message.status{aborted}
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'req-1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'aborted' },
    })
    // 无 error
    expect(cap.errors).toHaveLength(0)
    // nextPushId 被调（广播 id 用）
    expect(ctx.nextPushId).toHaveBeenCalled()
  })

  // TC3b: W1 no-op 路径 → abortHandoff resolve(false)（无 inflight）→ 不广播但仍 reply ack
  it('TC3b: session.abortHandoff（false / no-op）→ 不 broadcast handoffAborted，仍 reply message.status{aborted}', async () => {
    const abortHandoff = vi.fn().mockResolvedValue(false)
    const { ctx, cap, handler } = makeHandoffHandler({ handoffService: { abortHandoff } })
    await handler.handleSessionMessage(
      msgReq('session.abortHandoff', { sessionId: 's1' }),
      WS,
    )

    // abortHandoff 仍被调（handler 不预判，由 service 返回值决定是否广播）
    expect(abortHandoff).toHaveBeenCalledTimes(1)
    expect(abortHandoff).toHaveBeenCalledWith('s1')
    // no-op 不广播 handoffAborted（前端不重复复位，避免 aborted→complete 抖动）
    expect(cap.broadcasts).toHaveLength(0)
    // RPC ack 始终发（让 renderer pending resolve）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'req-1',
      type: 'message.status',
      payload: { sessionId: 's1', status: 'aborted' },
    })
    expect(cap.errors).toHaveLength(0)
    // no-op 不广播 → nextPushId 不该被调
    expect(ctx.nextPushId).not.toHaveBeenCalled()
  })

  // TC4: handoffService 未注入 → sendError('handoff_unsupported')，不 reply / broadcast
  it('TC4: handoffService 未注入 → sendError(handoff_unsupported)，不 reply / broadcast', async () => {
    const { cap, handler } = makeHandoffHandler({ handoffService: undefined })
    await handler.handleSessionMessage(
      msgReq('session.abortHandoff', { sessionId: 's1' }),
      WS,
    )

    // sendError 被调
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'req-1',
      code: 'handoff_unsupported',
      message: expect.stringContaining('handoff service not available'),
      details: { sessionId: 's1' },
    })
    // 不得 reply / broadcast
    expect(cap.replies).toHaveLength(0)
    expect(cap.broadcasts).toHaveLength(0)
  })

  // TC5: abortHandoff reject → sendError('handoff_failed', message 含 'boom')，不 reply / broadcast
  it('TC5: abortHandoff reject → sendError(handoff_failed, message 含 boom)，不 reply / broadcast', async () => {
    const abortHandoff = vi.fn().mockRejectedValue(new Error('boom'))
    const { cap, handler } = makeHandoffHandler({ handoffService: { abortHandoff } })
    await handler.handleSessionMessage(
      msgReq('session.abortHandoff', { sessionId: 's1' }),
      WS,
    )

    // abortHandoff 被调一次（即使最终失败）
    expect(abortHandoff).toHaveBeenCalledTimes(1)
    expect(abortHandoff).toHaveBeenCalledWith('s1')
    // sendError 被调（code handoff_failed, message 含 boom）
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'req-1',
      code: 'handoff_failed',
      message: expect.stringContaining('boom'),
      details: { sessionId: 's1' },
    })
    // 不得 reply message.status{aborted}
    const abortedReply = cap.replies.find((r) => r.payload.status === 'aborted')
    expect(abortedReply).toBeUndefined()
    // 不得 broadcast
    expect(cap.broadcasts).toHaveLength(0)
  })
})

// ════════════════ 来源: session-message-handler-image-routes.test.ts ════════════════
// ---- 原文件头注释 ----
// SessionMessageHandler 业务持久化写 WS 路由测试（ipc-converge-a3 W2）。
// 带 msg.id + payload.sessionId（缺失 sessionId 的消息前端忽略，见 AGENTS.md 规则 7）
// 安全检查本身（20MB 上限 / mimeType image/* / name sanitize 防目录穿越 / fromPath 白名单 /
// segments.json 原子写）在 test/session-service.test.ts「业务持久化写安全检查」覆盖，
// 本文件只测 WS 路由分支（reply/error 分叉）。
// mock 模式参考 src/__tests__/session-message-handler-bash.test.ts（makeHandler + Captured reply/error）。
// /

function makeImageHandler(sessionOverrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    writeImage: vi.fn().mockResolvedValue({ path: '/att/x.png', persisted: true }),
    migrateImage: vi.fn().mockResolvedValue({ path: '/att/y.png' }),
    // 其他方法 stub（handler 构造可能引用，保留最小实现避免 NPE）
    sendMessage: vi.fn().mockResolvedValue({ blocked: false }),
    ensureActive: vi.fn().mockResolvedValue(undefined),
    ...sessionOverrides,
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService,
    nextPushId: vi.fn().mockReturnValue('p1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}


describe('SessionMessageHandler —— session.writeImage 路由', () => {
  it('正常 → 调 writeImage(sessionId, base64, mimeType, name) + reply session.writeImage:result', async () => {
    const { ctx, cap, handler } = makeImageHandler()
    const payload = { sessionId: 's1', base64: 'AQ==', mimeType: 'image/png', name: 'x.png' }
    await handler.handleSessionMessage(msg('session.writeImage', payload), WS)

    // 参数透传
    expect(ctx.sessionService.writeImage).toHaveBeenCalledWith('s1', 'AQ==', 'image/png', 'x.png')
    // reply result（含 persisted）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'session.writeImage:result',
      payload: { path: '/att/x.png', persisted: true },
    })
    expect(cap.errors).toHaveLength(0)
  })

  it('失败（如超 20MB）→ sendError(write_image_failed) 带 msg.id + sessionId，不 reply', async () => {
    const { cap, handler } = makeImageHandler({
      writeImage: vi.fn().mockRejectedValue(new Error('图片过大（21MB），上限 20MB')),
    })
    await handler.handleSessionMessage(
      msg('session.writeImage', { sessionId: 's1', base64: 'x', mimeType: 'image/png', name: 'big.png' }),
      WS,
    )

    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'write_image_failed',
      message: '图片过大（21MB），上限 20MB',
      details: { sessionId: 's1' },
    })
    // 失败不得 reply result
    expect(cap.replies).toHaveLength(0)
  })
})

describe('SessionMessageHandler —— session.migrateImage 路由', () => {
  it('正常 → 调 migrateImage(fromPath, sessionId, fileName) + reply session.migrateImage:result', async () => {
    const { ctx, cap, handler } = makeImageHandler()
    await handler.handleSessionMessage(
      msg('session.migrateImage', { fromPath: '/tmp/a.png', sessionId: 's1', fileName: 'a.png' }),
      WS,
    )

    // 参数透传
    expect(ctx.sessionService.migrateImage).toHaveBeenCalledWith('/tmp/a.png', 's1', 'a.png')
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'session.migrateImage:result',
      payload: { path: '/att/y.png' },
    })
    expect(cap.errors).toHaveLength(0)
  })

  it('失败（fromPath 在白名单外）→ sendError(migrate_image_failed) 带 msg.id + sessionId', async () => {
    const { cap, handler } = makeImageHandler({
      migrateImage: vi.fn().mockRejectedValue(new Error('migrate-session-image failed')),
    })
    await handler.handleSessionMessage(
      msg('session.migrateImage', { fromPath: '/Users/x/evil.txt', sessionId: 's1', fileName: 'x.txt' }),
      WS,
    )

    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'migrate_image_failed',
      message: 'migrate-session-image failed',
      details: { sessionId: 's1' },
    })
    expect(cap.replies).toHaveLength(0)
  })
})

// ════════════════ 来源: session-message-handler-switch-reply.test.ts ════════════════
// ---- 原文件头注释 ----
// session.switch reply 瘦身测试（wave:perf-w20，R-11）。
// 锁定两条语义：
// - switch reply 类型是 session.switched（payload { sessionId, session }），**无 messages 字段**——
// switch 不再无条件全量 getHistory 塞 reply（长 session 数 MB 的纯浪费序列化）
// - handler 不调 getHistory（历史消费路径是 renderer selectSession 内显式 session.history RPC）
// renderer 兼容性佐证：renderer switchSession 返回 void 不读 reply payload（core
// use-session.ts selectSession 在 switchSession 后显式 chat.getHistory 拉历史），
// renderer 侧现有用例全绿（rpc-type-pairing.test.ts 已同步更新映射断言）。
// mock 模式参考 session-message-handler-subscribe.test.ts（makeHandler + Captured）。
// /

function makeSwitchHandler(getSummaryResult: Record<string, unknown> | undefined) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const getHistory = vi.fn(async () => ({ messages: [], truncated: false }))
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      cap.errors.push({ id, code, message })
    }),
    sessionService: {
      getSummary: vi.fn(() => getSummaryResult),
      ensureActive: vi.fn().mockResolvedValue(undefined),
      getHistory,
    },
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { cap, handler, getHistory, ctx }
}

function switchMsg(sessionId: string, id = 'req-1'): ClientMessage {
  return { type: 'session.switch', id, payload: { sessionId } } as unknown as ClientMessage
}

const SUMMARY = { id: 's-1', label: 'test', cwd: '/tmp' }

describe('session.switch reply 瘦身（R-11）', () => {
  it('getSummary 命中：reply session.switched { sessionId, session }，无 messages 字段且不调 getHistory', async () => {
    const { cap, handler, getHistory } = makeSwitchHandler(SUMMARY)
    await handler.handleSessionMessage(switchMsg('s-1'), {} as never)

    expect(cap.errors).toHaveLength(0)
    expect(cap.replies).toHaveLength(1)
    const reply = cap.replies[0]
    expect(reply.type).toBe('session.switched')
    expect(reply.payload).toEqual({ sessionId: 's-1', session: SUMMARY })
    // messages 字段不存在（reply 类型 session.switched 无此字段——R-11 瘦身的类型级锁定）
    expect('messages' in reply.payload).toBe(false)
    expect('historyTruncated' in reply.payload).toBe(false)
    // switch 不再拉历史（renderer 显式 session.history RPC 才是历史消费路径）
    expect(getHistory).not.toHaveBeenCalled()
  })

  it('getSummary 未命中：ensureActive 后 reply session.switched，同样无 messages 且不调 getHistory', async () => {
    const { cap, handler, getHistory, ctx } = makeSwitchHandler(undefined)
    // 首次 getSummary（handler 内）返回 undefined，restore 后再取返回 summary
    let call = 0
    ;(ctx.sessionService as { getSummary: ReturnType<typeof vi.fn> }).getSummary.mockImplementation(() => {
      call++
      return call === 1 ? undefined : SUMMARY
    })

    await handler.handleSessionMessage(switchMsg('s-restore'), {} as never)
    expect(cap.errors).toHaveLength(0)
    expect(cap.replies[0]?.type).toBe('session.switched')
    expect(cap.replies[0]?.payload).toEqual({ sessionId: 's-restore', session: SUMMARY })
    expect('messages' in (cap.replies[0]?.payload ?? {})).toBe(false)
    expect(getHistory).not.toHaveBeenCalled()
  })

  it('restore 失败：仍走 error envelope（not_found），reply 不含历史 payload', async () => {
    const cap: Captured = { replies: [], errors: [], broadcasts: [] }
    const ctx = {
      send: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
        cap.errors.push({ id, code, message })
      }),
      sessionService: {
        getSummary: vi.fn(() => undefined),
        ensureActive: vi.fn().mockRejectedValue(new Error('restore failed')),
        getHistory: vi.fn(),
      },
    }
    const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    await handler.handleSessionMessage(switchMsg('s-missing'), {} as never)
    expect(cap.replies).toHaveLength(0)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]?.code).toBe('not_found')
  })
})

// ════════════════ 来源: fetch-current-prompt.test.ts ════════════════
// ---- 原文件头注释 ----
// fetchCurrentSystemPrompt runtime 链路测试（session-trace design §3.1 失败路径 / D2）。
// 覆盖：
// - 非活跃 session（无 pi 进程）→ throw code=session_not_active
// - busy 预检（isGenerating/isCompacting）→ throw code=session_busy
// - 成功路径：prompt 发 /__taiji_get_system_prompt__ → 轮询 get_entries(since=基线) 命中
// taiji:current-system-prompt custom entry → 返回 fullText/charCount/fetchedAt +
// traceLeafCache 基线滚动 + bus.publish session.traceEntryAppended（DATA 行留痕）
// - 轮询超时（命令未产出 entry）→ throw code=fetch_current_prompt_timeout
// - WS handler：reply session.currentSystemPrompt（含 sessionId，规则 7）/ 错误 sendError code
// SessionService 装配（makeSessionStore / makeSessionServiceEnv）收敛
// __tests__/helpers/session-service-test-env.ts。
// /


const SID = 'sid-fetch-prompt'

/** 轮询超时用例：get_entries 全量/增量恒空（命令未产出 entry）。 */
function mockGetEntriesAlwaysEmpty(client: ReturnType<typeof makeSessionServiceEnv>['client']): void {
  client.getEntries.mockImplementation(async (since?: string) =>
    since === undefined
      ? { data: { entries: [], leafId: 'leaf0' } }
      : { data: { entries: [], leafId: 'leaf0' } })
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('fetchCurrentSystemPrompt（常驻扩展现取通道）', () => {
  it('非活跃 session（无 pi 进程）→ throw code=session_not_active', async () => {
    const { svc } = makeSessionServiceEnv({ active: false, sid: SID })
    await expect(svc.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'session_not_active' })
  })

  it('busy 预检：isGenerating → throw code=session_busy（命令会排队，预检拒绝更诚实）', async () => {
    const { svc, busyReady } = makeSessionServiceEnv({ busy: true, sid: SID })
    await busyReady
    await expect(svc.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'session_busy' })
  })

  it('成功路径：发命令 → 轮询 since 命中 custom entry → 返回值 + 基线滚动 + 运行日志增量广播', async () => {
    const { svc, client, publishSpy, promptCalls, sinceBaselineRef } = makeSessionServiceEnv({ active: true, sid: SID })
    const result = await svc.fetchCurrentSystemPrompt(SID)
    // 命令发出（双下划线内部命令，不经 LLM）
    expect(promptCalls).toEqual(['/__taiji_get_system_prompt__'])
    // 增量轮询以全量建的基线为 since
    expect(sinceBaselineRef()).toBe('leaf0')
    // 返回值 = entry data 提取
    expect(result).toEqual({
      sessionId: SID,
      fullText: 'PROMPT-BODY',
      charCount: 11,
      fetchedAt: '2026-08-20T10:00:00.000Z',
    })
    // 运行日志增量：traceEntryAppended 广播（含 sessionId，规则 7）带现取 entry
    const push = publishSpy.mock.calls.find(([, m]) => (m as ServerMessage).type === 'session.traceEntryAppended')
    expect(push).toBeDefined()
    const payload = (push?.[1] as { payload: { sessionId: string; entries: unknown[]; leafId: string | null } }).payload
    expect(payload.sessionId).toBe(SID)
    expect(payload.leafId).toBe('leaf1')
    expect((payload.entries[0] as { customType?: string }).customType).toBe('taiji:current-system-prompt')
    // 基线滚动：后续 trace 增量从 leaf1 起（第二次 since）
    expect(client.getEntries).toHaveBeenCalledWith('leaf0')
  })

  it('命令未产出 entry：单次拉取（含基线重建重试）后显式失败 code=fetch_current_prompt_failed', async () => {
    const { svc, client } = makeSessionServiceEnv({ active: true, sid: SID })
    // 增量恒空（命令未产出）——无轮询（时间机制删除裁决），单次拉取 + retry 重试后显式失败
    mockGetEntriesAlwaysEmpty(client)
    await expect(svc.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'fetch_current_prompt_failed' })
  })
})

describe('session.fetchCurrentSystemPrompt WS handler', () => {
  it('reply session.currentSystemPrompt（含 sessionId）；非活跃 → sendError code=session_not_active', async () => {
    const { svc } = makeSessionServiceEnv({ active: true, sid: SID })
    const replies: { type: string; payload: Record<string, unknown> }[] = []
    const errors: { code: string }[] = []
    const handler = new SessionMessageHandler({
      send: vi.fn(),
      reply: vi.fn((_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => {
        replies.push({ type, payload })
      }),
      sendError: vi.fn((_ws: unknown, code: string) => {
        errors.push({ code })
      }),
      sessionService: svc,
    } as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    const WS = { readyState: 1, send: vi.fn() } as never

    await handler.handleSessionMessage({ type: 'session.fetchCurrentSystemPrompt', id: 'm1', payload: { sessionId: SID } } as never, WS)
    expect(replies[0]?.type).toBe('session.currentSystemPrompt')
    expect(replies[0]?.payload.sessionId).toBe(SID)
    expect(replies[0]?.payload.fullText).toBe('PROMPT-BODY')

    const { svc: deadSvc } = makeSessionServiceEnv({ active: false, sid: SID })
    const handler2 = new SessionMessageHandler({
      send: vi.fn(),
      reply: vi.fn(),
      sendError: vi.fn((_ws: unknown, code: string) => {
        errors.push({ code })
      }),
      sessionService: deadSvc,
    } as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    await handler2.handleSessionMessage({ type: 'session.fetchCurrentSystemPrompt', id: 'm2', payload: { sessionId: SID } } as never, WS)
    expect(errors.map((e) => e.code)).toContain('session_not_active')
  })
})

// ════════════════ 来源: session-message-handler-dispatch.test.ts ════════════════
// ---- 原文件头注释 ----
// SessionMessageHandler 分发路由特征锚定测试（复杂度债务偿还 W1 回归保护）。
// 背景：handleSessionMessage 从 ~40 分支 switch 重构为表驱动分发（routes map + case 体
// 提取为私有 helper）。本文件锁定「消息 type → service 调用 → reply/error 形态」的对应
// 关系与错误文案，重构若漂移路由键或错误路径，此处先红。
// 覆盖此前无测试的分支：
// - session.restore 三错误分支（MODEL_NOT_CONFIGURED / SESSION_NOT_FOUND / RESTORE_FAILED 兜底）
// - session.handoff 本体（unsupported / 成功 sent / handoff_failed）
// - session.unsubscribe（bus 未注入 unsupported / 正常 ack）
// - message.abort 成功 ack（[MF-1-8] message.follow_up 路由已退役，随 delivery.submit 收敛）
// - config.sessions / session.getCommands / session.getContext（null payload 分支）/
// session.rename 等纯转发抽样
// - 未知 type 落空（不发任何消息、不抛错）
// /

function makeDispatchHandler(overrides: Record<string, ReturnType<typeof vi.fn>> = {}, ctxExtras: Record<string, unknown> = {}) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    restoreSession: vi.fn().mockResolvedValue({ id: 's1' }),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    getSummary: vi.fn().mockReturnValue(undefined),
    ensureActive: vi.fn().mockResolvedValue(undefined),
    getCommands: vi.fn().mockResolvedValue([]),
    fetchContext: vi.fn().mockResolvedValue(null),
    renameSession: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    broadcast: vi.fn((msg: ServerMessage) => {
      cap.broadcasts.push(msg)
    }),
    sessionService,
    nextPushId: vi.fn().mockReturnValue('push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
    ...ctxExtras,
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}


describe('SessionMessageHandler 分发路由（W1 表驱动重构回归锚定）', () => {
  describe('session.restore 三错误分支', () => {
    it('MODEL_NOT_CONFIGURED → sendError(MODEL_NOT_CONFIGURED)，不 reply success', async () => {
      const { cap, handler } = makeDispatchHandler({
        restoreSession: vi.fn().mockRejectedValue(errorWithCode('No model configured', MODEL_NOT_CONFIGURED)),
      })
      await handler.handleSessionMessage(msg('session.restore', { sessionId: 's1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: MODEL_NOT_CONFIGURED,
        message: expect.stringContaining('No model configured'),
      })
      expect(cap.replies).toHaveLength(0)
    })

    it('SESSION_NOT_FOUND → sendError(SESSION_NOT_FOUND)，不 reply success', async () => {
      const { cap, handler } = makeDispatchHandler({
        restoreSession: vi.fn().mockRejectedValue(errorWithCode('session gone', SESSION_NOT_FOUND)),
      })
      await handler.handleSessionMessage(msg('session.restore', { sessionId: 's1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: SESSION_NOT_FOUND, message: 'session gone' })
      expect(cap.replies).toHaveLength(0)
    })

    it('其它错误 → sendError(RESTORE_FAILED) 兜底（spawn pi / initialize 失败统一汇入此处）', async () => {
      const { cap, handler } = makeDispatchHandler({
        restoreSession: vi.fn().mockRejectedValue(new Error('pi spawn failed')),
      })
      await handler.handleSessionMessage(msg('session.restore', { sessionId: 's1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: RESTORE_FAILED, message: 'pi spawn failed' })
      expect(cap.replies).toHaveLength(0)
    })

    it('成功 → reply session.created 后 notifySessionChanged（顺序锚定）', async () => {
      const order: string[] = []
      const { ctx, cap, handler } = makeDispatchHandler({
        restoreSession: vi.fn().mockImplementation(async () => {
          order.push('restoreSession')
          return { id: 's1' }
        }),
      })
      ;(ctx.notifySessionChanged as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push('notifySessionChanged') })
      await handler.handleSessionMessage(msg('session.restore', { sessionId: 's1' }), WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.created', payload: { session: { id: 's1' } } })
      expect(ctx.notifySessionChanged).toHaveBeenCalledOnce()
      expect(order).toEqual(['restoreSession', 'notifySessionChanged'])
      expect(cap.errors).toHaveLength(0)
    })
  })

  describe('session.handoff 本体（abortHandoff 已有独立测试文件）', () => {
    it('handoffService 未注入 → sendError(handoff_unsupported, "handoff service not available")，不 reply', async () => {
      const { cap, handler } = makeDispatchHandler()
      await handler.handleSessionMessage(msg('session.handoff', { sessionId: 's1', reply: 'r1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'handoff_unsupported',
        message: 'handoff service not available',
        details: { sessionId: 's1' },
      })
      expect(cap.replies).toHaveLength(0)
    })

    it('runHandoff 成功 → reply message.status{sent}（不经 broadcast）', async () => {
      const runHandoff = vi.fn().mockResolvedValue(undefined)
      const { cap, handler } = makeDispatchHandler({}, { handoffService: { runHandoff } })
      await handler.handleSessionMessage(msg('session.handoff', { sessionId: 's1', reply: 'r1' }), WS)
      expect(runHandoff).toHaveBeenCalledWith('s1', 'r1', { modelOverride: undefined, thinkingOverride: undefined })
      expect(cap.replies).toHaveLength(1)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'message.status', payload: { sessionId: 's1', status: 'sent' } })
      expect(cap.errors).toHaveLength(0)
    })

    it('runHandoff 失败 → sendError(handoff_failed)（文案含底层错误），不 reply success', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const runHandoff = vi.fn().mockRejectedValue(new Error('history is empty'))
      const { cap, handler } = makeDispatchHandler({}, { handoffService: { runHandoff } })
      await handler.handleSessionMessage(msg('session.handoff', { sessionId: 's1', reply: 'r1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'handoff_failed',
        message: 'history is empty',
        details: { sessionId: 's1' },
      })
      expect(cap.replies).toHaveLength(0)
      consoleSpy.mockRestore()
    })
  })

  describe('session.unsubscribe（IF7）', () => {
    it('messageBus 未注入 → sendError(subscribe_unsupported, "message bus not available")，不 reply', async () => {
      const { cap, handler } = makeDispatchHandler()
      await handler.handleSessionMessage(msg('session.unsubscribe', { sessionId: 's1' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'subscribe_unsupported',
        message: 'message bus not available',
        details: { sessionId: 's1' },
      })
      expect(cap.replies).toHaveLength(0)
    })

    it('bus 注入 → bus.unsubscribe(sessionId, ws) + reply message.status{unsubscribed} ack', async () => {
      const unsubscribe = vi.fn()
      const { cap, handler } = makeDispatchHandler({}, { messageBus: { unsubscribe } })
      await handler.handleSessionMessage(msg('session.unsubscribe', { sessionId: 's1' }), WS)
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(unsubscribe).toHaveBeenCalledWith('s1', WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'message.status', payload: { sessionId: 's1', status: 'unsubscribed' } })
      expect(cap.errors).toHaveLength(0)
    })
  })

  describe('message.abort 成功路径（失败路径已有回归测试）', () => {
    it('message.abort → abort(sid) + reply message.status{aborted}（pending ack 契约）', async () => {
      const { ctx, cap, handler } = makeDispatchHandler()
      await handler.handleSessionMessage(msg('message.abort', { sessionId: 's1' }), WS)
      expect(ctx.sessionService.abort).toHaveBeenCalledWith('s1')
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'message.status', payload: { sessionId: 's1', status: 'aborted' } })
      expect(ctx.invalidatePendingUiRequests).toHaveBeenCalledWith('s1', 'turn-aborted')
      expect(cap.errors).toHaveLength(0)
    })
  })

  describe('纯转发路由抽样（表驱动 key ↔ service 方法 ↔ reply type 对应）', () => {
    it('config.sessions → reply config.sessions { groups: listPersistedSessions() }', async () => {
      const listPersistedSessions = vi.fn().mockReturnValue([{ id: 'a' }])
      const { cap, handler } = makeDispatchHandler({ listPersistedSessions })
      await handler.handleSessionMessage(msg('config.sessions', {}), WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'config.sessions', payload: { groups: [{ id: 'a' }] } })
    })

    it('session.list → listSessions(query) + reply session.list { groups }（W4b 通用查询，过滤参数透传）', async () => {
      const listSessions = vi.fn().mockReturnValue([{ cwd: '/repo', sessions: [{ id: 'line-1', surface: 'btw' }] }])
      const { cap, handler } = makeDispatchHandler({ listSessions })
      await handler.handleSessionMessage(msg('session.list', { surface: 'btw', mainSessionId: 'main-1' }), WS)
      expect(listSessions).toHaveBeenCalledWith({ surface: 'btw', mainSessionId: 'main-1' })
      expect(cap.replies[0]).toMatchObject({
        id: 'm1',
        type: 'session.list',
        payload: { groups: [{ cwd: '/repo', sessions: [{ id: 'line-1', surface: 'btw' }] }] },
      })
    })

    it('session.list → 缺省过滤键不落 payload（undefined 键显式剔除，query 形态稳定）', async () => {
      const listSessions = vi.fn().mockReturnValue([])
      const { handler } = makeDispatchHandler({ listSessions })
      await handler.handleSessionMessage(msg('session.list', {}), WS)
      expect(listSessions).toHaveBeenCalledWith({})
    })

    it('session.list → listSessions 未装配（测试最小 mock）= session_list_unsupported，不静默空回复', async () => {
      const { cap, handler } = makeDispatchHandler()
      await handler.handleSessionMessage(msg('session.list', { surface: 'btw' }), WS)
      expect(cap.replies).toHaveLength(0)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: 'session_list_unsupported' })
    })

    it('session.getCommands → getCommands(sid) + reply session.commands（规则 7：payload 带 sessionId）', async () => {
      const getCommands = vi.fn().mockResolvedValue([{ name: 'run' }])
      const { ctx, cap, handler } = makeDispatchHandler({ getCommands })
      await handler.handleSessionMessage(msg('session.getCommands', { sessionId: 's1' }), WS)
      expect(ctx.sessionService.getCommands).toHaveBeenCalledWith('s1')
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.commands', payload: { sessionId: 's1', commands: [{ name: 'run' }] } })
    })

    it('session.getContext：fetchContext 返回 null → reply context.update 仅含 sessionId（「未知」不编码为 0/null 字段）', async () => {
      const { cap, handler } = makeDispatchHandler({ fetchContext: vi.fn().mockResolvedValue(null) })
      await handler.handleSessionMessage(msg('session.getContext', { sessionId: 's1' }), WS)
      expect(cap.replies[0]).toEqual({ id: 'm1', type: 'context.update', payload: { sessionId: 's1' } })
    })

    it('session.getContext：fetchContext 有值 → reply context.update { sessionId, ...payload }', async () => {
      const { cap, handler } = makeDispatchHandler({ fetchContext: vi.fn().mockResolvedValue({ tokens: 100 }) })
      await handler.handleSessionMessage(msg('session.getContext', { sessionId: 's1' }), WS)
      expect(cap.replies[0]).toMatchObject({ type: 'context.update', payload: { sessionId: 's1', tokens: 100 } })
    })

    it('session.rename → renameSession + reply session.renamed + notifySessionChanged（顺序锚定）', async () => {
      const order: string[] = []
      const { ctx, cap, handler } = makeDispatchHandler({
        renameSession: vi.fn().mockImplementation(async () => { order.push('renameSession') }),
      })
      ;(ctx.notifySessionChanged as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push('notifySessionChanged') })
      await handler.handleSessionMessage(msg('session.rename', { sessionId: 's1', name: 'new-name' }), WS)
      expect(ctx.sessionService.renameSession).toHaveBeenCalledWith('s1', 'new-name')
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'session.renamed', payload: { sessionId: 's1', name: 'new-name' } })
      expect(ctx.notifySessionChanged).toHaveBeenCalledOnce()
      expect(order).toEqual(['renameSession', 'notifySessionChanged'])
    })
  })

  it('未知 type → 查表落空：sendError(handler_not_registered)，不发 reply（RT-1#6 显形）', async () => {
    const { ctx, cap, handler } = makeDispatchHandler()
    await expect(handler.handleSessionMessage(msg('session.nonexistent', {}), WS)).resolves.toBeUndefined()
    expect(cap.replies).toHaveLength(0)
    // 落空不再静默（RT-1#6）：显式 error 信封让前端 pending Promise 立即失败，而非等到泛化超时。
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'handler_not_registered',
      message: expect.stringContaining('session.nonexistent'),
    })
    expect(ctx.broadcast).not.toHaveBeenCalled()
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
  })

  it('落空信封透传 payload.sessionId（session 隔离裁决：错误可归属）', async () => {
    const { cap, handler } = makeDispatchHandler()
    await handler.handleSessionMessage(msg('session.nonexistent', { sessionId: 's9' }), WS)
    expect(cap.errors[0]?.details).toEqual({ sessionId: 's9' })
  })
})

// ════════════════ 来源: session-message-handler-error-code.test.ts ════════════════
// ---- 原文件头注释 ----
// W1 / L4: session.create/fork model 未配置时返回差异化 error code（MODEL_NOT_CONFIGURED）。
// 背景：原实现 session.create/fork 失败走 server.ts 统一 catch → 'handler_error'，
// 前端无法区分「model 未配置」和「其他错误」，无法引导用户去 Settings 配置。
// 修复：lifecycle 层用 errorWithCode 抛带 .code 的 Error；handler 层 try/catch
// 捕获 MODEL_NOT_CONFIGURED 并 sendError(MODEL_NOT_CONFIGURED)，让前端据此引导。
// /

interface Captured {
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { id: string | undefined; code: string; message: string; details?: Record<string, unknown> }[]
  broadcasts: ServerMessage[]
}

function makeErrCodeHandler(createImpl: ReturnType<typeof vi.fn>, forkImpl?: ReturnType<typeof vi.fn>, deleteImpl?: ReturnType<typeof vi.fn>) {
  const cap: Captured = { replies: [], errors: [], broadcasts: [] }
  const sessionService = {
    create: createImpl,
    forkSession: forkImpl ?? vi.fn().mockResolvedValue({ id: 'forked' }),
    delete: deleteImpl ?? vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue({ blocked: false }),
    ensureActive: vi.fn().mockResolvedValue(undefined),
    compactBackground: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue([]),
    getSummary: vi.fn().mockReturnValue(undefined),
    restoreSession: vi.fn().mockResolvedValue({ id: 's1' }),
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService,
    nextPushId: vi.fn().mockReturnValue('p1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { ctx, cap, handler }
}


describe('W1/L4: session.create/fork model 未配置返回 MODEL_NOT_CONFIGURED', () => {
  it('create: model 未配置 → 错误上抛（MODEL_NOT_CONFIGURED 信封由 server 中央透传等价给出）', async () => {
    const createError = errorWithCode(
      'No model configured. Please configure a provider and model in Settings before starting a session.',
      MODEL_NOT_CONFIGURED,
    )
    const { cap, handler } = makeErrCodeHandler(vi.fn().mockRejectedValue(createError))
    // [R3-b22-S2] create/fork 的专用 try/catch 已删——错误上抛 server.ts 外层 catch，
    // code 信封逐字节等价由 server-error-envelope 套件锁定；此处断言不吞错且 code 不变
    await expect(handler.handleSessionMessage(
      msg('session.create', { cwd: '/repo', label: 'repo' }),
      WS,
    )).rejects.toMatchObject({ code: MODEL_NOT_CONFIGURED })
    expect(cap.replies).toHaveLength(0)
  })

  it('fork: model 未配置 → 错误上抛（MODEL_NOT_CONFIGURED 信封由 server 中央透传等价给出）', async () => {
    const forkError = errorWithCode(
      'No model configured. Please configure a provider and model in Settings before forking a session.',
      MODEL_NOT_CONFIGURED,
    )
    const { cap, handler } = makeErrCodeHandler(
      vi.fn().mockResolvedValue({ id: 's1' }),
      vi.fn().mockRejectedValue(forkError),
    )
    await expect(handler.handleSessionMessage(
      msg('session.fork', { srcSessionId: 'src1', fromPiEntryId: 'entry1', includeFrom: true }),
      WS,
    )).rejects.toMatchObject({ code: MODEL_NOT_CONFIGURED })
    expect(cap.replies).toHaveLength(0)
  })

  it('create: 非 MODEL_NOT_CONFIGURED 错误 → rethrow（走 server.ts 统一 handler_error）', async () => {
    const otherError = new Error('pi spawn failed')
    const { cap, handler } = makeErrCodeHandler(vi.fn().mockRejectedValue(otherError))
    // 非 MODEL_NOT_CONFIGURED 错误应向上抛出（不被 handler 吞掉）
    await expect(
      handler.handleSessionMessage(
        msg('session.create', { cwd: '/repo', label: 'repo' }),
        WS,
      ),
    ).rejects.toThrow('pi spawn failed')
    // handler 自身不 sendError（由 server.ts 统一 catch 处理）
    expect(cap.errors).toHaveLength(0)
  })
})

// u-h4/P4-1 回归锁（timeout-audit-hygiene-batch §3.4）：trash 失败时 delete case 不吞错误、
// 不 reply 成功——错误向上抛给 server.ts handleMessage 外层统一 catch → sendError
//（e.code ?? 'handler_error'），handler 内不加 try/catch（设计 P4-1 判定：外层收尾已存在）。
describe('u-h4: session.delete trash 失败错误通道', () => {
  it('delete: sessionService.delete throw（移废纸篓失败）→ rethrow 不吞、不 reply session.deleted', async () => {
    const trashError = new Error(
      '移入废纸篓失败（Finder 未在 5s 内响应或命令失败）。文件已保留在原位置，未做任何删除：/s/abc.jsonl。👉 稍后重试删除；或手动在访达中将该文件拖入废纸篓。',
    )
    const { cap, handler } = makeErrCodeHandler(
      vi.fn().mockResolvedValue({ id: 's1' }),
      undefined,
      vi.fn().mockRejectedValue(trashError),
    )
    await expect(
      handler.handleSessionMessage(msg('session.delete', { sessionId: 'del-1' }), WS),
    ).rejects.toThrow('移入废纸篓失败')
    // 关键：失败时绝不 reply session.deleted（否则前端误判删除成功）
    expect(cap.replies).toHaveLength(0)
    // handler 自身不 sendError——sendError 由 server.ts 外层统一收尾负责
    expect(cap.errors).toHaveLength(0)
  })
})

// ════════════════ chat-log 三入口：notice.append / client.ack / body.subscribe ════════════════
describe('SessionMessageHandler —— chat-log 三入口路由', () => {
  const handlerSend = (h: SessionMessageHandler, m: ClientMessage) => h.handleSessionMessage(m, WS)

  function makeChatLogHandler(opts: {
    chatLog?: Record<string, unknown>
    messageBus?: Record<string, unknown> | null
    sessionOverrides?: Record<string, ReturnType<typeof vi.fn>>
  } = {}) {
    const { ctx, cap, handler } = makeImageHandler(opts.sessionOverrides)
    const bus = opts.messageBus === null
      ? undefined
      : { publish: vi.fn(), acknowledge: vi.fn(), subscribeBody: vi.fn(), ...opts.messageBus }
    ;(ctx as unknown as Record<string, unknown>).messageBus = bus
    const chatLog = opts.chatLog ?? {
      hasTailState: vi.fn(() => true),
      watermark: vi.fn(() => 7),
      blockText: vi.fn(() => ({ type: 'thinking', text: 'body-text', closed: false })),
    }
    ;(ctx.sessionService as unknown as Record<string, unknown>).chatLog = chatLog
    return { ctx, cap, handler, bus, chatLog }
  }

  it('notice.append：kind 非 mobile-action → invalid_payload（越权帧显式拒绝）', async () => {
    const { cap, handler } = makeChatLogHandler()
    await handler.handleSessionMessage(msg('notice.append', { sessionId: 's1', kind: 'turn-stopped', text: 'x' }), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({ code: 'invalid_payload', details: { sessionId: 's1' } })
  })

  it('notice.append：text 缺失/超限 → NOTICE_APPEND_TOO_LARGE', async () => {
    const { cap, handler } = makeChatLogHandler()
    await handler.handleSessionMessage(msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: 'x'.repeat(64 * 1024 + 1) }), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0].code).toBe('notice_append_too_large')
  })

  it('notice.append：details 不可序列化 / 超限 → invalid_payload / NOTICE_APPEND_TOO_LARGE', async () => {
    const unserializable = makeChatLogHandler()
    await handlerSend(unserializable.handler, msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: 'x', details: { big: 1n } }))
    expect(unserializable.cap.errors[0].code).toBe('invalid_payload')

    const tooLarge = makeChatLogHandler()
    await handlerSend(tooLarge.handler, msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: 'x', details: { blob: 'y'.repeat(16 * 1024 + 1) } }))
    expect(tooLarge.cap.errors[0].code).toBe('notice_append_too_large')
  })

  it('notice.append：尾读未就绪 → NOTICE_APPEND_LOG_UNAVAILABLE；bus 缺失 → notice_append_unsupported', async () => {
    const noTail = makeChatLogHandler({ chatLog: { hasTailState: vi.fn(() => false) } })
    await handlerSend(noTail.handler, msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: 'x' }))
    expect(noTail.cap.errors[0].code).toBe('notice_append_log_unavailable')

    const noBus = makeChatLogHandler({ messageBus: null })
    await handlerSend(noBus.handler, msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: 'x' }))
    expect(noBus.cap.errors[0].code).toBe('notice_append_unsupported')
  })

  it('notice.append：成功 → bus 发布 notice 帧 + 回执携带 key/afterOrdinal', async () => {
    const { cap, handler, bus } = makeChatLogHandler()
    await handlerSend(handler, msg('notice.append', { sessionId: 's1', kind: 'mobile-action', text: '已停止子代理', details: { action: 'stop' } }))
    expect(cap.errors).toHaveLength(0)
    expect(bus!.publish).toHaveBeenCalledWith('s1', expect.objectContaining({
      type: 'message.notice',
      payload: expect.objectContaining({ sessionId: 's1', kind: 'mobile-action', text: '已停止子代理', afterOrdinal: 7 }),
    }))
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'notice.append',
      payload: { sessionId: 's1', afterOrdinal: 7 },
    })
    expect(String((cap.replies[0]!.payload as { key?: unknown }).key)).toMatch(/^n-/)
  })

  it('client.ack：转发 bus.acknowledge(sessionId, watermark, ws)，无 reply', async () => {
    const { cap, handler, bus } = makeChatLogHandler()
    await handlerSend(handler, msg('client.ack', { sessionId: 's1', watermark: 42 }))
    expect(bus!.acknowledge).toHaveBeenCalledWith('s1', 42, WS)
    expect(cap.replies).toHaveLength(0)
    expect(cap.errors).toHaveLength(0)
  })

  it('body.subscribe：回块正文全量体并登记连接级 body 订阅', async () => {
    const { cap, handler, bus } = makeChatLogHandler()
    await handlerSend(handler, msg('body.subscribe', { sessionId: 's1', key: 'k-1', contentIndex: 2 }))
    expect(bus!.subscribeBody).toHaveBeenCalledWith('s1', WS, 'k-1', 2)
    expect(cap.replies[0]).toMatchObject({
      id: 'm1',
      type: 'body.subscribe',
      payload: { sessionId: 's1', key: 'k-1', contentIndex: 2, type: 'thinking', from: 0, text: 'body-text', closed: false },
    })
  })
})

// ══════════ session.getSubagentStreamState：单键 subagentId 读取 ══════════
describe('session.getSubagentStreamState — payload { sessionId, subagentId }', () => {
  function makeStreamStateHandler() {
    const getSubagentStreamState = vi.fn().mockReturnValue({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    return { ...makeHandler({ getSubagentStreamState }), getSubagentStreamState }
  }

  it('payload 携带 subagentId → 直传 sessionService', async () => {
    const { handler, getSubagentStreamState } = makeStreamStateHandler()
    await handler.handleSessionMessage(msg('session.getSubagentStreamState', { sessionId: 's1', subagentId: 'sa-new' }), WS)
    expect(getSubagentStreamState).toHaveBeenCalledWith('s1', 'sa-new')
  })
})

// ── background-task output watch（并簇：订阅 refCount + handler RPC）────────

describe('background-task output watch（并簇）', () => {
const SID = 'sess-bg-watch'
const OTHER_SID = 'sess-bg-watch-other'
const TASK_ID = 'bt-20261215-aaaaaa'
const OUTPUT_FILE = '/tmp/fake-bg/task.log'
const STARTED_AT = 1_700_000_000_000

function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID,
    pid: 12345,
    command: 'for i in 1 2 3; do echo line-$i; sleep 1; done',
    outputFile: OUTPUT_FILE,
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: 999,
    sessionId: SID,
    ...overrides,
  }
}

type FakeWatcherRig = {
  watcher: BackgroundTaskOutputWatcher
  active: Map<string, string>
  watchCalls: Array<{ sessionId: string; taskId: string; outputFile: string }>
  unwatchCalls: Array<{ sessionId: string; taskId: string }>
  unwatchSessionCalls: string[]
  mountResult: { value: boolean }
}

function makeFakeWatcher(): FakeWatcherRig {
  const active = new Map<string, string>()
  const watchCalls: FakeWatcherRig['watchCalls'] = []
  const unwatchCalls: FakeWatcherRig['unwatchCalls'] = []
  const unwatchSessionCalls: string[] = []
  const mountResult = { value: true }
  const key = (sid: string, tid: string): string => `${sid}\u0000${tid}`
  const watcher: BackgroundTaskOutputWatcher = {
    watch: vi.fn((sid: string, tid: string, file: string) => {
      watchCalls.push({ sessionId: sid, taskId: tid, outputFile: file })
      if (!mountResult.value) return false
      active.set(key(sid, tid), file)
      return true
    }),
    unwatch: vi.fn((sid: string, tid: string) => {
      unwatchCalls.push({ sessionId: sid, taskId: tid })
      active.delete(key(sid, tid))
    }),
    unwatchSession: vi.fn((sid: string) => {
      unwatchSessionCalls.push(sid)
      for (const k of [...active.keys()]) {
        if (k.startsWith(`${sid}\u0000`)) active.delete(k)
      }
    }),
    isWatching: vi.fn((sid: string, tid: string) => active.has(key(sid, tid))),
  }
  return { watcher, active, watchCalls, unwatchCalls, unwatchSessionCalls, mountResult }
}

/** 组装 service：listTasks spy 返回给定条目（零真实 fs）。 */
function makeService(entries: BackgroundTaskRegistryEntry[]) {
  const onTasksChanged = vi.fn()
  const service = new BackgroundTaskService({ onTasksChanged, piAgentDir: '/nonexistent-agent-dir-for-unit-test' })
  let current = entries
  const listSpy = vi.spyOn(service, 'listTasks').mockImplementation(() => ({ entries: current, corrupted: false }))
  return {
    service,
    onTasksChanged,
    setEntries: (next: BackgroundTaskRegistryEntry[]) => {
      current = next
    },
    listSpy,
  }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BackgroundTaskService.outputWatch refCount 与生命周期', () => {
  it('首个订阅挂 watcher（outputFile 取 registry 条目）；再次订阅 refCount+1 不新建；归零才 unwatch', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)

    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID, outputFile: OUTPUT_FILE }])

    // 第二订阅方（split mode 多 panel）：refCount+1，不新建 watcher
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toHaveLength(1)

    // 第一次退订：仍有订阅方 → watching 保持 true，不关 watcher
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(true)
    expect(rig.unwatchCalls).toHaveLength(0)

    // 归零：关闭 watcher，回 watching=false
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])

    // 幂等：无订阅再退订 → false
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(1)
  })

  it('条目不存在 / 已终态（exited / orphaned）→ watching=false 且不挂 watcher', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)

    setEntries([makeEntry({ state: 'exited', exitCode: 0, reason: 'natural' })])
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    setEntries([makeEntry({ state: 'orphaned' })])
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)
  })

  it('watcher 未注入 / 挂载失败（输出文件不可挂）→ watching=false，不残留订阅', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    // 未注入
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)

    service.setOutputFileWatcher(rig.watcher)
    rig.mountResult.value = false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(1)
    // 未入表：随后的退订幂等 false，不产生 unwatch 调用
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(0)
  })

  it('watcher 被拆（error / 文件被删）后再订阅 = 重挂边沿；重挂失败拆订阅', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    rig.active.clear() // 模拟 watcher 因 error / 文件被删被关闭

    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toHaveLength(2)

    rig.active.clear()
    rig.mountResult.value = false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    // 重挂失败即拆订阅（下次订阅边沿再试）
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })

  it('exit 边沿：checkForChanges 后已终态任务的订阅释放 + watcher 关闭（B3）', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)

    // 退出前：条目仍 running → 订阅保留
    service.checkForChanges()
    expect(rig.unwatchCalls).toHaveLength(0)

    // 退出：registry 终态 → checkForChanges 的 reap 释放订阅并关 watcher
    setEntries([makeEntry({ state: 'exited', exitCode: 0, reason: 'natural' })])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
    expect(rig.active.size).toBe(0)
    // 终态后订阅（抽屉重开）→ watching=false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })

  it('exit 边沿：条目从 registry 消失（LRU 淘汰 / 损坏清表）同样释放订阅', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)

    setEntries([])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
  })

  it('session 删除：unwatch(sid) 释放该 session 全部订阅 + unwatchSession；其他 session 不动', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry(), makeEntry({ taskId: 'bt-2', sessionId: OTHER_SID })])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(service.outputWatch(OTHER_SID, 'bt-2')).toBe(true)
    setEntries([makeEntry(), makeEntry({ taskId: 'bt-2', sessionId: OTHER_SID })])

    service.unwatch(SID)
    expect(rig.unwatchSessionCalls).toEqual([SID])
    expect(rig.active.has(`${OTHER_SID}\u0000bt-2`)).toBe(true)
    expect(rig.active.has(`${SID}\u0000${TASK_ID}`)).toBe(false)
  })

  it('dispose 清空全部订阅并关 watcher', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    service.dispose()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })
})

// ── handler RPC（E12）──────────────────────────────────────────────────────

type CapturedReply = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function makeHandler(port: Record<string, unknown> | undefined) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sessionService: port ? { backgroundTasks: port } : {},
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return { handler, replies, errors }
}

function msg(type: string, payload: Record<string, unknown>, id = 'm-1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

describe('SessionMessageHandler backgroundTask.outputWatch / outputUnwatch（E12）', () => {
  it('routes 认领两 RPC（handles 清单含新消息）', () => {
    const { handler } = makeHandler(undefined)
    expect(handler.handles).toContain('backgroundTask.outputWatch')
    expect(handler.handles).toContain('backgroundTask.outputUnwatch')
  })

  it('outputWatch：转发 service.outputWatch，回 backgroundTask.outputWatchResult{sessionId,taskId,watching}', async () => {
    const outputWatch = vi.fn(() => true)
    const { handler, replies, errors } = makeHandler({ outputWatch, outputUnwatch: vi.fn(() => false) })
    await handler.handleSessionMessage(msg('backgroundTask.outputWatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(outputWatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputWatchResult', payload: { sessionId: SID, taskId: TASK_ID, watching: true } },
    ])
  })

  it('outputUnwatch：转发 service.outputUnwatch，回 backgroundTask.outputUnwatchResult（watching=false）', async () => {
    const outputUnwatch = vi.fn(() => false)
    const { handler, replies } = makeHandler({ outputWatch: vi.fn(() => true), outputUnwatch })
    await handler.handleSessionMessage(msg('backgroundTask.outputUnwatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(outputUnwatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputUnwatchResult', payload: { sessionId: SID, taskId: TASK_ID, watching: false } },
    ])
  })

  it('端口缺省 → background_task_unsupported（与既有三 RPC 同口径）', async () => {
    const { handler, errors, replies } = makeHandler(undefined)
    await handler.handleSessionMessage(msg('backgroundTask.outputWatch', { sessionId: SID, taskId: TASK_ID }), WS)
    await handler.handleSessionMessage(msg('backgroundTask.outputUnwatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(replies).toHaveLength(0)
    expect(errors.map((e) => e.code)).toEqual(['background_task_unsupported', 'background_task_unsupported'])
    expect(errors[0].details).toEqual({ sessionId: SID })
  })
})

})
