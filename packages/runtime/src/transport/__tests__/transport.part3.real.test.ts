/**
 * transport 合并目标 part 3（gated / real 分片；源：test/domains-bundle.test.ts
 * settings-systemprompt-bundle 节：M2c 装配点、SettingsMessageHandler 分发路由、
 * system-prompt 壳）。
 *
 * 机械落盘产物（P5 落盘 bucket B59 part 3）；源文件保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/transport/__tests__/）。
 * 保留各节最外层 describe 名（cw 验收标记 reporter 依赖），用例名与断言语义逐字保持。
 */
import { describe, expect, it, vi } from 'vitest';
import { ModelConnectionTester } from '../../infra/model-connection-tester.js';
import type { ISessionService } from '../../interfaces.js';
import type { ClientMessage, ServerMessage } from '@taiji/shared';
import { SettingsMessageHandler, type SettingsHandlerContext } from '../settings-message-handler.js';
import { RuntimeServer } from '../server.js';
import { createMockSessionServiceClass } from '../../../test/helpers/service-mocks.js';

// ======================================================================
// ← test/settings-message-handler-dispatch.test.ts（顶层 helper）
// ======================================================================

function msg_m2(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


function makeHandler_m2_d1(configOverrides: Record<string, ReturnType<typeof vi.fn>> = {}, modelOverrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const broadcasts: ServerMessage[] = []
  const replies: { id: string; type: string; payload: Record<string, unknown> }[] = []
  const sendErrorCalls: { id: string | undefined; code: string; message: string }[] = []
  const configService = {
    listProviders: vi.fn().mockReturnValue([{ id: 'p1' }]),
    getScopedModels: vi.fn().mockReturnValue([]),
    modifyScopedModels: vi.fn(async (fn: (current: string[]) => string[]) => fn([])),
    applyImportProviders: vi.fn().mockResolvedValue({ result: {} }),
    refreshProviderCatalogs: vi.fn().mockResolvedValue({ refreshed: [], failed: [] }),
    getProvider: vi.fn().mockReturnValue(undefined),
    isModelsStoreCorrupted: vi.fn().mockReturnValue(false),
    isInstancesStoreCorrupted: vi.fn().mockReturnValue(false),
    // M4/RT-7#1：updateToolPermissions 返回 {ok}（config.json 损坏降级态拒绝覆写）
    updateToolPermissions: vi.fn().mockReturnValue({ ok: true }),
    loadSkills: vi.fn().mockReturnValue([]),
    scanSkills: vi.fn().mockReturnValue([]),
    upsertSkill: vi.fn(),
    deleteSkill: vi.fn(),
    setSkillDirs: vi.fn(),
    loadAgents: vi.fn().mockReturnValue([]),
    scanAgents: vi.fn().mockReturnValue([]),
    upsertAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setAgentDirs: vi.fn(),
    setExtensionDirs: vi.fn(),
    listBuiltinProviders: vi.fn().mockReturnValue([]),
    setDefaultModel: vi.fn(),
    getDefaultModel: vi.fn().mockReturnValue(null),
    getSystemPromptConfig: vi.fn().mockReturnValue({ config: {}, corrupted: false }),
    setSystemPromptConfig: vi.fn().mockReturnValue({ ok: true }),
    getTerminalConfig: vi.fn().mockReturnValue({ config: {}, corrupted: false }),
    setTerminalConfig: vi.fn().mockReturnValue({ ok: true }),
    getAutoRenameEnabled: vi.fn().mockReturnValue(false),
    setAutoRenameEnabled: vi.fn(),
    getRenameModel: vi.fn().mockReturnValue('p/m'),
    setRenameModel: vi.fn(),
    getSmartContextConfig: vi.fn().mockReturnValue({ enabled: false, compactModel: '', reminderThresholds: {}, excludedModels: [] }),
    setSmartContextEnabled: vi.fn(),
    setSmartContextThresholds: vi.fn(),
    ...configOverrides,
  }
  const modelService = {
    aggregateModels: vi.fn().mockReturnValue([]),
    switchModel: vi.fn().mockResolvedValue('p1/m1'),
    setThinkingLevel: vi.fn().mockResolvedValue(undefined),
    discoverModelsFromApi: vi.fn().mockResolvedValue([]),
    ...modelOverrides,
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string, type: string, payload: Record<string, unknown>) => replies.push({ id, type, payload })),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => sendErrorCalls.push({ id, code, message })),
    configService,
    sessionService: {},
    modelService,
    authService: {
      login: vi.fn().mockReturnValue({ started: true }),
      cancel: vi.fn().mockReturnValue({ cancelled: false }),
      hasOAuth: vi.fn().mockResolvedValue(false),
      logout: vi.fn().mockResolvedValue(undefined),
    },
    skillRegistry: {
      getGlobalSkills: vi.fn().mockReturnValue([]),
      getProjectSkills: vi.fn().mockResolvedValue([]),
      rebuildGlobal: vi.fn().mockResolvedValue(undefined),
      invalidateAllProjects: vi.fn(),
    },
    projectRoot: '/proj',
    nextPushId: vi.fn().mockReturnValue('push-1'),
    broadcast: vi.fn((m: ServerMessage) => broadcasts.push(m)),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    connectionTester: new ModelConnectionTester(),
  }
  const handler = new SettingsMessageHandler(ctx as unknown as SettingsHandlerContext)
  return { ctx, replies, broadcasts, sendErrorCalls, handler }
}


const WS_m2 = {} as never


// ======================================================================
// ← test/domains-bundle.test.ts（settings-message-handler / settings-systemprompt-bundle 节）
// ======================================================================

// ── M2c：D3 链 2 接线（RuntimeServer.setServices → handler ctx → resolver）────────────
// 「装配点真的传了」的落点 = RuntimeServer.setServices 的 optional 对象（组合根 index.ts
// 经此传入）与 assembleCoreHandlers 的 ctx 透传。本组不用手搓 ctx，而是经真实 RuntimeServer
// 装配后取真实 handler——证明 resolver 沿 server 装配链路到达消费点，且 discover 真的用它
// 取凭据（不再降级回 configService.getProvider 的 models.json 单源）。
describe('settings-systemprompt-bundle', () => {
describe('settings-message-handler', () => {
describe('M2c: RuntimeServer.setServices 透传 providerCredentialResolver（D3 链 2 装配点）', () => {
  function assembleWithResolver() {
    const MockSvc = createMockSessionServiceClass()
    const sessionService = new MockSvc() as unknown as ISessionService
    const resolveProviderCredential = vi.fn(async () => ({ key: 'resolved-by-resolver', source: 'auth.json' as const, kind: 'api_key' as const }))
    const resolver = {
      hasProviderCredential: vi.fn(() => true),
      listCredentialBackedProviderIds: vi.fn(() => new Set<string>()),
      resolveProviderCredential,
      resolveProviderApiKeyRaw: async () => undefined,
      resolveProviderBaseUrl: () => undefined,
    }
    const discoverModelsFromApi = vi.fn(async () => [{ id: 'm1' }])
    // 降级回查的诱饵：resolver 生效时不得被触碰
    const getProvider = vi.fn(() => ({ apiKey: 'models-json-key' }))
    const server = new RuntimeServer(0, '/tmp/m2c-server-wiring')
    server.setServices(sessionService, { getProvider } as never, { discoverModelsFromApi } as never, {
      providerCredentialResolver: resolver,
    })
    return { server, resolver, resolveProviderCredential, discoverModelsFromApi, getProvider }
  }

  it('server 装配的 handler ctx 持有同一 resolver 实例', () => {
    const { server, resolver } = assembleWithResolver()
    const handler = (server as unknown as { settingsHandler: SettingsMessageHandler }).settingsHandler
    const ctx = (handler as unknown as { ctx: { providerCredentialResolver?: unknown } }).ctx

    expect(ctx.providerCredentialResolver).toBe(resolver)
  })

  it('config.discoverModels 经该 resolver 取凭据（不落 models.json 降级回查），reply 走真实 broker', async () => {
    const { server, resolveProviderCredential, discoverModelsFromApi, getProvider } = assembleWithResolver()
    const handler = (server as unknown as { settingsHandler: SettingsMessageHandler }).settingsHandler
    const ws = { readyState: 1, send: vi.fn() }

    await handler.handleSettingsMessage(
      msg_m2('config.discoverModels', { baseUrl: 'https://api.example', providerId: 'p1' }),
      ws as never,
    )

    await vi.waitFor(() => expect(discoverModelsFromApi).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(resolveProviderCredential).toHaveBeenCalledWith('p1')
    expect(discoverModelsFromApi).toHaveBeenCalledWith('https://api.example', 'resolved-by-resolver', undefined)
    expect(getProvider).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(ws.send.mock.calls[0]![0] as string)).toMatchObject({
      type: 'config.discoveredModels',
      payload: { success: true },
    })
  })
})
})
})

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('settings-systemprompt-bundle', () => {
describe('settings-message-handler-dispatch', () => {
describe('SettingsMessageHandler 分发路由（W1 表驱动重构回归锚定）', () => {
  it('session.setThinkingLevel → reply session.thinkingLevelSet 回传生效值（P3：非请求值）', async () => {
    const setThinkingLevel = vi.fn().mockResolvedValue('high')
    const { ctx, replies, handler } = makeHandler_m2_d1({}, { setThinkingLevel })
    const handled = await handler.handleSettingsMessage(msg_m2('session.setThinkingLevel', { sessionId: 's1', level: 'max' }), WS_m2)
    expect(handled).toBe(true)
    expect(ctx.modelService.setThinkingLevel).toHaveBeenCalledWith('s1', 'max')
    // 生效值（钳制后）而非请求值
    expect(replies[0]).toMatchObject({ id: 'm1', type: 'session.thinkingLevelSet', payload: { sessionId: 's1', level: 'high' } })
  })

  describe('config.getTerminalConfig / setTerminalConfig（system-prompt 同构，此前无 handler 层测试）', () => {
    it('getTerminalConfig → reply config.terminalConfig { config, corrupted } 透传', async () => {
      const getTerminalConfig = vi.fn().mockReturnValue({ config: { fontSize: 12 }, corrupted: true })
      const { ctx, replies, handler } = makeHandler_m2_d1({ getTerminalConfig })
      const handled = await handler.handleSettingsMessage(msg_m2('config.getTerminalConfig', {}), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.getTerminalConfig).toHaveBeenCalledOnce()
      expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.terminalConfig', payload: { config: { fontSize: 12 }, corrupted: true } })
    })

    it('setTerminalConfig 成功 → reply + broadcast config.terminalConfig（corrupted=false）', async () => {
      const { ctx, replies, broadcasts, handler } = makeHandler_m2_d1()
      const handled = await handler.handleSettingsMessage(msg_m2('config.setTerminalConfig', { config: { fontSize: 14 } }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.setTerminalConfig).toHaveBeenCalledWith({ fontSize: 14 })
      expect(replies[0]).toMatchObject({ type: 'config.terminalConfig', payload: { config: { fontSize: 14 }, corrupted: false } })
      const b = broadcasts.find(m => m.type === 'config.terminalConfig')
      expect(b).toBeDefined()
      expect(b?.payload).toMatchObject({ config: { fontSize: 14 }, corrupted: false })
    })

    it('setTerminalConfig 失败 → sendError(set_terminal_config_failed)，不 reply 不广播', async () => {
      const { ctx, replies, broadcasts, sendErrorCalls, handler } = makeHandler_m2_d1({
        setTerminalConfig: vi.fn().mockReturnValue({ ok: false, error: 'timeout out of range' }),
      })
      const handled = await handler.handleSettingsMessage(msg_m2('config.setTerminalConfig', { config: {} }), WS_m2)
      expect(handled).toBe(true)
      expect(sendErrorCalls[0]).toMatchObject({ id: 'm1', code: 'set_terminal_config_failed', message: 'timeout out of range' })
      expect(replies).toHaveLength(0)
      expect(broadcasts.filter(b => b.type === 'config.terminalConfig')).toHaveLength(0)
    })
  })

  describe('auto-rename / rename-model 简单读写转发', () => {
    it('config.setAutoRenameEnabled → 写 + reply 回读值', async () => {
      const setAutoRenameEnabled = vi.fn()
      const { ctx, replies, handler } = makeHandler_m2_d1({ setAutoRenameEnabled, getAutoRenameEnabled: vi.fn().mockReturnValue(true) })
      const handled = await handler.handleSettingsMessage(msg_m2('config.setAutoRenameEnabled', { enabled: true }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.setAutoRenameEnabled).toHaveBeenCalledWith(true)
      expect(replies[0]).toMatchObject({ type: 'config.autoRenameEnabled', payload: { enabled: true } })
    })

    it('config.setRenameModel → 写 + reply 回读值', async () => {
      const setRenameModel = vi.fn()
      const { ctx, replies, handler } = makeHandler_m2_d1({ setRenameModel, getRenameModel: vi.fn().mockReturnValue('p/new') })
      const handled = await handler.handleSettingsMessage(msg_m2('config.setRenameModel', { model: 'p/new' }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.setRenameModel).toHaveBeenCalledWith('p/new')
      expect(replies[0]).toMatchObject({ type: 'config.renameModel', payload: { model: 'p/new' } })
    })
  })

  describe('smart-context 配置组抽样', () => {
    it('config.setSmartContextEnabled → 写 + reply smartContextEnabled 回读 enabled', async () => {
      const { ctx, replies, handler } = makeHandler_m2_d1({
        setSmartContextEnabled: vi.fn(),
        getSmartContextConfig: vi.fn().mockReturnValue({ enabled: true, compactModel: 'p/m', reminderThresholds: {}, excludedModels: [] }),
      })
      const handled = await handler.handleSettingsMessage(msg_m2('config.setSmartContextEnabled', { enabled: true }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.setSmartContextEnabled).toHaveBeenCalledWith(true)
      expect(replies[0]).toMatchObject({ type: 'config.smartContextEnabled', payload: { enabled: true } })
    })

    it('config.setSmartContextThresholds → reply smartContextThresholds 回读 reminderThresholds', async () => {
      const thresholds = { warn: 0.7 }
      const { ctx, replies, handler } = makeHandler_m2_d1({
        getSmartContextConfig: vi.fn().mockReturnValue({ enabled: true, compactModel: '', reminderThresholds: thresholds, excludedModels: [] }),
      })
      const handled = await handler.handleSettingsMessage(msg_m2('config.setSmartContextThresholds', { thresholds }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.setSmartContextThresholds).toHaveBeenCalledWith(thresholds)
      expect(replies[0]).toMatchObject({ type: 'config.smartContextThresholds', payload: { thresholds } })
    })
  })

  it('config.setExtensionDirs → 写 + reply config.extensionDirs + broadcastExtensionDirs', async () => {
    const { ctx, replies, handler } = makeHandler_m2_d1()
    const handled = await handler.handleSettingsMessage(msg_m2('config.setExtensionDirs', { dirs: ['/a', '/b'] }), WS_m2)
    expect(handled).toBe(true)
    expect(ctx.configService.setExtensionDirs).toHaveBeenCalledWith(['/a', '/b'])
    expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.extensionDirs', payload: { dirs: ['/a', '/b'] } })
    expect(ctx.broadcastExtensionDirs).toHaveBeenCalledOnce()
  })

  describe('@deprecated agent 兼容路径（ADR-0021 §5 兼容期，仍须活）', () => {
    it('config.setAgent → upsertAgent + reply config.agentUpdated + broadcastAgentList', async () => {
      const agent = { id: 'a1', name: 'A' }
      const { ctx, replies, handler } = makeHandler_m2_d1()
      const handled = await handler.handleSettingsMessage(msg_m2('config.setAgent', { agent }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.upsertAgent).toHaveBeenCalledWith(agent)
      expect(replies[0]).toMatchObject({ type: 'config.agentUpdated', payload: { agent, success: true } })
      expect(ctx.broadcastAgentList).toHaveBeenCalledOnce()
    })

    it('config.deleteAgent → deleteAgent + reply config.agentDeleted + broadcastAgentList', async () => {
      const { ctx, replies, handler } = makeHandler_m2_d1()
      const handled = await handler.handleSettingsMessage(msg_m2('config.deleteAgent', { agentId: 'a1' }), WS_m2)
      expect(handled).toBe(true)
      expect(ctx.configService.deleteAgent).toHaveBeenCalledWith('a1')
      expect(replies[0]).toMatchObject({ type: 'config.agentDeleted', payload: { agentId: 'a1', success: true } })
      expect(ctx.broadcastAgentList).toHaveBeenCalledOnce()
    })
  })

  it('config.listBuiltinProviders → reply config.builtinProviders（只读无广播）', async () => {
    const listBuiltinProviders = vi.fn().mockReturnValue([{ id: 'b1' }])
    const { ctx, replies, broadcasts, handler } = makeHandler_m2_d1({ listBuiltinProviders })
    const handled = await handler.handleSettingsMessage(msg_m2('config.listBuiltinProviders', {}), WS_m2)
    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({ type: 'config.builtinProviders', payload: { providers: [{ id: 'b1' }] } })
    expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(0)
  })

  it('config.setToolPermissions → updateToolPermissions + reply config.toolPermissionsSaved { saved: true }', async () => {
    const { ctx, replies, handler } = makeHandler_m2_d1()
    const handled = await handler.handleSettingsMessage(msg_m2('config.setToolPermissions', { permissions: { bash: 'allow' } }), WS_m2)
    expect(handled).toBe(true)
    expect(ctx.configService.updateToolPermissions).toHaveBeenCalledWith({ bash: 'allow' })
    expect(replies[0]).toMatchObject({ type: 'config.toolPermissionsSaved', payload: { saved: true } })
  })

  it('未知 type（非 tool.* 占位）→ 查表落空返回 false（server 发 unknown_type 兜底）', async () => {
    const { handler } = makeHandler_m2_d1()
    const handled = await handler.handleSettingsMessage(msg_m2('config.nonexistent', {}), WS_m2)
    expect(handled).toBe(false)
  })
})
});
})
