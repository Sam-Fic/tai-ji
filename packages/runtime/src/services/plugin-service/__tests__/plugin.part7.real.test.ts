/**
 * plugin 合并目标 part 7/15（源：test/domains-bundle.test.ts）：
 * - plugin-provider-access-plugin-side：events.emit 往返（D5 推补充通道） / views.onUiEvent 接收注册（D8）
 * （unit 3736-3738 的 plugin-hooks-bundle / plugin-hook-bridge 仅为 describe 包装头、无本 part 用例，内容归 part 8）
 *
 * 机械合并产物（P5 落盘，bucket B47 part 7）；源 bundle 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { describe, expect, it } from 'vitest'
import type { PluginEventPayload } from '@taiji/shared'
import { createAgentAPI, disposePluginUiEventHandlers, workerRpcClient } from '../plugin-bootstrap.js'
import { PluginRpcServer, type WorkerPort } from '../plugin-rpc-server.js'
import { PLUGIN_UI_EVENT_NOTIFY, registerPluginEventRpcHandler } from '../plugin-rpc-setup.js'

// ======================================================================
// ← test/plugin-provider-access-plugin-side.test.ts（helper）
// ======================================================================

const PLUGIN_ID = 'plugin-wool-workbuddy'

 // deriveNamespace → 'wool-workbuddy'
const NS_PROVIDER_ID = 'wool-workbuddy'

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

describe('plugin-sandbox-bundle', () => {
describe('plugin-provider-access-plugin-side', () => {
describe('events.emit 往返（D5 推补充通道，⑥ 接线）', () => {
  it('emit 与 report 同走 plugin.event：广播帧出线 + pluginId 取通道身份，回执 resolve undefined', async () => {
    const broadcasts: PluginEventPayload[] = []
    const server = new PluginRpcServer()
    registerPluginEventRpcHandler(server, {
      broadcast: (payload) => broadcasts.push(payload),
    })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    // wool 系插件的调用形态：await api.events.emit(channel, payload)（plugin-kit emitStatusEvent）
    await api.events.emit('provider.credentialStatus', { providerId: NS_PROVIDER_ID, loggedIn: true })
    await loop.settle()

    expect(broadcasts).toEqual([
      {
        pluginId: PLUGIN_ID, // 通道身份（registerWorker 注册），非载荷自报
        channel: 'provider.credentialStatus',
        payload: { providerId: NS_PROVIDER_ID, loggedIn: true },
      },
    ])
  })

  it('payload 超限：错误以 rejection 回到插件侧可见（awaitable，不静默吞），广播零出线', async () => {
    const broadcasts: PluginEventPayload[] = []
    const server = new PluginRpcServer()
    registerPluginEventRpcHandler(server, {
      broadcast: (payload) => broadcasts.push(payload),
    })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const huge = 'x'.repeat(129 * 1024)
    await expect(api.events.emit('huge-payload', { blob: huge })).rejects.toMatchObject({
      code: 'PLUGIN_EVENT_PAYLOAD_TOO_LARGE',
    })
    await loop.settle()
    expect(broadcasts).toEqual([])
  })
})

describe('views.onUiEvent 接收注册（D8 输入值回传）', () => {
  it('宿主 PLUGIN_UI_EVENT_NOTIFY 通知到达 Worker 后分发到插件 handler（载荷四字段透传）', async () => {
    const server = new PluginRpcServer()
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)
    const received: Array<{ viewId: string; componentId: string; event: string; value: unknown }> = []
    const disposable = api.views.onUiEvent((event) => received.push(event))

    server.notify('w1', PLUGIN_UI_EVENT_NOTIFY, {
      viewId: 'authorize-view',
      componentId: 'pat-input',
      event: 'change',
      value: 'token-123',
    })
    await loop.settle()

    expect(received).toEqual([
      { viewId: 'authorize-view', componentId: 'pat-input', event: 'change', value: 'token-123' },
    ])
    disposable.dispose()
  })

  it('handler dispose 后不再投递；deactivate 对偶清理（disposePluginUiEventHandlers）同效', async () => {
    const server = new PluginRpcServer()
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)
    const received: unknown[] = []
    const disposable = api.views.onUiEvent((event) => received.push(event))

    disposable.dispose()
    server.notify('w1', PLUGIN_UI_EVENT_NOTIFY, { viewId: 'v', componentId: 'c', event: 'change', value: 1 })
    await loop.settle()
    expect(received).toHaveLength(0)

    // deactivate 清理路径：重新注册后经模块级清理函数摘除（handleDeactivate 分支同款）
    api.views.onUiEvent((event) => received.push(event))
    disposePluginUiEventHandlers(PLUGIN_ID)
    server.notify('w1', PLUGIN_UI_EVENT_NOTIFY, { viewId: 'v', componentId: 'c', event: 'change', value: 2 })
    await loop.settle()
    expect(received).toHaveLength(0)
  })
})
})
});
