/**
 * T9（session-summary-channel acceptance）：pendingUi 四口挂钩单测——挂起表四写口
 * （registerRequest / removeRequest(respond) / clearForSession / invalidatePendingForSession）
 * 尾部各发一帧摘要增量 upsert（E 程序 N2）。
 *
 * MF-1 锚点：respond 口曾直调 extensionTimeoutMgr.removeRequest 绕过挂 notify 的
 * server.clearExtensionTimeout（全仓零调用方的死入口）——应答后计数回落不发帧，
 * 后台会话「待回答」标记不熄灭。本测试从真实入口（ExtensionMessageHandler 路由 +
 * 生产同形 ctx 装配）钉住 respond 边沿：ctx.clearExtensionTimeout 薄委托到 server
 * 单点，摘除命中才发（miss = 幂等重复应答零帧）。
 *
 * 装配形态沿用 server-ui-invalidation.test.ts 的最小 mock services 先例；该文件
 * （失效信令闭环）已并入本文件尾段，test-growth files 棘轮。
 */
import type { IConfigService, IModelService, IPluginService, ISessionService } from '../../interfaces.js'
import type { IMessageBus } from '../../services/message-bus/message-bus-interface.js'
import { MessageBus } from '../../services/message-bus/message-bus.js'
import type { IModelConnectionTester } from '../../services/ports/model-connection-tester.js'
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import type { SkillRegistry } from '../../services/skill-registry.js'
import type { SessionSummaryPublisher } from '../../services/session/session-summary-publisher.js'
import { ExtensionTimeoutManager } from '../../services/extension-timeout-manager.js'
import { ExtensionMessageHandler } from '../extension-message-handler.js'
import { RuntimeServer } from '../server.js'
import type { ClientMessage } from '@taiji/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

function makePublisher() {
  return {
    notifySessionChanged: vi.fn(),
    notifySessionsChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    flushAll: vi.fn(),
    notifyArchivesMeta: vi.fn(),
  } as unknown as {
    notifySessionChanged: ReturnType<typeof vi.fn>
    notifySessionsChanged: ReturnType<typeof vi.fn>
    notifySessionRemoved: ReturnType<typeof vi.fn>
    notifySessionsRemoved: ReturnType<typeof vi.fn>
    flushAll: ReturnType<typeof vi.fn>
    notifyArchivesMeta: ReturnType<typeof vi.fn>
  } & SessionSummaryPublisher
}

function makeServer(publisher: SessionSummaryPublisher, rpcClient: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined) {
  const sessionService = {
    listPersistedSessions: vi.fn().mockReturnValue([]),
    getRpcClient: vi.fn().mockReturnValue(rpcClient),
    setOnSessionDestroyed: vi.fn(),
    setOnPlanAborted: vi.fn(),
    restoreSession: vi.fn(),
    create: vi.fn(),
  } as unknown as ISessionService
  const configService = {
    listProviders: vi.fn().mockReturnValue([]),
    getScopedModels: vi.fn().mockReturnValue([]),
    isModelsStoreCorrupted: vi.fn().mockReturnValue(false),
    isInstancesStoreCorrupted: vi.fn().mockReturnValue(false),
    getDefaultModel: vi.fn().mockReturnValue(null),
    setProvider: vi.fn(async () => ({ newDefault: undefined, quotaAutoEnabled: false })),
  } as unknown as IConfigService
  const modelService = {
    attachSupportedLevels: vi.fn((providers: unknown[]) => providers),
    aggregateModelsWithScoped: vi.fn().mockReturnValue([]),
  } as unknown as IModelService
  const server = new RuntimeServer(0, '/mock-project-root', 'token')
  const bus = { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), unsubscribeAll: vi.fn(), clearSession: vi.fn(), forgetSession: vi.fn() }
  server.setMessageBus(bus as unknown as IMessageBus)
  server.setServices(sessionService, configService, modelService, {
    skillRegistry: {} as SkillRegistry,
    providerCredentialResolver: {} as IProviderCredentialResolver,
    connectionTester: {} as IModelConnectionTester,
    summaryPublisher: publisher,
  })
  return { server, sessionService, bus }
}

describe('session 生命周期触发点 → publisher 真实 ctx 闭包（server.ts 装配线覆盖）', () => {
  it('session.create 成功臂：ctx.notifySessionChanged 转发 (id, structural)', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeServer(publisher, undefined)
    ;(sessionService as unknown as { create: ReturnType<typeof vi.fn> }).create.mockResolvedValue({ id: 'sess-new' })
    const ws = { send: vi.fn() } as never
    const handler = (server as unknown as { sessionHandler: { handleSessionMessage(msg: unknown, ws: never): Promise<void> } }).sessionHandler

    await handler.handleSessionMessage({ id: 'm1', type: 'session.create', payload: { name: 'n' } } as never, ws)

    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('sess-new', 'structural')
  })

  it('session.delete 成功臂：ctx.notifySessionRemoved 转发 (id, deleted)', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeServer(publisher, undefined)
    ;(sessionService as unknown as Record<string, ReturnType<typeof vi.fn>>).delete = vi.fn(async () => {})
    const ws = { send: vi.fn() } as never
    const handler = (server as unknown as { sessionHandler: { handleSessionMessage(msg: unknown, ws: never): Promise<void> } }).sessionHandler

    await handler.handleSessionMessage({ id: 'm2', type: 'session.delete', payload: { sessionId: 'sess-gone' } } as never, ws)

    expect(publisher.notifySessionRemoved).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionRemoved).toHaveBeenCalledWith('sess-gone', 'deleted', undefined)
  })

  it('session.deleteByCwd 成功臂：ctx.notifySessionsRemoved 批量转发 (ids, deleteByCwd)', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeServer(publisher, undefined)
    ;(sessionService as unknown as Record<string, ReturnType<typeof vi.fn>>).deleteByCwd = vi.fn(async () => ({ deleted: ['sid-a', 'sid-b'] }))
    const ws = { send: vi.fn() } as never
    const handler = (server as unknown as { sessionHandler: { handleSessionMessage(msg: unknown, ws: never): Promise<void> } }).sessionHandler

    await handler.handleSessionMessage({ id: 'm3', type: 'session.deleteByCwd', payload: { cwd: '/mock-cwd' } } as never, ws)

    expect(publisher.notifySessionsRemoved).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionsRemoved).toHaveBeenCalledWith(['sid-a', 'sid-b'], 'deleteByCwd')
  })
})

/** 生产同形 ExtensionMessageHandler ctx：clearExtensionTimeout / publishUiRequestsResolved
 *  薄委托 server 单点（server-routes.ts 装配形态镜像）。 */
function makeExtensionHandler(server: RuntimeServer, sessionService: ISessionService) {
  const sendError = vi.fn()
  const handler = new ExtensionMessageHandler({
    send: vi.fn(),
    reply: vi.fn(),
    sendError,
    sessionService,
    extensionService: undefined,
    extensionTimeoutMgr: new ExtensionTimeoutManager(),
    clearExtensionTimeout: (requestId) => server.clearExtensionTimeout(requestId),
    publishUiRequestsResolved: (sessionId, requestIds, reason) => server.publishUiRequestsResolved(sessionId, requestIds, reason),
  })
  return { handler, sendError }
}

function uiResponseMsg(sessionId: string, requestId: string): ClientMessage {
  return { type: 'extension.ui_response', id: 'resp-1', payload: { sessionId, requestId, method: 'select', result: { option: 'a' } } } as unknown as ClientMessage
}

describe('pendingUi 四口挂钩（T9 / E 程序 N2）——四边沿各发一帧摘要 upsert', () => {
  it('① 登记口 registerRequest：登记即发（计数 0→1）', () => {
    const publisher = makePublisher()
    const { server } = makeServer(publisher, undefined)

    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
    expect(server.getPendingUiRequests('s1')).toHaveLength(1)
  })

  it('② 应答口 respond（MF-1 修复锚点）：ui_response 经 server.clearExtensionTimeout 摘除命中即发（计数 →0）', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    const { handler } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    // 摘除真实发生（server 挂起表回落空）+ 摘除命中发帧
    expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('req-1', { option: 'a' }, 'select')
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
  })

  it('②b 应答口幂等 miss：重复应答（表已空）不重复发帧，且回 unknown_request 错不写 pi', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService, bus } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    const { handler, sendError } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)
    publisher.notifySessionChanged.mockClear()
    bus.publish.mockClear()
    client.sendExtensionUiResponse.mockClear()
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(publisher.notifySessionChanged).not.toHaveBeenCalled()
    // 迟到提交显式回错（mobile-pending-reconcile 窗口 2 落定案）：不再静默写 pi、不发终结帧
    expect(sendError).toHaveBeenCalledTimes(1)
    expect(sendError.mock.calls[0]?.[1]).toBe('extension_response_unknown_request')
    expect(client.sendExtensionUiResponse).not.toHaveBeenCalled()
    expect(bus.publish).not.toHaveBeenCalled()
  })

  it('②c 应答口 error 分支（无活跃 client）：同样经摘除口发帧（挂起表不残留），并发布终结帧同步另一侧壳', async () => {
    const publisher = makePublisher()
    const { server, sessionService, bus } = makeServer(publisher, undefined) // getRpcClient → undefined
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    const { handler, sendError } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
    // 单数据源 = 挂起表：表摘除即广播终结帧（另一侧壳同步收起）
    expect(bus.publish).toHaveBeenCalledTimes(1)
    const frame = bus.publish.mock.calls[0]?.[1] as { type: string; payload: Record<string, unknown> }
    expect(frame.payload).toEqual({ sessionId: 's1', requestIds: ['req-1'], reason: 'respond-undelivered' })
    // 无活跃 client = pi 不可达：错误码必须落在应答拒绝词表内（否则客户端乐观态不回滚）
    expect(sendError).toHaveBeenCalledTimes(1)
    expect(sendError.mock.calls[0]?.[1]).toBe('extension_response_send_failed')
  })

  it('③ 失效口 invalidatePendingForSession：摘清单非空才发；空表重入零帧', () => {
    const publisher = makePublisher()
    const { server } = makeServer(publisher, undefined)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    server.invalidatePendingUiRequests('s1', 'turn-aborted')
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')

    server.invalidatePendingUiRequests('s1', 'turn-aborted')
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1) // 空清单不发（N2 第四口守卫）
  })

  it('⑤ plan-aborted 回调接线：sessionService.setOnPlanAborted 回调 → invalidatePendingUiRequests(sessionId, plan-aborted)', () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService, bus } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    // 生产接线点：setServices 向 sessionService 注册 onPlanAborted 回调（abortPlan 成功后上抛至此）
    const setOnPlanAborted = (sessionService as unknown as { setOnPlanAborted: ReturnType<typeof vi.fn> }).setOnPlanAborted
    expect(setOnPlanAborted).toHaveBeenCalledTimes(1)
    const onPlanAborted = setOnPlanAborted.mock.calls[0]?.[0] as (sessionId: string) => void
    onPlanAborted('s1')

    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
    expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('req-1', null, 'select')
    const frame = bus.publish.mock.calls[0]?.[1] as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('extension:requestsInvalidated')
    expect(frame.payload).toEqual({ sessionId: 's1', requestIds: ['req-1'], reason: 'plan-aborted' })
  })

  it('④ 会话清理口 clearForSession：清理即发（计数 →0）', () => {
    const publisher = makePublisher()
    const { server } = makeServer(publisher, undefined)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    server.clearExtensionTimeoutsForSession('s1')

    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
  })
})

// ── respond 终结帧 + 未知 requestId 回错（双侧表单同步收起根修 / mobile-pending-reconcile 窗口 2 落定案）──
//
// 根修锚点：桌面 renderer 与移动端 mobile-renderer 是直连 runtime WS 的平级独立客户端，
// 应答成功原只摘 runtime 挂起表 + 应答方本地分区，另一侧壳收不到任何帧、表单悬挂。
// 现契约：请求在挂起表被摘除（终结）即向该 session 全部订阅者发布终结帧（复用
// extension:requestsInvalidated 帧型，走 messageBus.publish 入 ring 可回放）——成功应答
// reason='responded'，应答无法送达 pi（无活跃 client / sendRaw 失败）reason='respond-undelivered'
// （单数据源 = 挂起表：表摘除即广播，另一侧壳同步收起）；未知/已终结 requestId 不写 pi
//（旧实现静默写入被 pi 忽略，客户端表面成功——迟到提交无声丢失），显式回
// extension_response_unknown_request。
describe('respond 终结帧 + 未知 requestId 回错', () => {
  it('① respond 成功：发布 reason=responded 终结帧（复用 requestsInvalidated 帧型，ring/seq 同款）；写 pi 的是真实答案非 cancelled', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService, bus } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    const { handler } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(bus.publish).toHaveBeenCalledTimes(1)
    const frame = bus.publish.mock.calls[0]?.[1] as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('extension:requestsInvalidated')
    expect(frame.payload).toEqual({ sessionId: 's1', requestIds: ['req-1'], reason: 'responded' })
    // 不回投 cancelled（deliverCancellationToHostPi 是 invalidate 专属）：pi 收到用户真实答案
    expect(client.sendExtensionUiResponse).toHaveBeenCalledTimes(1)
    expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('req-1', { option: 'a' }, 'select')
  })

  it('② 未知 requestId（表 miss）：sendError 带 extension_response_unknown_request + hint，不写 pi、不发终结帧', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService, bus } = makeServer(publisher, client)

    const { handler, sendError } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-ghost'), {} as never)

    expect(sendError).toHaveBeenCalledTimes(1)
    const [ws, code, message, id, details] = sendError.mock.calls[0] as unknown as [unknown, string, string, unknown, { sessionId?: string; hint?: string }]
    expect(code).toBe('extension_response_unknown_request')
    expect(message).toContain('req-ghost')
    expect(details?.sessionId).toBe('s1')
    expect(typeof details?.hint).toBe('string')
    expect(client.sendExtensionUiResponse).not.toHaveBeenCalled()
    expect(bus.publish).not.toHaveBeenCalled()
  })

  it('③ respond sendRaw 失败（delivered=false）：请求已终结即发终结帧（respond-undelivered），另一侧壳同步收起', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => false) }
    const { server, sessionService, bus } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    const { handler, sendError } = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(sendError.mock.calls[0]?.[1]).toBe('extension_response_send_failed')
    expect(bus.publish).toHaveBeenCalledTimes(1)
    const frame = bus.publish.mock.calls[0]?.[1] as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('extension:requestsInvalidated')
    expect(frame.payload).toEqual({ sessionId: 's1', requestIds: ['req-1'], reason: 'respond-undelivered' })
  })
})

describe('plugin.uiResponse 终结帧与拒绍错（RuntimeServer 路由装配 + 真 bus + 真 broker 信封）', () => {
  /** 真 RuntimeServer 装配（带 pluginService 走 assembleRoutableHandlers → server-routes 接线）；
   *  bus 用真 MessageBus（seq/ring 语义真实）——验证 plugin 源终结帧与 extension 源同出口。 */
  function makePluginServer(handleUiResponse: ReturnType<typeof vi.fn>) {
    const bus = new MessageBus()
    const { sessionService, configService, modelService } = makeServerServices(undefined)
    const server = new RuntimeServer(0, '/mock-project-root', 'token')
    server.setMessageBus(bus)
    server.setServices(sessionService, configService, modelService, {
      plugin: { handleUiResponse } as unknown as IPluginService,
      skillRegistry: {} as SkillRegistry,
      providerCredentialResolver: {} as IProviderCredentialResolver,
      connectionTester: {} as IModelConnectionTester,
    })
    const routes = (server as unknown as {
      routes: Map<string, (msg: ClientMessage, ws: unknown) => Promise<unknown> | unknown>
    }).routes
    return { server, bus, route: routes.get('plugin.uiResponse')! }
  }

  function makeSink() {
    const sent: string[] = []
    return { readyState: 1, bufferedAmount: 0, send: (data: string) => { sent.push(data) }, sent }
  }

  it('命中：经 server 路由装配发布 extension:requestsInvalidated(responded) 到权威会话 bus 分区（含 seq/ring 回放）', async () => {
    const handleUiResponse = vi.fn().mockReturnValue({ requestId: 'req-p', sessionId: 's1' })
    const { bus, route } = makePluginServer(handleUiResponse)
    const sink = makeSink()
    bus.subscribe('s1', sink)

    await route({ type: 'plugin.uiResponse', payload: { requestId: 'req-p', result: true, sessionId: 's1' } }, makeSink())

    expect(handleUiResponse).toHaveBeenCalledWith('req-p', true)
    expect(sink.sent).toHaveLength(1)
    const frame = JSON.parse(sink.sent[0]!) as { type: string; seq?: number; payload: Record<string, unknown> }
    expect(frame.type).toBe('extension:requestsInvalidated')
    expect(frame.payload).toEqual({ sessionId: 's1', requestIds: ['req-p'], reason: 'responded' })
    expect(typeof frame.seq).toBe('number')
    // 入 ring：后订阅者回放快照可见同一终结帧（断连重连可恢复）
    const late = bus.subscribe('s1', makeSink())
    expect(late.snapshot.some((m) => m.type === 'extension:requestsInvalidated')).toBe(true)
  })

  it('命中但客户端 sessionId 与权威不一致：帧只发权威分区，伪造会话零帧', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const handleUiResponse = vi.fn().mockReturnValue({ requestId: 'req-p', sessionId: 's-auth' })
      const { bus, route } = makePluginServer(handleUiResponse)
      const authSink = makeSink()
      const forgedSink = makeSink()
      bus.subscribe('s-auth', authSink)
      bus.subscribe('s-forged', forgedSink)

      await route(
        { type: 'plugin.uiResponse', payload: { requestId: 'req-p', result: true, sessionId: 's-forged' } },
        makeSink(),
      )

      expect(authSink.sent).toHaveLength(1)
      expect(forgedSink.sent).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('miss：经真 broker 回 error envelope，sessionId 落 payload 顶层（core onSessionError 可路由）', async () => {
    const handleUiResponse = vi.fn().mockReturnValue(null)
    const { bus, route } = makePluginServer(handleUiResponse)
    const publishSpy = vi.spyOn(bus, 'publish')
    const sink = makeSink()

    await route(
      { type: 'plugin.uiResponse', payload: { requestId: 'req-ghost', result: true, sessionId: 's1' } },
      sink,
    )

    expect(publishSpy).not.toHaveBeenCalled()
    expect(sink.sent).toHaveLength(1)
    const envelope = JSON.parse(sink.sent[0]!) as { type: string; payload: Record<string, unknown> }
    expect(envelope.type).toBe('error')
    expect(envelope.payload.code).toBe('extension_response_unknown_request')
    // 顶层 sessionId（非 details 内）——core dispatchRouted 以 payload.sessionId 路由 sessionEffect
    expect(envelope.payload.sessionId).toBe('s1')
    expect(typeof (envelope.payload.details as { hint?: unknown } | undefined)?.hint).toBe('string')
  })
})

// ── invalidatePendingUiRequests 失效信令闭环（原 server-ui-invalidation.test.ts 并入）──
/**
 * 失效信令闭环（askuser-float 根治）—— invalidatePendingUiRequests 的 pi 侧回投行为。
 *
 * 根因锚点：非 respond 终结挂起 UI 请求（turn-aborted / plan-aborted / session-destroyed）
 * 时，若只摘 runtime pending 表 + 广播 renderer，宿主 pi 的 dialog promise
 * （ctx.ui.select/confirm/input/editor 经 createDialogPromise 挂起）没有 settle 通道——
 * pi 侧仅 stdin 应答 / opts.signal / opts.timeout 三路可 settle，turn abort 不清
 * pendingExtensionRequests。宿主 pi 内 subagent-core L2 DialogGlobalQueue 的 head 由该
 * promise 驱动（channel handler / defaultDialogForward await 它），promise 永挂 =
 * L2 head 僵尸 = 后续全部 subagent dialog 排队不转发（帧根本不产生，弹框不出现）。
 *
 * 契约：失效即回投 cancelled 应答（sendExtensionUiResponse(requestId, null, method) →
 * wire {type:'extension_ui_response', id, cancelled:true} → pi resolve(undefined)），
 * 事件驱动零时间机制；pi 进程不在时不派发（进程死亡已终结其全部 promise）；
 * 广播帧（renderer 摘除）与回投互不依赖，各自完成。
 */

/** 最小 mock services（原文件同款形态；与本文件上方 makeServer 分名共存）。 */
function makeServerServices(client: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined) {
  const sessionService = {
    listPersistedSessions: vi.fn().mockReturnValue([]),
    getRpcClient: vi.fn().mockReturnValue(client),
    setOnSessionDestroyed: vi.fn(),
    setOnPlanAborted: vi.fn(),
    restoreSession: vi.fn(),
    create: vi.fn(),
  } as unknown as ISessionService
  const configService = {
    listProviders: vi.fn().mockReturnValue([]),
    getScopedModels: vi.fn().mockReturnValue([]),
    isModelsStoreCorrupted: vi.fn().mockReturnValue(false),
    isInstancesStoreCorrupted: vi.fn().mockReturnValue(false),
    getDefaultModel: vi.fn().mockReturnValue(null),
    setProvider: vi.fn(async () => ({ newDefault: undefined, quotaAutoEnabled: false })),
  } as unknown as IConfigService
  const modelService = {
    attachSupportedLevels: vi.fn((providers: unknown[]) => providers),
    aggregateModelsWithScoped: vi.fn().mockReturnValue([]),
  } as unknown as IModelService
  return { sessionService, configService, modelService }
}

function makeInvalidationBus() {
  return {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
    forgetSession: vi.fn(),
  }
}

function makeInvalidationServer(client: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined, bus = makeInvalidationBus()): {
  server: RuntimeServer
  bus: ReturnType<typeof makeInvalidationBus>
} {
  const { sessionService, configService, modelService } = makeServerServices(client)
  const server = new RuntimeServer(0, '/mock-project-root', 'token')
  server.setMessageBus(bus as unknown as IMessageBus)
  server.setServices(sessionService, configService, modelService, {
    skillRegistry: {} as SkillRegistry,
    providerCredentialResolver: {} as IProviderCredentialResolver,
    connectionTester: {} as IModelConnectionTester,
  })
  return { server, bus }
}

describe('invalidatePendingUiRequests — 失效信令闭环（pi 侧回投 cancelled）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('失效即向宿主 pi 回投 cancelled 应答（信令闭环主断言：head 僵尸根修）', () => {
    const sendExtensionUiResponse = vi.fn(() => true)
    const { server } = makeInvalidationServer({ sendExtensionUiResponse })
    server.registerExtensionTimeout('s1', 'req-form-1', 'select', { dialogKind: 'select', form: true })
    server.registerExtensionTimeout('s1', 'req-form-2', 'select', { dialogKind: 'select', form: true })

    const invalidated = server.invalidatePendingUiRequests('s1', 'turn-aborted')

    expect(invalidated.map((r) => r.requestId)).toEqual(['req-form-1', 'req-form-2'])
    // 逐条回投：response=null → buildExtensionUiResponsePayload 折 {type:'extension_ui_response', id, cancelled:true}
    expect(sendExtensionUiResponse).toHaveBeenCalledTimes(2)
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-form-1', null, 'select')
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-form-2', null, 'select')
  })

  it('dialog 全族覆盖：select/confirm/input/editor 逐条回投（同构漏口核查锚）', () => {
    const sendExtensionUiResponse = vi.fn(() => true)
    const { server } = makeInvalidationServer({ sendExtensionUiResponse })
    server.registerExtensionTimeout('s1', 'req-select', 'select', { dialogKind: 'select' })
    server.registerExtensionTimeout('s1', 'req-confirm', 'confirm', { dialogKind: 'confirm' })
    server.registerExtensionTimeout('s1', 'req-input', 'input', { dialogKind: 'input' })
    server.registerExtensionTimeout('s1', 'req-editor', 'editor', { dialogKind: 'editor' })

    server.invalidatePendingUiRequests('s1', 'plan-aborted')

    expect(sendExtensionUiResponse).toHaveBeenCalledTimes(4)
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-select', null, 'select')
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-confirm', null, 'confirm')
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-input', null, 'input')
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-editor', null, 'editor')
  })

  it('pi 进程不在（rpc client 缺席）→ 不派发不抛错，广播帧照发（renderer 摘除不依赖 pi）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendExtensionUiResponse = vi.fn(() => true)
    const { server, bus } = makeInvalidationServer(undefined)
    server.registerExtensionTimeout('s1', 'req-gone', 'select', { dialogKind: 'select' })

    expect(() => server.invalidatePendingUiRequests('s1', 'session-destroyed')).not.toThrow()
    // 广播仍完成：renderer 摘除（requests-invalidated）不依赖 pi 侧回投
    expect(bus.publish).toHaveBeenCalledTimes(1)
    const frame = bus.publish.mock.calls[0]?.[1] as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('extension:requestsInvalidated')
    expect(frame.payload.requestIds).toEqual(['req-gone'])
    expect(frame.payload.reason).toBe('session-destroyed')
    // client 缺席 = 进程已死（promise 已随进程终结），非错误形态：cancel 链路不 warn
    const cancelWarns = warnSpy.mock.calls.filter((args) => String(args[0]).includes('invalidation cancel'))
    expect(cancelWarns).toEqual([])
  })

  it('回投写失败（sendRaw false，pi 垂死形态）→ 不抛错，失效流程照常完成', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendExtensionUiResponse = vi.fn(() => false)
    const { server, bus } = makeInvalidationServer({ sendExtensionUiResponse })
    server.registerExtensionTimeout('s1', 'req-dying', 'select', { dialogKind: 'select' })

    expect(() => server.invalidatePendingUiRequests('s1', 'turn-aborted')).not.toThrow()
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-dying', null, 'select')
    expect(bus.publish).toHaveBeenCalledTimes(1)
    const cancelWarns = warnSpy.mock.calls.filter((args) => String(args[0]).includes('invalidation cancel'))
    expect(cancelWarns).toHaveLength(1)
    expect(String(cancelWarns[0]?.[0])).toContain('undelivered=1')
  })

  it('无挂起请求时失效为 no-op：不回投、不广播', () => {
    const sendExtensionUiResponse = vi.fn(() => true)
    const { server, bus } = makeInvalidationServer({ sendExtensionUiResponse })

    const invalidated = server.invalidatePendingUiRequests('s1', 'turn-aborted')

    expect(invalidated).toEqual([])
    expect(sendExtensionUiResponse).not.toHaveBeenCalled()
    expect(bus.publish).not.toHaveBeenCalled()
  })
})
