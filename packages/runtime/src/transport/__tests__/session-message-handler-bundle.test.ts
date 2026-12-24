import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SessionMessageHandler } from '../session-message-handler.js'
import type { SessionHandlerContext } from '../session-message-handler.js'
import { BackgroundTaskService, type BackgroundTaskOutputWatcher } from '../../services/background-task/background-task-service.js'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { DELIVERY_PREVIEW_MAX_CHARS } from '@taiji/shared'
import type { ClientMessage, ServerMessage } from '@taiji/shared'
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
// ← test/background-task-output-watch.test.ts（BackgroundTaskService.outputWatch refCount 与 SessionMessageHandler 接线并簇；重名顶层标识符加 _m1；双方零 vi.mock）
// ======================================================================
const SID_m1 = 'sess-bg-watch'
const OTHER_SID_m1 = 'sess-bg-watch-other'
const TASK_ID_m1 = 'bt-20261215-aaaaaa'
const OUTPUT_FILE_m1 = '/tmp/fake-bg/task.log'
const STARTED_AT_m1 = 1_700_000_000_000

function makeEntry_m1(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID_m1,
    pid: 12345,
    command: 'for i in 1 2 3; do echo line-$i; sleep 1; done',
    outputFile: OUTPUT_FILE_m1,
    startedAt: STARTED_AT_m1,
    state: 'running',
    ownerPiPid: 999,
    sessionId: SID_m1,
    ...overrides,
  }
}

type FakeWatcherRig_m1 = {
  watcher: BackgroundTaskOutputWatcher
  active: Map<string, string>
  watchCalls: Array<{ sessionId: string; taskId: string; outputFile: string }>
  unwatchCalls: Array<{ sessionId: string; taskId: string }>
  unwatchSessionCalls: string[]
  mountResult: { value: boolean }
}

function makeFakeWatcher_m1(): FakeWatcherRig_m1 {
  const active = new Map<string, string>()
  const watchCalls: FakeWatcherRig_m1['watchCalls'] = []
  const unwatchCalls: FakeWatcherRig_m1['unwatchCalls'] = []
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
function makeService_m1(entries: BackgroundTaskRegistryEntry[]) {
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
    const rig = makeFakeWatcher_m1()
    const { service } = makeService_m1([makeEntry_m1()])
    service.setOutputFileWatcher(rig.watcher)

    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    expect(rig.watchCalls).toEqual([{ sessionId: SID_m1, taskId: TASK_ID_m1, outputFile: OUTPUT_FILE_m1 }])

    // 第二订阅方（split mode 多 panel）：refCount+1，不新建 watcher
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    expect(rig.watchCalls).toHaveLength(1)

    // 第一次退订：仍有订阅方 → watching 保持 true，不关 watcher
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(true)
    expect(rig.unwatchCalls).toHaveLength(0)

    // 归零：关闭 watcher，回 watching=false
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID_m1, taskId: TASK_ID_m1 }])

    // 幂等：无订阅再退订 → false
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(1)
  })

  it('条目不存在 / 已终态（exited / orphaned）→ watching=false 且不挂 watcher', () => {
    const rig = makeFakeWatcher_m1()
    const { service, setEntries } = makeService_m1([])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)

    setEntries([makeEntry_m1({ state: 'exited', exitCode: 0, reason: 'natural' })])
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    setEntries([makeEntry_m1({ state: 'orphaned' })])
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)
  })

  it('watcher 未注入 / 挂载失败（输出文件不可挂）→ watching=false，不残留订阅', () => {
    const rig = makeFakeWatcher_m1()
    const { service } = makeService_m1([makeEntry_m1()])
    // 未注入
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)

    service.setOutputFileWatcher(rig.watcher)
    rig.mountResult.value = false
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.watchCalls).toHaveLength(1)
    // 未入表：随后的退订幂等 false，不产生 unwatch 调用
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(0)
  })

  it('watcher 被拆（error / 文件被删）后再订阅 = 重挂边沿；重挂失败拆订阅', () => {
    const rig = makeFakeWatcher_m1()
    const { service } = makeService_m1([makeEntry_m1()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    rig.active.clear() // 模拟 watcher 因 error / 文件被删被关闭

    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    expect(rig.watchCalls).toHaveLength(2)

    rig.active.clear()
    rig.mountResult.value = false
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    // 重挂失败即拆订阅（下次订阅边沿再试）
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
  })

  it('exit 边沿：checkForChanges 后已终态任务的订阅释放 + watcher 关闭（B3）', () => {
    const rig = makeFakeWatcher_m1()
    const { service, setEntries } = makeService_m1([makeEntry_m1()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID_m1)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)

    // 退出前：条目仍 running → 订阅保留
    service.checkForChanges()
    expect(rig.unwatchCalls).toHaveLength(0)

    // 退出：registry 终态 → checkForChanges 的 reap 释放订阅并关 watcher
    setEntries([makeEntry_m1({ state: 'exited', exitCode: 0, reason: 'natural' })])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID_m1, taskId: TASK_ID_m1 }])
    expect(rig.active.size).toBe(0)
    // 终态后订阅（抽屉重开）→ watching=false
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(false)
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
  })

  it('exit 边沿：条目从 registry 消失（LRU 淘汰 / 损坏清表）同样释放订阅', () => {
    const rig = makeFakeWatcher_m1()
    const { service, setEntries } = makeService_m1([makeEntry_m1()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID_m1)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)

    setEntries([])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID_m1, taskId: TASK_ID_m1 }])
  })

  it('session 删除：unwatch(sid) 释放该 session 全部订阅 + unwatchSession；其他 session 不动', () => {
    const rig = makeFakeWatcher_m1()
    const { service, setEntries } = makeService_m1([makeEntry_m1(), makeEntry_m1({ taskId: 'bt-2', sessionId: OTHER_SID_m1 })])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    expect(service.outputWatch(OTHER_SID_m1, 'bt-2')).toBe(true)
    setEntries([makeEntry_m1(), makeEntry_m1({ taskId: 'bt-2', sessionId: OTHER_SID_m1 })])

    service.unwatch(SID_m1)
    expect(rig.unwatchSessionCalls).toEqual([SID_m1])
    expect(rig.active.has(`${OTHER_SID_m1}\u0000bt-2`)).toBe(true)
    expect(rig.active.has(`${SID_m1}\u0000${TASK_ID_m1}`)).toBe(false)
  })

  it('dispose 清空全部订阅并关 watcher', () => {
    const rig = makeFakeWatcher_m1()
    const { service } = makeService_m1([makeEntry_m1()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID_m1, TASK_ID_m1)).toBe(true)
    service.dispose()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID_m1, taskId: TASK_ID_m1 }])
    expect(service.outputUnwatch(SID_m1, TASK_ID_m1)).toBe(false)
  })
})

// ── handler RPC（E12）──────────────────────────────────────────────────────

type CapturedReply_m1 = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError_m1 = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function makeHandler_m1(port: Record<string, unknown> | undefined) {
  const replies: CapturedReply_m1[] = []
  const errors: CapturedError_m1[] = []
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

function msg_m1(type: string, payload: Record<string, unknown>, id = 'm-1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS_m1 = {} as never

describe('SessionMessageHandler backgroundTask.outputWatch / outputUnwatch（E12）', () => {
  it('routes 认领两 RPC（handles 清单含新消息）', () => {
    const { handler } = makeHandler_m1(undefined)
    expect(handler.handles).toContain('backgroundTask.outputWatch')
    expect(handler.handles).toContain('backgroundTask.outputUnwatch')
  })

  it('outputWatch：转发 service.outputWatch，回 backgroundTask.outputWatchResult{sessionId,taskId,watching}', async () => {
    const outputWatch = vi.fn(() => true)
    const { handler, replies, errors } = makeHandler_m1({ outputWatch, outputUnwatch: vi.fn(() => false) })
    await handler.handleSessionMessage(msg_m1('backgroundTask.outputWatch', { sessionId: SID_m1, taskId: TASK_ID_m1 }), WS_m1)
    expect(outputWatch).toHaveBeenCalledWith(SID_m1, TASK_ID_m1)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputWatchResult', payload: { sessionId: SID_m1, taskId: TASK_ID_m1, watching: true } },
    ])
  })

  it('outputUnwatch：转发 service.outputUnwatch，回 backgroundTask.outputUnwatchResult（watching=false）', async () => {
    const outputUnwatch = vi.fn(() => false)
    const { handler, replies } = makeHandler_m1({ outputWatch: vi.fn(() => true), outputUnwatch })
    await handler.handleSessionMessage(msg_m1('backgroundTask.outputUnwatch', { sessionId: SID_m1, taskId: TASK_ID_m1 }), WS_m1)
    expect(outputUnwatch).toHaveBeenCalledWith(SID_m1, TASK_ID_m1)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputUnwatchResult', payload: { sessionId: SID_m1, taskId: TASK_ID_m1, watching: false } },
    ])
  })

  it('端口缺省 → background_task_unsupported（与既有三 RPC 同口径）', async () => {
    const { handler, errors, replies } = makeHandler_m1(undefined)
    await handler.handleSessionMessage(msg_m1('backgroundTask.outputWatch', { sessionId: SID_m1, taskId: TASK_ID_m1 }), WS_m1)
    await handler.handleSessionMessage(msg_m1('backgroundTask.outputUnwatch', { sessionId: SID_m1, taskId: TASK_ID_m1 }), WS_m1)
    expect(replies).toHaveLength(0)
    expect(errors.map((e) => e.code)).toEqual(['background_task_unsupported', 'background_task_unsupported'])
    expect(errors[0].details).toEqual({ sessionId: SID_m1 })
  })
})
