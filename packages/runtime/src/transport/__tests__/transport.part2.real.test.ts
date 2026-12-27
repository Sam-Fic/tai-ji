/** @real-impl src/transport/settings-message-handler.ts, src/services/plugin-service/handler-registry.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/infra/model-connection-tester.ts */
/**
 * transport 合并目标 part 2/7（gated 真实进程层 / 真实 IO；源：test/domains-bundle.test.ts 的
 * handler-registry 节 + settings-message-handler 节）。
 *
 * 机械合并产物（P5 落盘，bucket B58 part 2）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/transport/__tests__/）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtemp, rm } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ClientMessage, ServerMessage } from '@taiji/shared'
import { ModelConnectionTester } from '../../infra/model-connection-tester.js'
import { getDefaultModel as piProviderGetDefaultModel, refreshModels, setModelsPath, writeModels } from '../../infra/pi/pi-provider-store.js'
import { readSettings, setSettingsPath } from '../../infra/pi/pi-settings-store.js'
import { dispatchHandler, registerHandler } from '../../services/plugin-service/handler-registry.js'
import { SettingsMessageHandler, type SettingsHandlerContext } from '../settings-message-handler.js'

// ======================================================================
// ← handler-registry.test.ts
// ======================================================================

describe('server-envelope-bundle', () => {
describe('handler-registry', () => {
describe('handler-registry', () => {
  describe('registerHandler', () => {
    it('stores handler in map by handlerId', () => {
      const map = new Map<string, () => void>()
      registerHandler(map, 'h1', () => {})
      expect(map.has('h1')).toBe(true)
    })

    it('dispose removes handler from map', () => {
      const map = new Map<string, () => void>()
      const { dispose } = registerHandler(map, 'h1', () => {})
      dispose()
      expect(map.has('h1')).toBe(false)
    })

    it('dispose calls optional onDispose callback', () => {
      const map = new Map<string, () => void>()
      const onDispose = vi.fn()
      const { dispose } = registerHandler(map, 'h1', () => {}, onDispose)
      dispose()
      expect(onDispose).toHaveBeenCalledOnce()
    })

    it('dispose works without onDispose (optional)', () => {
      const map = new Map<string, () => void>()
      const { dispose } = registerHandler(map, 'h1', () => {})
      expect(() => dispose()).not.toThrow()
    })
  })

  describe('dispatchHandler', () => {
    it('returns true and invokes handler when handlerId found', () => {
      const map = new Map<string, (x: number) => void>()
      const handler = vi.fn()
      registerHandler(map, 'h1', handler)
      const hit = dispatchHandler(map, { handlerId: 'h1' }, (h) => h(42))
      expect(hit).toBe(true)
      expect(handler).toHaveBeenCalledWith(42)
    })

    it('returns false when handlerId not in map', () => {
      const map = new Map<string, () => void>()
      const hit = dispatchHandler(map, { handlerId: 'missing' }, () => {})
      expect(hit).toBe(false)
    })
  })
})
});
})

// ======================================================================
// ← settings-message-handler.test.ts（helper）
// ======================================================================

const mkdtempP_m2 = promisify(mkdtemp)

const rmP_m2 = promisify(rm)

function makeHandler_m2(overrides: { setProvider?: ReturnType<typeof vi.fn>; deleteProvider?: ReturnType<typeof vi.fn>; toggleProviderEnabled?: ReturnType<typeof vi.fn>; removeProviderByKind?: ReturnType<typeof vi.fn>; getDefaultModel?: ReturnType<typeof vi.fn>; setDefaultModel?: ReturnType<typeof vi.fn>; listProviders?: ReturnType<typeof vi.fn>; applyImportProviders?: ReturnType<typeof vi.fn>; discover?: ReturnType<typeof vi.fn>; aggregate?: ReturnType<typeof vi.fn>; oauthLogin?: ReturnType<typeof vi.fn>; oauthCancel?: ReturnType<typeof vi.fn>; oauthLogout?: ReturnType<typeof vi.fn>; modifyScopedModels?: ReturnType<typeof vi.fn>; readAggregationRoutes?: ReturnType<typeof vi.fn>; resolver?: unknown; testProviderConnections?: ReturnType<typeof vi.fn> } = {}) {
  const broadcasts: ServerMessage[] = []
  const replies: { id: string; type: string; payload: Record<string, unknown> }[] = []
  const sendErrorCalls: { code: string; message: string }[] = []
  const configService = {
    listProviders: overrides.listProviders ?? vi.fn().mockReturnValue([{ id: 'p1' }]),
    checkEnvVars: vi.fn().mockReturnValue({}),
    setProvider: overrides.setProvider ?? vi.fn().mockReturnValue({}),
    deleteProvider: overrides.deleteProvider ?? vi.fn().mockResolvedValue({}),
    toggleProviderEnabled: overrides.toggleProviderEnabled ?? vi.fn().mockReturnValue({}),
    removeProviderByKind: overrides.removeProviderByKind ?? vi.fn().mockResolvedValue({}),
    setDefaultModel: overrides.setDefaultModel ?? vi.fn(),
    getDefaultModel: overrides.getDefaultModel ?? vi.fn().mockReturnValue(null),
    getScopedModels: vi.fn(() => []),
    // routes 域读取（default 同步的路由级判定消费；空域缺省 = 无路由）
    readAggregationRoutes: (overrides as Record<string, unknown>).readAggregationRoutes as ReturnType<typeof vi.fn> ?? vi.fn().mockReturnValue({ routes: [], scopedModels: [], orphanRefs: [], memberIssues: [], corrupted: false }),
    // config.setScopedModels 写入口（scoped-model design）：默认执行 handler 传入的写入函数
    modifyScopedModels: overrides.modifyScopedModels ?? vi.fn(async (fn: (current: string[]) => string[]) => fn([])),
    applyImportProviders: overrides.applyImportProviders ?? vi.fn().mockResolvedValue({ result: {} }),
    // D9：applyImportProviders 成功路径 fire-and-forget 调 refreshProviderCatalogs（完成后二次
    // 广播 provider 列表）。mock 缺失会在成功分支同步 TypeError 中断 handler（Gate A 曾 3 failed）。
    // 返回形态对齐真实 configService.refreshProviderCatalogs（CatalogRefreshResult）。
    refreshProviderCatalogs: vi.fn().mockResolvedValue({ refreshed: [], failed: [] }),
    getProvider: vi.fn().mockReturnValue(undefined),
    // M4/RT-3#4：config.getProviders reply 携带 models.json 降级态标志
    isModelsStoreCorrupted: vi.fn().mockReturnValue(false),
    isInstancesStoreCorrupted: vi.fn().mockReturnValue(false),
    // M4/RT-7#1：updateToolPermissions 返回 {ok}（config.json 损坏降级态拒绝覆写）
    updateToolPermissions: vi.fn().mockReturnValue({ ok: true }),
    loadSkills: vi.fn().mockReturnValue([]),
    scanSkills: vi.fn().mockReturnValue([]),
    upsertSkill: vi.fn(),
    deleteSkill: vi.fn(),
    setSkillDirs: vi.fn(),
    getSkillDirs: vi.fn().mockReturnValue([]),
    migrateSettingsSkillsToDiscovery: vi.fn(),
    loadAgents: vi.fn().mockReturnValue([]),
    scanAgents: vi.fn().mockReturnValue([]),
    upsertAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setAgentDirs: vi.fn(),
    getAgentDirs: vi.fn().mockReturnValue([]),
  }
  const modelService = {
    aggregateModels: overrides.aggregate ?? vi.fn().mockReturnValue([{ id: 'm1' }]),
    switchModel: vi.fn().mockResolvedValue('p1/m1'),
    setThinkingLevel: vi.fn().mockResolvedValue(undefined),
    discoverModelsFromApi: overrides.discover ?? vi.fn().mockResolvedValue([{ id: 'm1' }]),
    // M3a test 模式编排侧（可选交集）：缺省不装配——未注入时 handler 走 test_unavailable 防御分支
    ...(overrides.testProviderConnections ? { testProviderConnections: overrides.testProviderConnections } : {}),
  }
  const skillRegistry = {
    getGlobalSkills: vi.fn().mockReturnValue([]),
    getProjectSkills: vi.fn().mockResolvedValue([]),
    rebuildGlobal: vi.fn().mockResolvedValue(undefined),
    invalidateAllProjects: vi.fn(),
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string, type: string, payload: Record<string, unknown>) => replies.push({ id, type, payload })),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => sendErrorCalls.push({ code, message })),
    configService,
    sessionService: {},
    modelService,
    authService: {
      login: overrides.oauthLogin ?? vi.fn().mockReturnValue({ started: true }),
      cancel: overrides.oauthCancel ?? vi.fn().mockReturnValue({ cancelled: false }),
      hasOAuth: vi.fn().mockResolvedValue(false),
      logout: overrides.oauthLogout ?? vi.fn().mockResolvedValue(undefined),
      getCredential: vi.fn().mockResolvedValue(undefined),
      saveCredential: vi.fn().mockResolvedValue(undefined),
    },
    // D3 链 2（M2fg 恒注入形态）：ctx resolver 构造必需——缺省注入 miss 形态替身
    // （resolve 返回 undefined = 「无凭据」），需要命中场景的用例经 overrides.resolver 传入。
    providerCredentialResolver: overrides.resolver ?? {
      resolveProviderCredential: vi.fn().mockResolvedValue(undefined),
    },
    // D-21 端口化：ctx connectionTester 构造必需（恒注入形态，原 handler 自建实例迁组合根）——
    // 注入真实例保持 M3a mode=test 用例对第 3 参 tester（.test 为函数）的断言等价。
    connectionTester: new ModelConnectionTester(),
    skillRegistry,
    projectRoot: '/proj',
    nextPushId: vi.fn().mockReturnValue('p1'),
    broadcast: vi.fn((m: ServerMessage) => broadcasts.push(m)),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
  }
  const handler = new SettingsMessageHandler(ctx as unknown as ConstructorParameters<typeof SettingsMessageHandler>[0])
  return { ctx, replies, broadcasts, handler, sendErrorCalls }
}

function msg_m2(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

// ======================================================================
// ← settings-message-handler-dispatch.test.ts（helper：同文件用例引用的 m2_d1 工厂）
// ======================================================================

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

// ======================================================================
// ← settings-message-handler.test.ts（用例）
// ======================================================================

describe('settings-systemprompt-bundle', () => {
describe('settings-message-handler', () => {
describe('SettingsMessageHandler', () => {
  describe('provider 副作用广播（最该补）', () => {
    it('setProvider 无 newDefault → 仅 reply + broadcastProviderList，不广播 config.defaults', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({ setProvider: vi.fn().mockReturnValue({}) })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'p1', name: 'x' }), WS)
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('setProvider 有 newDefault → 广播 config.defaults (source=provider-updated)', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        setProvider: vi.fn().mockReturnValue({ newDefault: { provider: 'p1', modelId: 'm1' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'p1', name: 'x' }), WS)
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d).toBeDefined()
      expect(d?.payload).toMatchObject({ defaultModel: 'p1/m1', source: 'provider-updated' })
    })

    it('deleteProvider 有 newDefault → 广播 config.defaults (source=provider-deleted)', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        deleteProvider: vi.fn().mockResolvedValue({ newDefault: { provider: 'p2', modelId: 'm2' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.deleteProvider', { providerId: 'p1' }), WS)
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d?.payload).toMatchObject({ defaultModel: 'p2/m2', source: 'provider-deleted' })
    })
  })

  describe('config.setDefaultModel（W3 默认模型持久化）', () => {
    it('调 configService.setDefaultModel(provider, modelId) + reply config.defaults + 广播给所有 panel', async () => {
      // W3：前端设置默认模型。handler 路由到 configService.setDefaultModel（已存在，写 settings.json），
      // 回发起端 reply config.defaults，并广播给所有 panel（与 setProvider/deleteProvider 的
      // newDefault 广播同构），让其它打开的设置面板同步默认模型下拉。
      const { ctx, replies, broadcasts, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setDefaultModel', { provider: 'p1', modelId: 'm1' }), WS)
      expect(ctx.configService.setDefaultModel).toHaveBeenCalledWith('p1', 'm1')
      // reply：回发起端，defaultModel 形如 "provider/modelId"
      expect(replies[0]).toMatchObject({ type: 'config.defaults', payload: { defaultModel: 'p1/m1' } })
      // 广播：推给所有 panel
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d).toBeDefined()
      expect(d?.payload).toMatchObject({ defaultModel: 'p1/m1' })
    })
  })

  describe('基础路由', () => {
    it('config.getProviders → reply config.providers（含 scopedModels 透传，design §3.3 D7）', async () => {
      const { ctx, replies, handler } = makeHandler_m2_d1()
      // mock 非空数组验证透传（默认 mock 返回 []，空值断言无区分力）
      ;(ctx.configService.getScopedModels as ReturnType<typeof vi.fn>).mockReturnValue(['p1/m1', 'p2/m2'])
      await handler.handleSettingsMessage(msg_m2('config.getProviders', {}), WS)
      expect(replies[0]).toMatchObject({ type: 'config.providers', payload: { providers: [{ id: 'p1' }], scopedModels: ['p1/m1', 'p2/m2'] } })
    })
    it('model.list → aggregateModels + reply', async () => {
      // 本用例原属 settings-message-handler.test.ts（工厂带 m1 默认模型表）；合并去重时
      // 被错绑到 dispatch 源的 makeHandler_m2_d1（默认空表）导致断言空 models——改回原工厂。
      const { replies, handler } = makeHandler_m2()
      await handler.handleSettingsMessage(msg_m2('model.list', {}), WS)
      expect(replies[0]).toMatchObject({ type: 'model.list', payload: { models: [{ id: 'm1' }] } })
    })
    it('model.switch → switchModel 调用 + reply model.switched', async () => {
      const { ctx, replies, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('model.switch', { sessionId: 's1', provider: 'p1', modelId: 'm1' }), WS)
      expect(ctx.modelService.switchModel).toHaveBeenCalledWith('s1', 'p1', 'm1')
      expect(replies[0]).toMatchObject({ type: 'model.switched' })
    })
    it('config.scanSkills → reply scannedSkills + 广播 config.skills（修裂缝①）', async () => {
      const { replies, ctx, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.scanSkills', { sources: ['/x'] }), WS)
      expect(replies[0]).toMatchObject({ type: 'config.scannedSkills', payload: { success: true } })
      // 裂缝①核心修复：扫描后必须广播，让前端 onSkills 订阅推回
      expect(ctx.broadcastSkillList).toHaveBeenCalledOnce()
    })

    // ── W2（cw-2026-07-21-scan-project-agents-skills）：config.scanSessionSkills RPC ──
    // 按 session cwd 拉 project skill（.agents/skills + .taiji/skills 扫描结果）。
    // 与 config.scanSkills 区分：scanSkills 扫 sources 数组候选加入 discovery + 广播；
    // scanSessionSkills 扫某 cwd 的已生效目录 + 不广播（按需 RPC）。
    it('W2: config.scanSessionSkills → loadSkills(cwd) + reply config.sessionSkills，不广播', async () => {
      const { replies, ctx, handler } = makeHandler_m2_d1()
      // mock loadSkills 返回项目 skill
      ;(ctx.configService.loadSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { id: 's1', name: 'proj-skill', description: 'proj', enabled: true, source: 'agents', effective: true },
      ])

      await handler.handleSettingsMessage(msg_m2('config.scanSessionSkills', { cwd: '/user-project' }), WS)

      // 关键：loadSkills 用传入的 cwd 调用（非全局 projectRoot）
      expect(ctx.configService.loadSkills).toHaveBeenCalledWith('/user-project')
      // reply 类型 config.sessionSkills（与 config.skills 区分，后者是全局广播）
      expect(replies[0]).toMatchObject({ type: 'config.sessionSkills', payload: { skills: expect.any(Array) } })
      // 不广播（按需 RPC，不污染全局 config.skills）
      expect(ctx.broadcastSkillList).not.toHaveBeenCalled()
    })
    it('config.scanAgents → 广播 config.agents（修裂缝①）', async () => {
      const { ctx, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.scanAgents', { sources: ['/x'] }), WS)
      expect(ctx.broadcastAgentList).toHaveBeenCalledOnce()
    })
    it('config.setSkillDirs → 写 discovery + 广播 skill 列表 + 目录配置', async () => {
      const { replies, ctx, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setSkillDirs', { dirs: ['~/.pi/agent/skills', '~/.claude/skills'] }), WS)
      expect(ctx.configService.setSkillDirs).toHaveBeenCalledWith(['~/.pi/agent/skills', '~/.claude/skills'])
      expect(replies[0]).toMatchObject({ type: 'config.skillDirs' })
      expect(ctx.broadcastSkillList).toHaveBeenCalledOnce()
      expect(ctx.broadcastSkillDirs).toHaveBeenCalledOnce()
    })
    it('config.setSkillDirs + rebuildGlobal 成功 → 失效广播仅 project（global 走 notifyGlobalChange 正常链，不重复补发）', async () => {
      const { ctx, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setSkillDirs', { dirs: ['/x'] }), WS)
      // rebuildGlobal 是 fire-and-forget Promise 链，flush 微任务后断言
      await new Promise((resolve) => setImmediate(resolve))
      expect(ctx.skillRegistry.rebuildGlobal).toHaveBeenCalledOnce()
      expect(ctx.skillRegistry.invalidateAllProjects).toHaveBeenCalledOnce()
      expect(ctx.broadcastSkillCacheInvalidated).toHaveBeenCalledTimes(1)
      expect(ctx.broadcastSkillCacheInvalidated).toHaveBeenCalledWith('project')
    })
    it('config.setSkillDirs + rebuildGlobal 失败（RT-1#9）→ 补发 global 失效（partial:true）+ project 广播照发（通知对称）', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { ctx, handler } = makeHandler_m2_d1()
        ;(ctx.skillRegistry.rebuildGlobal as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('notify chain broken'))
        await handler.handleSettingsMessage(msg_m2('config.setSkillDirs', { dirs: ['/x'] }), WS)
        await vi.waitFor(() => {
          expect(ctx.broadcastSkillCacheInvalidated).toHaveBeenCalledTimes(2)
        }, { interval: 1 })
        // 失败分支先补发 global（partial=true 标注降级），finally 再发 project——
        // 修复前 global 失效广播随通知链一起丢失，前端 global 派生视图陈旧无信号。
        const invalidations = (ctx.broadcastSkillCacheInvalidated as ReturnType<typeof vi.fn>).mock.calls as unknown as Array<[string, ...(undefined | boolean)[]]>
        expect(invalidations[0]).toEqual(['global', undefined, true])
        expect(invalidations[1]?.[0]).toBe('project')
        // 失败留痕（旧实现已有，锚定不回退）
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('rebuildGlobal failed'), expect.any(Error))
      } finally {
        errorSpy.mockRestore()
      }
    })
    it('config.setAgentDirs → 写 discovery + 广播 agent 列表 + 目录配置', async () => {
      const { ctx, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setAgentDirs', { dirs: ['~/.agents/agents'] }), WS)
      expect(ctx.configService.setAgentDirs).toHaveBeenCalledWith(['~/.agents/agents'])
      expect(ctx.broadcastAgentList).toHaveBeenCalledOnce()
      expect(ctx.broadcastAgentDirs).toHaveBeenCalledOnce()
    })
    it('tool.approve/deny/always_allow → 落入 default return false（no-op 已移除，由 server unknown_type 兜底）', async () => {
      // 工具审批实际走 pi extension_ui_request (confirm) 流 + config.setToolPermissions，
      // 这些 type 无真实 handler，故 return false → server 发 unknown_type（对未知 type 的正确兜底）。
      const { handler } = makeHandler_m2_d1()
      const okApprove = await handler.handleSettingsMessage(msg_m2('tool.approve', {}), WS)
      const okDeny = await handler.handleSettingsMessage(msg_m2('tool.deny', {}), WS)
      const okAlways = await handler.handleSettingsMessage(msg_m2('tool.always_allow', {}), WS)
      expect(okApprove).toBe(false)
      expect(okDeny).toBe(false)
      expect(okAlways).toBe(false)
    })
  })

  describe('discoverModels（handler 只 reply，错误翻译已下沉 model-service）', () => {
    it('成功 → reply discoveredModels success:true', async () => {
      const { replies, handler } = makeHandler_m2({ discover: vi.fn().mockResolvedValue([{ id: 'm1' }]) })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', apiKey: 'k' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(replies[0].payload).toMatchObject({ success: true, models: [{ id: 'm1' }] })
    })
    it('service 抛错 → handler 透传 error.message（不再做翻译）', async () => {
      // model-service 已把 ByteString/fetch failed 翻译成中文文案（见 model-service.test.ts）；
      // handler 只 reply service 给的 message，不硬编码中文。
      const { replies, handler } = makeHandler_m2({ discover: vi.fn().mockRejectedValue(new Error('请求失败：Base URL 或 API Key 包含 HTTP 不支持的字符')) })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(replies[0].payload.success).toBe(false)
      expect(replies[0].payload.error).toContain('不支持的字符')
    })
    it('其他错误 → 原始消息透传', async () => {
      const { replies, handler } = makeHandler_m2({ discover: vi.fn().mockRejectedValue(new Error('rate limited')) })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(replies[0].payload.error).toBe('rate limited')
    })
    it('providerId 解析 apiKey（resolvedApiKey 传给 service）', async () => {
      // M2fg 恒注入形态：凭据回查经 ctx 构造必需的 resolver（models.json 直查回退已删除）
      const { ctx, replies, handler } = makeHandler_m2({
        resolver: { resolveProviderCredential: vi.fn().mockResolvedValue({ key: 'resolved-key', source: 'models.json' }) },
      })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', providerId: 'p1' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledWith('http://x', 'resolved-key', undefined)
    })
    it('注入 resolver：凭据只在 auth.json（models.json 无 apiKey）时命中（链 2 断链修复）', async () => {
      // 旧实现只查 configService.getProvider(providerId)?.apiKey（models.json），对 catalog
      // provider 恒 miss；resolver 命中 auth.json → discover 能拿到凭据
      const resolver = {
        resolveProviderCredential: vi.fn().mockResolvedValue({ key: 'auth-json-key', source: 'auth.json' }),
      }
      const { ctx, replies, handler } = makeHandler_m2({ resolver })
      // models.json 无该 provider（旧路径必 miss 的可证伪信号）
      ctx.configService.getProvider = vi.fn().mockReturnValue(undefined) as never
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', providerId: 'anthropic' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(resolver.resolveProviderCredential).toHaveBeenCalledWith('anthropic')
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledWith('http://x', 'auth-json-key', undefined)
    })
    it('payload 自带 apiKey → 不走 resolver（表单值优先）', async () => {
      const resolver = { resolveProviderCredential: vi.fn().mockResolvedValue({ key: 'ignored', source: 'auth.json' }) }
      const { ctx, replies, handler } = makeHandler_m2({ resolver })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', apiKey: 'form-key', providerId: 'p1' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(resolver.resolveProviderCredential).not.toHaveBeenCalled()
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledWith('http://x', 'form-key', undefined)
    })
    it('resolver 未命中（auth.json/models.json 两段全 miss）→ 凭据 undefined', async () => {
      // M2fg：默认 miss 形态 resolver → resolvedApiKey undefined（降级链已删除，恒注入可证伪）
      // 原属 settings-message-handler.test.ts；错绑 m2_d1（ctx 无 providerCredentialResolver，
      // discover 链走防御分支不调 discoverModelsFromApi）——改回原工厂。
      const { ctx, replies, handler } = makeHandler_m2()
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', providerId: 'anthropic' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(ctx.configService.getProvider).not.toHaveBeenCalled()
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledWith('http://x', undefined, undefined)
    })
  })

  // ── M3a：mode === 'test' 分支（per-协议真实最小请求；缺省 discover 向后兼容）──
  describe('discoverModels mode=test（per-协议真实连接测试）', () => {
    it('mode=test → 走 testProviderConnections（不再走 GET /v1/models），reply results 原样', async () => {
      const testProviderConnections = vi.fn().mockResolvedValue({
        success: true,
        results: [
          { api: 'anthropic-messages', modelId: 'k3', ok: true },
          { api: 'openai-completions', modelId: 'qwen3.8-flash', ok: false, error: 'http_error|401|unauthorized' },
        ],
      })
      const { ctx, replies, handler } = makeHandler_m2({ testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: '', providerId: 'opencode-go', mode: 'test' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(ctx.modelService.discoverModelsFromApi).not.toHaveBeenCalled()
      expect(replies[0].type).toBe('config.discoveredModels')
      expect(replies[0].payload).toEqual({
        models: [],
        success: true,
        results: [
          { api: 'anthropic-messages', modelId: 'k3', ok: true },
          { api: 'openai-completions', modelId: 'qwen3.8-flash', ok: false, error: 'http_error|401|unauthorized' },
        ],
      })
    })

    it('mode=test + providerId → 凭据经 resolver 唯一通道取（payload apiKey 被忽略）', async () => {
      const resolver = { resolveProviderCredential: vi.fn().mockResolvedValue({ key: 'auth-key', source: 'auth.json' }) }
      const testProviderConnections = vi.fn().mockResolvedValue({ success: true, results: [] })
      const { ctx, handler } = makeHandler_m2({ resolver, testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: '', providerId: 'anthropic', apiKey: 'form-key', mode: 'test' }), WS)
      await vi.waitFor(() => expect(testProviderConnections).toHaveBeenCalled(), { interval: 1 })
      expect(resolver.resolveProviderCredential).toHaveBeenCalledWith('anthropic')
      // 第 1 参 providerId、第 2 参 = resolver 明文、第 3 参 = infra tester（组合点）
      expect(testProviderConnections.mock.calls[0][0]).toBe('anthropic')
      expect(testProviderConnections.mock.calls[0][1]).toBe('auth-key')
      expect(typeof (testProviderConnections.mock.calls[0][2] as { test?: unknown }).test).toBe('function')
      expect(ctx.modelService.discoverModelsFromApi).not.toHaveBeenCalled()
    })

    it('mode=test 缺 providerId → provider_not_found（不发任何请求）', async () => {
      const testProviderConnections = vi.fn()
      const { replies, handler } = makeHandler_m2({ testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: '', mode: 'test' }), WS)
      expect(replies[0].payload).toEqual({ models: [], success: false, error: 'provider_not_found', results: [] })
      expect(testProviderConnections).not.toHaveBeenCalled()
    })

    it('modelService 未装配 testProviderConnections → test_unavailable 防御分支', async () => {
      const { replies, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: '', providerId: 'p1', mode: 'test' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(replies[0].payload).toMatchObject({ success: false, error: 'test_unavailable' })
    })

    it('以 ctx.modelService 为 this 调用编排侧（真实实现方法体依赖 this.configService）', async () => {
      let seenThis: unknown
      const testProviderConnections = vi.fn(function (this: unknown) {
        seenThis = this
        return Promise.resolve({ success: true, results: [] })
      })
      const { ctx, replies, handler } = makeHandler_m2({ testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: '', providerId: 'p1', mode: 'test' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(seenThis).toBe(ctx.modelService)
    })

    it('mode 缺省 → 走既有 discover 路径（向后兼容：CLI / 旧调用方零改动）', async () => {
      const testProviderConnections = vi.fn()
      const discover = vi.fn().mockResolvedValue([{ id: 'm1' }])
      const { ctx, replies, handler } = makeHandler_m2({ discover, testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', apiKey: 'k' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(testProviderConnections).not.toHaveBeenCalled()
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledWith('http://x', 'k', undefined)
      expect(replies[0].payload).toMatchObject({ success: true, models: [{ id: 'm1' }] })
    })

    it("mode='discover' 显式传入 → 同缺省（走 GET /v1/models）", async () => {
      const testProviderConnections = vi.fn()
      const { ctx, replies, handler } = makeHandler_m2({ testProviderConnections })
      await handler.handleSettingsMessage(msg_m2('config.discoverModels', { baseUrl: 'http://x', apiKey: 'k', mode: 'discover' }), WS)
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1 })
      expect(testProviderConnections).not.toHaveBeenCalled()
      expect(ctx.modelService.discoverModelsFromApi).toHaveBeenCalledOnce()
    })
  })

  // ── W2：config.setSkillDirs 触发 SkillRegistry 重建链 + 广播失效信号 ──
  // TC5 等效渲染 gate：断言广播消息被构造（broadcastSkillCacheInvalidated('project') 被调用）
  //   + rebuildGlobal/invalidateAllProjects 被调（重建链触发）+ broadcastSkillDirs/SkillList 仍服务 settings 弹窗。
  describe('config.setSkillDirs（W2 重建链 + 广播失效信号）', () => {
    it('TC5: 触发 rebuildGlobal → invalidateAllProjects → broadcastSkillCacheInvalidated("project")，并保留 broadcastSkillDirs/SkillList', async () => {
      const { ctx, replies, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setSkillDirs', { dirs: ['~/.pi/agent/skills', '~/.claude/skills'] }), WS)
      // rebuildGlobal 是 fire-and-forget（.then 微任务），用 waitFor 等链路完成
      await vi.waitFor(() => expect(ctx.skillRegistry.invalidateAllProjects).toHaveBeenCalled(), { interval: 1 })

      // 写 discovery.skillDirs
      expect(ctx.configService.setSkillDirs).toHaveBeenCalledWith(['~/.pi/agent/skills', '~/.claude/skills'])
      // reply 配置回执
      expect(replies[0]).toMatchObject({ type: 'config.skillDirs' })
      // 重建链：rebuildGlobal（重扫 globalCache + 重挂 watcher）+ invalidateAllProjects（清 projectCache）
      expect(ctx.skillRegistry.rebuildGlobal).toHaveBeenCalledOnce()
      expect(ctx.skillRegistry.invalidateAllProjects).toHaveBeenCalledOnce()
      // 渲染 gate：广播失效信号（'project' scope，让前端 useProjectSkills 失效重新拉取）
      expect(ctx.broadcastSkillCacheInvalidated).toHaveBeenCalledWith('project')
      // settings 弹窗链路保留：broadcastSkillDirs + broadcastSkillList（服务 settingsStore）
      expect(ctx.broadcastSkillDirs).toHaveBeenCalledOnce()
      expect(ctx.broadcastSkillList).toHaveBeenCalledOnce()
    })
  })

  // ── OAuth Login（路径 B，T6）：config.oauthLogin / config.oauthCancel 路由 ──
  describe('config.oauthLogin / config.oauthCancel（OAuth 路径 B RPC）', () => {    it('oauthLogin 成功 → reply config.oauthLoginReply { started: true }', async () => {
      const { replies, handler } = makeHandler_m2_d1()
      const handled = await handler.handleSettingsMessage(msg_m2('config.oauthLogin', { providerId: 'anthropic' }), WS)
      expect(handled).toBe(true)
      expect(replies[0]).toMatchObject({ type: 'config.oauthLoginReply', payload: { started: true } })
    })

    it('oauthLogin 失败（无 oauthConfig / 已有 flow）→ reply { started: false, error }', async () => {
      const { replies, handler } = makeHandler_m2({ oauthLogin: vi.fn().mockReturnValue({ started: false, error: 'provider "openai" 不支持 OAuth' }) })
      await handler.handleSettingsMessage(msg_m2('config.oauthLogin', { providerId: 'openai' }), WS)
      expect(replies[0]).toMatchObject({ type: 'config.oauthLoginReply', payload: { started: false, error: 'provider "openai" 不支持 OAuth' } })
    })

    it('oauthCancel → reply config.oauthCancelReply，幂等（无 flow 返回 cancelled:false 不报错）', async () => {
      const { replies, handler } = makeHandler_m2({ oauthCancel: vi.fn().mockReturnValue({ cancelled: false }) })
      const handled = await handler.handleSettingsMessage(msg_m2('config.oauthCancel', { providerId: 'xai' }), WS)
      expect(handled).toBe(true)
      expect(replies[0]).toMatchObject({ type: 'config.oauthCancelReply', payload: { cancelled: false } })
    })
  })

  // ── B-1 场景 C：config.oauthLogout 路由（try/catch 双分支）──
  describe('config.oauthLogout（B-1 场景 C RPC）', () => {
    it('oauthLogout 成功 → reply config.oauthLogoutReply { ok: true }，logout 以 providerId 调用一次', async () => {
      const oauthLogout = vi.fn().mockResolvedValue(undefined)
      const { replies, handler } = makeHandler_m2({ oauthLogout })
      const handled = await handler.handleSettingsMessage(msg_m2('config.oauthLogout', { providerId: 'anthropic' }), WS)
      expect(handled).toBe(true)
      expect(oauthLogout).toHaveBeenCalledTimes(1)
      expect(oauthLogout).toHaveBeenCalledWith('anthropic')
      expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.oauthLogoutReply', payload: { ok: true } })
    })

    it('oauthLogout reject → reply { ok: false, error 含「退出登录失败」与底层原因 }，不上抛', async () => {
      const oauthLogout = vi.fn().mockRejectedValue(new Error('EACCES: permission denied, open auth.json'))
      const { replies, handler } = makeHandler_m2({ oauthLogout })
      const handled = await handler.handleSettingsMessage(msg_m2('config.oauthLogout', { providerId: 'anthropic' }), WS)
      expect(handled).toBe(true)
      expect(replies[0]).toMatchObject({ type: 'config.oauthLogoutReply', payload: { ok: false } })
      // 错误文案可操作：含失败语义 + 底层原因 + 重试指引
      expect(replies[0].payload.error).toEqual(expect.stringContaining('退出登录失败'))
      expect(replies[0].payload.error).toEqual(expect.stringContaining('EACCES: permission denied'))
      expect(replies[0].payload.error).toEqual(expect.stringContaining('请重试'))
    })
  })

  // ── 环境变量检测（I3，wave-env-check TC3）：config.checkEnvVars 路由 ──
  describe('config.checkEnvVars（I3 RPC）', () => {
    it('合法 payload → reply config.envVarsChecked { results }', async () => {
      const { replies, ctx, handler } = makeHandler_m2()
      ctx.configService.checkEnvVars = vi.fn().mockReturnValue({ OPENAI_API_KEY: true, AWS_PROFILE: false })
      const handled = await handler.handleSettingsMessage(msg_m2('config.checkEnvVars', { names: ['OPENAI_API_KEY', 'AWS_PROFILE'] }), WS)
      expect(handled).toBe(true)
      expect(ctx.configService.checkEnvVars).toHaveBeenCalledWith(['OPENAI_API_KEY', 'AWS_PROFILE'])
      expect(replies[0]).toMatchObject({ type: 'config.envVarsChecked', payload: { results: { OPENAI_API_KEY: true, AWS_PROFILE: false } } })
    })

    it('非法 payload（names 非字符串数组）→ sendError invalid_payload，不调 configService', async () => {
      const { ctx, handler, sendErrorCalls } = makeHandler_m2()
      const handled = await handler.handleSettingsMessage(msg_m2('config.checkEnvVars', { names: ['ok', 42] }), WS)
      expect(handled).toBe(true)
      expect(ctx.configService.checkEnvVars).not.toHaveBeenCalled()
      expect(sendErrorCalls[0]).toMatchObject({ code: 'invalid_payload' })
    })
  })

  // ── Phase 3 reconcile：defaultModel 维护统一收敛（P1 无双重广播 + source 统一）──
  // 设计 provider-arch-hardening §3.3 D3 / §5 Phase 3：5 handler 的 config.defaults 广播
  // 收敛到 reconcileDefaultModelAfterProviderChange，消除分散编排的遗漏根因。
  describe('Phase 3 reconcile：defaultModel 维护统一收敛（P1 无双重广播）', () => {
    it('setProvider 有 newDefault → 广播恰好 1 次，有 newDefault 时 ?? 短路不调 getDefaultModel', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        setProvider: vi.fn().mockReturnValue({ newDefault: { provider: 'p1', modelId: 'm1' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'p1', name: 'x' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
      // 有 newDefault 时 ?? 短路，不读盘 getDefaultModel（避免二次写回）
      expect(ctx.configService.getDefaultModel).not.toHaveBeenCalled()
    })

    it('setProvider 无 newDefault + getDefaultModel 有值 → 兜底广播 1 次', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        setProvider: vi.fn().mockReturnValue({}),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'p1', modelId: 'm1' }),
      })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'p1', name: 'x' }), WS)
      expect(ctx.configService.getDefaultModel).toHaveBeenCalledOnce()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('setProvider 无 newDefault + getDefaultModel 无值 → 不广播', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        setProvider: vi.fn().mockReturnValue({}),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'p1', name: 'x' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('deleteProvider 有 newDefault → 广播 1 次', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        deleteProvider: vi.fn().mockResolvedValue({ removed: true, newDefault: { provider: 'p2', modelId: 'm2' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.deleteProvider', { providerId: 'p1' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('deleteProvider 无 newDefault + getDefaultModel 无值 → 不广播', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        deleteProvider: vi.fn().mockResolvedValue({ removed: true }),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })
      await handler.handleSettingsMessage(msg_m2('config.deleteProvider', { providerId: 'p1' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('toggleProviderEnabled 有 newDefault → 广播 1 次', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        toggleProviderEnabled: vi.fn().mockReturnValue({ newDefault: { provider: 'p1', modelId: 'm1' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.toggleProviderEnabled', { providerId: 'p1', enabled: true }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('toggleProviderEnabled 无 newDefault + getDefaultModel 兜底 → 广播 1 次', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        toggleProviderEnabled: vi.fn().mockReturnValue({}),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'p2', modelId: 'm2' }),
      })
      await handler.handleSettingsMessage(msg_m2('config.toggleProviderEnabled', { providerId: 'p1', enabled: false }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('removeProviderByKind 有 newDefault → 广播 1 次', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        removeProviderByKind: vi.fn().mockResolvedValue({ removed: true, newDefault: { provider: 'p2', modelId: 'm2' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.removeProviderByKind', { providerId: 'p1', kind: 'custom' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('removeProviderByKind 无 newDefault + getDefaultModel 无值 → 不广播', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        removeProviderByKind: vi.fn().mockResolvedValue({ removed: true }),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })
      await handler.handleSettingsMessage(msg_m2('config.removeProviderByKind', { providerId: 'p1', kind: 'custom' }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('applyImportProviders 成功 → 不传 newDefault，getDefaultModel 兜底广播 1 次', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        applyImportProviders: vi.fn().mockResolvedValue({ result: { imported: ['p1'] } }),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'p1', modelId: 'm1' }),
      })
      await handler.handleSettingsMessage(msg_m2('config.applyImportProviders', { importId: 'imp1', selectedIds: ['p1'] }), WS)
      expect(ctx.configService.getDefaultModel).toHaveBeenCalledOnce()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('applyImportProviders 成功 + getDefaultModel 无值 → 不广播', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        applyImportProviders: vi.fn().mockResolvedValue({ result: {} }),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })
      await handler.handleSettingsMessage(msg_m2('config.applyImportProviders', { importId: 'imp1', selectedIds: ['p1'] }), WS)
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('applyImportProviders 失败（error）→ 不广播 provider 列表也不 reconcile', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        applyImportProviders: vi.fn().mockResolvedValue({ error: { code: 'PREVIEW_EXPIRED', message: 'expired' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.applyImportProviders', { importId: 'imp1', selectedIds: ['p1'] }), WS)
      expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
    })

    it('广播内容：source 用合法枚举（setProvider → provider-updated），defaultModel 复合串 provider/modelId', async () => {
      const { broadcasts, handler } = makeHandler_m2({
        setProvider: vi.fn().mockReturnValue({ newDefault: { provider: 'anthropic', modelId: 'claude-opus' } }),
      })
      await handler.handleSettingsMessage(msg_m2('config.setProvider', { providerId: 'anthropic', name: 'x' }), WS)
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d?.payload).toMatchObject({ defaultModel: 'anthropic/claude-opus', source: 'provider-updated' })
    })
  })

  // ── Phase 3 P4：applyImportProviders 后 defaultModel 写盘 ──
  // reconcile 兜底分支调 getDefaultModel，后者 wasFixed:true 时写回 settings.json。
  // 用真实 pi-provider-store.getDefaultModel（tmpdir 隔离）验证端到端写盘。
  describe('Phase 3 P4：applyImportProviders 后 defaultModel 写盘（reconcile 兜底 + getDefaultModel wasFixed）', () => {
    let p4TmpDir: string
    beforeEach(async () => {
      p4TmpDir = await mkdtempP_m2(join(tmpdir(), 'p4-reconcile-'))
      mkdirSync(join(p4TmpDir, 'agent'), { recursive: true })
      setSettingsPath(join(p4TmpDir, 'agent', 'settings.json'))
      setModelsPath(join(p4TmpDir, 'agent', 'models.json'))
      refreshModels()
    })
    afterEach(async () => {
      await rmP_m2(p4TmpDir, { recursive: true, force: true })
    })

    it('applyImportProviders 成功 → reconcile 调 getDefaultModel → wasFixed 写回 settings.json.defaultProvider', async () => {
      // 场景：models.json 有 provider，settings.json 无 defaultProvider
      // → findValidDefaultModel 走 pickFirstModelProvider fallback，wasFixed:true
      // → getDefaultModel 写回 settings.json（设 defaultProvider/defaultModel）
      writeModels({
        providers: {
          'p1': { apiKey: 'sk-x', enabled: true, models: [{ id: 'm1', name: 'M1' }] },
        },
      })
      refreshModels()

      // getDefaultModel 走真实 pi-provider-store.getDefaultModel（tmpdir 隔离）
      const { broadcasts, handler } = makeHandler_m2({
        applyImportProviders: vi.fn().mockResolvedValue({ result: { imported: ['p1'] } }),
        getDefaultModel: vi.fn(() => piProviderGetDefaultModel()),
      })
      await handler.handleSettingsMessage(
        msg_m2('config.applyImportProviders', { importId: 'imp1', selectedIds: ['p1'] }),
        WS,
      )

      // P4 核心：settings.json.defaultProvider 被写入（getDefaultModel wasFixed 写回生效）
      const settings = readSettings()
      expect(settings.defaultProvider).toBe('p1')
      expect(settings.defaultModel).toBe('m1')
      // 且 reconcile 广播了 config.defaults（收尾后统一入口）
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })
  })

  // ── scoped model（design §4.1 A5/A7/A9）：config.setScopedModels 路由 ──
  // 校验（非法整单拒绝）→ 去重保序写入 → defaultModel 同步 scoped[0] → 广播 + reply。
  describe('A5: config.setScopedModels 默认模型联动（scoped[0] 写 default）', () => {
    it('A5 setScopedModels 后 defaultModel 同步写为 scoped[0] + 广播 config.defaults (source=default-set)', async () => {
      const { ctx, replies, broadcasts, handler } = makeHandler_m2({
        // R3-2：default 同步前置校验 scoped[0] 的 provider 可用（存在且 enabled）
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: true }]),
        modifyScopedModels: vi.fn(async () => ['p/m1', 'p/m2']),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/m1', 'p/m2'] }), WS)

      // 列表非空且 scoped[0] ≠ 当前 default → 写 default 为 scoped[0]
      expect(ctx.configService.setDefaultModel).toHaveBeenCalledWith('p', 'm1')
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d?.payload).toMatchObject({ defaultModel: 'p/m1', source: 'default-set' })
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['p/m1', 'p/m2'] } })
    })

    it('scoped[0] 已是当前 default 时不重写 setDefaultModel（config.defaults 幂等广播仍触发）', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: true }]),
        modifyScopedModels: vi.fn(async () => ['p/m1']),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'p', modelId: 'm1' }),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/m1'] }), WS)

      expect(ctx.configService.setDefaultModel).not.toHaveBeenCalled()
      // 已是 default → defaultSynced=true，广播幂等值（与旧行为一致）
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(1)
    })

    it('S7 空列表 → default 不变（不调 setDefaultModel、不广播 config.defaults），reply scopedModels:[]，broadcastProviderList 仍触发', async () => {
      // 设计 §4.1 S7：清空白名单不动默认模型。实现依据 handler 的 `if (result.length > 0)` 检查
      //（settings-message-handler.ts）——空列表两段（写 default / 广播 defaults）都跳过，
      // provider 列表广播仍触发（前端需刷新 scopedModels 视图）。
      const { ctx, replies, broadcasts, handler } = makeHandler_m2({
        modifyScopedModels: vi.fn(async () => []),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: [] }), WS)

      // ① 不调 setDefaultModel（连带 getDefaultModel 也不读——检查短路）
      expect(ctx.configService.setDefaultModel).not.toHaveBeenCalled()
      expect(ctx.configService.getDefaultModel).not.toHaveBeenCalled()
      // ② 不广播 config.defaults
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      // ③ reply 含写入结果 scopedModels: []
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: [] } })
      // ④ broadcastProviderList 仍触发
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
    })

    it('R3-1 setDefaultModel 抛错 → warn 降级不阻断主语义：reply 仍返回新 scopedModels，broadcastProviderList 仍触发', async () => {
      // 三方撕裂修复：providers.json 已写入（modifyScopedModels 成功）但 setDefaultModel
      // 抛错时，广播与 reply 必须继续（scoped 写入是主语义，default 同步是附带操作）。
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { ctx, replies, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: true }]),
        modifyScopedModels: vi.fn(async () => ['p/m1', 'p/m2']),
        getDefaultModel: vi.fn().mockReturnValue(null),
        setDefaultModel: vi.fn(() => { throw new Error('settings.json 写入失败') }),
      })

      const handled = await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/m1', 'p/m2'] }), WS)

      expect(handled).toBe(true)
      // reply 仍返回写入结果（renderer 不回滚 UI）
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['p/m1', 'p/m2'] } })
      // provider 列表广播仍触发（model.list 白名单刷新依赖它）
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
      // 降级可定位：warn 带 scoped[0] 与「已写入」上下文；default 未同步成功 → 不广播假默认
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('p/m1'), expect.anything())
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      warnSpy.mockRestore()
    })

    it('R3-2 scoped[0] 属 disabled provider → 跳过 default 同步（不调 setDefaultModel/getDefaultModel，不广播假默认），reply/广播不受影响', async () => {
      // 用户把已 toggle OFF 的 provider 模型置首：无条件同步会被 findValidDefaultModel
      // 随后冲掉（静默破坏「第一位即默认」），前置校验后跳过同步、保留现有 default。
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { ctx, replies, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: false }]),
        modifyScopedModels: vi.fn(async () => ['p/m1', 'p/m2']),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'other', modelId: 'keep' }),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/m1', 'p/m2'] }), WS)

      // 不调 setDefaultModel（provider 检查失败短路，连 getDefaultModel 也不读）
      expect(ctx.configService.setDefaultModel).not.toHaveBeenCalled()
      expect(ctx.configService.getDefaultModel).not.toHaveBeenCalled()
      // 不广播 config.defaults（现有 default 保留，不广播未落盘的 scoped[0]）
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      // scoped 主语义不受影响：广播 + reply 正常
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['p/m1', 'p/m2'] } })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('p/m1'))
      warnSpy.mockRestore()
    })

    it('R3-3 scoped[0] 为停用路由 → 路由级判定跳过 default 同步（聚合条目无 enabled 字段，provider 级拦不住）', async () => {
      // 停用路由只被滤出聚合条目的 models 列表，条目本身恒无 enabled 字段——provider 级
      // 检查对聚合引用恒通过。路由级判定（routeId 在 routes 域存在且 enabled，判定维度
      // 对齐读取侧 findValidDefaultModel 聚合分支）是唯一写侧防线：否则写成 default 会被
      // getDefaultModel 聚合分支判不可用并 auto-fix 改写（静默破坏「第一位即默认」）。
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { ctx, replies, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'aggregation' }]),
        modifyScopedModels: vi.fn(async () => ['aggregation/gamma', 'p/m1']),
        readAggregationRoutes: vi.fn().mockReturnValue({
          routes: [
            { id: 'alpha', enabled: true },
            { id: 'gamma', enabled: false },
          ],
          scopedModels: [],
        }),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'other', modelId: 'keep' }),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['aggregation/gamma', 'p/m1'] }), WS)

      expect(ctx.configService.setDefaultModel).not.toHaveBeenCalled()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      // scoped 主语义不受影响：广播 + reply 正常
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['aggregation/gamma', 'p/m1'] } })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('aggregation/gamma'))
      warnSpy.mockRestore()
    })

    it('R3-4 scoped[0] 为悬空路由（routes 域无该 id）→ 路由级判定跳过 default 同步', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { ctx, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'aggregation' }]),
        modifyScopedModels: vi.fn(async () => ['aggregation/ghost-route', 'p/m1']),
        readAggregationRoutes: vi.fn().mockReturnValue({
          routes: [{ id: 'alpha', enabled: true }],
          scopedModels: [],
        }),
        getDefaultModel: vi.fn().mockReturnValue({ provider: 'other', modelId: 'keep' }),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['aggregation/ghost-route', 'p/m1'] }), WS)

      expect(ctx.configService.setDefaultModel).not.toHaveBeenCalled()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('aggregation/ghost-route'))
      warnSpy.mockRestore()
    })

    it('R3-5 scoped[0] 为启用的路由引用 → default 同步写聚合保留 id（provider 级 + 路由级双过）', async () => {
      const { ctx, broadcasts, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'aggregation' }]),
        modifyScopedModels: vi.fn(async () => ['aggregation/alpha', 'p/m1']),
        readAggregationRoutes: vi.fn().mockReturnValue({
          routes: [{ id: 'alpha', enabled: true }],
          scopedModels: [],
        }),
        getDefaultModel: vi.fn().mockReturnValue(null),
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['aggregation/alpha', 'p/m1'] }), WS)

      // 聚合引用拆解：provider 段 = 聚合保留 id、modelId 段 = routeId（读取侧聚合分支
      // 以 defaultModel = routeId 判定可用性，写入形态必须同维）
      expect(ctx.configService.setDefaultModel).toHaveBeenCalledWith('aggregation', 'alpha')
      const d = broadcasts.find(b => b.type === 'config.defaults')
      expect(d?.payload).toMatchObject({ defaultModel: 'aggregation/alpha', source: 'default-set' })
    })
  })

  describe('A7: setScopedModels 广播后模型列表只含 scoped 且有序', () => {
    it('A7 setScopedModels 触发 broadcastProviderList + reply 按写入序；随后 model.list reply aggregateModels 结果', async () => {
      // aggregateModels 的 scoped 过滤/排序在 model-service.test.ts（A1/A3）覆盖，
      // 此处验证 handler 链路：setScopedModels 后广播 provider 列表（含 scopedModels），
      // model.list 的 reply 透传 aggregateModels（scoped 过滤后）结果。
      const aggregate = vi.fn().mockReturnValue([{ id: 'C' }, { id: 'A' }])
      const { ctx, replies, handler } = makeHandler_m2({
        // R3-2：provider 可用性校验需要列表含 provider 'p'（enabled），否则 default 同步被跳过
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: true }]),
        modifyScopedModels: vi.fn(async () => ['p/C', 'p/A']),
        aggregate,
      })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/C', 'p/A'] }), WS)
      expect(ctx.broadcastProviderList).toHaveBeenCalledOnce()
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['p/C', 'p/A'] } })

      await handler.handleSettingsMessage(msg_m2('model.list', {}), WS)
      expect(aggregate).toHaveBeenCalledOnce()
      expect(replies[1]).toMatchObject({ type: 'model.list', payload: { models: [{ id: 'C' }, { id: 'A' }] } })
    })
  })

  describe('A9: config.setScopedModels 格式校验与去重', () => {
    it('A9 非法条目（无斜杠）→ sendError invalid_scoped_models，整单拒绝（不写入不广播不 reply）', async () => {
      const modifyScopedModels = vi.fn(async (fn: (c: string[]) => string[]) => fn([]))
      const { ctx, replies, broadcasts, sendErrorCalls, handler } = makeHandler_m2({ modifyScopedModels })

      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['p/m1', 'gpt-4'] }), WS)

      expect(sendErrorCalls[0]).toMatchObject({ code: 'invalid_scoped_models' })
      expect(modifyScopedModels).not.toHaveBeenCalled()
      expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
      expect(broadcasts.filter(b => b.type === 'config.defaults')).toHaveLength(0)
      expect(replies).toHaveLength(0)
    })

    it('A9 空 provider 前缀（/gpt-4）同样整单拒绝', async () => {
      const { sendErrorCalls, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: ['/gpt-4'] }), WS)
      expect(sendErrorCalls[0]).toMatchObject({ code: 'invalid_scoped_models' })
    })

    it('A9 models 非数组 / 元素非字符串 → sendError invalid_payload', async () => {
      const { sendErrorCalls, handler } = makeHandler_m2_d1()
      await handler.handleSettingsMessage(msg_m2('config.setScopedModels', { models: 'not-array' }), WS)
      expect(sendErrorCalls[0]).toMatchObject({ code: 'invalid_payload' })
    })

    it('A9 合法条目去重保序写入（写入函数整单替换为去重序，reply 同步返回）', async () => {
      // handler 传 () => deduped：忽略 current（整单替换），写入值为去重保序结果
      const written: string[][] = []
      const modifyScopedModels = vi.fn(async (fn: (c: string[]) => string[]) => {
        const out = fn(['old/x'])
        written.push(out)
        return out
      })
      const { replies, handler } = makeHandler_m2({
        listProviders: vi.fn().mockReturnValue([{ id: 'p', enabled: true }]),
        modifyScopedModels,
      })

      await handler.handleSettingsMessage(
        msg_m2('config.setScopedModels', { models: ['p/m1', 'p/m2', 'p/m1', 'p/m3', 'p/m2'] }),
        WS,
      )

      expect(written[0]).toEqual(['p/m1', 'p/m2', 'p/m3'])
      expect(replies[0]).toMatchObject({ type: 'config.scopedModels', payload: { scopedModels: ['p/m1', 'p/m2', 'p/m3'] } })
    })
  })
})
})
})
