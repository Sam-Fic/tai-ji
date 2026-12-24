/** @real-impl src/infra/pi/rpc-client.ts, src/interfaces.ts, src/services/plugin-service/hook-api.ts, src/services/plugin-service/plugin-bootstrap.ts, src/services/plugin-service/plugin-host.ts, src/services/plugin-service/plugin-registry.ts, src/services/plugin-service/plugin-service.ts, src/services/plugin-service/plugin-types.ts */
/**
 * plugin 合并目标 part 8/15（源：test/domains-bundle.test.ts）：
 * - plugin-hook-bridge：EventAdapter: onHookExecute callback / PluginService: registerSendMessageHook
 * - plugin-hooks-e2e：Worker host (plugin-bootstrap.handleMessage)
 *
 * 机械合并产物（P5 落盘，bucket B47 part 8）；源 bundle 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import type { PiMessage } from '../../../infra/pi/rpc-client.js'
import type { IMessageBroker } from '../../../interfaces.js'
import { createEventAdapter, type EventAdapterOptions, type WsSender } from '../../../../test/helpers/event-adapter-test-fixture.js'
import { disposePluginHooks, registerHookRpcHandlers } from '../hook-api.js'
import { createAgentAPI, handleMessage, setPostMessage, workerRpcClient } from '../plugin-bootstrap.js'
import { dispatchHostRpcMessage } from '../plugin-host.js'
import type { PluginRegistry } from '../plugin-registry.js'
import { PluginService } from '../plugin-service.js'
import type { HookContext, HookEntry, HookResult, HostToWorkerMessage, PluginDescriptor } from '../plugin-types.js'

// ======================================================================
// ← plugin-hooks-bundle.test.ts（helper）
// ======================================================================

type PiTestEvent = PiMessage & Record<string, unknown>


function piEvent(fields: PiTestEvent): PiTestEvent {
  return fields
}


// ── EventAdapter onHookExecute ────────────────────────────────

// 模块级测试 configDir：PluginService 的 configDir 缺省回退 process.cwd()（仅供单测的
// 兜底），不注入会在包目录 mkdirSync plugins 目录——vitest fs-guard 白名单外被拦。
const TEST_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'plugin-hook-bridge-cfg-'))

// ======================================================================
// ← test/plugin-hooks-e2e.test.ts（helper）
// ======================================================================

// ── Helpers ────────────────────────────────────────────────────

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

describe('plugin-hooks-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-hook-bridge', () => {
describe('EventAdapter: onHookExecute callback', () => {
  let sent: ServerMessage[]
  let send: WsSender

  beforeEach(() => {
    sent = []
    send = (msg) => { sent.push(msg) }
  })

  it('calls onHookExecute with correct hookType and context for tool_execution_start', async () => {
    const hookFn = vi.fn().mockResolvedValue({ blocked: false }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-1', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_start',
          toolCallId: 'tc-100',
          toolName: 'read_file',
          args: { path: '/tmp/a.txt' },
        }))
        return () => {}
      },
    })

    // Wait for async handleEvent
    await vi.waitFor(() => expect(hookFn).toHaveBeenCalled(), { interval: 1 })

    expect(hookFn).toHaveBeenCalledWith('onBeforeToolCall', {
      toolName: 'read_file',
      input: { path: '/tmp/a.txt' },
    })
  })

  it('calls onHookExecute for tool_execution_end with onAfterToolResult', async () => {
    const hookFn = vi.fn().mockResolvedValue({ blocked: false }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-2', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_end',
          toolCallId: 'tc-200',
          result: 'file contents here',
          isError: false,
        }))
        return () => {}
      },
    })

    await vi.waitFor(() => expect(hookFn).toHaveBeenCalled(), { interval: 1 })

    expect(hookFn).toHaveBeenCalledWith('onAfterToolResult', {
      toolCallId: 'tc-200',
      output: 'file contents here',
    })
  })

  it('blocks event when hookResult.blocked === true', async () => {
    const hookFn = vi.fn().mockResolvedValue({
      blocked: true,
      reason: 'Plugin blocked this tool',
    }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-3', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_start',
          toolCallId: 'tc-blocked',
          toolName: 'dangerous_tool',
          args: {},
        }))
        return () => {}
      },
    })

    await vi.waitFor(() => expect(hookFn).toHaveBeenCalled(), { interval: 1 })

    // Event is blocked — no message forwarded to frontend
    expect(sent).toHaveLength(0)
  })

  it('replaces input with transformedData when hook returns it', async () => {
    const transformedInput = { path: '/safe/path.txt', sanitized: true }
    const hookFn = vi.fn().mockResolvedValue({
      blocked: false,
      transformedData: transformedInput,
    }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-4', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_start',
          toolCallId: 'tc-transform',
          toolName: 'write_file',
          args: { path: '/unsafe/path.txt' },
        }))
        return () => {}
      },
    })

    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

    expect(sent[0].type).toBe('message.tool_call_start')
    // [w21] hook 改写同步回 entry.arguments（payload 换 entry 形态）
    const payload = sent[0].payload as { entry: { arguments?: unknown } }
    expect(payload.entry.arguments).toEqual(transformedInput)
  })

  it('replaces output with transformedData for tool_execution_end', async () => {
    const hookFn = vi.fn().mockResolvedValue({
      blocked: false,
      transformedData: 'REDACTED OUTPUT',
    }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-5', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_end',
          toolCallId: 'tc-trans-end',
          result: 'sensitive data',
          isError: false,
        }))
        return () => {}
      },
    })

    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

    expect(sent[0].type).toBe('message.tool_call_end')
    // [w21] hook 改写同步回 entry.message.content（text block 数组，pi 持久化形态）
    const payload = sent[0].payload as { entry: { message: { content?: unknown } } }
    expect(payload.entry.message.content).toEqual([{ type: 'text', text: 'REDACTED OUTPUT' }])
  })

  // ── type-safety 检查（interpreter handleToolCallStart / handleToolCallEnd 检查目标）──
  // hook 是第三方插件代码（不可信源）：畸形 transformedData 不得以谎报类型进 wire 帧 /
  // 持久化 entry 契约（arguments/content text block）。检查在「裸赋值透传」形态下会红。

  it('guards: onBeforeToolCall 返回非对象 transformedData → 丢弃改写保原始 input（不透传进 entry.arguments）', async () => {
    for (const bad of ['string-rewrite', 42, ['array']]) {
      sent = []
      const hookFn = vi.fn().mockResolvedValue({ blocked: false, transformedData: bad }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>
      const adapter = createEventAdapter('sess-guard-in', send, { onHookExecute: hookFn })
      const original = { path: '/original.txt' }

      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent({ type: 'tool_execution_start', toolCallId: 'tc-g1', toolName: 'write_file', args: original }))
          return () => {}
        },
      })
      await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

      const payload = sent[0].payload as { entry: { arguments?: unknown } }
      expect(payload.entry.arguments).toEqual(original) // 原始 input 保留
    }
  })

  it('guards: onAfterToolResult 返回非字符串 transformedData → 丢弃改写保原始 output（content 契约 string）', async () => {
    for (const bad of [{ obj: 1 }, ['array'], 7]) {
      sent = []
      const hookFn = vi.fn().mockResolvedValue({ blocked: false, transformedData: bad }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>
      const adapter = createEventAdapter('sess-guard-out', send, { onHookExecute: hookFn })

      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent({ type: 'tool_execution_end', toolCallId: 'tc-g2', result: 'original output', isError: false }))
          return () => {}
        },
      })
      await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

      const payload = sent[0].payload as { entry: { message: { content?: unknown } } }
      expect(payload.entry.message.content).toEqual([{ type: 'text', text: 'original output' }]) // 原始 output 保留
    }
  })

  it('guards: pi 契约外畸形 args（string）→ entry.arguments 归一 {}（wire 帧不携带谎报类型）', async () => {
    const hookFn = vi.fn().mockResolvedValue({ blocked: false }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>
    const adapter = createEventAdapter('sess-guard-args', send, { onHookExecute: hookFn })

    adapter.attach({
      onEvent: (listener) => {
        // pi 契约 args 恒为对象（ADR-0037）——畸形 string 经 isPlainRecord 检查归一 {}
        listener(piEvent({ type: 'tool_execution_start', toolCallId: 'tc-g3', toolName: 'bash', args: 'not-an-object' }))
        return () => {}
      },
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

    const payload = sent[0].payload as { entry: { arguments?: unknown } }
    expect(payload.entry.arguments).toEqual({})
  })

  it('锚点补挂：toolcall_end 先到 → tool_call_start 帧的 entry 携带 contentIndex + messageId', async () => {
    // toolcall_end（顺序锚点，contentIndex=1）先于 tool_execution_start 到达——
    // interpreter 从缓存补进 entry（§11 检查点 3：contentBlocks 有序插入依据）
    const hookFn = vi.fn().mockResolvedValue({ blocked: false }) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>
    const adapter = createEventAdapter('sess-anchor', send, { onHookExecute: hookFn })

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'message_start',
          message: undefined, // assistant turn 开始（无 role）→ turn-start 产 messageId
        }))
        listener(piEvent({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'toolcall_end',
            contentIndex: 1,
            toolCall: { type: 'toolCall', id: 'tc-anchor', name: 'bash', arguments: {} },
          },
        }))
        listener(piEvent({ type: 'tool_execution_start', toolCallId: 'tc-anchor', toolName: 'bash', args: {} }))
        return () => {}
      },
    })
    await vi.waitFor(() => {
      const start = sent.find((m) => m.type === 'message.tool_call_start')
      expect(start).toBeDefined()
    }, { interval: 1 })

    const start = sent.find((m) => m.type === 'message.tool_call_start')!
    const payload = start.payload as { entry: { contentIndex?: number; messageId?: string } }
    expect(payload.entry.contentIndex).toBe(1)
    expect(payload.entry.messageId).toMatch(/^a-/)
  })

  it('forwards event normally when onHookExecute is undefined', async () => {
    const adapter = createEventAdapter('sess-6', send) // no options

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_start',
          toolCallId: 'tc-no-hook',
          toolName: 'read_file',
          args: { path: '/tmp/x' },
        }))
        return () => {}
      },
    })

    // handleEvent is async even without hook — wait for it
    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })
    expect(sent[0].type).toBe('message.tool_call_start')
    expect((sent[0].payload as { entry: { toolName?: string } }).entry.toolName).toBe('read_file')
  })

  it('proceeds with original data when hook throws', async () => {
    const hookFn = vi.fn().mockRejectedValue(new Error('hook crash')) as unknown as (hookType: string, context: Record<string, unknown>) => Promise<HookResult>

    const options: EventAdapterOptions = { onHookExecute: hookFn }
    const adapter = createEventAdapter('sess-7', send, options)

    adapter.attach({
      onEvent: (listener) => {
        listener(piEvent({
          type: 'tool_execution_start',
          toolCallId: 'tc-err',
          toolName: 'read_file',
          args: { path: '/tmp/y' },
        }))
        return () => {}
      },
    })

    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 1 })

    // Hook error → proceed with original data
    expect(sent[0].type).toBe('message.tool_call_start')
    const payload = sent[0].payload as { entry: { arguments?: unknown } }
    expect(payload.entry.arguments).toEqual({ path: '/tmp/y' })
  })
})
// ── PluginService registerSendMessageHook ──────────────────────

describe('PluginService: registerSendMessageHook', () => {
  /** Minimal mock to construct PluginService without touching fs/workers */
  function createMocks() {
    const registry = {
      getAllDescriptors: vi.fn().mockReturnValue([]),
      scan: vi.fn().mockResolvedValue([]),
    } as unknown as PluginRegistry

    const broker = { broadcast: vi.fn() }
    const setSendMessageHook = vi.fn()
    const sessionService = {
      setSendMessageHook,
      listPersistedSessions: vi.fn().mockReturnValue([]),
      getSummary: vi.fn().mockReturnValue(undefined),
      sendMessage: vi.fn(),
      // S3-W2：session 生命周期事件接线（registerSendMessageHook 内挂）
      setOnSessionCreated: vi.fn(),
      setOnSessionDestroyed: vi.fn(),
      // u5a relay ③：激活回调注册（追加式列表）——mock 跟进接口侧
      onSessionActivated: vi.fn(),
    }

    return { registry, broker, sessionService, setSendMessageHook }
  }

  it('registers setSendMessageHook during initialize()', async () => {
    const { registry, broker, sessionService, setSendMessageHook } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      { sessionService: sessionService as never, configDir: TEST_CONFIG_DIR },
    )

    await service.initialize()

    expect(setSendMessageHook).toHaveBeenCalledTimes(1)
    expect(setSendMessageHook).toHaveBeenCalledWith(expect.any(Function))

    await service.shutdown()
  })

  it('hook returns { blocked: true, reason } when executeHooks blocks', async () => {
    const { registry, broker, sessionService, setSendMessageHook } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      { sessionService: sessionService as never, configDir: TEST_CONFIG_DIR },
    )

    // Mock executeHooks to return blocked
    const executeHooksSpy = vi.spyOn(service, 'executeHooks').mockResolvedValue({
      blocked: true,
      reason: 'Content policy violation',
      blockedBy: 'plugin-safety',
    })

    await service.initialize()

    // Extract the hook function that was registered
    const hookFn = setSendMessageHook.mock.calls[0][0] as (
      sessionId: string,
      content: string,
    ) => Promise<{ blocked: boolean; reason?: string } | null>

    const result = await hookFn('sess-1', 'some dangerous content')

    expect(executeHooksSpy).toHaveBeenCalledWith(
      'onBeforeSendMessage',
      expect.objectContaining({
        sessionId: 'sess-1',
        content: 'some dangerous content',
        hookType: 'onBeforeSendMessage',
      }),
    )

    expect(result).toEqual({ blocked: true, reason: 'Content policy violation' })

    await service.shutdown()
  })

  it('hook returns null when executeHooks does not block', async () => {
    const { registry, broker, sessionService, setSendMessageHook } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      { sessionService: sessionService as never, configDir: TEST_CONFIG_DIR },
    )

    // Mock executeHooks to return not blocked
    vi.spyOn(service, 'executeHooks').mockResolvedValue({ blocked: false })

    await service.initialize()

    const hookFn = setSendMessageHook.mock.calls[0][0] as (
      sessionId: string,
      content: string,
    ) => Promise<{ blocked: boolean; reason?: string } | null>

    const result = await hookFn('sess-2', 'normal message')

    expect(result).toBeNull()

    await service.shutdown()
  })

  // Fix-1：transform 语义透传——executeHooks 返回 transformedData（D2-3 映射层产出的
  // Worker modifiedData）时，hook 以 modifiedContent 出口交给 message-dispatcher 消费
  it('hook returns modifiedContent when executeHooks yields transformedData {content}', async () => {
    const { registry, broker, sessionService, setSendMessageHook } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      { sessionService: sessionService as never, configDir: TEST_CONFIG_DIR },
    )

    vi.spyOn(service, 'executeHooks').mockResolvedValue({
      blocked: false,
      transformedData: { content: 'hello IMPORTANT world' },
    })

    await service.initialize()

    const hookFn = setSendMessageHook.mock.calls[0][0] as (
      sessionId: string,
      content: string,
    ) => Promise<{ blocked: boolean; reason?: string; modifiedContent?: string } | null>

    const result = await hookFn('sess-3', 'hello !important world')

    expect(result).toEqual({ blocked: false, modifiedContent: 'hello IMPORTANT world' })

    await service.shutdown()
  })

  it('hook ignores transformedData whose content is not a string', async () => {
    const { registry, broker, sessionService, setSendMessageHook } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      { sessionService: sessionService as never, configDir: TEST_CONFIG_DIR },
    )

    vi.spyOn(service, 'executeHooks').mockResolvedValue({
      blocked: false,
      transformedData: { content: { nested: true } },
    })

    await service.initialize()

    const hookFn = setSendMessageHook.mock.calls[0][0] as (
      sessionId: string,
      content: string,
    ) => Promise<{ blocked: boolean; reason?: string; modifiedContent?: string } | null>

    const result = await hookFn('sess-4', 'plain')

    // 非字符串 content 不构成改写，按「无 hook 结果」透传（不猜形状）
    expect(result).toBeNull()

    await service.shutdown()
  })

  it('does not register hook when sessionService is absent', async () => {
    const { registry, broker } = createMocks()

    const service = new PluginService(
      registry as PluginRegistry,
      broker as never,
      // No sessionService（configDir 注入 tmp，防包目录 mkdir plugins——fs-guard）
      { configDir: TEST_CONFIG_DIR },
    )

    await service.initialize()

    // setSendMessageHook was never called (no sessionService)
    expect(broker.broadcast).toHaveBeenCalled() // initialize still broadcasts plugin list

    await service.shutdown()
  })
})
});

describe('plugin-hooks-e2e', () => {
// ══════════════════════════════════════════════════════════════════
// 宿主 1：Worker Thread（plugin-bootstrap.handleMessage + parentPort 语义）
// ══════════════════════════════════════════════════════════════════

describe('plugin-hooks e2e — Worker host (plugin-bootstrap.handleMessage)', () => {
  const { port1: portA, port2: portB } = new MessageChannel()
  let harness: E2eHarness

  beforeAll(() => {
    // Worker 侧传输接线（对齐真实 Worker：post 通道 + 入站泵 + rpcClient attach）
    setPostMessage((msg: unknown) => {
      portA.postMessage(msg)
    })
    workerRpcClient.attach({ postMessage: (msg: unknown) => portA.postMessage(msg) })
    workerMessagePump(portA)
    harness = createHarness(portB, 'e2e-worker-1', 'e2e-plugin')
  })

  afterAll(() => {
    harness.hookRegistry.clear()
    disposePluginHooks('e2e-plugin')
    portA.close()
    portB.close()
  })

  it('registers hook via real RPC round-trip (plugin.hooks.register lands in main-thread registry)', async () => {
    const api = harness.makeAgentApi('e2e-plugin')
    await api.hooks.onBeforeSendMessage(async () => ({ proceed: true }))

    const entries = harness.hookRegistry.get('onBeforeSendMessage')
    expect(entries).toBeTruthy()
    expect(entries!.length).toBe(1)
    expect(entries![0].pluginId).toBe('e2e-plugin')
    expect(typeof entries![0].handlerId).toBe('string')
  })

  it('block semantics: handler proceed:false → executeHooks returns blocked with reason (request leg)', async () => {
    const api = harness.makeAgentApi('e2e-plugin')
    await api.hooks.onBeforeToolCall(async () => ({
      proceed: false,
      reason: 'API key detected',
    }))

    const result = await harness.service.executeHooks('onBeforeToolCall', {
      pluginId: '',
      hookType: 'onBeforeToolCall',
      data: { toolName: 'bash' },
      timestamp: Date.now(),
    })

    expect(result.blocked).toBe(true)
    expect(result.blockedBy).toBe('e2e-plugin')
    expect(result.reason).toBe('API key detected')
  })

  it('transform semantics: handler modifiedData → HookResult.transformedData (D2-3 mapping, request leg)', async () => {
    const api = harness.makeAgentApi('e2e-plugin')
    await api.hooks.onBeforeSendMessage(async (ctx) => {
      const content = (ctx.data as { content?: string }).content ?? ''
      return { proceed: true, modifiedData: { content: content.replace('!important', 'IMPORTANT') } }
    })

    const result = await harness.service.executeHooks('onBeforeSendMessage', {
      pluginId: '',
      hookType: 'onBeforeSendMessage',
      data: { content: 'hello !important world' },
      timestamp: Date.now(),
    })

    expect(result.blocked).toBe(false)
    // D2-3：Worker 响应的 modifiedData 经主线程映射层暴露为 transformedData
    expect(result.transformedData).toEqual({ content: 'hello IMPORTANT world' })
  })

  it('observe semantics: onPiEvent dispatched via notify — handler fires, no response produced (D2-2)', async () => {
    const api = harness.makeAgentApi('e2e-plugin')
    const observed: Array<{ eventName: string; data: unknown }> = []
    await api.hooks.onPiEvent('agent_start', async (eventName, data) => {
      observed.push({ eventName, data })
    })
    // 注册 key 已统一泛型（D2-4）：registry 条目在 'onPiEvent' 而非 'onPiEvent:agent_start'
    expect(harness.hookRegistry.has('onPiEvent')).toBe(true)
    expect(harness.hookRegistry.has('onPiEvent:agent_start')).toBe(false)

    harness.hostReceived.length = 0
    const notifySpy = vi.spyOn(harness.service.rpcServer, 'notify')
    const invokeSpy = vi.spyOn(harness.service.rpcServer, 'invoke')
    // [pi1-disposition-chat-flow D7①] context 用 event-interpreter 平铺形态（bridge 包装
    // 形状分支已随退役删除；生产调用形态 = { event, ...payload }）
    // ExecuteHookFn 的 context 形参是宽松子代理（event-interpreter 生产路径传平铺对象，
    // 经组合根注入绕过 HookContext 严格注解）；直调 service 方法同形态，cast 对齐。
    const result = await harness.service.executeHooks('onPiEvent', {
      event: 'agent_start',
      sessionId: 's-e2e',
    } as unknown as HookContext)

    // observe 快捷路径：立即返回不 block；经 notify（无 id 通知）派发，不创建 invoke
    expect(result).toEqual({ blocked: false })
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(notifySpy.mock.calls[0][1]).toBe('plugin.hooks.invoke')
    expect(invokeSpy).not.toHaveBeenCalled()
    notifySpy.mockRestore()
    invokeSpy.mockRestore()

    // Worker handler 收到通知并执行（事件名/负载形状经 hook-api 包装适配）
    await waitFor(() => observed.length === 1)
    expect(observed[0].eventName).toBe('agent_start')
    expect(observed[0].data).toEqual({ sessionId: 's-e2e' })

    // 关键断言：零往返——Worker 对通知不产生任何响应（hostReceived 只收 Worker 发回的
    // 消息，保持为空 = 无 postRpcResponse、无错误回包）
    await settleQuiet(harness.hostReceived)
    expect(harness.hostReceived.length).toBe(0)
  })
})
})
})
