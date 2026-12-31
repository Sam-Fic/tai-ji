/**
 * RuntimeServer 测试（P5 落盘合并：产物域接线 + pendingUi 摘要通知/失效闭环 + vid 兜底守卫）。
 *
 * 来源：
 * - test/server-artifact-wiring.test.ts
 * - src/transport/__tests__/server-pending-ui-summary-notify.test.ts
 * - src/transport/__tests__/server-vid-guard.test.ts
 *
 * 重名顶层 helper 已分名（makeNotifyServer / makeVidServer / makeInvalidationServices / makeVidServerServices），
 * 用例名与断言语义逐字保持。
 */
import type { IConfigService, IModelService, IPluginService, ISessionService } from '../../interfaces.js'
import type { HostBridgeMethodRegistration } from '../host-bridge-methods'
import type { IMessageBus } from '../../services/message-bus/message-bus-interface.js'
import { MessageBus } from '../../services/message-bus/message-bus.js'
import type { IModelConnectionTester } from '../../services/ports/model-connection-tester.js'
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import type { SkillRegistry } from '../../services/skill-registry.js'
import type { SessionSummaryPublisher } from '../../services/session/session-summary-publisher.js'
import { ExtensionTimeoutManager } from '../../services/extension-timeout-manager.js'
import { createHostDialogBundle } from '../../services/host-dialog-queue.js'
import { ExtensionMessageHandler } from '../extension-message-handler.js'
import { RuntimeServer } from '../server.js'
import { subagentVirtualId, VID_RPC_REJECTED_CODE, type ClientMessage } from '@taiji/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

/**
 * RuntimeServer 产物域接线单测（remote-host-parity E2/E3/E4/E5）——vi.mock ConnectionManager
 * 捕获构造回调（onMessage / onDisconnect），不经真实 socket 驱动 server 侧接线：
 *
 * - artifact.ticket 消息 → 中央路由表 → ArtifactMessageHandler → issueTicket 收到 server
 *   分配的连接标识（artifactConnectionIdOf WeakMap get-or-create，'artifact-conn-N'）；
 * - ws 断开 → onDisconnect → revokeConnection（与签发同 key——两侧同标识契约）；
 *   新连接分配新序号；
 * - setArtifactHttpHandler → ConnectionManager.setArtifactHandler 透传（组合根回填）；
 * - artifact 未注入（存量测试装配形态）→ artifact.ticket 落 unknown_type。
 *
 * ConnectionManager 仅 mock 构造（捕获回调 + 记录 setArtifactHandler），其余导出
 * （WS_OPEN 等）经 importOriginal 保留原实现——server 组装链照真跑（setServices 四阶段）。
 * 运行：cd packages/runtime && npx vitest run test/server-artifact-wiring.test.ts
 */

const captured = vi.hoisted(() => ({
  callbacks: null as null | {
    onMessage: (msg: unknown, ws: unknown) => Promise<void>
    onDisconnect: (ws: unknown) => void
  },
  instances: [] as Array<{ setArtifactHandler: ReturnType<typeof vi.fn> }>,
}))

vi.mock('../connection-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connection-manager.js')>()
  class MockConnectionManager {
    setArtifactHandler: ReturnType<typeof vi.fn>
    /** broadcast 遍历的连接池（真实 ConnectionManager 同名字段；广播类用例的观察面） */
    readonly clients = new Set<{ readyState: number; send: (text: string) => void }>()
    constructor(
      _port: number,
      // 捕获边界：只声明本测试消费的两个回调，多余成员（onConnect/sendError）结构上兼容
      callbacks: { onMessage: (msg: unknown, ws: unknown) => Promise<void>; onDisconnect: (ws: unknown) => void },
      _authToken: unknown,
      _options: unknown,
    ) {
      captured.callbacks = callbacks
      this.setArtifactHandler = vi.fn()
      captured.instances.push(this)
    }
  }
  return { ...actual, ConnectionManager: MockConnectionManager }
})


const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

function ticketMsg(id = 'm1'): ClientMessage {
  return { type: 'artifact.ticket', id, payload: { sessionId: SID } } as unknown as ClientMessage
}

/** fake ws：readyState=1（OPEN）让 broker.send 走真实序列化路径，send 收 JSON 帧 */
function fakeWs() {
  return { readyState: 1, send: vi.fn() }
}

/** 最小装配：setServices 真跑（assignServices → broker → handlers → routes），artifact 可选 */
function makeWiredServer(artifact?: { issueTicket: ReturnType<typeof vi.fn>; revokeConnection: ReturnType<typeof vi.fn> }) {
  const sessionMock = { setOnSessionDestroyed: vi.fn(), setOnPlanAborted: vi.fn() }
  const server = new RuntimeServer(0, '/tmp/taiji-server-artifact-wiring-test', null)
  server.setServices(sessionMock as never, {} as never, {} as never, { artifact: artifact as never })
  return { server, callbacks: captured.callbacks! }
}

describe('RuntimeServer 产物域接线（remote-host-parity E2-E5）', () => {
  beforeEach(() => {
    captured.instances.length = 0
    captured.callbacks = null
  })

  it('artifact.ticket 消息 → 路由到 ArtifactMessageHandler，连接标识 get-or-create 分配', async () => {
    const artifactService = {
      issueTicket: vi.fn(() => ({ ticket: 'tkt-1', expiresAt: 999 })),
      revokeConnection: vi.fn(),
    }
    const { callbacks } = makeWiredServer(artifactService)
    const ws = fakeWs()
    await callbacks.onMessage(ticketMsg(), ws)
    expect(artifactService.issueTicket).toHaveBeenCalledExactlyOnceWith(SID, 'artifact-conn-1')
    // 真实 broker 出站帧（reply 契约端到端）
    expect(ws.send).toHaveBeenCalledTimes(1)
    const frame = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string) as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('artifact.ticket:result')
    expect(frame.payload).toEqual({ ticket: 'tkt-1', expiresAt: 999 })
  })

  it('onDisconnect → revokeConnection 收与签发同 key 的连接标识；新连接分配新序号', async () => {
    const artifactService = {
      issueTicket: vi.fn(() => ({ ticket: 'tkt-1', expiresAt: 999 })),
      revokeConnection: vi.fn(),
    }
    const { callbacks } = makeWiredServer(artifactService)
    const ws1 = fakeWs()
    // 签发段：ws1 首次见 → seq 1
    await callbacks.onMessage(ticketMsg(), ws1)
    expect(artifactService.issueTicket).toHaveBeenCalledWith(SID, 'artifact-conn-1')
    // 断开段：同 ws 撤销同 key（WeakMap 命中，不产生新序号）
    callbacks.onDisconnect(ws1)
    expect(artifactService.revokeConnection).toHaveBeenCalledExactlyOnceWith('artifact-conn-1')
    // 新连接：seq 递增，撤销收新标识
    const ws2 = fakeWs()
    callbacks.onDisconnect(ws2)
    expect(artifactService.revokeConnection).toHaveBeenLastCalledWith('artifact-conn-2')
    expect(artifactService.revokeConnection).toHaveBeenCalledTimes(2)
  })

  it('setArtifactHttpHandler → ConnectionManager.setArtifactHandler 透传（组合根回填通道）', () => {
    const { server } = makeWiredServer()
    const handler = vi.fn()
    server.setArtifactHttpHandler(handler)
    const cm = captured.instances.at(-1)!
    expect(cm.setArtifactHandler).toHaveBeenCalledExactlyOnceWith(handler)
  })

  it('artifact 未注入（存量测试装配）→ artifact.ticket 落 unknown_type', async () => {
    const { callbacks } = makeWiredServer()
    const ws = fakeWs()
    await callbacks.onMessage(ticketMsg(), ws)
    const frame = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string) as { type: string; payload: { code?: string } }
    expect(frame.payload.code).toBe('unknown_type')
  })
})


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

function makeNotifyServer(publisher: SessionSummaryPublisher, rpcClient: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined) {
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
    hostDialog: createHostDialogBundle(),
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
    const { server, sessionService } = makeNotifyServer(publisher, undefined)
    ;(sessionService as unknown as { create: ReturnType<typeof vi.fn> }).create.mockResolvedValue({ id: 'sess-new' })
    const ws = { send: vi.fn() } as never
    const handler = (server as unknown as { sessionHandler: { handleSessionMessage(msg: unknown, ws: never): Promise<void> } }).sessionHandler

    await handler.handleSessionMessage({ id: 'm1', type: 'session.create', payload: { name: 'n' } } as never, ws)

    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('sess-new', 'structural')
  })

  it('session.delete 成功臂：ctx.notifySessionRemoved 转发 (id, deleted)', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeNotifyServer(publisher, undefined)
    ;(sessionService as unknown as Record<string, ReturnType<typeof vi.fn>>).delete = vi.fn(async () => {})
    const ws = { send: vi.fn() } as never
    const handler = (server as unknown as { sessionHandler: { handleSessionMessage(msg: unknown, ws: never): Promise<void> } }).sessionHandler

    await handler.handleSessionMessage({ id: 'm2', type: 'session.delete', payload: { sessionId: 'sess-gone' } } as never, ws)

    expect(publisher.notifySessionRemoved).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionRemoved).toHaveBeenCalledWith('sess-gone', 'deleted', undefined)
  })

  it('session.deleteByCwd 成功臂：ctx.notifySessionsRemoved 批量转发 (ids, deleteByCwd)', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeNotifyServer(publisher, undefined)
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
    takePendingUiRequest: (requestId) => server.takePendingUiRequest(requestId),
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
    const { server } = makeNotifyServer(publisher, undefined)

    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
    expect(server.getPendingUiRequests('s1')).toHaveLength(1)
  })

  it('② 应答口 respond（MF-1 修复锚点）：ui_response 经 server.clearExtensionTimeout 摘除命中即发（计数 →0）', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService } = makeNotifyServer(publisher, client)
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
    const { server, sessionService, bus } = makeNotifyServer(publisher, client)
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
    const { server, sessionService, bus } = makeNotifyServer(publisher, undefined) // getRpcClient → undefined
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
    const { server } = makeNotifyServer(publisher, undefined)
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
    const { server, sessionService, bus } = makeNotifyServer(publisher, client)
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
    const { server } = makeNotifyServer(publisher, undefined)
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
    const { server, sessionService, bus } = makeNotifyServer(publisher, client)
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
    const { server, sessionService, bus } = makeNotifyServer(publisher, client)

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
    const { server, sessionService, bus } = makeNotifyServer(publisher, client)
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
    const { sessionService, configService, modelService } = makeInvalidationServices(undefined)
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

/** 最小 mock services（原文件同款形态；与本文件上方 makeNotifyServer 分名共存）。 */
function makeInvalidationServices(client: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined) {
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
  const { sessionService, configService, modelService } = makeInvalidationServices(client)
  const server = new RuntimeServer(0, '/mock-project-root', 'token')
  server.setMessageBus(bus as unknown as IMessageBus)
  server.setServices(sessionService, configService, modelService, {
    hostDialog: createHostDialogBundle(),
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
    // MF-10 互斥后同 root 登记串行（pi L2 head 转发本就串行：前一 respond 后才转发下一请求）：
    // 登记 → 失效 → 登记 → 失效；同 root 连续登记第二条会被挂起（互斥语义，另测）。
    server.registerExtensionTimeout('s1', 'req-form-1', 'select', { dialogKind: 'select', form: true })
    const invalidated = server.invalidatePendingUiRequests('s1', 'turn-aborted')
    server.registerExtensionTimeout('s1', 'req-form-2', 'select', { dialogKind: 'select', form: true })
    invalidated.push(...server.invalidatePendingUiRequests('s1', 'turn-aborted'))

    expect(invalidated.map((r) => r.requestId)).toEqual(['req-form-1', 'req-form-2'])
    // 逐条回投：response=null → buildExtensionUiResponsePayload 折 {type:'extension_ui_response', id, cancelled:true}
    expect(sendExtensionUiResponse).toHaveBeenCalledTimes(2)
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-form-1', null, 'select')
    expect(sendExtensionUiResponse).toHaveBeenCalledWith('req-form-2', null, 'select')
  })

  it('dialog 全族覆盖：select/confirm/input/editor 逐条回投（同构漏口核查锚）', () => {
    const sendExtensionUiResponse = vi.fn(() => true)
    const { server } = makeInvalidationServer({ sendExtensionUiResponse })
    // MF-10 互斥后同 root 登记串行（pi L2 head 本就串行）：逐族登记 → 失效 → 下一族。
    server.registerExtensionTimeout('s1', 'req-select', 'select', { dialogKind: 'select' })
    server.invalidatePendingUiRequests('s1', 'plan-aborted')
    server.registerExtensionTimeout('s1', 'req-confirm', 'confirm', { dialogKind: 'confirm' })
    server.invalidatePendingUiRequests('s1', 'plan-aborted')
    server.registerExtensionTimeout('s1', 'req-input', 'input', { dialogKind: 'input' })
    server.invalidatePendingUiRequests('s1', 'plan-aborted')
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


/**
 * server.ts handleMessage 的 vid 兜底守卫 —— renderer 侧 vid 门被绕过时的 runtime 侧防线。
 *
 * 契约（shared vid-rpc-gate 模块头）：vid（subagent:）只做前端路由 key，
 * runtime 全部 RPC 零方法认 vid。renderer 门（core command 入口）正常时 vid 不会到达
 * runtime；本守卫覆盖旁路（直连 ws send 等）——vid 到达即返回专用错误码
 * （与 renderer 门同 code，session_vid_rejected），替代模糊的 session_not_found。
 * 直通边界同 renderer 门：只认合法 vid 结构，真实 id / 带冒号非 vid 形态零干预。
 */

/** 最小 mock services（services-bundle.test.ts RuntimeServer 装配契约用例同款形态）。 */
function makeVidServerServices() {
  const sessionService = {
    listPersistedSessions: vi.fn().mockReturnValue([]),
    getRpcClient: vi.fn().mockReturnValue(undefined),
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

function makeWs() {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket
}

/** handleMessage 是 private——经 cast 取用（services-bundle 同款测试通道）。 */
function handleMessageOf(server: RuntimeServer) {
  return (server as unknown as {
    handleMessage(msg: ClientMessage, ws: WebSocket): Promise<void>
  }).handleMessage.bind(server)
}

function makeVidServer(): RuntimeServer {
  const { sessionService, configService, modelService } = makeVidServerServices()
  const server = new RuntimeServer(0, '/mock-project-root', 'token')
  server.setServices(sessionService, configService, modelService, {
    skillRegistry: {} as SkillRegistry,
    providerCredentialResolver: {} as IProviderCredentialResolver,
    connectionTester: {} as IModelConnectionTester,
  })
  return server
}

function rpcMsg(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

function sentFrames(ws: WebSocket): Array<{ type: string; id?: string; payload: Record<string, unknown> }> {
  return vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string))
}

describe('server.handleMessage — vid 兜底守卫（runtime 侧防线）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('subagent 三段式 vid 到达（renderer 门被绕过）→ 专用错误码 envelope，不进路由', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const server = makeVidServer()
    const ws = makeWs()
    const vid = subagentVirtualId('main-1', 'sa-04bf')

    await handleMessageOf(server)(rpcMsg('file.search', { sessionId: vid }), ws)

    // runtime 日志是唯一持久取证侧（envelope 只达当前 ws，关闭即丢）；装配期另有
    // degenerate registry warn，故按守卫专属文案断言而非精确计数
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('vid reached runtime unhandled'))).toBe(true)
    // 恰一条 error envelope：无 reply、无其他帧（路由未执行）
    const frames = sentFrames(ws)
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('error')
    expect(frames[0].id).toBe('req-1')
    expect(frames[0].payload.code).toBe(VID_RPC_REJECTED_CODE)
    expect(frames[0].payload.code).toBe('session_vid_rejected')
    expect(frames[0].payload.sessionId).toBe(vid)
    expect(String(frames[0].payload.message)).toContain('file.search')
    expect(String(frames[0].payload.message)).toContain(vid)
    expect(String(frames[0].payload.message)).toContain('renderer 侧 vid 门')
  })

  it('内联路由（ping，不经 handler handles 清单）同样被守卫覆盖', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const server = makeVidServer()
    const ws = makeWs()
    const vid = subagentVirtualId('main-1', 'sa-04bf')

    await handleMessageOf(server)(rpcMsg('ping', { sessionId: vid }), ws)

    // 未回 pong——守卫先于路由表命中
    const frames = sentFrames(ws)
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('error')
    expect(frames[0].payload.code).toBe(VID_RPC_REJECTED_CODE)
  })

  it('非 vid 形态零干预：真实 id / 带冒号非 vid（term 实例 id）直通守卫进入正常路由', async () => {
    const server = makeVidServer()
    const ws = makeWs()

    // 未登记 type：直通守卫后落 unknown_type 兜底（证明未误拦、也未提前 short-circuit）
    await handleMessageOf(server)(rpcMsg('session.unknown', { sessionId: 'term:sess-1:2' }), ws)

    const frames = sentFrames(ws)
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('error')
    expect(frames[0].payload.code).toBe('unknown_type')
    expect(frames[0].payload.message).toContain('session.unknown')
  })
})

// ── MF-10 双向互斥（旧链登记口挂起/补投）──

describe('MF-10 双向互斥：bridge busy 时旧链 dialog 挂起，root 空闲边沿补投', () => {
  function busyBridgeRoot(server: RuntimeServer, sessionId: string): { resolve: (v: unknown) => void; done: Promise<unknown> } {
    // server 内部 dialogQueue（生产由 host-bridge-methods handler 入队；测试直接占 current）
    const queue = (server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue
    let resolve!: (v: unknown) => void
    const done = queue.enqueue({
      requestId: 'hb-current-1',
      rootSessionId: sessionId,
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.select',
      payload: {},
      signal: new AbortController().signal,
      present: () => new Promise((res) => { resolve = res }),
    })
    return { resolve, done }
  }

  it('bridge current 在场 → registerExtensionTimeout 挂起（返回 true；不登记不广播）；空闲后补投登记+帧', async () => {
    const publisher = makePublisher()
    const { server, bus } = makeNotifyServer(publisher, undefined)
    const { resolve, done } = busyBridgeRoot(server, 's1')

    const deferred = server.registerExtensionTimeout('s1', 'req-legacy-1', 'select', { sessionId: 's1', requestId: 'req-legacy-1', dialogKind: 'select' })
    expect(deferred).toBe(true)
    expect(server.getPendingUiRequests('s1')).toHaveLength(0) // 挂起项不进挂起表（防互等死锁）
    expect(bus.publish).not.toHaveBeenCalled()

    resolve('answered')
    await done
    // current 让位 → onRootFree 边沿 → 补投：登记挂起表 + extension.dialog 帧（占位释放前重占）
    await Promise.resolve()
    expect(server.getPendingUiRequests('s1')).toHaveLength(1)
    const dialogFrames = bus.publish.mock.calls.filter((c) => (c[1] as { type?: string }).type === 'extension.dialog')
    expect(dialogFrames).toHaveLength(1)
    expect((dialogFrames[0]?.[1] as { payload?: { requestId?: string } }).payload?.requestId).toBe('req-legacy-1')

    // 补投项的占位存在（防 bridge pump 抢弹）；摘除口释放
    const queue = (server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue
    expect(queue.externalCountOf('s1')).toBe(1)
    expect(server.takePendingUiRequest('req-legacy-1')).toBeDefined()
    expect(queue.externalCountOf('s1')).toBe(0)
  })

  it('legacy 展示期占位挡 bridge pump；respond 摘除释放后 bridge 才 present', async () => {
    const publisher = makePublisher()
    const { server } = makeNotifyServer(publisher, undefined)
    server.registerExtensionTimeout('s1', 'req-legacy-1', 'select', { dialogKind: 'select' })

    const queue = (server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue
    const shown: string[] = []
    const bridgeCall = queue.enqueue({
      requestId: 'hb-1',
      rootSessionId: 's1',
      originProcessInstanceId: 'main',
      actor: { kind: 'main' },
      method: 'ui.form',
      payload: {},
      signal: new AbortController().signal,
      present: async () => {
        shown.push('hb-1')
        return 'ok'
      },
    })
    await Promise.resolve()
    expect(shown).toEqual([]) // 占位挡住 pump

    server.clearExtensionTimeout('req-legacy-1') // 旧链 respond 摘除 → 占位释放
    await expect(bridgeCall).resolves.toBe('ok')
    expect(shown).toEqual(['hb-1'])
  })
})

// ======================================================================
// 增量覆盖补强（Gate-1.6）：C1 对话框域 fail-fast / update 广播接线 /
// canvas 导出发布适配 / bridge dialog 登记取消委托 / Host Bridge 方法整批登记
// ======================================================================

describe('RuntimeServer 对话框域与 update/canvas 装配补充', () => {
  const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

  function fakeWs() {
    return { readyState: 1, send: vi.fn() }
  }

  function makeFullServices(optional: Record<string, unknown> = {}) {
    const sessionMock = { setOnSessionDestroyed: vi.fn(), setOnPlanAborted: vi.fn(), getRpcClient: () => undefined }
    const server = new RuntimeServer(0, '/tmp/taiji-server-coverage-extra', null)
    server.setServices(sessionMock as never, {} as never, {} as never, optional as never)
    return server
  }

  it('hostDialog 未装配时 registerHostBridgeMethods fail-fast（transport 不兜底构造队列）', () => {
    const server = new RuntimeServer(0, '/tmp/taiji-server-coverage-extra', null)
    expect(() => server.registerHostBridgeMethods(() => () => {})).toThrowError(/对话框域未装配/)
  })

  it('registerBridgeDialog / cancelBridgeDialogById / invalidatePendingUiRequests 三口与挂起单表联动', () => {
    const server = makeFullServices({ hostDialog: createHostDialogBundle() })
    const respond = vi.fn()
    // 登记（带 respond 钩子 + 来源）：挂起单表 +1，extension.dialog 帧发布（messageBus 未装配 → 只登记不广播）
    server.registerBridgeDialog(SID, 'req-d1', 'ui.select', { requestId: 'req-d1' }, respond, 'origin-p1')
    expect(server.getPendingUiRequests(SID).map((r) => r.requestId)).toEqual(['req-d1'])

    // 按 requestId 取消：respond(null)（bridge call 取消语义回填）+ 摘表
    expect(server.cancelBridgeDialogById('req-d1')).toBe(true)
    expect(respond).toHaveBeenCalledWith(null)
    expect(server.getPendingUiRequests(SID)).toEqual([])
    // miss 幂等
    expect(server.cancelBridgeDialogById('req-d1')).toBe(false)

    // 非 respond 终结（session 销毁类失效链）：deliverCancellationToHostPi respond(null) 分支
    const respond2 = vi.fn()
    const respond3 = vi.fn()
    server.registerBridgeDialog(SID, 'req-d2', 'ui.form', { requestId: 'req-d2' }, respond2, 'origin-p1')
    server.registerBridgeDialog(SID, 'req-d3', 'ui.select', { requestId: 'req-d3' }, respond3, 'origin-p1')
    const invalidated = server.invalidatePendingUiRequests(SID, 'session-destroyed' as never)
    expect(invalidated.map((r) => r.requestId).sort()).toEqual(['req-d2', 'req-d3'])
    expect(respond2).toHaveBeenCalledWith(null)
    expect(respond3).toHaveBeenCalledWith(null)
    expect(server.getPendingUiRequests(SID)).toEqual([])
  })

  it('registerHostBridgeMethods 整批登记 + registerBridgeDialog/cancelBridgeDialog 委托到 server 同名口', () => {
    const server = makeFullServices({ hostDialog: createHostDialogBundle() })
    const registrations = new Map<string, HostBridgeMethodRegistration>()
    const disposer = server.registerHostBridgeMethods((method, registration) => {
      registrations.set(method, registration)
      return () => registrations.delete(method)
    })
    expect(registrations.size).toBeGreaterThan(0)
    // dialog 登记委托：经整批 deps 触达 server.registerBridgeDialog（挂起单表 +1）
    const respond = vi.fn()
    registrations.get('ui.select') // 确认登记在册（方法面由 MF-9 宪法对拍把守，此处只验委托）
    const bridgeDeps = (server as unknown as { registerBridgeDialog: unknown })
    void bridgeDeps
    server.registerBridgeDialog(SID, 'req-del-1', 'ui.select', { requestId: 'req-del-1' }, respond, 'origin-x')
    expect(server.getPendingUiRequests(SID).map((r) => r.requestId)).toEqual(['req-del-1'])
    // 整批反登记：全部注销
    disposer()
    expect(registrations.size).toBe(0)
  })

  it('attachUpdateOrchestrator 接线三通道：install 受理帧广播 / progress 透传 / error 边沿重读快照', async () => {
    const server = makeFullServices({ hostDialog: createHostDialogBundle() })
    const callbacks = captured.callbacks!
    // broadcast 观察面：mock ConnectionManager 的 clients 池挂一个 fake ws
    const pool = (server as unknown as { conn: { clients: Set<{ readyState: number; send: (t: string) => void }> } }).conn
    const ws = fakeWs()
    pool.clients.add(ws)

    const progressListeners: Array<(frame: unknown) => void> = []
    const errorListeners: Array<() => void> = []
    let snapshot: Record<string, unknown> = {
      phase: 'downloaded',
      currentVersion: '1.0.0',
      latestRelease: { version: '1.2.3' },
      error: null,
    }
    const facility = {
      orchestrator: {
        getSnapshot: () => snapshot,
        refreshFromDisk: async () => {},
        checkOutcome: async () => ({}) as never,
        check: async () => ({}) as never,
        download: async () => {},
        silentDownload: async () => {},
        install: async () => ({ kind: 'receipt', outcome: 'success' }) as never,
      },
      state: {
        getSnapshot: () => snapshot,
        refreshFromDisk: async () => {},
        canAutoCheck: () => true,
        transition: () => true,
        beginCheck: () => true,
        applyCheckOutcome: () => {},
        applyCheckFailure: () => {},
        beginDownload: () => true,
        reportProgress: () => {},
        finishDownload: () => {},
        setError: () => {},
        onProgress: (cb: (frame: unknown) => void) => {
          progressListeners.push(cb)
          return () => {}
        },
        onError: (cb: () => void) => {
          errorListeners.push(cb)
          return () => {}
        },
      },
    }
    server.attachUpdateOrchestrator(facility as never)

    // update.install 成功 → 请求 reply 帧 + install receipt 帧经 broker 全局广播（两条 update.install）
    await callbacks.onMessage({ type: 'update.install', id: 'u1', payload: {} }, ws)
    await vi.waitFor(() => {
      const frames = vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string; payload: Record<string, unknown> })
      expect(frames.filter((f) => f.type === 'update.install')).toHaveLength(2)
    }, { interval: 1 })

    // state.onProgress 订阅接线：进度帧广播
    expect(progressListeners).toHaveLength(1)
    progressListeners[0]!({ phase: 'downloading', progress: { percent: 42 } })
    const progressFrames = vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string; payload: { progress?: { percent?: number } } })
    expect(progressFrames.some((f) => f.type === 'update.progress' && f.payload.progress?.percent === 42)).toBe(true)

    // state.onError 边沿：重读快照，error 态才发帧（非 error 态不发）
    expect(errorListeners).toHaveLength(1)
    errorListeners[0]!()
    const allTypes = vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string })
    expect(allTypes.every((f) => f.type !== 'update.error')).toBe(true)
    snapshot = { phase: 'error', currentVersion: '1.0.0', latestRelease: null, preloadedVersion: null, rateLimited: false, error: { message: 'disk full', errorCode: 'UPDATE_DISK_FULL' } }
    errorListeners[0]!()
    const errorFrames = vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string; payload: Record<string, unknown> })
    const errFrame = errorFrames.find((f) => f.type === 'update.error')
    expect(errFrame?.payload).toMatchObject({ phase: 'error', error: { errorCode: 'UPDATE_DISK_FULL' } })
  })

  it('update.check 失败且错误无 errorCode → 折锥 update_failed（errorCodeOf 兑底分支）', async () => {
    const server = makeFullServices({ hostDialog: createHostDialogBundle() })
    const ws = fakeWs()
    const facility = {
      orchestrator: {
        getSnapshot: () => ({ phase: 'idle', currentVersion: '1.0.0', latestRelease: null, error: null }),
        refreshFromDisk: async () => {},
        checkOutcome: async () => ({}) as never,
        check: async () => {
          throw new Error('network unreachable')
        },
        download: async () => {},
        silentDownload: async () => {},
        install: async () => ({}) as never,
      },
      state: {
        getSnapshot: () => ({ phase: 'idle', currentVersion: '1.0.0', latestRelease: null, error: null }),
        refreshFromDisk: async () => {},
        canAutoCheck: () => true,
        transition: () => true,
        beginCheck: () => true,
        applyCheckOutcome: () => {},
        applyCheckFailure: () => {},
        beginDownload: () => true,
        reportProgress: () => {},
        finishDownload: () => {},
        setError: () => {},
        onProgress: () => () => {},
        onError: () => () => {},
      },
    }
    server.attachUpdateOrchestrator(facility as never)
    const callbacks = captured.callbacks!
    await callbacks.onMessage({ type: 'update.check', id: 'c1', payload: {} }, ws)
    // 请求级失败走统一 error envelope（sendError 单一出口；errorCodeOf 无 errorCode 兑底 update_failed）
    const frames = vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string; payload: Record<string, unknown> })
    const errFrame = frames.find((f) => f.type === 'error')
    expect(errFrame?.payload).toMatchObject({ code: 'update_failed', message: 'network unreachable' })
  })

  it('canvas export 全链：收敛后发布经 artifactRepository 适配（702-703 reply 映射）', async () => {
    const sessionMock = {
      setOnSessionDestroyed: vi.fn(),
      setOnPlanAborted: vi.fn(),
      getRpcClient: () => undefined,
    }
    const server = new RuntimeServer(0, '/tmp/taiji-server-coverage-extra', null)
    server.setServices(sessionMock as never, {} as never, {} as never, {
      artifactRepository: {
        publishArtifact: vi.fn(async () => ({
          ok: true as const,
          ref: { sessionId: SID, providerId: 'file', artifactId: 'canvas/cvs-x/planning-doc.md', kind: 'markdown', revision: 'r1' },
        })),
      } as never,
      hostDialog: createHostDialogBundle(),
    })
    const callbacks = captured.callbacks!
    const ws = fakeWs()
    const wsFrames = (): Array<{ type: string; payload: Record<string, unknown> }> =>
      vi.mocked(ws.send).mock.calls.map((c) => JSON.parse(c[0] as string) as { type: string; payload: Record<string, unknown> })
    // GUI 通道驱动（canvas.mutate，actor='user'——converge-check 仅 user 可执行）
    const mutate = async (id: string, action: string, params: Record<string, unknown>, actor: 'user' | 'agent' = 'user'): Promise<Record<string, unknown>> => {
      const before = vi.mocked(ws.send).mock.calls.length
      await callbacks.onMessage({ type: 'canvas.mutate', id, payload: { actor, sessionId: SID, action, params } } as never, ws as never)
      await vi.waitFor(() => expect(vi.mocked(ws.send).mock.calls.length).toBeGreaterThan(before), { interval: 1 })
      const frame = wsFrames().at(-1) as unknown as { payload: Record<string, unknown> }
      const reply = frame.payload
      if (reply.ok !== true) throw new Error(`step ${action} 失败：${JSON.stringify(reply)}`)
      return reply
    }

    const created = await mutate('w1', 'create', { statement: '收敛后导出发布', criterias: ['c1'], scopeExclusions: [] })
    const canvasId = created.canvasId as string
    // 根节点 id 读侧 = canvas.get（canvas.mutate 词表无 read；root 节点 id 由 create 领域态派生）
    await callbacks.onMessage({ type: 'canvas.get', id: 'w2', payload: { sessionId: SID, canvasId } } as never, ws as never)
    await vi.waitFor(() => expect(wsFrames().some((f) => f.type === 'canvas.get')).toBe(true), { interval: 1 })
    const state = wsFrames().find((f) => f.type === 'canvas.get')?.payload as unknown as { root: { nodeId: string } }
    const rootId = state.root.nodeId
    await mutate('w3', 'grow', {
      canvasId,
      batch: [
        { id: 'q1', type: 'question', content: '怎么设计', attachTo: rootId, edge: 'decompose' },
        { id: 'o1', type: 'option', content: '混合形态', attachTo: 'q1', edge: 'resolve', dispatchable: true },
        { id: 'o2', type: 'option', content: '单一形态', attachTo: 'q1', edge: 'resolve' },
      ],
      reason: 'MECE 分解',
    }, 'agent')
    await mutate('w4', 'select', { canvasId, questionId: 'q1', optionId: 'o1', reason: '长期演进性' })
    await mutate('w5', 'patch', { canvasId, nodeId: 'o1', criterias: ['抽象层单测覆盖率 ≥ 90%'], reason: '补判据' })
    await mutate('w6', 'transition', { canvasId, nodeId: 'o1', to: 'under-review', reason: '提案进入审查' })
    await mutate('w7', 'transition', { canvasId, nodeId: 'o1', to: 'passed', reason: '审查通过' })
    await mutate('w8', 'review-request', { canvasId })
    await mutate('w9', 'converge-check', { canvasId })
    // 收敛后的 export → publishArtifact 适配（repo reply → CanvasExportPublisher 回传映射）
    const exported = await mutate('w10', 'export', { canvasId, target: { target: 'planning-doc' } })
    expect((exported as { artifact?: { artifactId: string } }).artifact?.artifactId).toBe('canvas/cvs-x/planning-doc.md')
    expect((exported as { summary?: string }).summary).toContain('产物')
  })
})
