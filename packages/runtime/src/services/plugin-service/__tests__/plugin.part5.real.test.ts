/**
 * plugin.part5.real.test.ts —— plugin-bootstrap deactivate/activate 分支 + providers.write 往返
 * （合并自 test/plugin-bootstrap-tool-execute.test.ts、test/plugin-provider-access-plugin-side.test.ts 节选）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAgentAPI, handleMessage, registerToolHandler, setPostMessage, unregisterToolHandler, workerRpcClient } from '../plugin-bootstrap.js'
import { PluginRpcServer, type WorkerPort } from '../plugin-rpc-server.js'
import { PluginRpcErrorCodes, type HostToWorkerMessage, type ToolExecuteHandler } from '../plugin-types.js'
import { registerProviderWriteProxy, type ProviderWriteProxyDeps } from '../../provider-write-proxy.js'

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

// ── Helper: plugin-provider-access-plugin-side ───────────────────────────

const PLUGIN_ID = 'plugin-wool-workbuddy'

// deriveNamespace → 'wool-workbuddy'
const NS_PROVIDER_ID = 'wool-workbuddy'

/** 伪 manifest（provider-write-proxy 身份/命名空间/能力判定的输入） */
function manifestDeps(overrides: Partial<ProviderWriteProxyDeps> = {}): ProviderWriteProxyDeps {
  return {
    setProvider: vi.fn(async () => ({})),
    deleteProvider: vi.fn(async () => ({ removed: true })),
    resolveProviderCredential: vi.fn(async () => ({ key: 'sk-test', source: 'models.json', kind: 'api_key' } as const)),
    readPluginManifest: () => ({ pkgName: PLUGIN_ID, capabilities: ['network.http'] }),
    notifyProvidersMutated: vi.fn(),
    ...overrides,
  }
}

/**
 * Worker ↔ 宿主 双向泵：workerRpcClient 出站请求喂 rpcServer.dispatch；server 回包 /
 * 通知转回 client。in-flight dispatch 收集在 settle 里排干（出口 promise 依赖回喂，
 * 先 await 出口再 settle 一次排掉余量）。
 */
function wireLoop(rpcServer: PluginRpcServer) {
  const inflight: Array<Promise<void>> = []
  const port = {
    postMessage(msg: unknown) {
      const m = msg as {
        response?: unknown
        notification?: unknown
        method?: string
        id?: number
        params?: Record<string, unknown>
      }
      if (m.response !== undefined) {
        workerRpcClient.handleResponse(m.response as Parameters<typeof workerRpcClient.handleResponse>[0])
        return
      }
      if (m.notification !== undefined) {
        workerRpcClient.handleNotification(m.notification as Parameters<typeof workerRpcClient.handleNotification>[0])
        return
      }
      if (typeof m.method === 'string') {
        inflight.push(
          rpcServer
            .dispatch('w1', { jsonrpc: '2.0', id: m.id ?? 0, method: m.method, params: m.params ?? {} })
            .then(() => {}),
        )
      }
    },
  } as unknown as WorkerPort
  rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: PLUGIN_ID })
  workerRpcClient.attach(port)
  return {
    async settle() {
      await Promise.all(inflight.splice(0))
    },
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-sandbox-bundle', () => {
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
describe('plugin-bootstrap deactivate clears local tool handlers (Fix-7)', () => {
  it("deactivate removes the plugin's tool handlers; other plugins' handlers survive", async () => {
    const handlerP1: ToolExecuteHandler = vi.fn().mockResolvedValue({ content: 'p1' })
    const handlerP2: ToolExecuteHandler = vi.fn().mockResolvedValue({ content: 'p2' })
    registerToolHandlerTracked('p1:toolA', handlerP1)
    registerToolHandlerTracked('p2:toolB', handlerP2)

    // 'deactivate' 分支（无 loadedModule 时 mod?.deactivate 跳过，仍执行清理 + 回 deactivated）
    await handleMessage({ type: 'deactivate', pluginId: 'p1' } as HostToWorkerMessage)
    await new Promise(resolve => setImmediate(resolve))

    // p1 的 handler 摘除：tool.execute 落 METHOD_NOT_FOUND（迟到的工具调用不可达）
    postedMessages.length = 0
    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 51,
      method: 'plugin.tool.execute',
      params: { pluginId: 'p1', toolName: 'toolA', arguments: {} },
    })
    expect(postedMessages).toEqual([{
      type: 'rpc',
      response: {
        jsonrpc: '2.0',
        id: 51,
        error: {
          code: PluginRpcErrorCodes.METHOD_NOT_FOUND,
          message: 'Tool handler not found: p1:toolA',
        },
      },
    }])
    expect(handlerP1).not.toHaveBeenCalled()

    // 其他插件的 handler 不受影响
    postedMessages.length = 0
    await dispatchRpcRequest({
      jsonrpc: '2.0',
      id: 52,
      method: 'plugin.tool.execute',
      params: { pluginId: 'p2', toolName: 'toolB', arguments: {} },
    })
    expect(postedMessages).toEqual([{
      type: 'rpc',
      response: { jsonrpc: '2.0', id: 52, result: { content: 'p2' } },
    }])
  })
})
describe('plugin-bootstrap activate lifecycle branch (U09 重构前覆盖缺口补测)', () => {
  it("activate for a module that was never loaded → posts {type:'error', error:'Module not loaded'}", async () => {
    const errorPosts: Array<{ type: string; pluginId?: string; error?: string }> = []
    // 覆盖 beforeEach 注入的 rpc 收集器：本用例只关心 error 消息；
    // 下个用例的 beforeEach 会重新注入 rpc 收集器，无跨用例污染
    setPostMessage((msg: unknown) => {
      const m = msg as { type: string; pluginId?: string; error?: string }
      if (m.type === 'error') errorPosts.push(m)
    })

    await handleMessage({
      type: 'activate',
      pluginId: 'never-loaded-plugin',
      pluginDir: '/tmp/never-loaded-plugin',
      event: { type: 'onStartupFinished' },
    })
    await new Promise(resolve => setImmediate(resolve))

    expect(errorPosts).toEqual([
      { type: 'error', pluginId: 'never-loaded-plugin', error: 'Module not loaded' },
    ])
  })
})
});
describe('plugin-provider-access-plugin-side', () => {
describe('providers.write 往返（D4 插件侧 → 宿主写策略链）', () => {
  it('命名空间内写入：SDK 出口载荷到达 setProvider，回执 {written,providerId} 回到插件侧', async () => {
    const deps = manifestDeps()
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const receipt = await api.providers.write({
      providerId: NS_PROVIDER_ID,
      apiKey: 'sk-test',
      displayName: 'Wool WorkBuddy',
      headers: { 'x-a': '1' },
      models: ['m1', { id: 'm2', name: 'Model Two' }],
    })
    await loop.settle()

    expect(receipt).toEqual({ written: true, providerId: NS_PROVIDER_ID })
    expect(deps.setProvider).toHaveBeenCalledTimes(1)
    // handleProviderWrite 对 models 对象条目只挡越形、不裁字段（结构细节交写策略链
    // 既有防线，provider-write-proxy.ts「本层只挡明显越形」）——断言与实装同形
    expect(deps.setProvider).toHaveBeenCalledWith(NS_PROVIDER_ID, {
      name: 'Wool WorkBuddy',
      apiKey: 'sk-test',
      headers: { 'x-a': '1' },
      models: ['m1', { id: 'm2', name: 'Model Two' }],
    })
  })

  it('越权 providerId：宿主 NAMESPACE_MISMATCH 拒绝经 RPC 错误回执回到插件侧可见', async () => {
    const deps = manifestDeps()
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    await expect(api.providers.write({ providerId: 'other-provider', apiKey: 'sk-x' })).rejects.toThrow(
      /NAMESPACE_MISMATCH/,
    )
    await loop.settle()
    expect(deps.setProvider).not.toHaveBeenCalled()
  })
})
});
});
