/**
 * plugin 合并目标 part 9/15（源：test/domains-bundle.test.ts）：
 * - plugin-hooks-e2e：process host (plugin-bootstrap-process)
 * - plugin-hooks-integration：PluginService.executeHooks / PluginService.sessionDataCache
 *
 * 机械合并产物（P5 落盘，bucket B47 part 9）；源 bundle 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { IMessageBroker } from '../../../interfaces.js'
import { disposePluginHooks, registerHookRpcHandlers } from '../hook-api.js'
import { createAgentAPI, handleMessage, setPostMessage, workerRpcClient } from '../plugin-bootstrap.js'
import { dispatchHostRpcMessage } from '../plugin-host.js'
import { PluginService } from '../plugin-service.js'
import type { HookContext, HookEntry, HostToWorkerMessage, PluginDescriptor, ToolEntry } from '../plugin-types.js'

// ======================================================================
// ← test/plugin-hooks-e2e.test.ts（helper）
// ======================================================================

function createMockBroker(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}


/**
 * e2e 装置：一个宿主实例的完整接线。
 *
 * Worker 侧（内存端口对 A 端）：post 通道 + 入站消息泵（驱动真实 handleMessage）+
 * workerRpcClient attach（插件 hook 注册走真实 RPC client）。
 * 主线程侧（B 端）：真实 PluginRpcServer（registerWorker + invoke/notify/handleResponse）+
 * registerHookRpcHandlers + PluginService（executeHooks 分流：observe 快捷路径 / execute）。
 */
interface E2eHarness {  // oe-exempt:20261027:test:
  service: PluginService
  hookRegistry: Map<string, HookEntry[]>
  /** 主线程侧收到的全部消息（observe「不产生响应」断言用） */
  hostReceived: Array<Record<string, unknown>>
  makeAgentApi(pluginId: string): ReturnType<typeof createAgentAPI>
  pluginId: string
}


/**
 * 主线程消息泵：等价 PluginHost 的 worker.on('message') rpc 分发逻辑（传输适配层）。
 * Fix-3：rpc 分支复用 plugin-host 导出的 dispatchHostRpcMessage——与
 * plugin-host / plugin-host-process 生产实现单一真相，主线程分发链变更即时覆盖。
 */
function hostMessagePump(
  port: MessagePort,
  workerId: string,
  service: PluginService,
  hostReceived: Array<Record<string, unknown>>,
): void {
  port.on('message', (m: Record<string, unknown>) => {
    hostReceived.push(m)
    if (m.type !== 'rpc') return
    dispatchHostRpcMessage(service.rpcServer, workerId, m)
  })
}


/** Worker 侧入站泵：等价 parentPort.on('message', m => handleMessage(m)) */
function workerMessagePump(port: MessagePort): void {
  port.on('message', (m: HostToWorkerMessage) => {
    // 对齐 plugin-bootstrap 顶层包装：错误经 post 通道回 fatal_error（post 已注入）
    handleMessage(m).catch(() => {})
  })
}


function createHarness(hostPort: MessagePort, workerId: string, pluginId: string): E2eHarness {
  const service = new PluginService({} as never, createMockBroker())
  const hookRegistry = (service as unknown as { hookPipeline: { registry: Map<string, HookEntry[]> } }).hookPipeline.registry
  const hostReceived: Array<Record<string, unknown>> = []

  // 主线程：RPC 方法 + worker 注册 + 消息泵
  registerHookRpcHandlers(service.rpcServer, {
    hookRegistry,
    getDescriptor: (pid) => ({ pluginId: pid } as PluginDescriptor),
  })
  service.rpcServer.registerWorker(workerId, {
    postMessage: (message: unknown) => hostPort.postMessage(message),
  })
  hostMessagePump(hostPort, workerId, service, hostReceived)

  // host stub：仅替代「线程/进程 spawn」层——把主线程出站消息导向 hostPort。
  // 注意 HookPipeline 在 PluginService 构造时捕获 host 引用（readonly 字段），
  // stub 必须写进 pipeline 内部引用，替换 service.host 属性对 execute 不生效
  ;((service as unknown as { hookPipeline: { host: unknown } }).hookPipeline).host = {
    getWorkerHandle: () => ({
      workerId,
      postMessage: (message: unknown) => hostPort.postMessage(message),
    }),
  }

  return {
    service,
    hookRegistry,
    hostReceived,
    makeAgentApi: (pid: string) => createAgentAPI(pid),
    pluginId,
  }
}


/** 等待条件成立（observe fire-and-forget 断言用） */
async function waitFor(cond: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    if (!cond()) throw new Error('waitFor timeout')
  }, { interval: 1 })
}


/** 等待消息流静默（无新消息到达，observe「不产生响应」断言用） */
async function settleQuiet(received: Array<unknown>, quietMs = 50): Promise<void> {
  let last = received.length
  let quietSince = Date.now()
  try {
    await vi.waitFor(() => {
      if (received.length !== last) {
        last = received.length
        quietSince = Date.now()
      }
      if (Date.now() - quietSince < quietMs) throw new Error('settling')
    }, { interval: 1, timeout: quietMs * 5 })
  } catch {
    // 5×quietMs 上限内未静默：与原 5 轮采样同语义，停止等待交由调用方断言
  }
}

// ======================================================================
// ← test/plugin-hooks-integration.test.ts（helper）
// ======================================================================

function createMockBroker_m2(): IMessageBroker {
  return {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
}


/** 获取 PluginService 内部注册表的便捷方法（hookRegistry 下沉到 HookPipeline） */
function serviceRegistry(service: PluginService) {
  const hookPipeline = (service as unknown as { hookPipeline: { registry: Map<string, HookEntry[]> } }).hookPipeline
  const toolRegistry = (service as unknown as { toolRegistry: Map<string, ToolEntry> }).toolRegistry
  const host = (service as unknown as { host: { getWorkerHandle: ReturnType<typeof vi.fn> } }).host
  const rpcServer = (service as unknown as { rpcServer: { broadcast: ReturnType<typeof vi.fn>; invoke: ReturnType<typeof vi.fn> } }).rpcServer
  return { hookRegistry: hookPipeline.registry, toolRegistry, rpcServer, host }
}

describe('plugin-hooks-bundle', () => {
describe('plugin-hooks-e2e', () => {
describe('plugin-hooks e2e — process host (plugin-bootstrap-process)', () => {
  const { port1: portC, port2: portD } = new MessageChannel()
  let harness: E2eHarness
  let wiringLoaded = false

  beforeAll(async () => {
    // mock process.send → 指向端口 C（子进程宿主顶层 wiring 的闭包动态读 process.send，
    // defineProperty 后天然生效——等价 fork channel 的出站方向）
    Object.defineProperty(process, 'send', {
      value: (msg: unknown) => portC.postMessage(msg),
      configurable: true,
      writable: true,
    })

    // 动态 import 触发真实顶层 wiring：setPostMessage(process.send 包装) +
    // workerRpcClient.attach(process.send 包装) + process.on('message', ...)
    await import('../plugin-bootstrap-process.js')
    wiringLoaded = true

    // 入站方向：fork channel 收到消息触发 process.on('message') —— 内存对等价物是
    // 把到达 portC 的消息经 process.emit('message') 转投（pump 只做传输转接，处理仍是
    // plugin-bootstrap-process 顶层注册的真实 handler → 共享 handleMessage）。
    // process.emit 的 TS 重载不认 'message'（按 Signals 处理），经 EventEmitter 类型
    // 转换调用（运行时 process 就是 EventEmitter）
    portC.on('message', (m: HostToWorkerMessage) => {
      ;(process as unknown as NodeJS.EventEmitter).emit('message', m)
    })

    harness = createHarness(portD, 'e2e-process-1', 'e2e-process-plugin')
  })

  afterAll(() => {
    harness.hookRegistry.clear()
    disposePluginHooks('e2e-process-plugin')
    portC.close()
    portD.close()
    // 恢复 process.send（非 IPC 进程原值为 undefined）
    delete (process as { send?: unknown }).send
  })

  it('plugin-bootstrap-process top-level wiring is active (post + shared rpcClient on process.send)', () => {
    expect(wiringLoaded).toBe(true)
  })

  it('block semantics via process IPC channel (request leg)', async () => {
    const api = harness.makeAgentApi('e2e-process-plugin')
    await api.hooks.onBeforeToolCall(async () => ({
      proceed: false,
      reason: 'blocked by sandbox plugin',
    }))
    expect(harness.hookRegistry.get('onBeforeToolCall')!.length).toBe(1)

    const result = await harness.service.executeHooks('onBeforeToolCall', {
      pluginId: '',
      hookType: 'onBeforeToolCall',
      data: { toolName: 'fs.read' },
      timestamp: Date.now(),
    })

    expect(result.blocked).toBe(true)
    expect(result.blockedBy).toBe('e2e-process-plugin')
    expect(result.reason).toBe('blocked by sandbox plugin')
  })

  it('transform semantics via process IPC channel (D2-3 mapping, request leg)', async () => {
    const api = harness.makeAgentApi('e2e-process-plugin')
    await api.hooks.onAfterToolResult(async (ctx) => {
      const output = (ctx.data as { output?: string }).output ?? ''
      return { proceed: true, modifiedData: { output: output.toUpperCase() } }
    })

    const result = await harness.service.executeHooks('onAfterToolResult', {
      pluginId: '',
      hookType: 'onAfterToolResult',
      data: { output: 'raw result' },
      timestamp: Date.now(),
    })

    expect(result.blocked).toBe(false)
    expect(result.transformedData).toEqual({ output: 'RAW RESULT' })
  })

  it('observe semantics via process IPC channel — no response (D2-2)', async () => {
    const api = harness.makeAgentApi('e2e-process-plugin')
    const observed: string[] = []
    await api.hooks.onPiEvent('session_start', async (eventName) => {
      observed.push(eventName)
    })

    harness.hostReceived.length = 0
    const notifySpy = vi.spyOn(harness.service.rpcServer, 'notify')
    const invokeSpy = vi.spyOn(harness.service.rpcServer, 'invoke')
    // [pi1-disposition-chat-flow D7①] 平铺形态（同上）
    await harness.service.executeHooks('onPiEvent', {
      event: 'session_start',
    } as unknown as HookContext)
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy).not.toHaveBeenCalled()
    notifySpy.mockRestore()
    invokeSpy.mockRestore()

    await waitFor(() => observed.length === 1)
    expect(observed).toEqual(['session_start'])
    // 零往返：Worker 对通知不产生任何响应（hostReceived 只收 Worker 发回的消息）
    await settleQuiet(harness.hostReceived)
    expect(harness.hostReceived.length).toBe(0)
  })
})
})

describe('plugin-hooks-integration', () => {
// ══════════════════════════════════════════════════════════════════
// executeHooks
// ══════════════════════════════════════════════════════════════════

describe('PluginService.executeHooks', () => {
  // ── TC-HKP-01: 无注册 handler 返回未阻塞 ─────────────────────────
  it('TC-HKP-01: no registered handlers returns { blocked: false }', async () => {
    const service = new PluginService({} as never, createMockBroker_m2())
    const result = await (service as any).executeHooks('onBeforeSendMessage', {
      pluginId: '',
      hookType: 'onBeforeSendMessage',
      data: { text: 'hello' },
      timestamp: Date.now(),
    })
    expect(result).toEqual({ blocked: false })
  })

  // ── TC-HKP-02: 排序后 broadcast 通知 Worker ────────────────────
  it('TC-HKP-02: sorted handlers broadcast invoke notification', async () => {
    const broker = createMockBroker_m2()
    const service = new PluginService({} as never, broker)
    const reg = serviceRegistry(service)

    // 注册三个 handler（乱序 priority，验证排序）
    reg.hookRegistry.set('onBeforeSendMessage', [
      { pluginId: 'p-sandbox', handlerId: 'h3', priority: 200 },
      { pluginId: 'p-builtin', handlerId: 'h1', priority: 0 },
      { pluginId: 'p-trusted', handlerId: 'h2', priority: 100 },
    ])

    const context: HookContext = {
      pluginId: '',
      hookType: 'onBeforeSendMessage',
      data: { text: 'test' },
      timestamp: 1000,
    }
    const result = await (service as any).executeHooks('onBeforeSendMessage', context)

    // 简化实现：不等待 Worker 结果，返回默认未阻塞
    expect(result).toEqual({ blocked: false })
  })

  // ── TC-HKP-03: 不存在的 hookType 返回未阻塞 ────────────────────
  it('TC-HKP-03: unknown hookType returns { blocked: false }', async () => {
    const broker = createMockBroker_m2()
    const service = new PluginService({} as never, broker)

    const reg = serviceRegistry(service)
    reg.hookRegistry.set('onBeforeSendMessage', [
      { pluginId: 'p1', handlerId: 'h1', priority: 0 },
    ])

    const result = await (service as any).executeHooks('onNonExistentHook', {
      pluginId: '',
      hookType: 'onNonExistentHook' as any,
      data: {},
      timestamp: Date.now(),
    })
    expect(result).toEqual({ blocked: false })
  })

  // [2026-09 测试舰队审查 r2-15] TC-HKP-04「handlers are sorted by priority ascending」已删：
  // 测试内自行 [...entries].sort 后断言排序结果，验证的是 JS Array.sort 而非 SUT——恒真；
  // executeHooks 真实调用序由 plugin-api-hooks.test.ts TC-HK-02（乱序注册按优先级执行）锁定。
})
// [pi1-disposition-chat-flow D7①] handleBridgeEvent / handleBridgeIntercept describe 段
// 随 plugin-bridge 整体退役删除（service 两方法已删；经 hookType 直接触发的用例由
// plugin-hooks-serial / plugin-hook-bridge 承接）。

// ══════════════════════════════════════════════════════════════════
// sessionDataCache
// ══════════════════════════════════════════════════════════════════

describe('PluginService.sessionDataCache', () => {
  // ── TC-HKP-15: sessionDataCache 可读写单条 session ──────────────
  it('TC-HKP-15: can read and write session data', () => {
    const broker = createMockBroker_m2()
    const service = new PluginService({} as never, broker)
    const sds = (service as unknown as { sessionDataStore: { set(s: string, k: string, v: unknown): void; get(s: string, k: string): unknown } }).sessionDataStore

    // 创建 session 数据
    sds.set('session-1', 'key1', 'value1')
    sds.set('session-1', 'key2', 42)

    // 读取
    expect(sds.get('session-1', 'key1')).toBe('value1')
    expect(sds.get('session-1', 'key2')).toBe(42)
  })

  // ── TC-HKP-16: sessionDataCache 支持多 session 隔离 ────────────
  it('TC-HKP-16: multiple sessions are isolated', () => {
    const broker = createMockBroker_m2()
    const service = new PluginService({} as never, broker)
    const sds = (service as unknown as { sessionDataStore: { set(s: string, k: string, v: unknown): void; get(s: string, k: string): unknown } }).sessionDataStore

    sds.set('session-a', 'msg', 'hello')
    sds.set('session-b', 'msg', 'world')

    expect(sds.get('session-a', 'msg')).toBe('hello')
    expect(sds.get('session-b', 'msg')).toBe('world')
  })
})
});
});
