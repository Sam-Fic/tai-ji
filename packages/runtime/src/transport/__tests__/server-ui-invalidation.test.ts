/**
 * 失效信令闭环（askuser-float 根治）—— invalidatePendingUiRequests 的 pi 侧回投行为。
 *
 * 根因锚点：非 respond 终结挂起 UI 请求（turn-aborted / plan-aborted / session-destroyed）
 * 时，若只摘 runtime pending 表 + 广播 renderer，宿主 pi 的 dialog promise
 *（ctx.ui.select/confirm/input/editor 经 createDialogPromise 挂起）没有 settle 通道——
 * pi 侧仅 stdin 应答 / opts.signal / opts.timeout 三路可 settle，turn abort 不清
 * pendingExtensionRequests。宿主 pi 内 subagent-core L2 DialogGlobalQueue 的 head 由该
 * promise 驱动（channel handler / defaultDialogForward await 它），promise 永挂 =
 * L2 head 僵尸 = 后续全部 subagent dialog 排队不转发（帧根本不产生，弹框不出现）。
 *
 * 契约：失效即回投 cancelled 应答（sendExtensionUiResponse(requestId, null, method) →
 * wire {type:'extension_ui_response', id, cancelled:true} → pi resolve(undefined)），
 * 事件驱动零时间机制；pi 进程不在时不派发（进程死亡已终结其全部 promise）；
 * 广播帧（renderer 摘除）与回投互不依赖，各自完成。
 *
 * 装配形态沿用 server-vid-guard.test.ts 的最小 mock services 先例。
 */
import type { IConfigService, IModelService, ISessionService } from '../../interfaces.js'
import type { IMessageBus } from '../../services/message-bus/message-bus-interface.js'
import type { IModelConnectionTester } from '../../services/ports/model-connection-tester.js'
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import type { SkillRegistry } from '../../services/skill-registry.js'
import { RuntimeServer } from '../server.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** 最小 mock services（server-vid-guard.test.ts 同款形态）。 */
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

/** IMessageBus stub：invalidatePendingUiRequests 只消费 publish。 */
function makeBus() {
  return {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
    forgetSession: vi.fn(),
  }
}

function makeServer(client: { sendExtensionUiResponse: (id: string, response: unknown, method?: string) => boolean } | undefined, bus = makeBus()): {
  server: RuntimeServer
  bus: ReturnType<typeof makeBus>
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
    const { server } = makeServer({ sendExtensionUiResponse })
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
    const { server } = makeServer({ sendExtensionUiResponse })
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
    const { server, bus } = makeServer(undefined)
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
    const { server, bus } = makeServer({ sendExtensionUiResponse })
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
    const { server, bus } = makeServer({ sendExtensionUiResponse })

    const invalidated = server.invalidatePendingUiRequests('s1', 'turn-aborted')

    expect(invalidated).toEqual([])
    expect(sendExtensionUiResponse).not.toHaveBeenCalled()
    expect(bus.publish).not.toHaveBeenCalled()
  })
})
