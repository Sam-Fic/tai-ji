/** @real-impl src/infra/model-connection-tester.ts, src/interfaces.ts, src/services/config-service.ts, src/services/mcp-servers-service.ts, src/transport/settings-message-handler.ts */
/**
 * transport 合并目标 part 4（gated / real 分片；源：test/domains-bundle.test.ts
 * settings-systemprompt-bundle 节：SettingsMessageHandler system-prompt routes、
 * ConfigService system-prompt）。
 *
 * 机械落盘产物（P5 落盘 bucket B59 part 4）；源文件保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/transport/__tests__/）。
 * 保留各节最外层 describe 名（cw 验收标记 reporter 依赖），用例名与断言语义逐字保持。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelConnectionTester } from '../../infra/model-connection-tester.js';
import type { IConfigService, IModelService, ISessionService } from '../../interfaces.js';
import { ConfigService } from '../../services/config-service.js';
import { McpServersService } from '../../services/mcp-servers-service.js';
import type { ClientMessage, ServerMessage } from '@taiji/shared';
import { SettingsMessageHandler, type SettingsHandlerContext } from '../settings-message-handler.js';

// ======================================================================
// ← test/settings-message-handler-system-prompt.test.ts（顶层 helper）
// ======================================================================

interface SystemPromptConfig {  // oe-exempt:20261027:test:
  version: number
  replace: { enabled: boolean; prompt: string }
  append: { enabled: boolean; prompt: string }
}


const DEFAULT_CONFIG: SystemPromptConfig = {
  version: 1,
  replace: { enabled: false, prompt: '' },
  append: { enabled: false, prompt: '' },
}


function makeHandler_m3() {
  const broadcasts: ServerMessage[] = []
  const replies: { id: string | undefined; type: string; payload: unknown }[] = []
  const sendErrorCalls: { code: string; message: string; id?: string }[] = []

  const configService = {
    listProviders: vi.fn().mockReturnValue([]),
    setProvider: vi.fn().mockReturnValue({}),
    deleteProvider: vi.fn().mockResolvedValue({ removed: false }),
    setDefaultModel: vi.fn(),
    getProvider: vi.fn().mockReturnValue(undefined),
    updateToolPermissions: vi.fn(),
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
    getSystemPromptConfig: vi.fn().mockReturnValue({ config: DEFAULT_CONFIG, corrupted: false }),
    setSystemPromptConfig: vi.fn().mockReturnValue({ ok: true }),
  }

  const modelService: IModelService = {
    aggregateModels: vi.fn().mockReturnValue([]),
    aggregateModelsWithScoped: vi.fn().mockReturnValue([]),
    switchModel: vi.fn().mockResolvedValue('provider/model'),
    setThinkingLevel: vi.fn().mockResolvedValue('high'),
    discoverModelsFromApi: vi.fn().mockResolvedValue([]),
    attachSupportedLevels: vi.fn((providers) => providers),
    reconcileModelCapabilities: vi.fn().mockResolvedValue([]),
    setCapabilityDriftSink: vi.fn(),
  }

  const ctx = {
    send: vi.fn(),
    // payload 用 unknown（非Record<string, unknown>）：reply<T> 泛型让 payload 收窄为
    // ServerMessageMap[T] union，组 A 把无 index signature 的 SkillCacheInvalidatedPayload 加进 union 后，
    // 该 union 不再可赋值给Record<string, unknown>（tsc 报 index signature 缺失）。unknown 类型安全
    // （不假装知道 payload 形状），replies.push 不受影响（数组元素类型含 unknown）。
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      sendErrorCalls.push({ code, message, id })
    }),
    configService: configService as unknown as IConfigService,
    sessionService: {} as unknown as ISessionService,
    modelService,
    authService: { login: vi.fn(), cancel: vi.fn(), hasOAuth: vi.fn(), getCredential: vi.fn(), saveCredential: vi.fn(), logout: vi.fn() },
    // D3 链 2（M2fg 恒注入形态）：ctx resolver 构造必需，本文件用例不涉凭据——miss 替身
    providerCredentialResolver: {
      hasProviderCredential: vi.fn().mockReturnValue(false),
      listCredentialBackedProviderIds: vi.fn().mockReturnValue(new Set<string>()),
      resolveProviderCredential: vi.fn().mockResolvedValue(undefined),
      resolveProviderApiKeyRaw: async () => undefined,
      resolveProviderBaseUrl: vi.fn().mockReturnValue(undefined),
    },
    skillRegistry: { getGlobalSkills: () => [], getProjectSkills: vi.fn().mockResolvedValue([]) } as unknown as SettingsHandlerContext['skillRegistry'],
    // D-21 端口化：ctx connectionTester 构造必需（本文件直接传 ctx 无 cast，缺字段 tsc 红）
    connectionTester: new ModelConnectionTester(),
    // pi-mcp-management：ctx mcpServersService 构造必需（本文件用例不涉 mcp 域——miss 替身，
    // fake port 不触碰文件系统，形态同上方 providerCredentialResolver 替身先例）
    mcpServersService: new McpServersService({
      list: () => ({ servers: [], corruption: null, agentDir: '/miss/agent' }),
      add: () => ({ ok: false, error: 'miss stub' }),
      update: () => ({ ok: false, error: 'miss stub' }),
      setEnabled: () => ({ ok: false, error: 'miss stub' }),
      remove: () => ({ ok: false, error: 'miss stub' }),
      test: () => ({ testId: 'miss-stub' }),
      testCancel: () => false,
    }),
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
  }

  const handler = new SettingsMessageHandler(ctx)
  return { handler, ctx, configService, replies, broadcasts, sendErrorCalls }
}


function msg_m3(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS_m3 = {} as never

// ======================================================================
// ← test/system-prompt-config.test.ts（顶层 helper）
// ======================================================================

/** 契约常量：replace.prompt 最大长度。 */
const SYSTEM_PROMPT_MAX_LENGTH = 16000


/** 将实现的契约类型（本地定义，避免引用尚不存在的 shared 导出导致编译失败）。 */
interface SystemPromptConfig_m2 {  // oe-exempt:20261027:test:
  version: number
  replace: { enabled: boolean; prompt: string }
  append: { enabled: boolean; prompt: string }
  capability?: { enabled: boolean }
}


const DEFAULT_SYSTEM_PROMPT_CONFIG: SystemPromptConfig_m2 = {
  version: 1,
  replace: { enabled: false, prompt: '' },
  append: { enabled: false, prompt: '' },
  capability: { enabled: true },
}


/** 只暴露 getConfigDir 的最小假 configStore。 */
function makeFakeConfigStore(configDir: string) {
  return {
    getConfigDir: () => configDir,
  }
}


/** 把 ConfigService 强转成「将拥有 system-prompt 方法」的形状，让调用在运行时自然失败。 */
type SystemPromptSvc = {
  getSystemPromptConfig(): { config: SystemPromptConfig_m2; corrupted: boolean }
  setSystemPromptConfig(config: SystemPromptConfig_m2): { ok: boolean; error?: string }
  getReplaceSystemPrompt(): string | undefined
}




let configDir: string


let rawService: ConfigService


let service: SystemPromptSvc


function systemPromptPath(): string {
  return join(configDir, 'system-prompt.json')
}


let tmpDir_m2_m2_d1: string

// ======================================================================
// ← test/domains-bundle.test.ts（三节）
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('settings-systemprompt-bundle', () => {
describe('settings-message-handler-system-prompt', () => {
describe('SettingsMessageHandler system-prompt routes', () => {
  it('config.getSystemPrompt → reply config.systemPrompt { config, corrupted }', async () => {
    const { handler, ctx, configService, replies } = makeHandler_m3()
    configService.getSystemPromptConfig.mockReturnValue({ config: DEFAULT_CONFIG, corrupted: false })

    const handled = await handler.handleSettingsMessage(msg_m3('config.getSystemPrompt', {}), WS_m3)

    expect(handled).toBe(true)
    expect(configService.getSystemPromptConfig).toHaveBeenCalledTimes(1)
    expect(replies[0]).toMatchObject({
      type: 'config.systemPrompt',
      payload: { config: DEFAULT_CONFIG, corrupted: false },
    })
    // 失败路径不应触发 error envelope
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('config.getSystemPrompt 读取损坏时 corrupted=true 仍正常回复', async () => {
    const { handler, configService, replies } = makeHandler_m3()
    configService.getSystemPromptConfig.mockReturnValue({ config: DEFAULT_CONFIG, corrupted: true })

    await handler.handleSettingsMessage(msg_m3('config.getSystemPrompt', {}), WS_m3)

    expect(replies[0]).toMatchObject({
      type: 'config.systemPrompt',
      payload: { corrupted: true },
    })
  })

  it('config.setSystemPrompt 成功 → 写盘 + reply + broadcast config.systemPrompt', async () => {
    const { handler, configService, replies, broadcasts } = makeHandler_m3()
    const cfg: SystemPromptConfig = {
      version: 1,
      replace: { enabled: true, prompt: 'replace core' },
      append: { enabled: true, prompt: 'append extra' },
    }
    configService.setSystemPromptConfig.mockReturnValue({ ok: true })

    const handled = await handler.handleSettingsMessage(msg_m3('config.setSystemPrompt', { config: cfg }), WS_m3)

    expect(handled).toBe(true)
    expect(configService.setSystemPromptConfig).toHaveBeenCalledExactlyOnceWith(cfg)
    expect(replies[0]).toMatchObject({
      type: 'config.systemPrompt',
      payload: { config: cfg, corrupted: false },
    })
    expect(broadcasts[0]).toMatchObject({
      type: 'config.systemPrompt',
      payload: { config: cfg, corrupted: false },
    })
  })

  it('config.setSystemPrompt 失败 → 按 D10 错误信封回复，不广播', async () => {
    const { handler, configService, replies, broadcasts, sendErrorCalls } = makeHandler_m3()
    const cfg: SystemPromptConfig = {
      version: 1,
      replace: { enabled: true, prompt: 'x'.repeat(16001) },
      append: { enabled: false, prompt: '' },
    }
    configService.setSystemPromptConfig.mockReturnValue({ ok: false, error: 'replace prompt exceeds max length' })

    const handled = await handler.handleSettingsMessage(msg_m3('config.setSystemPrompt', { config: cfg }), WS_m3)

    expect(handled).toBe(true)
    expect(configService.setSystemPromptConfig).toHaveBeenCalledExactlyOnceWith(cfg)
    expect(sendErrorCalls[0]).toMatchObject({
      code: 'set_system_prompt_failed',
      message: 'replace prompt exceeds max length',
      id: 'm1',
    })
    expect(replies).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
  })
})
});

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('system-prompt-config', () => {
beforeEach(() => {
  tmpDir_m2_m2_d1 = mkdtempSync(join(tmpdir(), 'system-prompt-cfg-'))
  configDir = join(tmpDir_m2_m2_d1, 'config')
  mkdirSync(configDir, { recursive: true })

  const store = makeFakeConfigStore(configDir)
  rawService = new ConfigService(
    tmpDir_m2_m2_d1,
    store as unknown as ConstructorParameters<typeof ConfigService>[1],
  )
  service = rawService as unknown as SystemPromptSvc
})
afterEach(() => {
  rmSync(tmpDir_m2_m2_d1, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('ConfigService system-prompt', () => {
  it('set 后再 get 返回相同配置且 corrupted=false', () => {
    const cfg: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: 'replace-me' },
      append: { enabled: true, prompt: 'append-me' },
      capability: { enabled: false },
    }

    const setResult = service.setSystemPromptConfig(cfg)
    expect(setResult.ok).toBe(true)

    const got = service.getSystemPromptConfig()
    expect(got.corrupted).toBe(false)
    expect(got.config).toEqual(cfg)
  })

  it('配置文件缺失时返回默认配置且 corrupted=false', () => {
    expect(existsSync(systemPromptPath())).toBe(false)

    const got = service.getSystemPromptConfig()
    expect(got.corrupted).toBe(false)
    expect(got.config).toEqual(DEFAULT_SYSTEM_PROMPT_CONFIG)
  })

  it('配置文件 JSON 损坏时返回默认配置且 corrupted=true', () => {
    writeFileSync(systemPromptPath(), '{ not valid json', 'utf-8')

    const got = service.getSystemPromptConfig()
    expect(got.corrupted).toBe(true)
    expect(got.config).toEqual(DEFAULT_SYSTEM_PROMPT_CONFIG)
  })

  it('replace.prompt 超长时返回 ok:false 且不写盘', () => {
    const cfg: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: 'x'.repeat(SYSTEM_PROMPT_MAX_LENGTH + 1) },
      append: { enabled: false, prompt: '' },
    }

    const setResult = service.setSystemPromptConfig(cfg)
    expect(setResult.ok).toBe(false)
    expect(setResult.error).toBeTruthy()
    expect(existsSync(systemPromptPath())).toBe(false)
  })

  it('getReplaceSystemPrompt：enabled + 非空时返回原文', () => {
    const cfg: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: 'custom core prompt' },
      append: { enabled: false, prompt: '' },
    }
    service.setSystemPromptConfig(cfg)

    expect(service.getReplaceSystemPrompt()).toBe('custom core prompt')
  })

  it('getReplaceSystemPrompt：enabled + 纯空白时视为未启用返回 undefined', () => {
    const cfg: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: '   \t\n  ' },
      append: { enabled: false, prompt: '' },
    }
    service.setSystemPromptConfig(cfg)

    expect(service.getReplaceSystemPrompt()).toBeUndefined()
  })

  it('getReplaceSystemPrompt：disabled 时返回 undefined', () => {
    const cfg: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: false, prompt: 'ignored' },
      append: { enabled: false, prompt: '' },
    }
    service.setSystemPromptConfig(cfg)

    expect(service.getReplaceSystemPrompt()).toBeUndefined()
  })

  it('setSystemPromptConfig 超长拒绝时不会覆盖已有的合法配置', () => {
    const valid: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: 'valid' },
      append: { enabled: false, prompt: '' },
    }
    service.setSystemPromptConfig(valid)
    const before = readFileSync(systemPromptPath(), 'utf-8')

    const invalid: SystemPromptConfig_m2 = {
      version: 1,
      replace: { enabled: true, prompt: 'x'.repeat(SYSTEM_PROMPT_MAX_LENGTH + 1) },
      append: { enabled: false, prompt: '' },
    }
    service.setSystemPromptConfig(invalid)

    const after = readFileSync(systemPromptPath(), 'utf-8')
    expect(after).toBe(before)
  })

  it('capability 透传：磁盘 v2 json 的 enabled 布尔原样读回（merge 不剥字段）', () => {
    writeFileSync(
      systemPromptPath(),
      JSON.stringify({
        version: 2,
        replace: { enabled: false, prompt: '' },
        append: { enabled: false, prompt: '' },
        capability: { enabled: false },
      }),
      'utf-8',
    )
    // 关闭态回读不丢失：若 merge 层剥字段，UI 重开设置页会误显「开」并误开写回
    expect(service.getSystemPromptConfig().config.capability).toEqual({ enabled: false })
  })

  it('capability 非布尔 / 缺字段 / 非对象 → 回退 enabled true（默认开，D6 解析方向）', () => {
    const bads: unknown[] = [
      // v1 存量 json：无 capability 字段
      { version: 1, replace: { enabled: false, prompt: '' }, append: { enabled: false, prompt: '' } },
      // 损坏形态：enabled 为字符串 "false"（非布尔）
      { capability: { enabled: 'false' } },
      // 损坏形态：capability 字段非对象
      { capability: 'off' },
    ]
    for (const bad of bads) {
      writeFileSync(systemPromptPath(), JSON.stringify(bad), 'utf-8')
      expect(service.getSystemPromptConfig().config.capability).toEqual({ enabled: true })
    }
  })
})
});
})
