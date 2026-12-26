/**
 * plugin.part6.real.test.ts —— providers.credential / providers.delete / ui.openUrl / events.report 往返
 * （合并自 test/plugin-provider-access-plugin-side.test.ts 节选）
 */
import { describe, expect, it, vi } from 'vitest'

import type { PluginEventPayload } from '@taiji/shared'

import { createAgentAPI, workerRpcClient } from '../plugin-bootstrap.js'
import { PluginRpcServer, type WorkerPort } from '../plugin-rpc-server.js'
import { registerOpenUrlRpcHandler, registerPluginEventRpcHandler } from '../plugin-rpc-setup.js'
import { registerProviderWriteProxy, type ProviderWriteProxyDeps } from '../../provider-write-proxy.js'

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

describe('plugin-sandbox-bundle', () => {
describe('plugin-provider-access-plugin-side', () => {
describe('providers.credential 往返（D4 受控明文回读）', () => {
  it('已声明 network.http：唯一读通道回执直透插件侧（定向 reply）', async () => {
    const deps = manifestDeps()
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const reply = await api.providers.credential(NS_PROVIDER_ID)
    await loop.settle()

    expect(reply).toEqual({ providerId: NS_PROVIDER_ID, key: 'sk-test', source: 'models.json', kind: 'api_key' })
    expect(deps.resolveProviderCredential).toHaveBeenCalledWith(NS_PROVIDER_ID)
  })

  it('对象形态调用（wool 系插件自持契约 { providerId }）：代理归一为 wire 字符串形，回读命中同一明文（⑦）', async () => {
    const deps = manifestDeps()
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    // 修复前：对象直传使 wire 载荷 providerId 变成对象 → 宿主 INVALID_PAYLOAD →
    // 插件 catch 呈「未接入」且零留痕（真机 d3-r10 实测）。归一后两种形态同达。
    const reply = await api.providers.credential({ providerId: NS_PROVIDER_ID })
    await loop.settle()

    expect(reply).toEqual({ providerId: NS_PROVIDER_ID, key: 'sk-test', source: 'models.json', kind: 'api_key' })
    expect(deps.resolveProviderCredential).toHaveBeenCalledWith(NS_PROVIDER_ID)
  })

  it('未声明 network.http：宿主 PERMISSION_DENIED 拒绝回到插件侧（读通道不触达）+ 分级 warn 落 capability 环节', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const deps = manifestDeps({ readPluginManifest: () => ({ pkgName: PLUGIN_ID, capabilities: [] }) })
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    await expect(api.providers.credential(NS_PROVIDER_ID)).rejects.toThrow(/PERMISSION_DENIED/)
    await loop.settle()
    expect(deps.resolveProviderCredential).not.toHaveBeenCalled()
    // ⑦ 分级诊断：warn 指名落空环节（capability），可从日志直接归因
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("link 'capability'"))
    warnSpy.mockRestore()
  })

  it('凭据源空：PROVIDER_CREDENTIAL_MISSING + 分级 warn 落 credential-source 环节（哪环落的空可归因）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const deps = manifestDeps({ resolveProviderCredential: vi.fn(async () => undefined) })
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    await expect(api.providers.credential(NS_PROVIDER_ID)).rejects.toThrow(/PROVIDER_CREDENTIAL_MISSING/)
    await loop.settle()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("link 'credential-source'"))
    warnSpy.mockRestore()
  })
})
describe('providers.delete 往返（D4 卸载清理通道）', () => {
  it('命名空间内删除：deleteProvider 触达，回执 {deleted,providerId} 回到插件侧', async () => {
    const deps = manifestDeps()
    const server = new PluginRpcServer()
    registerProviderWriteProxy(server, deps)
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const receipt = await api.providers.delete(NS_PROVIDER_ID)
    await loop.settle()

    expect(receipt).toEqual({ deleted: true, providerId: NS_PROVIDER_ID })
    expect(deps.deleteProvider).toHaveBeenCalledWith(NS_PROVIDER_ID)
  })
})
describe('ui.openUrl 往返（D9 授权页打开）', () => {
  it('https URL：scheme 白名单放行，宿主唤起出口收到 URL，回执 {opened:true}', async () => {
    const openExternal = vi.fn()
    const server = new PluginRpcServer()
    registerOpenUrlRpcHandler(server, { openExternal })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const receipt = await api.ui.openUrl('https://auth.example.com/oauth')
    await loop.settle()

    expect(receipt).toEqual({ opened: true })
    expect(openExternal).toHaveBeenCalledWith('https://auth.example.com/oauth')
  })

  it('file:// URL：入口拒绝（INVALID_URL_SCHEME 回到插件侧），唤起出口不触达', async () => {
    const openExternal = vi.fn()
    const server = new PluginRpcServer()
    registerOpenUrlRpcHandler(server, { openExternal })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    await expect(api.ui.openUrl('file:///etc/passwd')).rejects.toThrow(/INVALID_URL_SCHEME/)
    await loop.settle()
    expect(openExternal).not.toHaveBeenCalled()
  })
})
describe('events.report 往返（D9 插件 → renderer 业务事件上报）', () => {
  it('上报经宿主 plugin.event handler 校验后广播，pluginId 取通道身份，回执 {forwarded:true}', async () => {
    const broadcasts: PluginEventPayload[] = []
    const server = new PluginRpcServer()
    registerPluginEventRpcHandler(server, {
      broadcast: (payload) => broadcasts.push(payload),
    })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const receipt = await api.events.report('credential-status', { loggedIn: false, reason: 'upstream-401' })
    await loop.settle()

    expect(receipt).toEqual({ forwarded: true })
    expect(broadcasts).toEqual([
      {
        pluginId: PLUGIN_ID, // 通道身份（registerWorker 注册），非载荷自报
        channel: 'credential-status',
        payload: { loggedIn: false, reason: 'upstream-401' },
      },
    ])
  })

  it('payload 超 PLUGIN_EVENT_PAYLOAD_MAX_BYTES 在入口拒绝（C-comm-14 全局广播通路入口防线，D5 F1-23）', async () => {
    const broadcasts: PluginEventPayload[] = []
    const server = new PluginRpcServer()
    registerPluginEventRpcHandler(server, {
      broadcast: (payload) => broadcasts.push(payload),
    })
    const loop = wireLoop(server)
    const api = createAgentAPI(PLUGIN_ID)

    const huge = 'x'.repeat(129 * 1024) // 129KB > 128KB 上限
    await expect(api.events.report('huge-payload', { blob: huge })).rejects.toMatchObject({
      code: 'PLUGIN_EVENT_PAYLOAD_TOO_LARGE',
    })
    await loop.settle()
    expect(broadcasts).toEqual([]) // 超限不进广播
  })
})
});
});
