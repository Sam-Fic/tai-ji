/**
 * delivery.* 四 RPC + session.delivery state topic 装配测试（投递所有权内核 u3a；设计 §3.3
 * D5/D7/D9②、§3.4 错误规格表、§4 V5 断连重连重放）。
 *
 * 覆盖：
 * - handles/routes 认领 delivery.submit / cancel / drain / resync（协议配对用例面）
 * - submit：reply 形态（clientUuid + 帧四态之一 + lane）+ 帧发布（条目可见、preview 剥投递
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
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SessionMessageHandler, type SessionHandlerContext } from '../session-message-handler.js'
import { DELIVERY_PREVIEW_MAX_CHARS } from '@taiji/shared'
import { SessionDeliveryTopic, deliveryPreview, stripDeliveryMarkers } from '../session-delivery-topic.js'
import {
  createSessionDeliveryRegistry,
  type SessionDeliveryDeps,
  type SessionDeliveryRegistry,
} from '../../services/session/session-delivery-registry.js'
import { MessageBus, topicOf } from '../../services/message-bus/message-bus.js'
import type { BusClient } from '../../services/message-bus/types.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import type { IPiEngine } from '../../services/ports/pi-engine.js'
import type { SkillInjector, SkillInjectionResult } from '../../services/session/skill-injector.js'
import type { DeliveryHandleV2 } from '@zhushanwen/session-delivery'
import type { ClientMessage, ServerMessage } from '@taiji/shared'

// ── 常量 / 装置 ───────────────────────────────────────────────────

const SID = 'sess-delivery-1'
const SID_UNKNOWN = 'sess-delivery-unknown'
const UUID_A = 'u-11111111-1111-4111-8111-111111111111'
const UUID_B = 'u-22222222-2222-4222-8222-222222222222'
const UUID_C = 'u-33333333-3333-4333-8333-333333333333'
const UUID_UNKNOWN = 'u-99999999-9999-4999-8999-999999999999'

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
    onEvent: vi.fn(() => () => {}),
  }
  const bus = new MessageBus()
  const sent: ServerMessage[] = []
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === SID ? session : undefined),
    ensureActive: async () => piClient as unknown as IPiEngine,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => bus,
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
    sessionService: { sendMessage: sendMessageSpy, getSession: vi.fn(() => session) } as unknown as SessionHandlerContext['sessionService'],
    nextPushId: vi.fn(() => {
      pushSeq += 1
      return `push-${pushSeq}`
    }),
    broadcastSessionList: vi.fn(),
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
    flush: async () => {
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
    },
    frames,
    lastFrame: () => frames()[frames().length - 1],
    frameUuids: () => {
      const entries = frames()[frames().length - 1]?.payload.entries ?? []
      return entries.map((e) => e.clientUuid)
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
  it('idle session：reply {clientUuid, state=queued, lane=direct} + 帧含该条目（lane=direct）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT, clientUuid: UUID_A }),
      WS,
    )

    expect(h.errors).toHaveLength(0)
    expect(replyOf(h, 'delivery.submit')).toEqual({ clientUuid: UUID_A, state: 'queued', lane: 'direct' })
    // 用户可见断言：队列区唯一数据源帧里出现该条目（clientUuid = 乐观气泡 id，可 morph/可撤）
    expect(frameEntries(h)).toEqual([{ clientUuid: UUID_A, preview: expect.any(String), state: 'queued', lane: 'direct' }])
  })

  it('preview = 展示派生视图：剥除投递标记（双形态）+ 按 DELIVERY_PREVIEW_MAX_CHARS 截断，禁止当全文', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT, clientUuid: UUID_A }),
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
      msg('delivery.submit', { sessionId: SID, content: 'hello', clientUuid: UUID_A }),
      WS,
    )
    expect(frameEntries(h)[0]?.state).toBe('queued')

    await h.flush() // 内核 port.send 受理完成 → in-flight
    expect(h.promptFn).toHaveBeenCalledTimes(1)
    expect(frameEntries(h)[0]?.state).toBe('in-flight')
  })

  it('持有态（compacting 中）：lane=queued + state=queued（V9 队列态可撤的帧形态）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello', clientUuid: UUID_A }),
      WS,
    )

    expect(replyOf(h, 'delivery.submit')).toEqual({ clientUuid: UUID_A, state: 'queued', lane: 'queued' })
    expect(frameEntries(h)[0]).toEqual({ clientUuid: UUID_A, preview: 'hello', state: 'queued', lane: 'queued' })
  })

  it('生成中（generating）：lane=steer（lane 判定单一实现归 runtime 内核，D1）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: 'hello', clientUuid: UUID_A }),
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
      msg('delivery.submit', { sessionId: SID, content: 'hello', clientUuid: UUID_A }),
      WS,
    )

    expect(h.sendMessageSpy).toHaveBeenCalledWith(SID, 'hello', undefined, UUID_A)
    expect(replyOf(h, 'delivery.submit')).toMatchObject({ clientUuid: UUID_A })
  })

  it('hook 否决 → error envelope（message_blocked，带请求 id）+ 零受理（帧无条目、无 reply）', async () => {
    const h = makeHarness({
      sendMessage: vi.fn(async () => ({ blocked: true })),
    })
    subscribeLive(h)

    await h.handler.handleSessionMessage(
      msg('delivery.submit', { sessionId: SID, content: '被拦的消息', clientUuid: UUID_A }, 'req-blocked'),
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
      msg('delivery.submit', { sessionId: SID, content: 'hello', clientUuid: UUID_A }),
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

describe('帧数据源 = 内核派生视图（D9②：cancelled 不映射 / tombstone 不泄漏）', () => {
  it('活跃全量 + delivered 映射 + cancelled 不映射（真实内核三态同帧）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    for (const [uuid, content] of [[UUID_A, 'msg-A'], [UUID_B, 'msg-B'], [UUID_C, 'msg-C']] as const) {
      await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content, clientUuid: uuid }), WS)
    }
    // A → cancelled（queued 本地撤销）；B → delivered（送达回执，直接经内核句柄驱动）
    expect(h.handle.confirmDelivered(UUID_B)).toBe(true)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_A }), WS)

    const entries = frameEntries(h)
    // 内核派生视图序：活跃条目（FIFO）在前、delivered 窗口在后；cancelled 结构性缺席
    expect(entries.map((e) => [e.clientUuid, e.state])).toEqual([
      [UUID_C, 'queued'],
      [UUID_B, 'delivered'],
    ])
    // tombstone 元数据不泄漏（帧条目字段集 = D5 四字段）
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(['clientUuid', 'lane', 'preview', 'state'])
    expect(h.registry.entries(SID)?.tombstones.map((t) => t.id).sort()).toEqual([UUID_A, UUID_B])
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
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    const handle = registry.getOrCreateDelivery(SID)
    // 真实内核制造 tombstone：queued 提交即本地撤销（full 视图留 cancelled 记录，派生视图不映射）
    registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
    await registry.cancel(SID, UUID_A)

    const projectionSpy = vi.spyOn(handle, 'projection')
    const topic = new SessionDeliveryTopic({ getRegistry: () => registry, getBus: () => bus, nextPushId: () => 'push-t' })
    topic.sync(SID)

    // 派生视图形态锁定：topic 以 projection() 派生视图装配帧（[MF-1-13] 拆名后派生视图专用入口，
    // 存在性判定走 registry.getDelivery 非创建性查询，不触达全量视图）
    expect(projectionSpy).toHaveBeenCalled()
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames).toHaveLength(1)
    // 双视图分流：full 视图有 cancelled tombstone，帧条目为空（cancelled 不映射、不泄漏）
    expect(registry.entries(SID)?.tombstones.map((t) => t.id)).toContain(UUID_A)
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
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    const topic = new SessionDeliveryTopic({ getRegistry: () => registry, getBus: () => bus, nextPushId: () => 'push-t' })
    // 建会即订阅形态：运行时尚不存在，sync 早退、零帧
    topic.sync(SID)
    expect(sent.filter((m) => m.type === 'session.delivery')).toHaveLength(0)

    // 首个 delivery.submit 建运行时 → 创建事件补接线（无需再次 subscribe）→ onChange 发帧
    registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
    await vi.advanceTimersByTimeAsync(1)
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames.length).toBeGreaterThanOrEqual(1)
    expect(frames[frames.length - 1]?.payload.entries.map((e) => e.clientUuid)).toContain(UUID_A)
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
      },
      { inject: vi.fn(async (_c: IPiEngine, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector,
    )
    registry.getOrCreateDelivery(SID)
    // 提交先于 sync（onChange 尚未接线）——首帧只能来自 sync 的全量快照发布
    registry.submit(SID, { content: 'msg-A', clientUuid: UUID_A })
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
    registry.submit(SID, { content: 'msg-B', clientUuid: UUID_B })
    await vi.advanceTimersByTimeAsync(1)
    const frames = sent.filter((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'>[]
    expect(frames.length).toBeGreaterThanOrEqual(2)
    expect(frames[frames.length - 1]?.payload.entries.map((e) => e.clientUuid)).toContain(UUID_B)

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

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B', clientUuid: UUID_B }), WS)

    const snapshot = h.bus.subscribe(SID, h.attachSubscriber())
    const deliveryFrames = snapshot.stateSnapshot.filter((m) => m.type === 'session.delivery')
    expect(deliveryFrames).toHaveLength(1)
    expect((deliveryFrames[0]?.payload as ServerMessage<'session.delivery'>['payload']).entries.map((e) => e.clientUuid)).toEqual([UUID_A, UUID_B])
    // state 类不入 ring：ring 里没有 delivery 帧（重连恢复靠 stateSnapshot 回放而非回放窗口）
    expect(snapshot.snapshot.some((m) => m.type === 'session.delivery')).toBe(false)
  })

  it('session.subscribe reply 的 stateSnapshot 含 delivery 帧（切 session/重连队列区恢复装配侧，V5）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), WS)

    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frame = payload?.stateSnapshot.find((m) => m.type === 'session.delivery') as ServerMessage<'session.delivery'> | undefined
    expect(frame?.payload.entries.map((e) => e.clientUuid)).toEqual([UUID_A])
  })
})

// ── delivery.cancel（V9/V10） ────────────────────────────────────

describe('delivery.cancel（V9/V10：queued 可撤 / 不可撤不谎报）', () => {
  it('queued 撤销成功：cancelled:true + 全文回草稿（剥标记）+ 帧移除该条目', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT, clientUuid: UUID_A }), WS)
    expect(frameUuidsOf(h)).toEqual([UUID_A])

    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_A }), WS)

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
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: rawContent, clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_A }), WS)

    const reply = replyOf(h, 'delivery.cancel')
    expect(reply?.cancelled).toBe(true)
    expect(reply?.content).toBe(rawContent) // 剥标记与连接换行后 = 原文逐字（含尾换行）
    expect(reply?.content).not.toContain('taiji:msg')
  })

  it('不可撤（未知 uuid）：cancelled:false + reason，条目不动（§3.4 反馈面，不谎报成功）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_UNKNOWN }), WS)

    const reply = replyOf(h, 'delivery.cancel')
    expect(reply?.cancelled).toBe(false)
    // reason 为非空人类可读原因（文案 SSOT 在 registry 侧，transport 只透传——不断言具体措辞）
    expect(typeof reply?.reason).toBe('string')
    expect((reply?.reason as string).length).toBeGreaterThan(0)
    expect(reply?.content).toBeUndefined()
    expect(frameUuidsOf(h)).toEqual([UUID_A])
  })
})

// ── delivery.drain（V11 forceQuit） ──────────────────────────────

describe('delivery.drain（V11：全量回收回草稿 + 空条目集帧形态）', () => {
  it('返回全部条目全文（发送序，剥标记）+ 帧 entries: []', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'first', clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'second', clientUuid: UUID_B }), WS)

    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)

    const reply = replyOf(h, 'delivery.drain') as { sessionId: string; entries: { clientUuid: string; content: string }[] }
    expect(reply.sessionId).toBe(SID)
    expect(reply.entries.map((e) => [e.clientUuid, e.content])).toEqual([
      [UUID_A, 'first'],
      [UUID_B, 'second'],
    ])
    expect(reply.entries.every((e) => !e.content.includes('taiji:msg'))).toBe(true)
    // 空条目集形态（稳态帧：队列已清空，renderer 队列区整段隐去）
    expect(frameEntries(h)).toEqual([])
  })
})

// ── delivery.resync（D5：断连重报判重） ──────────────────────────

describe('delivery.resync（D5：判重去重 + 单源恢复）', () => {
  it('deduped 命中已送达条目 + reply 不携带条目（存留状态经帧恢复，防双源分叉）', async () => {
    const h = makeHarness()
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    expect(h.handle.confirmDelivered(UUID_A)).toBe(true) // 送达回执（真实回执链路归 u2 测试）
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, clientUuids: [UUID_A, UUID_UNKNOWN] }), WS)

    const reply = replyOf(h, 'delivery.resync') as { sessionId: string; deduped: string[] }
    expect(reply.sessionId).toBe(SID)
    expect(reply.deduped).toEqual([UUID_A])
    expect(Object.keys(reply)).toEqual(['sessionId', 'deduped']) // 条目权威在帧，reply 不复述
    // 存留条目（delivered 窗口内）经 onChange 帧可见（confirmDelivered 变更单发；
    // resync deduped 全命中无内核变更 → 零新帧，最后一帧即权威派生视图，D4-4）
    expect(frameEntries(h).map((e) => [e.clientUuid, e.state])).toEqual([[UUID_A, 'delivered']])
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
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT, clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, clientUuid: UUID_A }), WS)

    const reply = replyOf(h, 'delivery.peek') as { clientUuid: string; found: boolean; content?: string }
    expect(reply.clientUuid).toBe(UUID_A)
    expect(reply.found).toBe(true)
    // content 剥出站裸标记（单点剥离 stripDeliveryMarkers），preview 截断不适用于全文通道
    expect(reply.content).toBe(stripDeliveryMarkers(MARKED_CONTENT))
  })

  it('peek 未知条目：found:false（条目不在内核活跃集，renderer 提示后放弃预填）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, clientUuid: UUID_UNKNOWN }), WS)

    const reply = replyOf(h, 'delivery.peek') as { clientUuid: string; found: boolean }
    expect(reply).toEqual({ clientUuid: UUID_UNKNOWN, found: false })
  })

  it('edit in-flight 条目（收回命中）：edited:true 透传（重投出站语义归 session-delivery-edit 测试）', async () => {
    const h = makeHarness()
    subscribeLive(h)
    // idle 受理即出站（条目 in-flight）；edit 命中收回路径的收回命中分支：
    // clear_queue 返回含目标槽位文本（mock pi client 可控注入）
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: MARKED_CONTENT, clientUuid: UUID_A }), WS)
    h.piClient.clearQueue.mockImplementation(async () => ({ steering: [MARKED_CONTENT], followUp: [] }) as never)
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, clientUuid: UUID_A, content: 'after' }), WS)

    // handler 契约 = registry outcome 原样 reply（clientUuid + edited）；收回-重投的出站
    // 文本/时序是 registry 内核语义（session-delivery-edit.test.ts 已锁定），此处不重复断言
    const reply = replyOf(h, 'delivery.edit') as { clientUuid: string; edited: boolean }
    expect(reply).toEqual({ clientUuid: UUID_A, edited: true })
  })

  it('字段校验：peek 缺 clientUuid / edit 空 content → invalid_payload（不静默吞）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID }), WS)
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, clientUuid: UUID_A, content: '  ' }), WS)

    expect(h.errors).toHaveLength(2)
    for (const e of h.errors) {
      expect(e.code).toBe('invalid_payload')
      expect(e.details).toMatchObject({ sessionId: SID })
    }
    expect(h.replies.filter((r) => r.type === 'delivery.peek' || r.type === 'delivery.edit')).toHaveLength(0)
  })

  it('registry 未注入：peek / edit 各报 delivery_unsupported（可选注册表防御分支）', async () => {
    const h = makeHarness({ withRegistry: false })
    await h.handler.handleSessionMessage(msg('delivery.peek', { sessionId: SID, clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.edit', { sessionId: SID, clientUuid: UUID_A, content: 'x' }), WS)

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
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    expect(h.frames()).toHaveLength(0)

    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), h.attachSubscriber() as never)
    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frames = payload?.stateSnapshot.filter((m) => m.type === 'session.delivery') ?? []
    expect(frames).toHaveLength(1)
    expect((frames[0] as ServerMessage<'session.delivery'>).payload.entries.map((e) => e.clientUuid)).toEqual([UUID_A])
  })

  it('同一状态变更恰好一帧：submit 受理只产一帧（RPC 入口 sync 幂等重发半边已删）', async () => {
    const h = makeHarness(held)
    subscribeLive(h)
    // 首配空帧走 reply 的 stateSnapshot（bus.subscribe 注册在 sync 发布之后），广播从零起算
    expect(h.frames()).toHaveLength(0)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)

    // 条目创建（内核变更 1 次）→ onChange 恰好 1 帧；旧实现此处 sync 再发一帧 = 双发
    expect(h.frames()).toHaveLength(1)
    expect(frameEntries(h).map((e) => [e.clientUuid, e.state])).toEqual([[UUID_A, 'queued']])
  })

  it('cancel / drain 经 onChange 单发：每次 RPC 应答只随真实内核变更附加一帧', async () => {
    const h = makeHarness(held)
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    expect(h.frames()).toHaveLength(1)

    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_A }), WS)
    // 条目离场（1 次内核变更）→ 1 帧；cancelled:false 分支才零帧
    expect(h.frames()).toHaveLength(2)
    expect(frameEntries(h)).toEqual([])

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B', clientUuid: UUID_B }), WS)
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'C', clientUuid: UUID_C }), WS)
    expect(h.frames()).toHaveLength(4)

    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)
    // 全量回收（1 次内核变更）→ 1 帧空条目集；两条 drain reply 不产生额外帧
    expect(h.frames()).toHaveLength(5)
    expect(frameEntries(h)).toEqual([])
  })

  it('无变更零帧：resync deduped 全命中（无内核变更）→ 零新帧', async () => {
    const h = makeHarness(held)
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    expect(h.handle.confirmDelivered(UUID_A)).toBe(true)
    const beforeResync = h.frames().length
    expect(beforeResync).toBeGreaterThanOrEqual(2) // 创建 + delivered 回执，各自一帧

    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, clientUuids: [UUID_A] }), WS)
    expect(h.frames().length).toBe(beforeResync)
    // reply 照常（判重结果直达），帧面零扰动——「无变更不重发」锁死
    expect(replyOf(h, 'delivery.resync')).toEqual({ sessionId: SID, deduped: [UUID_A] })
  })
})

// ── 防御路径（错误规格 §3.4 / 组合根缺省装配） ────────────────────

describe('delivery 域防御路径', () => {
  it('注册表未注入（测试最小 mock 形态）→ 四 RPC 各报 delivery_unsupported + sessionId', async () => {
    const h = makeHarness({ withRegistry: false })

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'x', clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.cancel', { sessionId: SID, clientUuid: UUID_A }), WS)
    await h.handler.handleSessionMessage(msg('delivery.drain', { sessionId: SID }), WS)
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, clientUuids: [] }), WS)

    expect(h.errors.map((e) => e.code)).toEqual([
      'delivery_unsupported',
      'delivery_unsupported',
      'delivery_unsupported',
      'delivery_unsupported',
    ])
    expect(h.errors[0]?.details?.sessionId).toBe(SID)
    expect(h.replies).toHaveLength(0)
  })

  it('字段校验：submit 缺 clientUuid / resync clientUuids 非数组 → invalid_payload（不静默吞）', async () => {
    const h = makeHarness()

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'x' }), WS)
    await h.handler.handleSessionMessage(msg('delivery.resync', { sessionId: SID, clientUuids: 'oops' }), WS)

    expect(h.errors.map((e) => e.code)).toEqual(['invalid_payload', 'invalid_payload'])
    expect(h.promptFn).not.toHaveBeenCalled() // 非法请求不进内核
  })

  it('releaseDeliveryTopic（session 销毁清理）：解绑后不再发帧；重装收敛到 session.subscribe 唯一入口（D4-4）', async () => {
    const h = makeHarness({ session: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } } })
    subscribeLive(h)

    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'A', clientUuid: UUID_A }), WS)
    const afterSubmit = h.frames().length
    h.handler.releaseDeliveryTopic(SID)

    // 解绑后内核变更（不经 RPC）：不再发帧（订阅已释放）
    h.handle.confirmDelivered(UUID_A)
    expect(h.frames().length).toBe(afterSubmit)

    // delivery.* RPC 不再是装配入口（D4-4）：submit 照常受理、但零帧（无 onChange 订阅）
    await h.handler.handleSessionMessage(msg('delivery.submit', { sessionId: SID, content: 'B', clientUuid: UUID_B }), WS)
    expect(h.errors).toHaveLength(0)
    expect(h.frames().length).toBe(afterSubmit)

    // session.subscribe 重装 + 首配快照发布最新派生视图（自愈，无需外部重新接线）
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), h.attachSubscriber() as never)
    const payload = replyOf(h, 'session.subscribe') as { stateSnapshot: ServerMessage[] } | undefined
    const frames = payload?.stateSnapshot.filter((m) => m.type === 'session.delivery') ?? []
    expect(frames).toHaveLength(1)
    expect(
      (frames[0] as ServerMessage<'session.delivery'>).payload.entries.map((e) => [e.clientUuid, e.state]),
    ).toEqual([
      [UUID_B, 'queued'],
      [UUID_A, 'delivered'],
    ])
  })
})

// ── 纯函数部分（帧 DTO 装配） ───────────────────────────────────────

describe('帧 DTO 装配纯函数', () => {
  it('stripDeliveryMarkers 剥标记 + 紧邻连接换行（shared 唯一实现再导出，草稿恢复/预览共用）', () => {
    expect(stripDeliveryMarkers(`你好\n<!--taiji:msg:11111111-1111-4111-8111-111111111111-->`)).toBe('你好')
    expect(stripDeliveryMarkers(`你好\n<!--taiji:msg:${UUID_A}-->`)).toBe('你好')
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
  return frameEntries(h).map((e) => e.clientUuid)
}
