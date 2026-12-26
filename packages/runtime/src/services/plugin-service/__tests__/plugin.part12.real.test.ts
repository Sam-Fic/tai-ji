/**
 * plugin.part12.real.test.ts —— plugin:viewUpdate / plugin:uiRequest 经 bus publish + plugin.uiEvent 值回传。
 *
 * P5 落盘（bucket B48 part 12/15）；源 bundle test/domains-bundle.test.ts 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IMessageBroker, ISessionService } from '../../../interfaces.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import type { BusClient } from '../../message-bus/types.js'
import { PluginRegistry } from '../plugin-registry.js'
import type { PluginRpcServer, WorkerPort } from '../plugin-rpc-server.js'
import { PLUGIN_UI_EVENT_NOTIFY } from '../plugin-rpc-setup.js'
import { PluginService } from '../plugin-service.js'
import type { IPluginServiceDeps, PluginDescriptor, RpcRequest } from '../plugin-types.js'

function createMockClient(): BusClient & { sent: string[] } {
  const sent: string[] = []
  return {
    readyState: 1,
    send: (data: string) => {
      sent.push(data)
    },
    sent,
  }
}

function createMockBroker_m5(): IMessageBroker & { broadcasts: unknown[] } {
  const broadcasts: unknown[] = []
  return {
    broadcasts,
    send: vi.fn(),
    broadcast: vi.fn((msg) => {
      broadcasts.push(msg)
    }),
    sendError: vi.fn(),
  }
}

function createActiveSessionStub(sessionId: string): ISessionService {
  return {
    listPersistedSessions: () => [{
      cwd: '/tmp',
      sessions: [{ id: sessionId, label: sessionId, cwd: '/tmp', status: 'active', lastActiveAt: 1, modelId: 'test-model' }],
    }],
  } as unknown as ISessionService
}

function createMockPort_m2_m2_m2_m2_m2_m2_m2_m2_d1(): WorkerPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  } as unknown as WorkerPort & { messages: unknown[] }
}

function wiredPluginService(opts: { sessionService?: ISessionService; descriptors?: PluginDescriptor[] } = {}) {
  const broker = createMockBroker_m5()
  const broadcastFn = vi.fn()
  const deps: IPluginServiceDeps = { broadcastFn, ...opts }
  const registry = new PluginRegistry('/tmp/fake-project', '/tmp/fake-project')
  // 会话域 views.update 存储资格校验（composer-tray-protocol D6）读本插件清单声明副本——
  // 测试推树的插件须带 contributes.views descriptor（缺省无声明 → UNDECLARED_VIEW_ID 拒绝）。
  if (opts.descriptors) registry.cacheDescriptors(opts.descriptors)
  const service = new PluginService(registry, broker, deps)
  ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
  const rpcServer = (service as unknown as { rpcServer: { methods: Map<string, (params: Record<string, unknown>) => Promise<unknown>>; registerWorker(w: string, p: WorkerPort): void; dispatch(w: string, message: RpcRequest): Promise<void> } }).rpcServer
  const port = createMockPort_m2_m2_m2_m2_m2_m2_m2_m2_d1()
  rpcServer.registerWorker('w1', port)
  const dispatch = (method: string, params: Record<string, unknown>) =>
    rpcServer.dispatch('w1', { jsonrpc: '2.0', id: 1, method, params })
  return { service, broker, broadcastFn, dispatch }
}

function createMockPort_m3<T extends { postMessage(msg: unknown): void }>(): T & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  } as T & { messages: unknown[] }
}

function createMockBroker_m6(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}

function wiredService(registryOverrides: {
  descriptors?: Record<string, PluginDescriptor>
  workerIds?: Record<string, string>
} = {}, deps?: { broadcastFn?: (type: string, payload: unknown) => void }) {
  const descriptors = registryOverrides.descriptors ?? {
    'wool-workbuddy': { pluginId: 'wool-workbuddy', pluginPath: '/tmp/wool-workbuddy' } as PluginDescriptor,
  }
  const registry = {
    getDescriptor: (pluginId: string) => descriptors[pluginId],
  }
  const service = new PluginService(registry as never, createMockBroker_m6(), deps)
  ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
  const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
  const host = (service as unknown as { host: { getWorkerHandle(id: string): { workerId: string } | undefined } }).host
  host.getWorkerHandle = (pluginId: string) =>
    registryOverrides.workerIds === undefined || registryOverrides.workerIds[pluginId] === undefined
      ? { workerId: 'w1' }
      : { workerId: registryOverrides.workerIds[pluginId] }
  const port = createMockPort_m3<WorkerPort>()
  rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'wool-workbuddy' })
  return { service, rpcServer, port }
}

describe('plugin-hooks-bundle', () => {
describe('plugin-extension-bus-publish', () => {
describe('W08: plugin:viewUpdate 经 bus publish（transient）', () => {
  /** p1 带 view 声明副本（D6 存储资格校验的判定输入；声明 placement 与盖印见 RL6 用例） */
  const p1Declared = {
    pluginId: 'p1',
    contributes: { views: [{ id: 'v1', placement: 'sidebar.tab', title: 'V1' }] },
  } as PluginDescriptor

  it('bus 装配 + 活跃 session → 订阅者收到、无 seq、不入 ring、seq 计数不变、不再 broadcast', async () => {
    const bus = new MessageBus()
    const { service, broker, broadcastFn, dispatch } = wiredPluginService({ sessionService: createActiveSessionStub('s1'), descriptors: [p1Declared] })
    service.setMessageBus(bus)

    const ws = createMockClient()
    bus.subscribe('s1', ws)

    // [D1/u5b] views.update 按显式 payload.sessionId 归属投递（旧「活跃会话」盖戳已删）
    await dispatch('plugin.views.update', { pluginId: 'p1', viewId: 'v1', guiTree: [], sessionId: 's1' })

    // 订阅者收到（直传）
    expect(ws.sent).toHaveLength(1)
    const parsed = JSON.parse(ws.sent[0]!) as { type: string; payload: { sessionId: string; viewId: string; pluginId: string }; seq?: number }
    expect(parsed.type).toBe('plugin:viewUpdate')
    expect(parsed.payload.sessionId).toBe('s1')
    expect(parsed.payload.viewId).toBe('v1')
    expect(parsed.payload.pluginId).toBe('p1')
    // transient：无 seq 字段
    expect(parsed.seq).toBeUndefined()

    // transient：不入 ring、seq 计数不推进（第二个订阅者回放视角）
    const ws2 = createMockClient()
    const snap = bus.subscribe('s1', ws2)
    expect(snap.snapshot).toHaveLength(0)
    expect(snap.lastSeq).toBe(0)

    // 不再 broadcast（02 D1-1：sid 为 string 时只 publish）
    expect(broadcastFn).not.toHaveBeenCalled()
    expect(broker.broadcast).not.toHaveBeenCalled()
  })

  it('bus 未装配 → 回退全局广播（broadcastFn），消息不丢', async () => {
    const { broadcastFn, dispatch } = wiredPluginService({ sessionService: createActiveSessionStub('s1'), descriptors: [p1Declared] })

    await dispatch('plugin.views.update', { pluginId: 'p1', viewId: 'v1', guiTree: [], sessionId: 's1' })

    expect(broadcastFn).toHaveBeenCalledTimes(1)
    const [type, payload] = broadcastFn.mock.calls[0] as [string, { sessionId: string; viewId: string }]
    expect(type).toBe('plugin:viewUpdate')
    expect(payload.sessionId).toBe('s1')
    expect(payload.viewId).toBe('v1')
  })

  it('m3: 同 tick 连续 views.update → push id 单调递增不碰撞（原 vu_${Date.now()} 同毫秒碰撞）', async () => {
    const bus = new MessageBus()
    const { service } = wiredPluginService({ sessionService: createActiveSessionStub('s1') })
    service.setMessageBus(bus)
    const ws = createMockClient()
    bus.subscribe('s1', ws)

    // 直接调 publishViewUpdate 四次（rpc dispatch 路径等价，绕开 worker 回环更聚焦 id 语义）：
    // 同 viewId 旧 generation 重推 + 新 viewId 同毫秒混发——transient 类逐帧直传（无合并），
    // 4 连发 = 4 帧，m3 断言面 = 4 个 push id 在同一毫秒内互不碰撞。
    const mkPayload = (viewId: string, generation: number) => ({
      sessionId: 's1', viewId, pluginId: 'p1',
      // 空树字面量推断 never[]，可赋给 GuiComponent[]（原 `as unknown[]` 逃逸类型检查，tsc 报错）
      guiTree: [], updatedAt: Date.now(),
      // U2：payload = ViewSnapshotItem（generation 必填，全量替换代际）
      generation,
    })
    service.publishViewUpdate(mkPayload('v1', 1))
    service.publishViewUpdate(mkPayload('v2', 1))
    service.publishViewUpdate(mkPayload('v1', 2))
    service.publishViewUpdate(mkPayload('v2', 2))

    expect(ws.sent).toHaveLength(4)
    const ids = ws.sent.map((m) => (JSON.parse(m) as { id: string }).id)
    for (const id of ids) {
      expect(id).toMatch(/^vu_\d+$/)
    }
    // 单调计数器：同毫秒 4 连发 id 全不碰撞（原 Date.now() 形态在此必撞）
    expect(new Set(ids).size).toBe(4)
  })
})
// ══════════════════════════════════════════════════════════════
// plugin:uiRequest —— stream 类（分配 seq、入 ring 可回放）
// ══════════════════════════════════════════════════════════════

describe('W08: plugin:uiRequest 经 bus publish（stream）', () => {
  /** 触发一次 uiRequest：调 plugin.ui.showConfirm RPC，返回 confirm promise。 */
  function triggerUiRequest(service: PluginService): Promise<unknown> {
    const rpcServer = (service as unknown as { rpcServer: { methods: Map<string, (params: Record<string, unknown>) => Promise<unknown>> } }).rpcServer
    return rpcServer.methods.get('plugin.ui.showConfirm')!({
      pluginId: 'test-plugin',
      title: 'Confirm?',
      message: 'Are you sure?',
    })
  }

  it('bus 装配 + 活跃 session → 订阅者收到、有 seq、入 ring；不再全局 broadcast', async () => {
    const bus = new MessageBus()
    const broker = createMockBroker_m5()
    const service = new PluginService(
      new PluginRegistry('/tmp/fake-project', '/tmp/fake-project'),
      broker,
      { broadcastFn: vi.fn(), sessionService: createActiveSessionStub('s1') },
    )
    service.setMessageBus(bus)
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()

    const ws = createMockClient()
    bus.subscribe('s1', ws)

    const confirmPromise = triggerUiRequest(service)

    // 订阅者收到（stream 类）
    expect(ws.sent).toHaveLength(1)
    const parsed = JSON.parse(ws.sent[0]!) as { type: string; payload: { sessionId: string; requestId: string }; seq?: number }
    expect(parsed.type).toBe('plugin:uiRequest')
    expect(parsed.payload.sessionId).toBe('s1')
    expect(parsed.payload.requestId).toBeTruthy()
    expect(parsed.seq).toBe(1)

    // 入 ring：第二个订阅者回放可见
    const ws2 = createMockClient()
    const snap = bus.subscribe('s1', ws2)
    expect(snap.snapshot).toHaveLength(1)
    expect(snap.snapshot[0]!.type).toBe('plugin:uiRequest')
    expect(snap.snapshot[0]!.seq).toBe(1)
    expect(snap.lastSeq).toBe(1)

    // sid 为 string 时不再全局 broadcast（02 D1-1）
    expect(broker.broadcast).not.toHaveBeenCalled()

    // 收尾：respond 命中返回被摘请求归属（sessionId 供 respond 终结帧发布）
    const resolved = service.handleUiResponse(parsed.payload.requestId, true)
    expect(resolved).toEqual({ requestId: parsed.payload.requestId, sessionId: 's1' })
    await expect(confirmPromise).resolves.toBe(true)
    // 重复应答 / 未知 id：miss 返回 null（handler 据此回 unknown_request 拒绍错）
    expect(service.handleUiResponse(parsed.payload.requestId, true)).toBeNull()
  })

  it('无活跃 session（sid undefined）+ bus 装配 → 保持全局 broadcast，bus 零 publish', async () => {
    const bus = new MessageBus()
    const publishSpy = vi.spyOn(bus, 'publish')
    const broker = createMockBroker_m5()
    const service = new PluginService(
      new PluginRegistry('/tmp/fake-project', '/tmp/fake-project'),
      broker,
      { broadcastFn: (type, payload) => broker.broadcast({ type, payload } as never) },
    )
    service.setMessageBus(bus)
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()

    const confirmPromise = triggerUiRequest(service)

    // sid undefined：全局 broadcast 兜底（无活跃 session 的弹窗必达全部连接）
    expect(broker.broadcast).toHaveBeenCalledTimes(1)
    const bcast = broker.broadcasts[0] as { type: string; payload: { requestId: string; sessionId?: string } }
    expect(bcast.type).toBe('plugin:uiRequest')
    expect(bcast.payload.sessionId).toBeUndefined()
    expect(publishSpy).not.toHaveBeenCalled()

    // 无活跃 session：respond 命中仍返回归属（无 sessionId 字段——全局弹窗无会话订阅方）
    expect(service.handleUiResponse(bcast.payload.requestId, true)).toEqual({ requestId: bcast.payload.requestId })
    await expect(confirmPromise).resolves.toBe(true)
  })
})

})

describe('plugin-ui-event-channel', () => {
describe('plugin.uiEvent 值回传投递（D8）', () => {
  let port: ReturnType<typeof createMockPort_m3<WorkerPort>>
  let service: PluginService

  beforeEach(() => {
    const wired = wiredService()
    port = wired.port
    service = wired.service
  })

  it('WS 帧 handler → deliverPluginUiEvent：单向通知发往插件 Worker（viewId/componentId/event/value 原样透传）', async () => {
    await service.deliverPluginUiEvent('wool-workbuddy', 'authorize-view', 'pat-input', 'change', 'token-123')

    expect(port.messages).toHaveLength(1)
    // rpcServer.notify 消息形态：{ type:'rpc', notification: { jsonrpc, method, params } }
    const envelope = port.messages[0] as { type?: string; notification?: { method?: string; params?: { viewId?: string; componentId?: string; event?: string; value?: unknown } } }
    expect(envelope.type).toBe('rpc')
    expect(envelope.notification?.method).toBe(PLUGIN_UI_EVENT_NOTIFY)
    expect(envelope.notification?.params).toEqual({
      viewId: 'authorize-view',
      componentId: 'pat-input',
      event: 'change',
      value: 'token-123',
    })
  })

  it('fire-and-forget：投递不等待插件回执即 resolve（无 pending 链）', async () => {
    // 通知下发后无回传通道——deliverPluginUiEvent 不悬挂即为本语义
    await expect(
      service.deliverPluginUiEvent('wool-workbuddy', 'v', 'c', 'change', 42),
    ).resolves.toBeUndefined()
  })

  it('插件不存在（卸载/禁用后迟到回传）→ warn 丢弃，不崩、不下发', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await service.deliverPluginUiEvent('ghost-plugin', 'v', 'c', 'change', 'x')
      expect(port.messages).toHaveLength(0)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('plugin not found: ghost-plugin'))
    } finally {
      warnSpy.mockRestore()
    }
  })
})
})
});
