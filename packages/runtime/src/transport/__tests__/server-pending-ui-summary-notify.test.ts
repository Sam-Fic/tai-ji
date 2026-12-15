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
 * 装配形态沿用 server-ui-invalidation.test.ts 的最小 mock services 先例。
 */
import type { IConfigService, IModelService, ISessionService } from '../../interfaces.js'
import type { IMessageBus } from '../../services/message-bus/message-bus-interface.js'
import type { IModelConnectionTester } from '../../services/ports/model-connection-tester.js'
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import type { SkillRegistry } from '../../services/skill-registry.js'
import type { SessionSummaryPublisher } from '../../services/session/session-summary-publisher.js'
import { ExtensionTimeoutManager } from '../../services/extension-timeout-manager.js'
import { ExtensionMessageHandler } from '../extension-message-handler.js'
import { RuntimeServer } from '../server.js'
import type { ClientMessage } from '@taiji/shared'
import { describe, expect, it, vi } from 'vitest'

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
  server.setMessageBus({ publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), unsubscribeAll: vi.fn(), clearSession: vi.fn(), forgetSession: vi.fn() } as unknown as IMessageBus)
  server.setServices(sessionService, configService, modelService, {
    skillRegistry: {} as SkillRegistry,
    providerCredentialResolver: {} as IProviderCredentialResolver,
    connectionTester: {} as IModelConnectionTester,
    summaryPublisher: publisher,
  })
  return { server, sessionService }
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

/** 生产同形 ExtensionMessageHandler ctx：clearExtensionTimeout 薄委托 server 单点（server-routes.ts 装配形态镜像）。 */
function makeExtensionHandler(server: RuntimeServer, sessionService: ISessionService) {
  return new ExtensionMessageHandler({
    send: vi.fn(),
    reply: vi.fn(),
    sendError: vi.fn(),
    sessionService,
    extensionService: undefined,
    extensionTimeoutMgr: new ExtensionTimeoutManager(),
    clearExtensionTimeout: (requestId) => server.clearExtensionTimeout(requestId),
  })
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

    const handler = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    // 摘除真实发生（server 挂起表回落空）+ 摘除命中发帧
    expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('req-1', { option: 'a' }, 'select')
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
  })

  it('②b 应答口幂等 miss：重复应答（表已空）不重复发帧', async () => {
    const publisher = makePublisher()
    const client = { sendExtensionUiResponse: vi.fn(() => true) }
    const { server, sessionService } = makeServer(publisher, client)
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })

    const handler = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)
    publisher.notifySessionChanged.mockClear()
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(publisher.notifySessionChanged).not.toHaveBeenCalled()
  })

  it('②c 应答口 error 分支（无活跃 client）：同样经摘除口发帧（挂起表不残留）', async () => {
    const publisher = makePublisher()
    const { server, sessionService } = makeServer(publisher, undefined) // getRpcClient → undefined
    server.registerExtensionTimeout('s1', 'req-1', 'select', { dialogKind: 'select' })
    publisher.notifySessionChanged.mockClear()

    const handler = makeExtensionHandler(server, sessionService)
    await handler.handleExtensionMessage(uiResponseMsg('s1', 'req-1'), {} as never)

    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(publisher.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(publisher.notifySessionChanged).toHaveBeenCalledWith('s1', 'pending-ui')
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
