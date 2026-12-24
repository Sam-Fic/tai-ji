/**
 * plugin.part4.real.test.ts —— Tool API + plugin-bootstrap tool execute / hooks.invoke（合并自 test/plugin-api-tools.test.ts、test/plugin-bootstrap-tool-execute.test.ts 节选）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createHookApi } from '../hook-api.js'
import { handleMessage, registerToolHandler, setPostMessage, unregisterToolHandler } from '../plugin-bootstrap.js'
import type { PluginRpcClient } from '../plugin-rpc-client.js'
import { PluginRpcServer, type WorkerPort } from '../plugin-rpc-server.js'
import { PluginRpcErrorCodes, type HostToWorkerMessage, type ToolEntry, type ToolExecuteHandler } from '../plugin-types.js'
import { registerToolRpcHandlers } from '../tool-api.js'

// ── Helper: mock WorkerPort ──────────────────────────────────────────────

/** 创建 mock WorkerPort，记录所有 postMessage 消息 */
function createMockPort_m2(): WorkerPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  }
}

/** 从 mock port 的消息列表中提取最后一个 RPC 响应 */
function extractLastResponse_m2(port: ReturnType<typeof createMockPort_m2>): RpcResponse & { error?: { code: number; message: string } } {
  const last = port.messages[port.messages.length - 1] as { response: RpcResponse }
  return last.response as RpcResponse & { error?: { code: number; message: string } }
}

// ── Helper: plugin-bootstrap tool execute ────────────────────────────────

interface RpcResponse {
  jsonrpc: '2.0'
  id: number
  result?: unknown
  error?: { code: number; message: string }
}

const postedMessages: Array<{ type: string; response: RpcResponse }> = []

const registeredToolKeys: string[] = []

/** 注册 tool handler 并登记 key 供清理 */
function registerToolHandlerTracked(toolKey: string, handler: ToolExecuteHandler): void {
  registerToolHandler(toolKey, handler)
  registeredToolKeys.push(toolKey)
}

/** 经真实 handleMessage 驱动 rpc request 分支（handleIncomingRequest 在其内 fire-and-forget，flush 后返回） */
async function dispatchRpcRequest(request: {
  jsonrpc: '2.0'
  id: number | string | null
  method: string
  params?: unknown
}): Promise<void> {
  await handleMessage({ type: 'rpc', request } as HostToWorkerMessage)
  await new Promise(resolve => setImmediate(resolve))
}

/** 最小 mock PluginRpcClient（createHookApi 注册 hook 时需要） */
function createMockRpcClient_m2(): PluginRpcClient {
  const requestCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  return {
    request: (method: string, params: Record<string, unknown>) => {
      requestCalls.push({ method, params })
      return Promise.resolve(undefined)
    },
    onNotification: () => () => {},
    notify: () => {},
    attach: () => {},
    requestCalls,
  } as unknown as PluginRpcClient
}

/** 经 createHookApi 注册一个 onBeforeSendMessage 拦截器，返回其 handlerId */
async function registerTestInterceptor(
  handler: (ctx: unknown) => Promise<{ proceed: boolean; reason?: string; modifiedData?: unknown }>,
): Promise<string> {
  const mockClient = createMockRpcClient_m2()
  const hookApi = createHookApi(mockClient, 'bootstrap-test-plugin')
  await hookApi.onBeforeSendMessage(handler)
  const registerCall = (mockClient as unknown as { requestCalls: Array<{ method: string; params: Record<string, unknown> }> })
    .requestCalls.find(c => c.method === 'plugin.hooks.register')
  return registerCall!.params.handlerId as string
}

describe('plugin-sandbox-bundle', () => {
describe('plugin-api-tools', () => {
describe('Tool API — registerToolRpcHandlers', () => {
  let rpc: PluginRpcServer
  let toolRegistry: Map<string, ToolEntry>
  let port: ReturnType<typeof createMockPort_m2>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    toolRegistry = new Map()
    registerToolRpcHandlers(rpc, {
      toolRegistry,
    })

    port = createMockPort_m2()
    rpc.registerWorker('w1', port)
  })

  // ── 注册成功 ──────────────────────────────────────────────────

  it('register tool → returns toolKey and stores in registry', async () => {
    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 1,
      method: 'plugin.tools.register',
      params: {
        pluginId: 'my-plugin',
        name: 'my-tool',
        description: 'A test tool',
        parameters: { type: 'object', properties: { input: { type: 'string' } } },
      },
    })

    const resp = extractLastResponse_m2(port)
    expect(resp.id).toBe(1)
    expect('result' in resp).toBeTruthy()
    expect((resp as { result: unknown }).result).toBe('my-plugin:my-tool')

    // 验证注册表
    expect(toolRegistry.size).toBe(1)
    const entry = toolRegistry.get('my-plugin:my-tool')!
    expect(entry).toBeTruthy()
    expect(entry.pluginId).toBe('my-plugin')
    expect(entry.schema.name).toBe('my-tool')
    expect(entry.schema.description).toBe('A test tool')

  })

  // ── 重复注册 ──────────────────────────────────────────────────

  // 生产实装（tool-api.ts 重名注册分支）无专用错误码，用 INTERNAL_ERROR（-32603）
  // 兜底；dispatch 对数值 code 原样透传，响应 error.code 可精确断言
  it('register duplicate tool name → 拒绝且 code=INTERNAL_ERROR，message 含 already registered', async () => {
    // 先注册一次
    toolRegistry.set('my-plugin:my-tool', {
      pluginId: 'my-plugin',
      handlerId: 'my-plugin:my-tool',
      schema: { name: 'my-tool', description: '', parameters: {} },
    })

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 2,
      method: 'plugin.tools.register',
      params: {
        pluginId: 'my-plugin',
        name: 'my-tool',
        description: 'Duplicate',
        parameters: {},
      },
    })

    const resp = extractLastResponse_m2(port)
    expect(resp.id).toBe(2)
    expect('error' in resp).toBeTruthy()
    expect(resp.error!.code).toBe(PluginRpcErrorCodes.INTERNAL_ERROR)
    expect(resp.error!.message.includes('already registered')).toBeTruthy()
    // 注册表大小不变
    expect(toolRegistry.size).toBe(1)
  })

  // ── 注销已注册工具 ────────────────────────────────────────────

  it('unregister existing tool → deletes from registry', async () => {
    // 预先注册
    toolRegistry.set('my-plugin:my-tool', {
      pluginId: 'my-plugin',
      handlerId: 'my-plugin:my-tool',
      schema: { name: 'my-tool', description: '', parameters: {} },
    })

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 3,
      method: 'plugin.tools.unregister',
      params: { pluginId: 'my-plugin', toolKey: 'my-plugin:my-tool' },
    })

    const resp = extractLastResponse_m2(port)
    expect(resp.id).toBe(3)
    expect('result' in resp).toBeTruthy()
    // unregister 不返回特定值，但应成功（无 error）
    expect(toolRegistry.size).toBe(0)
  })

  // ── 注销不存在工具 ────────────────────────────────────────────

  it('unregister non-existent tool → succeeds silently', async () => {
    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 4,
      method: 'plugin.tools.unregister',
      params: { pluginId: 'nonexistent', toolKey: 'nonexistent:tool' },
    })

    const resp = extractLastResponse_m2(port)
    expect(resp.id).toBe(4)
    expect('result' in resp).toBeTruthy()
  })

  // ── D7 归属隔离（MF-1）─────────────────────────────────

  it('unregister requires pluginId in params (缺省 → INVALID_PLUGIN_ID，他人工具不被删)', async () => {
    // D7 归属校验：pluginId 必填（fail-closed）——Worker 代理 createToolApi 恒携带，
    // 缺省只可能是绕过 SDK 的裸 RPC 调用，拒绝且不删除任何注册。
    toolRegistry.set('other:tool', {
      pluginId: 'other',
      handlerId: 'other:tool',
      schema: { name: 'tool', description: '', parameters: {} },
    })

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 5,
      method: 'plugin.tools.unregister',
      params: { toolKey: 'other:tool' },
    })

    const resp = extractLastResponse_m2(port)
    expect('error' in resp).toBeTruthy()
    expect(String(resp.error!.code)).toBe('INVALID_PLUGIN_ID')
    expect(toolRegistry.size).toBe(1)
  })

  it('unregister 跨插件 toolKey（B 传 A:xxx）→ no-op，A 的注册不受影响', async () => {
    toolRegistry.set('A:xxx', {
      pluginId: 'A',
      handlerId: 'A:xxx',
      schema: { name: 'xxx', description: '', parameters: {} },
    })

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 6,
      method: 'plugin.tools.unregister',
      params: { pluginId: 'B', toolKey: 'A:xxx' },
    })

    const resp = extractLastResponse_m2(port)
    expect('result' in resp).toBeTruthy()
    expect(toolRegistry.has('A:xxx')).toBe(true)
  })
})
});
describe('plugin-bootstrap-tool-execute', () => {
beforeEach(() => {
  postedMessages.length = 0
  setPostMessage((msg: unknown) => {
    const m = msg as { type: string; response?: RpcResponse }
    if (m.type === 'rpc' && m.response) postedMessages.push({ type: 'rpc', response: m.response })
  })
})
afterEach(() => {
  for (const key of registeredToolKeys.splice(0)) {
    unregisterToolHandler(key)
  }
})
describe('plugin-bootstrap tool execute RPC handler', () => {
  it('executes registered handler and returns result', async () => {
    const handler: ToolExecuteHandler = vi.fn().mockResolvedValue({ content: 'ok' })
    registerToolHandlerTracked('p:t', handler)

    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 42,
      method: 'plugin.tool.execute',
      params: { pluginId: 'p', toolName: 't', arguments: { x: 1 } },
    })

    expect(handler).toHaveBeenCalledWith({
      arguments: { x: 1 },
      sessionId: undefined,
      toolCallId: undefined,
    })
    expect(postedMessages).toEqual([
      { type: 'rpc', response: { jsonrpc: '2.0', id: 42, result: { content: 'ok' } } },
    ])
  })

  it('returns error when handler not found', async () => {
    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 43,
      method: 'plugin.tool.execute',
      params: { pluginId: 'x', toolName: 'missing', arguments: {} },
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 43,
          error: {
            code: PluginRpcErrorCodes.METHOD_NOT_FOUND,
            message: 'Tool handler not found: x:missing',
          },
        },
      },
    ])
  })

  it('returns error when handler throws', async () => {
    const handler: ToolExecuteHandler = vi.fn().mockRejectedValue(new Error('boom'))
    registerToolHandlerTracked('e:f', handler)

    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 44,
      method: 'plugin.tool.execute',
      params: { pluginId: 'e', toolName: 'f', arguments: {} },
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 44,
          error: {
            code: PluginRpcErrorCodes.INTERNAL_ERROR,
            message: 'Tool execution error: boom',
          },
        },
      },
    ])
  })

  it('returns error for unknown method', async () => {
    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 45,
      method: 'unknown.method',
      params: {},
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 45,
          error: {
            code: PluginRpcErrorCodes.METHOD_NOT_FOUND,
            message: 'Unknown method: unknown.method',
          },
        },
      },
    ])
  })
})
describe('plugin-bootstrap plugin.hooks.invoke request branch (D2-1)', () => {
  it('responds with InterceptorResult when handler blocks', async () => {
    const handlerId = await registerTestInterceptor(async () => ({
      proceed: false,
      reason: 'API key detected',
    }))

    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 51,
      method: 'plugin.hooks.invoke',
      params: { handlerId, hookType: 'onBeforeSendMessage', context: { data: 'x' } },
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 51,
          result: { proceed: false, reason: 'API key detected' },
        },
      },
    ])
  })

  it('responds with modifiedData when handler transforms', async () => {
    const handlerId = await registerTestInterceptor(async () => ({
      proceed: true,
      modifiedData: { content: 'IMPORTANT' },
    }))

    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 52,
      method: 'plugin.hooks.invoke',
      params: { handlerId, hookType: 'onBeforeSendMessage', context: { data: { content: '!important' } } },
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 52,
          result: { proceed: true, modifiedData: { content: 'IMPORTANT' } },
        },
      },
    ])
  })

  it('responds with {proceed:true} when handler throws (异常放行)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const handlerId = await registerTestInterceptor(async () => {
        throw new Error('handler boom')
      })

      await dispatchRpcRequest({
        jsonrpc: '2.0',
        id: 53,
        method: 'plugin.hooks.invoke',
        params: { handlerId, hookType: 'onBeforeSendMessage', context: {} },
      })

      expect(postedMessages).toEqual([
        {
          type: 'rpc',
          response: {
            jsonrpc: '2.0',
            id: 53,
            result: { proceed: true },
          },
        },
      ])
      // 异常放行分支记 Worker 侧日志（对齐源码行为，P-3 消除漂移）
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('responds with {proceed:true} for unknown handlerId', async () => {
    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 54,
      method: 'plugin.hooks.invoke',
      params: { handlerId: 'hook_missing_0', hookType: 'onBeforeSendMessage', context: {} },
    })

    expect(postedMessages).toEqual([
      {
        type: 'rpc',
        response: {
          jsonrpc: '2.0',
          id: 54,
          result: { proceed: true },
        },
      },
    ])
  })

  it('D2-2 observe notification: plugin.hooks.invoke notification executes handler without response', async () => {
    // observe 快捷路径：无 id 通知 → handler 执行 → 不产生任何响应消息（fire-and-forget）
    const collected: Array<{ eventName: string; data: unknown }> = []
    const mockClient = createMockRpcClient_m2()
    const hookApi = createHookApi(mockClient, 'observe-plugin')
    await hookApi.onPiEvent('agent_start', async (eventName, data) => {
      collected.push({ eventName, data })
    })
    const registerCall = (mockClient as unknown as { requestCalls: Array<{ method: string; params: Record<string, unknown> }> })
      .requestCalls.find(c => c.method === 'plugin.hooks.register')!
    const handlerId = registerCall.params.handlerId as string

    await handleMessage({
      type: 'rpc',
      notification: {
        jsonrpc: '2.0',
        method: 'plugin.hooks.invoke',
        params: { handlerId, hookType: 'onPiEvent', context: { eventName: 'agent_start', data: { sessionId: 's1' } } },
      },
    } as HostToWorkerMessage)
    // executeHookRequest 在 notification 分支是 fire-and-forget 调用，flush 微任务
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(collected).toEqual([{ eventName: 'agent_start', data: { sessionId: 's1' } }])
    // 关键断言：通知不产生响应（postedMessages 为空——没有 postRpcResponse 调用）
    expect(postedMessages).toEqual([])
  })
})
});
});
