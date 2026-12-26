/** @real-impl src/infra/pi/pi-config-store.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/services/auth/auth-storage.ts, src/services/migration/legacy-provider-migration.ts, src/services/migration/parsers/__tests__/fixtures/claude-settings.json, src/services/migration/parsers/__tests__/fixtures/pi-auth.json, src/services/migration/parsers/__tests__/fixtures/pi-models-gemini-only.json, src/services/migration/parsers/__tests__/fixtures/pi-models.json, src/services/migration/parsers/__tests__/fixtures/zcode-config.json, src/services/migration/parsers/claude-parser.ts, src/services/migration/parsers/codex-parser.ts, src/services/migration/parsers/pi-parser.ts, src/services/migration/parsers/zcode-parser.ts, src/services/migration/provider-extras-migration.ts, src/services/migration/provider-parser.ts, src/services/provider-catalog.ts, src/services/provider-extras-store.ts */
/**
 * migration 合并测试文件（机械合并产物，B44）。
 *
 * 成员节（外层 describe 名保留）：
 * - migration-bundle.test.ts 整文件（legacy-provider-migration-step1 / legacy-provider-migration-step2 /
 *   provider-extras-migration / provider-parser-dispatcher）
 * - parsers-bundle.test.ts 整文件（claude-parser / codex-parser / pi-parser / zcode-parser）
 *
 * 跨节 mock 说明：provider-parser-dispatcher 节用 vi.mock 拦截四个解析器模块（文件级 hoist），
 * 同文件 parsers 各节需要真实解析行为 → mock 默认实现委托真实模块，dispatcher 节自身
 * beforeEach 覆盖为返回 null、afterEach 恢复委托。
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 TAIJI_SKIP_REAL_PI=1 npx vitest run src/services/migration/__tests__/migration.real.test.ts
 */
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js';
import { findValidDefaultModel, readSettings, setDefaultModel, setModelsPath } from '../../../infra/pi/pi-provider-store.js';
import { invalidateSettingsCache, setSettingsPath } from '../../../infra/pi/pi-settings-store.js';
import { AuthStorage, type CredentialWriter } from '../../auth/auth-storage.js';
import { deriveEnabled } from '../../provider-catalog.js';
import { TaijiProviderStore } from '../../provider-extras-store.js';
import { migrateLegacyProviderConfig, migrateProviderConfig, migrateProviderEnabledToWhitelist } from '../legacy-provider-migration.js';
import { parseClaudeProviders } from '../parsers/claude-parser.js';
import { parseCodexProviders } from '../parsers/codex-parser.js';
import { parsePiProviders } from '../parsers/pi-parser.js';
import { parseZcodeProviders } from '../parsers/zcode-parser.js';
import { migrateProviderExtras, readExtrasWithFallback } from '../provider-extras-migration.js';
import { parseProviders, type ParseResult } from '../provider-parser.js';
import type { ProviderId } from '@taiji/shared';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import claudeSettingsFixture from '../parsers/__tests__/fixtures/claude-settings.json';
import piAuthFixture from '../parsers/__tests__/fixtures/pi-auth.json';
import piModelsGeminiOnlyFixture from '../parsers/__tests__/fixtures/pi-models-gemini-only.json';
import piModelsFixture from '../parsers/__tests__/fixtures/pi-models.json';
import zcodeConfigFixture from '../parsers/__tests__/fixtures/zcode-config.json';


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/migration/__tests__/legacy-provider-migration-step1.test.ts
// ======================================================================

/**
 * 轻量 credentialWriter adapter：与生产等价（AuthService.saveCredential 内部就是
 * authStorage.set，A1-4 收敛只收调用点不改锁语义）。测试文件内直调 authStorage.set
 * 不违反收敛 grep（验收排除测试文件）。
 */
function makeCredentialWriter(authStorage: AuthStorage): CredentialWriter {
  return { saveCredential: (id, cred) => authStorage.set(id, cred) }
}


let dir: string

let agentDir: string


function writeModels(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
}


function readModelsRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf-8'))
}


function readAuthRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf-8'))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('legacy-provider-migration-step1', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'legacy-migration-step1-'))
  agentDir = join(dir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({}, null, 2))
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('M5-04: step1 hasOverride 判定含 models/quota（catalog 条目保留仅删 apiKey）', () => {
  it('catalog 条目含 models 无 baseUrl → 保留条目，仅删 apiKey，model 级 enabled 保留', async () => {
    writeModels({
      openai: { apiKey: 'sk-test', models: [{ id: 'gpt-4', enabled: false }] },
    })
    const authStorage = new AuthStorage(join(agentDir, 'auth.json'))

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter(authStorage))

    expect(report.migrated).toContain('openai')
    // models.json：条目保留（hasOverride——models 属用户配置，删除即丢 model 级 enabled），
    // apiKey 删除，models 原样（model.enabled=false 保留，与 step2「model 级 enabled 保留」承诺一致）
    const openai = (readModelsRaw().providers as Record<string, Record<string, unknown>>).openai
    expect(openai).toBeDefined()
    expect(openai.apiKey).toBeUndefined()
    const models = openai.models as Array<Record<string, unknown>>
    expect(models[0].enabled).toBe(false)
    // auth.json：apiKey 已迁入
    expect(readAuthRaw().openai).toEqual({ type: 'api_key', key: 'sk-test' })
  })

  it('catalog 条目含 quota 无 baseUrl → 保留条目，仅删 apiKey，quota 保留', async () => {
    writeModels({
      anthropic: { apiKey: 'sk-test', quota: { fetcher: 'custom', enabled: true } },
    })
    const authStorage = new AuthStorage(join(agentDir, 'auth.json'))

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter(authStorage))

    expect(report.migrated).toContain('anthropic')
    const anthropic = (readModelsRaw().providers as Record<string, Record<string, unknown>>).anthropic
    expect(anthropic).toBeDefined()
    expect(anthropic.apiKey).toBeUndefined()
    expect(anthropic.quota).toEqual({ fetcher: 'custom', enabled: true })
  })

  it('回归：无 override（仅 apiKey）→ 整条删除（catalog 回退 builtin template）', async () => {
    writeModels({ openai: { apiKey: 'sk-test' } })
    const authStorage = new AuthStorage(join(agentDir, 'auth.json'))

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter(authStorage))

    expect(report.migrated).toContain('openai')
    // A7：removeProvider 删整个条目，catalog provider 回退 builtin template
    expect((readModelsRaw().providers as Record<string, unknown>).openai).toBeUndefined()
    // auth.json：apiKey 已迁入（迁移不因删条目而丢失凭据）
    expect(readAuthRaw().openai).toEqual({ type: 'api_key', key: 'sk-test' })
  })
})
describe('step1 分支覆盖补充：OAuth 冲突 / auth 读失败 / 写失败', () => {
  it('OAuth 冲突：auth.json 已有 oauth 凭据 → skipped，models.json 条目不动，auth.json 不被覆盖', async () => {
    writeModels({ openai: { apiKey: 'sk-test' } })
    const authPath = join(agentDir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({ openai: { type: 'oauth', access: 'at', refresh: 'rt', expires: 123 } }))
    const authStorage = new AuthStorage(authPath)

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter(authStorage))

    expect(report.skipped).toContain('openai')
    expect(report.migrated).not.toContain('openai')
    // models.json 条目原样（apiKey 保留，等用户处理 OAuth 冲突）
    expect((readModelsRaw().providers as Record<string, unknown>).openai).toEqual({ apiKey: 'sk-test' })
    // auth.json 的 oauth 凭据未被 api_key 覆盖
    expect(readAuthRaw().openai).toMatchObject({ type: 'oauth' })
  })

  it('auth.json 读失败不阻断：get 抛错时继续迁移（warn + migrated）', async () => {
    writeModels({ openai: { apiKey: 'sk-test' } })
    const authStorage = new AuthStorage(join(agentDir, 'auth.json'))
    const failingAuthStorage = {
      get: async () => {
        throw new Error('disk error')
      },
    } as unknown as AuthStorage

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), failingAuthStorage, makeCredentialWriter(authStorage))

    // OAuth 冲突检查跳过（warn），迁移照常执行
    expect(report.skipped).toEqual([])
    expect(report.migrated).toContain('openai')
    expect(readAuthRaw().openai).toEqual({ type: 'api_key', key: 'sk-test' })
  })

  it('凭据写入失败 → failed + errors（reason 透传错误消息），models.json 条目不动', async () => {
    writeModels({ openai: { apiKey: 'sk-test' } })
    const authStorage = new AuthStorage(join(agentDir, 'auth.json'))
    const throwingWriter: CredentialWriter = {
      saveCredential: async () => {
        throw new Error('boom')
      },
    }

    const report = await migrateLegacyProviderConfig(new PiConfigStore(), authStorage, throwingWriter)

    expect(report.failed).toContain('openai')
    expect(report.errors).toContain('openai: boom')
    expect(report.migrated).not.toContain('openai')
    // models.json 条目保留（apiKey 未迁出，原样）
    expect((readModelsRaw().providers as Record<string, unknown>).openai).toEqual({ apiKey: 'sk-test' })
  })
})
});

// ======================================================================
// ← src/services/migration/__tests__/legacy-provider-migration-step2.test.ts
// ======================================================================

/** 轻量 credentialWriter adapter（与生产等价：AuthService.saveCredential 内部即 authStorage.set）。 */
function makeCredentialWriter_m2(authStorage: AuthStorage): CredentialWriter {
  return { saveCredential: (id, cred) => authStorage.set(id, cred) }
}


let dir_m2_m2_z2: string

let agentDir_m2_m2_z2: string


/** 真实结构：<dataDir>/agent/（getPiAgentDir = getConfigDir()/agent） */
function realAgentDir(): string {
  return join(dir_m2_m2_z2, 'agent')
}


/** 写 models.json。providers 形如 { openai: { enabled: true, ... } }。 */
function writeModels_m2(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir_m2_m2_z2, 'models.json'), JSON.stringify({ providers }, null, 2))
}


/** 读 models.json 原文（断言物理状态）。 */
function readModelsRaw_m2_m2_z2(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(agentDir_m2_m2_z2, 'models.json'), 'utf-8'))
}


/** 读 settings.json 原文（断言物理状态）。文件不存在返回 null。 */
function readSettingsRaw(): Record<string, unknown> | null {
  const p = join(agentDir_m2_m2_z2, 'settings.json')
  if (!existsSync(p)) return null
  return JSON.parse(readFileSync(p, 'utf-8'))
}


/** 写 settings.json（可选 defaultProvider/defaultModel/enabledModels）。 */
function writeSettings(opts: { defaultProvider?: string; defaultModel?: string; enabledModels?: string[] } = {}): void {
  const s: Record<string, unknown> = {}
  if (opts.defaultProvider) s.defaultProvider = opts.defaultProvider
  if (opts.defaultModel) s.defaultModel = opts.defaultModel
  if (opts.enabledModels) s.enabledModels = opts.enabledModels
  writeFileSync(join(agentDir_m2_m2_z2, 'settings.json'), JSON.stringify(s, null, 2))
}


function writeAuth(credentials: Record<string, unknown>): void {
  writeFileSync(join(agentDir_m2_m2_z2, 'auth.json'), JSON.stringify(credentials, null, 2))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('legacy-provider-migration-step2', () => {
beforeEach(() => {
  dir_m2_m2_z2 = mkdtempSync(join(tmpdir(), 'legacy-migration-step2-'))
  agentDir_m2_m2_z2 = realAgentDir()
  mkdirSync(agentDir_m2_m2_z2, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir_m2_m2_z2
  setModelsPath(join(agentDir_m2_m2_z2, 'models.json'))
  setSettingsPath(join(agentDir_m2_m2_z2, 'settings.json'))
  invalidateSettingsCache()
  writeAuth({})
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir_m2_m2_z2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('TC1: step2 部分禁用 → enabledModels = enabled providers 的 <id>/*', () => {
  it('迁移：enabledModels=[openai/*, custom-x/*]；anthropic 不含；deriveEnabled 反映启用状态', async () => {
    writeModels_m2({
      openai: { enabled: true, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: false, models: [{ id: 'claude-3' }] },
      'custom-x': { enabled: true, models: [{ id: 'cx-1' }] },
    })

    const report = await migrateProviderEnabledToWhitelist(new PiConfigStore())

    expect(report.migratedEnabled).toBe(true)
    expect(report.fullDisabledWarn).toBeUndefined()

    // settings.json 物理状态：enabledModels 含 openai/custom-x，不含 anthropic
    const settings = readSettingsRaw()
    expect(settings?.enabledModels).toEqual(['openai/*', 'custom-x/*'])

    // deriveEnabled 反映启用状态（listProviders 的 provider 启用判定同源）
    const whitelist = settings!.enabledModels as string[]
    expect(deriveEnabled('openai', whitelist)).toBe(true)
    expect(deriveEnabled('custom-x', whitelist)).toBe(true)
    expect(deriveEnabled('anthropic', whitelist)).toBe(false)
  })
})
describe('TC2: step2 全 enabled（无禁用）→ no-op（不设白名单，保持全可用）', () => {
  it('迁移：enabledModels 不设（无此字段）；删 provider 级 enabled 字段；全可用', async () => {
    writeModels_m2({
      openai: { enabled: true, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: true, models: [{ id: 'claude-3' }] },
    })

    const report = await migrateProviderEnabledToWhitelist(new PiConfigStore())

    expect(report.migratedEnabled).toBe(true)
    expect(report.fullDisabledWarn).toBeUndefined()

    // settings.json：enabledModels 字段未设（保持「无白名单=全可用」语义，CL1）
    const settings = readSettingsRaw()
    expect(settings?.enabledModels).toBeUndefined()

    // models.json：provider 级 enabled 字段已删
    const models = readModelsRaw_m2_m2_z2()
    const providers = models.providers as Record<string, Record<string, unknown>>
    expect('enabled' in providers.openai).toBe(false)
    expect('enabled' in providers.anthropic).toBe(false)

    // 全可用：白名单未设 → deriveEnabled 全 true
    const whitelist = settings?.enabledModels as string[] | undefined
    expect(deriveEnabled('openai', whitelist)).toBe(true)
    expect(deriveEnabled('anthropic', whitelist)).toBe(true)
  })
})
describe('TC3: step2 全 disabled → 删字段 + warn（ES4 空数组检查）', () => {
  it('迁移：clearEnabledModels（非空数组）+ fullDisabledWarn；迁移后全可用', async () => {
    writeModels_m2({
      openai: { enabled: false, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: false, models: [{ id: 'claude-3' }] },
    })

    const report = await migrateProviderEnabledToWhitelist(new PiConfigStore())

    expect(report.migratedEnabled).toBe(true)
    expect(report.fullDisabledWarn).toBe(true)

    // settings.json：enabledModels 字段删除（非空数组），pi 白名单语义空=全可用
    const settings = readSettingsRaw()
    expect(settings?.enabledModels).toBeUndefined()

    // 迁移后全可用（pi 契约硬限制：不支持全禁用）
    const whitelist = settings?.enabledModels as string[] | undefined
    expect(deriveEnabled('openai', whitelist)).toBe(true)
    expect(deriveEnabled('anthropic', whitelist)).toBe(true)
  })
})
describe('TC4: step2 删 provider 级 enabled 字段（model.enabled 保留）', () => {
  it('迁移：openai 无 enabled 字段；models[0].enabled=false 保留', async () => {
    writeModels_m2({
      openai: {
        enabled: true,
        models: [{ id: 'gpt-4', enabled: false }, { id: 'gpt-3.5' }],
      },
      anthropic: { enabled: false, models: [{ id: 'claude-3' }] },
    })

    await migrateProviderEnabledToWhitelist(new PiConfigStore())

    const models = readModelsRaw_m2_m2_z2()
    const openai = (models.providers as Record<string, Record<string, unknown>>).openai as Record<string, unknown>
    // provider 级 enabled 已删
    expect('enabled' in openai).toBe(false)
    // model 级 enabled 保留不动（pi 原生消费）
    const modelList = openai.models as Array<Record<string, unknown>>
    expect(modelList[0].enabled).toBe(false)
    expect('enabled' in modelList[1]).toBe(false)
  })
})
describe('TC5: step2 defaultModel 重选（迁移后 default 落白名单外 → 运行时兜底）', () => {
  it('default=openai/gpt-4，迁移后 openai 被禁用 → findValidDefaultModel 重选为启用的 provider', async () => {
    writeModels_m2({
      openai: { enabled: false, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: true, models: [{ id: 'claude-3' }] },
    })
    // 迁移前 default 落在被禁用的 openai
    writeSettings({ defaultProvider: 'openai', defaultModel: 'gpt-4' })

    await migrateProviderEnabledToWhitelist(new PiConfigStore())

    // settings.json：enabledModels = ['anthropic/*']（openai 被禁用）
    const settings = readSettingsRaw()
    expect(settings?.enabledModels).toEqual(['anthropic/*'])

    // CL2：step2 不主动重选 default，依赖运行时 findValidDefaultModel 兜底。
    // 迁移后 openai 落白名单外——findValidDefaultModel 不会选 openai（被 enabledModels 过滤）。
    // 此处验证 default 字段未被 step2 改写（CL2 决策），仍为迁移前值。
    expect(settings?.defaultProvider).toBe('openai')
    expect(settings?.defaultModel).toBe('gpt-4')

    // A8：findValidDefaultModel 主路径 + fallback（pickFirstModelProvider）均过滤 enabledModels——
    // openai 被禁用，主路径检查跳过，fallback 选启用的 anthropic/claude-3，wasFixed=true（重选写回）。
    const r = findValidDefaultModel()
    expect(r.result).not.toBeNull()
    expect(r.result!.provider).toBe('anthropic')
    expect(r.result!.modelId).toBe('claude-3')
    expect(r.wasFixed).toBe(true)
  })

  it('default 落在已删除 provider（迁移前 models.json 无该 provider）→ findValidDefaultModel 重选', async () => {
    writeModels_m2({
      openai: { enabled: false, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: true, models: [{ id: 'claude-3' }] },
    })
    // default 指向不存在的 provider（已删/已迁移）
    writeSettings({ defaultProvider: 'deleted-provider', defaultModel: 'old-model' })

    await migrateProviderEnabledToWhitelist(new PiConfigStore())

    // settings.json：enabledModels = ['anthropic/*']
    expect(readSettingsRaw()?.enabledModels).toEqual(['anthropic/*'])

    // findValidDefaultModel 兜底重选（pickFirstModelProvider 不感知 enabledModels，
    // 选 models.json 第一个有 model 的 provider；此处验证兜底机制存在，不要求过滤）
    const r = findValidDefaultModel()
    expect(r.result).not.toBeNull()
    expect(r.wasFixed).toBe(true)
  })
})
describe('TC6: step2 幂等（无 provider 级 enabled 字段时 no-op）', () => {
  it('已迁移过（无 enabled 字段）→ 完全 no-op，不读不写 settings.json', async () => {
    // models.json 无 provider 级 enabled 字段
    writeModels_m2({
      openai: { models: [{ id: 'gpt-4' }] },
      anthropic: { models: [{ id: 'claude-3' }] },
    })
    // 不写 settings.json（文件不存在）

    const report = await migrateProviderEnabledToWhitelist(new PiConfigStore())

    expect(report.migratedEnabled).toBe(false)
    expect(report.fullDisabledWarn).toBeUndefined()

    // settings.json 仍不存在（未触发任何写）
    expect(existsSync(join(agentDir_m2_m2_z2, 'settings.json'))).toBe(false)
  })

  it('已迁移过 + settings.json 已有 enabledModels → 不改写 enabledModels', async () => {
    writeModels_m2({
      openai: { models: [{ id: 'gpt-4' }] },
    })
    // settings.json 已有用户后来配置的白名单（不是迁移产生的）
    writeSettings({ enabledModels: ['openai/*'] })

    const report = await migrateProviderEnabledToWhitelist(new PiConfigStore())

    expect(report.migratedEnabled).toBe(false)
    // settings.json enabledModels 不变（未被 step2 改写）
    expect(readSettingsRaw()?.enabledModels).toEqual(['openai/*'])
  })
})
describe('TC7: 编排 migrateProviderConfig（调 step1 + step2）', () => {
  it('models.json 有 catalog 错位 apiKey + provider 级 enabled → 两步都迁', async () => {
    // openai 是 catalog provider（isCatalogProvider 查 builtin-providers.json），有 apiKey + baseUrl + enabled。
    // baseUrl 触发 step1 hasOverride 分支（保留 rest 含 enabled/models，只删 apiKey）。
    // anthropic 是 catalog provider，enabled:false（部分禁用场景）。
    writeModels_m2({
      openai: { apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', enabled: true, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: false, models: [{ id: 'claude-3' }] },
    })
    const authStorage = new AuthStorage(join(agentDir_m2_m2_z2, 'auth.json'))

    const report = await migrateProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter_m2(authStorage))

    // step1：openai apiKey 迁 auth.json（hasOverride 分支保留其余字段）
    expect(report.catalog.migrated).toContain('openai')
    // step2：有 disabled（anthropic）→ enabledModels = ['openai/*']
    expect(report.enabled.migratedEnabled).toBe(true)
    expect(report.enabled.fullDisabledWarn).toBeUndefined()

    // settings.json：enabledModels = ['openai/*']
    expect(readSettingsRaw()?.enabledModels).toEqual(['openai/*'])

    // models.json：openai 的 apiKey 已删（step1），enabled 已删（step2），baseUrl/models 保留
    const models = readModelsRaw_m2_m2_z2()
    const openai = (models.providers as Record<string, Record<string, unknown>>).openai as Record<string, unknown>
    expect(openai.apiKey).toBeUndefined()
    expect('enabled' in openai).toBe(false)
    expect(openai.baseUrl).toBe('https://api.openai.com/v1')
    expect((openai.models as unknown[]).length).toBe(1)

    // auth.json：openai apiKey 已迁入
    const auth = JSON.parse(readFileSync(join(agentDir_m2_m2_z2, 'auth.json'), 'utf-8'))
    expect(auth.openai).toEqual({ type: 'api_key', key: 'sk-test' })
  })

  it('迁移失败不阻断启动：step1 内部错误时 step2 仍执行', async () => {
    writeModels_m2({
      openai: { enabled: false, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: true, models: [{ id: 'claude-3' }] },
    })
    // 故意用不存在的 auth.json 路径构造 AuthStorage（get 抛错被 step1 try/catch，
    // 但不影响 step2 执行）
    const authStorage = new AuthStorage(join(agentDir_m2_m2_z2, 'nonexistent', 'auth.json'))

    const report = await migrateProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter_m2(authStorage))

    // step2 仍执行：全 disabled 检测？不是——有一个 enabled (anthropic)
    // → enabledModels = ['anthropic/*']
    expect(report.enabled.migratedEnabled).toBe(true)
    expect(readSettingsRaw()?.enabledModels).toEqual(['anthropic/*'])
  })

  it('无 catalog apiKey + 无 provider enabled → 两步全 no-op', async () => {
    writeModels_m2({
      'custom-only': { baseUrl: 'https://x', models: [{ id: 'm1' }] },
    })
    const authStorage = new AuthStorage(join(agentDir_m2_m2_z2, 'auth.json'))

    const report = await migrateProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter_m2(authStorage))

    // step1：custom-only 非 catalog → kept，不迁
    expect(report.catalog.migrated).toEqual([])
    expect(report.catalog.kept).toContain('custom-only')
    // step2：无 provider enabled 字段 → no-op
    expect(report.enabled.migratedEnabled).toBe(false)
    // settings.json 未写（两步全 no-op）
    expect(existsSync(join(agentDir_m2_m2_z2, 'settings.json'))).toBe(false)
  })

  it('MF1（exec-review must-fix）：catalog+apiKey+enabled+无override → step2 先确保 enabled 不丢', async () => {
    // G5 核心场景：catalog provider openai 有错位 apiKey + enabled:false + 无 override（用户填 key + 禁用 + 没改 baseUrl）。
    // 旧编排（step1 先）：step1「写最小条目」丢 enabled → step2 读不到 → openai 启停丢失（变全可用）。
    // MF1 修复（step2 先）：step2 先读 enabled 迁 enabledModels → step1 后处理 apiKey（不影响 settings.json）。
    writeModels_m2({
      openai: { apiKey: 'sk-test', enabled: false, models: [{ id: 'gpt-4' }] },
      anthropic: { enabled: true, models: [{ id: 'claude-3' }] },
    })
    const authStorage = new AuthStorage(join(agentDir_m2_m2_z2, 'auth.json'))

    const report = await migrateProviderConfig(new PiConfigStore(), authStorage, makeCredentialWriter_m2(authStorage))

    // step2 先迁：有 disabled（openai）→ enabledModels = ['anthropic/*']
    expect(report.enabled.migratedEnabled).toBe(true)
    expect(readSettingsRaw()?.enabledModels).toEqual(['anthropic/*'])
    // step1 后迁：openai apiKey 迁 auth.json
    expect(report.catalog.migrated).toContain('openai')
    // M5-04：openai 条目含 models（model 级配置）→ hasOverride=true，保留条目仅删 apiKey
    //（旧 A7 语义只认 baseUrl/compat/headers，含 models 条目整条删除会丢 model 级配置）。
    const openaiCfg = (readModelsRaw_m2_m2_z2().providers as Record<string, Record<string, unknown>>).openai
    expect(openaiCfg).toBeDefined()
    expect(openaiCfg.apiKey).toBeUndefined()
    expect((openaiCfg.models as unknown[]).length).toBe(1)
    // G5 达成：openai 被正确禁用（enabledModels 不含 openai/*），deriveEnabled(openai)=false
    const whitelist = readSettingsRaw()?.enabledModels as string[]
    expect(deriveEnabled('openai', whitelist)).toBe(false)
    expect(deriveEnabled('anthropic', whitelist)).toBe(true)
  })
})
});

// ======================================================================
// ← src/services/migration/__tests__/provider-extras-migration.test.ts
// ======================================================================

let dir_m2_m2_z3: string

let agentDir_m2_m2_z3: string

let extrasStore: TaijiProviderStore

let configStore: PiConfigStore

let extrasPath: string


function writeModelsJson(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir_m2_m2_z3, 'models.json'), JSON.stringify({ providers }, null, 2))
}


function readModelsRaw_m2_m2_z3(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(agentDir_m2_m2_z3, 'models.json'), 'utf-8')).providers
}


function readExtrasRaw(): Record<string, unknown> {
  // 文件不存在 = 空扩展数据（TaijiProviderStore 读路径不落盘文件）
  if (!existsSync(extrasPath)) return {}
  return JSON.parse(readFileSync(extrasPath, 'utf-8')).providers
}


function listBackupFiles(): string[] {
  if (!existsSync(agentDir_m2_m2_z3)) return []
  return readdirSync(agentDir_m2_m2_z3).filter(f => f.startsWith('models.json.bak-migrate-'))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-extras-migration', () => {
beforeEach(() => {
  dir_m2_m2_z3 = mkdtempSync(join(tmpdir(), 'provider-extras-migration-'))
  agentDir_m2_m2_z3 = join(dir_m2_m2_z3, 'agent')
  mkdirSync(join(agentDir_m2_m2_z3, 'config'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir_m2_m2_z3
  setModelsPath(join(agentDir_m2_m2_z3, 'models.json'))
  setSettingsPath(join(agentDir_m2_m2_z3, 'settings.json'))
  invalidateSettingsCache()
  extrasPath = join(agentDir_m2_m2_z3, 'config', 'providers.json')
  extrasStore = new TaijiProviderStore(extrasPath)
  configStore = new PiConfigStore()
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir_m2_m2_z3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('A1-2 迁移主场景（验收 1）', () => {
  beforeEach(() => {
    writeModelsJson({
      // 完整寄生形态：provider 级 quota + authMethod + enabled + models[].enabled + 合法定义字段
      'zai-coding-cn': {
        name: 'Z.AI Coding CN',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        apiKey: 'sk-keep-me',
        authMethod: 'api_key',
        enabled: false,
        quota: { fetcher: 'zhipu', enabled: true, cookieSet: true, apiKeySet: true },
        models: [
          { id: 'glm-5.3', name: 'GLM 5.3' },
          { id: 'glm-5.2', name: 'GLM 5.2', enabled: false },
        ],
      },
      // 无寄生字段的条目：完全不动
      'clean-provider': {
        baseUrl: 'https://api.example.com',
        models: [{ id: 'm1' }],
      },
      // name-only + quota 空壳条目（setProvider 仅传 quota/name 的历史真实形态）
      'ghost-shell': {
        name: 'Ghost Shell',
        quota: { fetcher: 'kimi', enabled: true, cookieSet: false },
      },
    })
  })

  it('models.json 剥离干净：quota/authMethod/enabled 字段消失、models[].enabled 消失、空壳条目消失', async () => {
    const report = await migrateProviderExtras(configStore, extrasStore)

    const providers = readModelsRaw_m2_m2_z3()
    // 空壳条目整条删除（pi 八字段全缺，剥离后 pi applyModelsJson 会 throw 的形态）
    expect(providers['ghost-shell']).toBeUndefined()
    expect(report.removedShells).toEqual(['ghost-shell'])

    const zai = providers['zai-coding-cn'] as Record<string, unknown>
    expect(zai.quota).toBeUndefined()
    expect(zai.authMethod).toBeUndefined()
    expect(zai.enabled).toBeUndefined()
    // pi schema 内字段保留不动
    expect(zai.name).toBe('Z.AI Coding CN')
    expect(zai.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
    expect(zai.apiKey).toBe('sk-keep-me')
    // models[].enabled 剥离（其余 model 字段保留）
    expect(zai.models).toEqual([
      { id: 'glm-5.3', name: 'GLM 5.3' },
      { id: 'glm-5.2', name: 'GLM 5.2' },
    ])

    // 无寄生字段的条目不进迁移列表
    expect(report.migrated).toContain('zai-coding-cn')
    expect(report.migrated).toContain('ghost-shell')
    expect(report.migrated).not.toContain('clean-provider')
    expect(providers['clean-provider']).toEqual({ baseUrl: 'https://api.example.com', models: [{ id: 'm1' }] })
  })

  it('providers.json 值完整：quota 含 cookieSet/apiKeySet 保真 + authMethod + modelStates', async () => {
    await migrateProviderExtras(configStore, extrasStore)

    const extras = readExtrasRaw()
    expect(extras['zai-coding-cn']).toEqual({
      authMethod: 'api_key',
      quota: { fetcher: 'zhipu', enabled: true, cookieSet: true, apiKeySet: true },
      modelStates: { 'glm-5.2': { enabled: false } },
    })
    // 空壳条目的 quota 同样保入 providers.json（条目删除前先保数据）
    expect(extras['ghost-shell']).toEqual({
      quota: { fetcher: 'kimi', enabled: true, cookieSet: false },
    })
    // 文件结构含 version
    const file = JSON.parse(readFileSync(extrasPath, 'utf-8'))
    expect(file.version).toBe(1)
  })

  it('备份文件 models.json.bak-migrate-<ts> 存在且内容为迁移前原文，权限收紧 0600（RT-5#7）', async () => {
    const original = readFileSync(join(agentDir_m2_m2_z3, 'models.json'), 'utf-8')
    await migrateProviderExtras(configStore, extrasStore)

    const backups = listBackupFiles()
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(agentDir_m2_m2_z3, backups[0]), 'utf-8')).toBe(original)
    // 源文件可含明文 apiKey——副本权限不得比源文件宽松（RT-5#7 chmod 0600）
    expect(statSync(join(agentDir_m2_m2_z3, backups[0])).mode & 0o777).toBe(0o600)
  })
})
describe('A1-2 幂等（验收 1 后半）', () => {
  it('二次迁移 no-op：报告 noOp=true，models.json 与 providers.json 的 mtime 不变，无新备份', async () => {
    writeModelsJson({
      'zai-coding-cn': {
        baseUrl: 'https://x.example.com',
        authMethod: 'api_key',
        quota: { fetcher: 'zhipu', enabled: true },
        models: [{ id: 'glm-5.3', enabled: false }],
      },
    })

    const first = await migrateProviderExtras(configStore, extrasStore)
    expect(first.noOp).toBe(false)

    const modelsPath = join(agentDir_m2_m2_z3, 'models.json')
    // 把两份文件的 mtime 显式回拨到可分辨的过去时刻（替代等待文件系统时间戳精度）：
    // 二次迁移若发生任何写盘，mtime 必与回拨值不同
    const past = new Date(Date.now() - 60_000)
    utimesSync(modelsPath, past, past)
    utimesSync(extrasPath, past, past)
    const mTimeModels = statSync(modelsPath).mtimeMs
    const mTimeExtras = statSync(extrasPath).mtimeMs
    expect(listBackupFiles()).toHaveLength(1)

    const second = await migrateProviderExtras(configStore, extrasStore)
    expect(second.noOp).toBe(true)
    expect(second.migrated).toEqual([])
    expect(statSync(modelsPath).mtimeMs).toBe(mTimeModels)
    expect(statSync(extrasPath).mtimeMs).toBe(mTimeExtras)
    expect(listBackupFiles()).toHaveLength(1)

    // 三次同样 no-op（持续幂等）
    const third = await migrateProviderExtras(configStore, extrasStore)
    expect(third.noOp).toBe(true)
  })
})
describe('A1-2 合并策略（验收 2）', () => {
  it('providers.json 已有条目 → 字段级合并：已有字段域保留新值，缺失字段域自 legacy 补入，models.json 仍剥离', async () => {
    // 模拟迁移失败窗口后用户重新配置：providers.json 已有部分字段条目（仅 quota 新值）
    await extrasStore.modify('zai-coding-cn', () => ({
      quota: { fetcher: 'user-new-choice', enabled: false },
    }))
    writeModelsJson({
      'zai-coding-cn': {
        baseUrl: 'https://x.example.com',
        authMethod: 'oauth',
        quota: { fetcher: 'zhipu', enabled: true, cookieSet: true }, // stale 旧值
      },
    })

    const report = await migrateProviderExtras(configStore, extrasStore)

    // 字段级合并（round 1 review DG#2）：quota 已存在 → 保留新值（stale 不覆盖）；
    // authMethod 条目内缺失 → 自 legacy 补入（否则部分字段条目会让其余字段域永久丢失）
    expect(readExtrasRaw()['zai-coding-cn']).toEqual({
      authMethod: 'oauth',
      quota: { fetcher: 'user-new-choice', enabled: false },
    })
    expect(report.skippedExisting).toEqual(['zai-coding-cn'])
    // models.json 仍完成剥离（双源收敛：本次成功迁移即消除双源）
    const zai = readModelsRaw_m2_m2_z3()['zai-coding-cn'] as Record<string, unknown>
    expect(zai.authMethod).toBeUndefined()
    expect(zai.quota).toBeUndefined()
  })

  it('只有 provider 级 enabled 死字段的条目：models.json 剥离但 providers.json 不落空条目', async () => {
    writeModelsJson({
      'enabled-only': { enabled: false, baseUrl: 'https://x.example.com' },
    })
    const report = await migrateProviderExtras(configStore, extrasStore)

    expect(report.migrated).toEqual([]) // 无实质数据搬运
    expect(report.noOp).toBe(false)     // 但发生了 models.json 剥离
    expect((readModelsRaw_m2_m2_z3()['enabled-only'] as Record<string, unknown>).enabled).toBeUndefined()
    expect(readExtrasRaw()['enabled-only']).toBeUndefined()
  })
})
describe('迁移级 defaultModel 保全（round 2 review SUGGESTION，R1 must-fix #2 遗留）', () => {
  it('catalog + builtin 默认模型 + override 条目共存：pass-3 重写 dirty 条目不重置 defaultModel', async () => {
    // 迁移入口级检查 migrateProviderExtras → PiConfigStore.upsertProvider →
    // pi-provider-store.upsertProvider 全链路（union 语义此前只在 pi-provider-store
    // 单测层覆盖——若未来迁移改走不触发 default 校验/无 union 的独立写路径，本用例红）。
    // anthropic 是 catalog provider（builtin-providers.json 含 claude-sonnet-4-6）。
    writeModelsJson({
      anthropic: {
        apiKey: 'sk-test',
        quota: { fetcher: 'kimi', enabled: true, cookieSet: true },
        models: [{ id: 'my-override-model', enabled: false }],
      },
    })
    // 默认模型取 builtin id（不在 models.json 条目的 override 列表内）
    setDefaultModel('anthropic' as ProviderId, 'claude-sonnet-4-6')

    const report = await migrateProviderExtras(configStore, extrasStore)

    // anthropic 确实被 pass-3 重写（寄生字段剥离、override 保留），非 no-op
    expect(report.migrated).toContain('anthropic')
    const entry = readModelsRaw_m2_m2_z3()['anthropic'] as Record<string, unknown>
    expect(entry.quota).toBeUndefined()
    expect(entry.models).toEqual([{ id: 'my-override-model' }])
    // 寄生数据完整落入 providers.json
    expect(readExtrasRaw()['anthropic']).toEqual({
      quota: { fetcher: 'kimi', enabled: true, cookieSet: true },
      modelStates: { 'my-override-model': { enabled: false } },
    })

    // defaultModel 不被重置：upsertProvider 以「override ∪ builtin catalog」校验有效性，
    // builtin 默认模型仍有效（回归形态 = union 丢失 → defaultModel 被改写为 override 首项）
    const settings = readSettings()
    expect(settings.defaultProvider).toBe('anthropic')
    expect(settings.defaultModel).toBe('claude-sonnet-4-6')
  })
})
describe('readExtrasWithFallback（双读回退，A1-3 读侧切换）', () => {
  it('providers.json 有条目 → 优先返回', async () => {
    await extrasStore.modify('p1', () => ({ authMethod: 'api_key' }))
    writeModelsJson({ p1: { authMethod: 'oauth', baseUrl: 'https://x.example.com' } })
    const extras = readExtrasWithFallback(extrasStore, configStore, 'p1')
    expect(extras).toEqual({ authMethod: 'api_key' })
  })

  it('providers.json 无条目 + models.json 有旧寄生字段 → 回退读旧值（迁移失败窗口）', () => {
    writeModelsJson({
      p1: {
        baseUrl: 'https://x.example.com',
        authMethod: 'oauth',
        quota: { fetcher: 'kimi', enabled: true },
        models: [{ id: 'm1', enabled: false }],
      },
    })
    const extras = readExtrasWithFallback(extrasStore, configStore, 'p1')
    expect(extras).toEqual({
      authMethod: 'oauth',
      quota: { fetcher: 'kimi', enabled: true },
      modelStates: { m1: { enabled: false } },
    })
  })

  it('两处都无 → undefined', () => {
    writeModelsJson({ p1: { baseUrl: 'https://x.example.com' } })
    expect(readExtrasWithFallback(extrasStore, configStore, 'p1')).toBeUndefined()
    expect(readExtrasWithFallback(extrasStore, configStore, 'missing')).toBeUndefined()
  })
})
});

// ======================================================================
// ← src/services/migration/__tests__/provider-parser-dispatcher.test.ts
// ======================================================================

// ── vi.mock 各解析器模块（在 import 前，vitest hoist）──────────────
// 每个 mock 默认返回 null（源未安装），spy 形态便于断言被调用。
// 同文件 parsers 各节消费真实解析器：mock 默认实现委托真实模块，
// dispatcher 节在自身作用域内覆盖为 null 并在 afterEach 恢复委托。
vi.mock('../parsers/pi-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parsers/pi-parser.js')>()
  return { ...actual, parsePiProviders: vi.fn((...args: Parameters<typeof actual.parsePiProviders>) => actual.parsePiProviders(...args)) }
})

vi.mock('../parsers/zcode-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parsers/zcode-parser.js')>()
  return { ...actual, parseZcodeProviders: vi.fn((...args: Parameters<typeof actual.parseZcodeProviders>) => actual.parseZcodeProviders(...args)) }
})

vi.mock('../parsers/codex-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parsers/codex-parser.js')>()
  return { ...actual, parseCodexProviders: vi.fn((...args: Parameters<typeof actual.parseCodexProviders>) => actual.parseCodexProviders(...args)) }
})

vi.mock('../parsers/claude-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parsers/claude-parser.js')>()
  return { ...actual, parseClaudeProviders: vi.fn((...args: Parameters<typeof actual.parseClaudeProviders>) => actual.parseClaudeProviders(...args)) }
})
// ── fixture ──────────────────────────────────────────────────

/** 构造一个可识别的 ParseResult（用于验证返回值透传）。 */
function fakeResult(tag: string): ParseResult {
  return {
    providers: [
      {
        _sourceName: tag,
        _apiKeyExtracted: false,
        _credentialType: 'missing',
        _warnings: [],
        api: 'openai-completions',
        models: [{ id: 'm', name: 'm' }],
      },
    ],
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-parser-dispatcher', () => {
describe('parseProviders dispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 重置默认 mock 行为：返回 null（源未安装）
    vi.mocked(parsePiProviders).mockReturnValue(null)
    vi.mocked(parseZcodeProviders).mockReturnValue(null)
    vi.mocked(parseCodexProviders).mockReturnValue(null)
    vi.mocked(parseClaudeProviders).mockReturnValue(null)
  })

  afterEach(async () => {
    // 恢复 mock 委托真实实现（同文件 parsers 各节需要真实解析行为）
    const pi = await vi.importActual<typeof import('../parsers/pi-parser.js')>('../parsers/pi-parser.js')
    const zcode = await vi.importActual<typeof import('../parsers/zcode-parser.js')>('../parsers/zcode-parser.js')
    const codex = await vi.importActual<typeof import('../parsers/codex-parser.js')>('../parsers/codex-parser.js')
    const claude = await vi.importActual<typeof import('../parsers/claude-parser.js')>('../parsers/claude-parser.js')
    vi.mocked(parsePiProviders).mockImplementation(pi.parsePiProviders)
    vi.mocked(parseZcodeProviders).mockImplementation(zcode.parseZcodeProviders)
    vi.mocked(parseCodexProviders).mockImplementation(codex.parseCodexProviders)
    vi.mocked(parseClaudeProviders).mockImplementation(claude.parseClaudeProviders)
  })

  // ── T9：每个 source 路由到对应解析器（参数 + 返回值透传）──────────
  it('T9: source=pi → 调 parsePiProviders 并透传返回值', () => {
    vi.mocked(parsePiProviders).mockReturnValue(fakeResult('pi-result'))

    const out = parseProviders('pi', '/home/test')

    expect(parsePiProviders).toHaveBeenCalledWith('/home/test')
    expect(parseZcodeProviders).not.toHaveBeenCalled()
    expect(parseCodexProviders).not.toHaveBeenCalled()
    expect(parseClaudeProviders).not.toHaveBeenCalled()
    expect(out).not.toBeNull()
    expect(out!.providers[0]._sourceName).toBe('pi-result')
  })

  it('T9: source=zcode → 调 parseZcodeProviders 并透传返回值', () => {
    vi.mocked(parseZcodeProviders).mockReturnValue(fakeResult('zcode-result'))

    const out = parseProviders('zcode', '/home/test')

    expect(parseZcodeProviders).toHaveBeenCalledWith('/home/test')
    expect(parsePiProviders).not.toHaveBeenCalled()
    expect(out!.providers[0]._sourceName).toBe('zcode-result')
  })

  it('T9: source=codex → 调 parseCodexProviders 并透传返回值', () => {
    vi.mocked(parseCodexProviders).mockReturnValue(fakeResult('codex-result'))

    const out = parseProviders('codex', '/home/test')

    expect(parseCodexProviders).toHaveBeenCalledWith('/home/test')
    expect(parsePiProviders).not.toHaveBeenCalled()
    expect(out!.providers[0]._sourceName).toBe('codex-result')
  })

  it('T9: source=claude → 调 parseClaudeProviders 并透传返回值', () => {
    vi.mocked(parseClaudeProviders).mockReturnValue(fakeResult('claude-result'))

    const out = parseProviders('claude', '/home/test')

    expect(parseClaudeProviders).toHaveBeenCalledWith('/home/test')
    expect(parsePiProviders).not.toHaveBeenCalled()
    expect(out!.providers[0]._sourceName).toBe('claude-result')
  })

  // ── T9b：null 透传（源未安装）──────────────────────────────────
  it('T9b: 解析器返回 null → parseProviders 也返回 null', () => {
    vi.mocked(parseCodexProviders).mockReturnValue(null)

    const out = parseProviders('codex', '/home/test')

    expect(parseCodexProviders).toHaveBeenCalledWith('/home/test')
    expect(out).toBeNull()
  })

  // ── T8：解析器返回 null 即「源未安装」（dispatcher 不查 existsSync）──
  // 注：parseProviders 是薄转发层——源目录存在性由各解析器内部 existsSync 判定，
  // 返回 null 表示「源未安装」。这里验证 dispatcher 正确把 null 传出去（不抛错、不兜底）。
  it('T8: 各解析器（mock existsSync 让源目录返回 false）返回 null → dispatcher 返回 null', () => {
    // 这里直接用 mock 返回 null 模拟「源目录不存在」场景（真实解析器内部 existsSync 判定）。
    // 各解析器的 existsSync→null 行为已由各自单元测试覆盖（pi-parser T8 / codex-parser T8 等）。
    for (const source of ['pi', 'zcode', 'codex', 'claude'] as const) {
      const out = parseProviders(source, '/nonexistent/home')
      expect(out).toBeNull()
    }
  })

  // ── B1：parser 抛异常时 dispatcher 转为 { providers: [], parseError }，不中断调用方 ──
  it('B1: 解析器抛异常 → dispatcher 兜底返回 { providers: [], parseError }，不向上抛', () => {
    vi.mocked(parsePiProviders).mockImplementation(() => {
      throw new Error('unexpected parser crash')
    })

    const out = parseProviders('pi', '/home/test')

    expect(out).not.toBeNull()
    expect(out!.providers).toEqual([])
    expect(out!.parseError).toMatch(/failed to parse pi/)
    expect(out!.parseError).toContain('unexpected parser crash')
  })

  // ── B1b：未知 source → null（与「源未安装」同处理）────────────────
  it('B1b: 未知 source（编译期 union 之外）→ 返回 null', () => {
    // 用 as any 模拟运行时非法 source（WS 异常 payload 场景）
    const out = parseProviders('unknown' as never, '/home/test')
    expect(out).toBeNull()
  })
})
});


// ======================================================================
// ← src/services/migration/parsers/__tests__/parsers-bundle.test.ts
// ======================================================================

describe('claude-parser', () => {
describe('parseClaudeProviders', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'claude-parser-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 把 settings.json 写到 <home>/.claude/settings.json。 */
  function writeClaudeSettings(content: string): string {
    const claudeDir = join(home, '.claude')
    mkdirSync(claudeDir, { recursive: true })
    const dest = join(claudeDir, 'settings.json')
    writeFileSync(dest, content)
    return dest
  }

  // ── T6：正常解析（1 占位 provider）─────────────────────────────────
  it('T6: 解析 1 占位 provider，api=anthropic-messages，apiKeyExtracted 恒 false', () => {
    writeClaudeSettings(JSON.stringify(claudeSettingsFixture))

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.parseError).toBeUndefined()

    const provider = result!.providers[0]
    expect(provider.api).toBe('anthropic-messages')
    expect(provider.name).toBe('Claude Code (imported)')
    expect(provider._sourceName).toBe('claude-imported')
    // 安全红线：恒不提取 key
    expect(provider._apiKeyExtracted).toBe(false)
    expect(provider.apiKey).toBeUndefined()
    // baseUrl / model 从 settings.json 提取
    expect(provider.baseUrl).toBe('http://test.example.com')
    expect(provider.models).toHaveLength(1)
    expect(provider.models![0].id).toBe('claude-haiku')
    // warning 含 keychain 提示
    expect(provider._warnings.some((w) => w.toLowerCase().includes('keychain'))).toBe(true)
    expect(provider._warnings.some((w) => w.toLowerCase().includes('manually'))).toBe(true)
  })

  // ── T7：settings.json 损坏 → parseError ────────────────────────────
  it('T7: settings.json JSON 损坏 → parseError 含 cannot parse', () => {
    writeClaudeSettings('{ broken')

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toMatch(/cannot parse claude settings\.json/)
  })

  // ── T8：源目录不存在 → null ────────────────────────────────────────
  it('T8: ~/.claude/settings.json 不存在 → 返回 null', () => {
    expect(existsSync(join(home, '.claude'))).toBe(false)

    const result = parseClaudeProviders(home)

    expect(result).toBeNull()
  })

  // ── T9：安全红线——apiKeyHelper 绝不执行 ────────────────────────────
  it('T9: settings.json 含 apiKeyHelper，解析不执行它（apiKeyExtracted 恒 false，无 crash）', () => {
    // fixture 已含 apiKeyHelper 字段（指向 /Users/testuser/.claude/get-key.sh）
    writeClaudeSettings(JSON.stringify(claudeSettingsFixture))

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    // 即使有 apiKeyHelper，也不执行，apiKeyExtracted 恒 false
    expect(provider._apiKeyExtracted).toBe(false)
    expect(provider.apiKey).toBeUndefined()
    expect(result!.parseError).toBeUndefined() // 未尝试执行脚本所以无错
  })

  // ── T10：model 缺失 → 默认 claude-default ──────────────────────────
  it('T10: settings.json 无 model 字段 → 用默认 claude-default', () => {
    writeClaudeSettings(JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.x.com' } }))

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider.models![0].id).toBe('claude-default')
    expect(provider.baseUrl).toBe('https://api.x.com')
  })

  // ── T11：env 缺失 → baseUrl undefined，不 crash ────────────────────
  it('T11: settings.json 无 env 字段 → baseUrl undefined，不 crash', () => {
    writeClaudeSettings(JSON.stringify({ model: 'claude-sonnet-4-5' }))

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider.baseUrl).toBeUndefined()
    expect(provider.models![0].id).toBe('claude-sonnet-4-5')
  })

  // ── B1：settings.json 内容为 null（JSON.parse('null') 成功）→ 不 crash ──
  it('B1: settings.json 内容为 null → 不 crash，仍产出 1 个占位 provider（用默认 model）', () => {
    writeClaudeSettings('null')

    const result = parseClaudeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    const provider = result!.providers[0]
    expect(provider.models![0].id).toBe('claude-default')
    expect(provider.baseUrl).toBeUndefined()
  })
})
});

// ======================================================================
// ← src/services/migration/parsers/__tests__/codex-parser.test.ts
// ======================================================================

/**
 * codex-parser 测试（W3）。
 *
 * 测试策略：临时目录 + 真实 TOML fixture 写文件（避免 mock fs）。
 * 运行：cd packages/runtime && npx vitest run src/services/migration/parsers/__tests__/codex-parser.test.ts
 *
 * 注意：TOML fixture 内容见 ./fixtures/codex-config.toml 与 codex-config-chat.toml。
 * 因 vitest 原生只支持 JSON import（TOML 不支持），且 bundle 校验禁用 ESM 元信息 API，
 * 这里把 fixture TOML 内容内联为常量（与 fixtures/*.toml 保持一致），写入临时 .codex/config.toml。
 *
 * 覆盖：
 *   - T4：正常解析（wire_api=responses → openai-responses），env_key 从 process.env 提取，占位 model。
 *   - T5：env_key 未设环境变量 → apiKeyExtracted=false + warning 提示。
 *   - T6：wire_api=chat → openai-completions + deprecated warning。
 *   - T7：TOML 损坏 → parseError。
 *   - T8：源目录不存在 → null。
 *   - T9：auth.json 的 OPENAI_API_KEY 作为 id 含 'openai' 的 provider 的默认 key 回退。
 */


// ── fixture 内容（与 ./fixtures/*.toml 一致，假 key）──────────────
const CODEX_CONFIG_RESPONSES_TOML = `model = "gpt-5.5"
model_provider = "custom"

[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
env_key = "ROUTER_KEY"
wire_api = "responses"
`


const CODEX_CONFIG_CHAT_TOML = `model = "gpt-5.5"
model_provider = "custom"

[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
env_key = "ROUTER_KEY"
wire_api = "chat"
`

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('codex-parser', () => {
describe('parseCodexProviders', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'codex-parser-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    vi.unstubAllEnvs()
  })

  /** 把 content 写到 <home>/.codex/config.toml。 */
  function writeCodexConfig(content: string): string {
    const codexDir = join(home, '.codex')
    mkdirSync(codexDir, { recursive: true })
    const dest = join(codexDir, 'config.toml')
    writeFileSync(dest, content)
    return dest
  }

  // ── T4：正常解析（responses → openai-responses，env_key 提取，占位 model）──
  it('T4: wire_api=responses → openai-responses，env_key 提取到 key，占位 model', () => {
    writeCodexConfig(CODEX_CONFIG_RESPONSES_TOML)
    vi.stubEnv('ROUTER_KEY', 'sk-fake-test')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.parseError).toBeUndefined()

    const provider = result!.providers[0]
    expect(provider._sourceName).toBe('custom')
    expect(provider.name).toBe('Router')
    expect(provider.api).toBe('openai-responses')
    expect(provider.baseUrl).toBe('http://192.168.1.202:9981/v1')
    // env_key 从 process.env 提取到值
    expect(provider.apiKey).toBe('sk-fake-test')
    expect(provider._apiKeyExtracted).toBe(true)
    // 占位 model：顶层 model 字段
    expect(provider.models).toHaveLength(1)
    expect(provider.models![0].id).toBe('gpt-5.5')
    // warning 含 model list incomplete 提示
    expect(provider._warnings.some((w) => w.includes('model list incomplete'))).toBe(true)
  })

  // ── T5：env_key 未设环境变量 → apiKeyExtracted=false + warning ──────
  it('T5: env_key=NONEXISTENT 且 process.env 无此变量 → apiKeyExtracted=false + warning', () => {
    const toml = `model = "gpt-5.5"
[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
env_key = "NONEXISTENT_CODEX_KEY"
wire_api = "responses"
`
    writeCodexConfig(toml)
    // 不 stub NONEXISTENT_CODEX_KEY（确保 process.env 无此变量）
    expect(process.env.NONEXISTENT_CODEX_KEY).toBeUndefined()

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider.apiKey).toBeUndefined()
    expect(provider._apiKeyExtracted).toBe(false)
    // warning 含 env_key 提示
    expect(
      provider._warnings.some((w) => w.includes('env_key NONEXISTENT_CODEX_KEY not set in environment')),
    ).toBe(true)
  })

  // ── T6：wire_api=chat → openai-completions + deprecated warning ────
  it('T6: wire_api=chat → openai-completions + deprecated warning', () => {
    writeCodexConfig(CODEX_CONFIG_CHAT_TOML)
    vi.stubEnv('ROUTER_KEY', 'sk-fake-test')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider.api).toBe('openai-completions')
    expect(provider._warnings.some((w) => w.includes('wire_api=chat is deprecated'))).toBe(true)
  })

  // ── T7：TOML 损坏 → parseError ─────────────────────────────────────
  it('T7: config.toml TOML 损坏 → parseError 含 cannot parse', () => {
    writeCodexConfig('invalid toml {')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toMatch(/cannot parse config\.toml/)
  })

  // ── T8：源目录不存在 → null ────────────────────────────────────────
  it('T8: ~/.codex 不存在 → 返回 null', () => {
    expect(existsSync(join(home, '.codex'))).toBe(false)

    const result = parseCodexProviders(home)

    expect(result).toBeNull()
  })

  // ── T9：auth.json 的 OPENAI_API_KEY 作为 id 含 'openai' 的 provider 的回退 key ──
  it('T9: provider id 含 openai 且无 env_key → 用 auth.json 的 OPENAI_API_KEY 回退', () => {
    const toml = `model = "gpt-5.5"
[model_providers.openai-default]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
`
    const configPath = writeCodexConfig(toml)
    // 写 auth.json
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake-openai-from-auth' }))
    expect(existsSync(configPath)).toBe(true)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider._sourceName).toBe('openai-default')
    expect(provider.apiKey).toBe('sk-fake-openai-from-auth')
    expect(provider._apiKeyExtracted).toBe(true)
  })

  // ── T10：未知 wire_api → 默认 openai-completions + warning ──────────
  it('T10: wire_api=weird → openai-completions + unknown wire_api warning', () => {
    const toml = `model = "gpt-5.5"
[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
env_key = "ROUTER_KEY"
wire_api = "weird"
`
    writeCodexConfig(toml)
    vi.stubEnv('ROUTER_KEY', 'sk-fake-test')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider.api).toBe('openai-completions')
    expect(provider._warnings.some((w) => w.includes('unknown wire_api'))).toBe(true)
  })

  // ── B1：单个 model_providers entry 为非对象（toml 表值为非表）──
  //       无法在 TOML 表达「entry=null」（TOML 表的值只能是标量/表/数组），
  //       这里改测：TOML 损坏但能解析（如空表）—— 空表视为 mp={}，wire_api 缺失 → defaulted warning
  it('B1: model_providers.<id> 为空表（mp={}）→ 不 crash，defaulted to openai-completions', () => {
    const toml = `model = "gpt-5.5"
[model_providers.empty]
`
    writeCodexConfig(toml)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0].api).toBe('openai-completions')
    expect(result!.providers[0]._warnings.some((w) => w.includes('unknown wire_api'))).toBe(true)
  })

  // ── W3：auth.json 损坏 → 每个 provider 的 _warnings 含 auth 解析失败提示 ──
  it('W3: auth.json 损坏 → 每个 codex provider 的 _warnings 含 auth.json parse failed 提示', () => {
    const toml = `model = "gpt-5.5"
[model_providers.openai-default]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
[model_providers.custom]
name = "Router"
base_url = "http://x/v1"
env_key = "ROUTER_KEY"
wire_api = "responses"
`
    const configPath = writeCodexConfig(toml)
    writeFileSync(join(home, '.codex', 'auth.json'), '{ broken')
    vi.stubEnv('ROUTER_KEY', 'sk-fake-test')
    expect(existsSync(configPath)).toBe(true)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(2)
    // 每个 provider 的 _warnings 含 auth.json parse failed 提示
    for (const p of result!.providers) {
      expect(p._warnings.some((w) => w.includes('auth.json parse failed') && w.includes('OPENAI key fallback unavailable'))).toBe(true)
    }
  })

  // ── B1：auth.json 内容为 null（JSON.parse('null') 成功）→ 不 crash，回退不可用 ──
  it('B1: auth.json 内容为 null → 不 crash，无 OPENAI_API_KEY 回退（authData={}）', () => {
    const toml = `model = "gpt-5.5"
[model_providers.openai-default]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
`
    writeCodexConfig(toml)
    // auth.json 内容为字面 null（JSON.parse 成功返回 null，曾导致 authData.OPENAI_API_KEY 崩）
    writeFileSync(join(home, '.codex', 'auth.json'), 'null')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    // null auth.json：未崩溃，apiKeyExtracted=false（无回退 key）
    expect(result!.providers[0]._apiKeyExtracted).toBe(false)
    expect(result!.providers[0].apiKey).toBeUndefined()
  })

  // ── W4 补充：config.toml 无 [model_providers] 表 → providers=[] 且顶层 warnings 省略 ──
  // 锚定 `config.model_providers ?? {}` 兜底分支：不产出任何 provider，也不产出 warnings 字段。
  it('W4-a: config 无 model_providers 表 → providers=[]，warnings undefined', () => {
    writeCodexConfig(`model = "gpt-5.5"
model_provider = "custom"
`)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toBeUndefined()
    expect(result!.warnings).toBeUndefined()
  })

  // ── W4 补充：顶层 model 缺失 → models=[] 且无 incomplete warning ──
  // 锚定 `if (topModel)` 的另一侧：无顶层 model 时不 push 占位 model、不产 model list incomplete 警告。
  it('W4-b: 顶层 model 缺失 → models=[]，_warnings 无 model list incomplete 提示', () => {
    writeCodexConfig(`
[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
wire_api = "responses"
`)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    const provider = result!.providers[0]
    expect(provider.models).toHaveLength(0)
    expect(provider._warnings.some((w) => w.includes('model list incomplete'))).toBe(false)
  })

  // ── W4 补充：http_headers 透传到 ParsedProvider.headers（结构锚定）──
  it('W4-c: http_headers 表 → provider.headers 逐键透传', () => {
    writeCodexConfig(`model = "gpt-5.5"
[model_providers.custom]
name = "Router"
base_url = "http://192.168.1.202:9981/v1"
wire_api = "responses"

[model_providers.custom.http_headers]
"X-Custom-Header" = "custom-value"
"Authorization-Hint" = "placeholder"
`)

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0].headers).toEqual({
      'X-Custom-Header': 'custom-value',
      'Authorization-Hint': 'placeholder',
    })
  })

  // ── W4 补充：id 含 openai 且 env_key 提取到值 → env 优先，不走 auth.json 回退 ──
  // 锚定 `if (!apiKey && id.toLowerCase().includes('openai') && authData.OPENAI_API_KEY)` 的
  // `!apiKey` 短路另一侧：env_key 已提取时 auth.json 的 OPENAI_API_KEY 不覆盖。
  it('W4-d: id 含 openai 且 env_key 有值 → apiKey 用 env 值，auth.json 回退不生效', () => {
    const toml = `model = "gpt-5.5"
[model_providers.openai-env]
name = "OpenAI Env"
base_url = "https://api.openai.com/v1"
env_key = "ROUTER_KEY"
wire_api = "responses"
`
    writeCodexConfig(toml)
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake-openai-from-auth' }))
    vi.stubEnv('ROUTER_KEY', 'sk-fake-from-env')

    const result = parseCodexProviders(home)

    expect(result).not.toBeNull()
    const provider = result!.providers[0]
    expect(provider._sourceName).toBe('openai-env')
    expect(provider.apiKey).toBe('sk-fake-from-env')
    expect(provider._apiKeyExtracted).toBe(true)
  })
})
});

// ======================================================================
// ← src/services/migration/parsers/__tests__/pi-parser.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-parser', () => {
describe('parsePiProviders', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pi-parser-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 把 fixture JSON 写到 <home>/.pi/agent/<target>。 */
  function writePiAgentFile(target: string, content: string): string {
    const piAgentDir = join(home, '.pi', 'agent')
    mkdirSync(piAgentDir, { recursive: true })
    const dest = join(piAgentDir, target)
    writeFileSync(dest, content)
    return dest
  }

  // ── T1：正常解析（3 provider → 2，gemini 丢弃）──────────────────────
  it('T1: 解析 3 provider → 2（gemini 丢弃），auth.json 合并，协议直传', () => {
    writePiAgentFile('models.json', JSON.stringify(piModelsFixture))
    writePiAgentFile('auth.json', JSON.stringify(piAuthFixture))

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(2)

    // deepseek-router：auth.json 的 key 覆盖 models.json（models.json 里 deepseek 无 apiKey）
    const deepseek = result!.providers.find((p) => p._sourceName === 'deepseek-router')!
    expect(deepseek.api).toBe('anthropic-messages')
    expect(deepseek.apiKey).toBe('sk-fake-deepseek-from-auth')
    expect(deepseek._apiKeyExtracted).toBe(true)
    expect(deepseek.baseUrl).toBe('https://api.deepseek.com/v1')
    // models 数组透传
    expect(deepseek.models).toHaveLength(2)
    expect(deepseek.models![0].id).toBe('deepseek-chat')
    // compat 字段容忍（不 crash）
    expect(deepseek.models![0].compat).toBeDefined()
    // thinkingLevelMap 透传
    expect(deepseek.models![1].thinkingLevelMap).toBeDefined()

    // zhipu：auth.json 的 key 覆盖 models.json 的 apiKey
    const zhipu = result!.providers.find((p) => p._sourceName === 'zhipu')!
    expect(zhipu.api).toBe('openai-completions')
    expect(zhipu.apiKey).toBe('sk-fake-zhipu-from-auth') // auth.json 优先
    expect(zhipu._apiKeyExtracted).toBe(true)

    // gemini 被丢弃（不在结果中）
    expect(result!.providers.find((p) => p._sourceName === 'gemini')).toBeUndefined()

    // 无整体性 parseError
    expect(result!.parseError).toBeUndefined()
  })

  // ── T2：只有 google-generative-ai → providers 空 ──────────────────
  it('T2: 只有 google-generative-ai 的 fixture → providers 为空', () => {
    writePiAgentFile('models.json', JSON.stringify(piModelsGeminiOnlyFixture))
    writePiAgentFile('auth.json', JSON.stringify(piAuthFixture))

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    // gemini 被丢弃不产生 parseError（parseError 只在整体性错误）
    expect(result!.parseError).toBeUndefined()
    // S5：丢弃的 provider 通过顶层 warnings 暴露给用户
    expect(result!.warnings).toBeDefined()
    expect(result!.warnings!.some((w) => w.includes('google-generative-ai') && w.includes('not supported'))).toBe(true)
  })

  // ── T7：models.json JSON 损坏 → parseError ─────────────────────────
  it('T7: models.json JSON 损坏 → parseError 含 cannot parse', () => {
    writePiAgentFile('models.json', '{ not valid json ///')

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toMatch(/cannot parse models\.json/)
  })

  // ── T8：源目录不存在 → null ────────────────────────────────────────
  it('T8: ~/.pi/agent 不存在 → 返回 null', () => {
    expect(existsSync(join(home, '.pi'))).toBe(false)

    const result = parsePiProviders(home)

    expect(result).toBeNull()
  })

  // ── T9：auth.json 不存在 → 回退 models.json 的 apiKey ──────────────
  it('T9: auth.json 不存在 → apiKey 从 models.json 取', () => {
    writePiAgentFile('models.json', JSON.stringify(piModelsFixture))
    // 故意不写 auth.json

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    const zhipu = result!.providers.find((p) => p._sourceName === 'zhipu')!
    // auth.json 不存在 → 回退 models.json 里的 sk-fake-zhipu-in-models
    expect(zhipu.apiKey).toBe('sk-fake-zhipu-in-models')
    expect(zhipu._apiKeyExtracted).toBe(true)

    // deepseek 在 models.json 无 apiKey → apiKeyExtracted=false
    const deepseek = result!.providers.find((p) => p._sourceName === 'deepseek-router')!
    expect(deepseek.apiKey).toBeUndefined()
    expect(deepseek._apiKeyExtracted).toBe(false)
  })

  // ── T10：auth.json 损坏 → 不阻断，warning 提示 ─────────────────────
  it('T10: auth.json JSON 损坏 → 不阻断，每个 provider 的 _warnings 含提示', () => {
    writePiAgentFile('models.json', JSON.stringify(piModelsFixture))
    writePiAgentFile('auth.json', '{ broken')

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(2)
    // auth 损坏不产生 parseError（非整体性，models.json 仍可解析）
    expect(result!.parseError).toBeUndefined()
    // 每个 provider 的 _warnings 含 auth.json parse failed 提示
    for (const p of result!.providers) {
      expect(p._warnings.some((w) => w.includes('auth.json parse failed'))).toBe(true)
    }
    // apiKey 回退到 models.json（auth.json 不可用）
    const zhipu = result!.providers.find((p) => p._sourceName === 'zhipu')!
    expect(zhipu.apiKey).toBe('sk-fake-zhipu-in-models')
  })

  // ── T11：models.json 缺失 → parseError ────────────────────────────
  it('T11: ~/.pi/agent 存在但无 models.json → parseError 含 not found', () => {
    // 只建 .pi/agent 目录，不写 models.json
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toMatch(/models\.json not found/)
  })

  // ── B1：models.json 整体 null（JSON.parse('null')）→ 不 crash，providers=[] ──
  it('B1: models.json 内容为 null（JSON.parse 成功返回 null）→ 不 crash，providers=[]', () => {
    writePiAgentFile('models.json', 'null')

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    // 整体 null 不进 parseError（已被 ?? {} 兜底），仅产出空 providers
    expect(result!.parseError).toBeUndefined()
  })

  // ── B1：单个 entry 为 null → 不中断，其他 provider 正常解析，坏条目进 topWarnings ──
  it('B1: providers 含 null/非对象条目 → 坏条目跳过进 warnings，其他 provider 正常解析', () => {
    const config = {
      providers: {
        bad: null,
        good: {
          name: 'Good',
          api: 'openai-completions',
          apiKey: 'sk-good',
          models: [{ id: 'm', name: 'm' }],
        },
      },
    }
    writePiAgentFile('models.json', JSON.stringify(config))

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0]._sourceName).toBe('good')
    // 坏条目进 topWarnings（不在 per-provider _warnings，因为是丢弃项）
    expect(result!.warnings).toBeDefined()
    expect(result!.warnings!.some((w) => w.includes('provider bad') && w.includes('malformed'))).toBe(true)
  })

  // ── S5：未知协议 → providers=[] 且 topWarnings 含 unknown protocol ──
  it('S5: 只有未知协议 provider → providers=[]，warnings 含 unknown protocol', () => {
    const config = {
      providers: {
        weird: {
          name: 'Weird',
          api: 'some-unknown-protocol',
          models: [{ id: 'm', name: 'm' }],
        },
      },
    }
    writePiAgentFile('models.json', JSON.stringify(config))

    const result = parsePiProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.warnings).toBeDefined()
    expect(result!.warnings!.some((w) => w.includes('unknown protocol some-unknown-protocol'))).toBe(true)
  })

  // ══ wave 4 import-credential-types：credential 三态识别（t1-t5）══
  // 五场景覆盖 pi-parser authEntry 五态分支：plaintext / env($VAR,${VAR}) / missing(env 包) / oauth / command(!)

  it('wave4-t1: auth.json {type:api_key, key:明文} → _credentialType=plaintext', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { openai: { name: 'OpenAI', api: 'openai-completions', models: [{ id: 'gpt-4', name: 'GPT-4' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({ openai: { type: 'api_key', key: 'sk-plain-xxx' } }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'openai')!
    expect(p._credentialType).toBe('plaintext')
    expect(p.apiKey).toBe('sk-plain-xxx')
    expect(p._apiKeyExtracted).toBe(true)
    expect(p._envVarName).toBeUndefined()
  })

  it('wave4-t2: auth.json key=$VAR / ${VAR} → _credentialType=env + _envVarName 去前缀', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: {
        openai: { name: 'OpenAI', api: 'openai-completions', models: [{ id: 'gpt-4', name: 'GPT-4' }] },
        openai2: { name: 'OpenAI2', api: 'openai-completions', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
      },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      openai: { type: 'api_key', key: '$OPENAI_API_KEY' },
      openai2: { type: 'api_key', key: '${OPENAI_API_KEY_BRACE}' },
    }))

    const result = parsePiProviders(home)!
    const p1 = result.providers.find((x) => x._sourceName === 'openai')!
    expect(p1._credentialType).toBe('env')
    expect(p1._envVarName).toBe('OPENAI_API_KEY')
    expect(p1.apiKey).toBe('$OPENAI_API_KEY') // 保留原占位串
    expect(p1._apiKeyExtracted).toBe(true)

    const p2 = result.providers.find((x) => x._sourceName === 'openai2')!
    expect(p2._credentialType).toBe('env')
    expect(p2._envVarName).toBe('OPENAI_API_KEY_BRACE') // ${VAR} → VAR
    expect(p2.apiKey).toBe('${OPENAI_API_KEY_BRACE}')
    expect(p2._apiKeyExtracted).toBe(true)
  })

  it('wave4-t3: auth.json env 包 → _credentialType=env-bundle + apiKey 不写 + warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { deepseek: { name: 'DeepSeek', api: 'openai-completions', models: [{ id: 'ds', name: 'DS' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      deepseek: { type: 'api_key', key: '$DEEPSEEK_API_KEY', env: { DEEPSEEK_API_KEY: 'sk-real-from-bundle' } },
    }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'deepseek')!
    expect(p._credentialType).toBe('env-bundle') // 有凭据但 Phase 1 不支持落盘，区别于 missing（无线索）
    expect(p.apiKey).toBeUndefined() // 不落盘，避免 resolveConfigValueOrThrow 硬抛错
    expect(p._apiKeyExtracted).toBe(false)
    expect(p._warnings.some((w) => w.includes('env bundle') && w.includes('Phase 1'))).toBe(true)
  })

  it('wave4-t4: auth.json type=oauth（真实格式 access/refresh/expires）→ _credentialType=oauth + 不取 token + warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { 'github-copilot': { name: 'Copilot', api: 'openai-completions', models: [{ id: 'c', name: 'C' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      // pi-ai 0.82.1 OAuthCredential 真实字段：access/refresh/expires（auth/types.d.ts）
      'github-copilot': { type: 'oauth', access: 'acc-xxx', refresh: 'ref-yyy', expires: 1234567890 },
    }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'github-copilot')!
    expect(p._credentialType).toBe('oauth')
    expect(p.apiKey).toBeUndefined() // 不取 token 作 apiKey
    expect(p._apiKeyExtracted).toBe(false)
    expect(p._warnings.some((w) => w.includes('OAuth') && w.includes('Phase 2'))).toBe(true)
  })

  it('wave4-t4b: 缺 type 的旧格式 oauth（有 access 无 key）→ 兼容判定 oauth', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { copilot: { name: 'Copilot', api: 'openai-completions', models: [{ id: 'c', name: 'C' }] } },
    }))
    // 旧格式无 type 字段，但有 access 字段且无 key —— 按 oauth 处理（基于旧字段名 token 的死代码已移除）
    writePiAgentFile('auth.json', JSON.stringify({
      copilot: { access: 'acc-old-format', refresh: 'ref-old-format', expires: 123 },
    }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'copilot')!
    expect(p._credentialType).toBe('oauth')
    expect(p.apiKey).toBeUndefined()
  })

  it('wave4-t4c: 旧字段名 token/refreshToken 不再作为 oauth 判定依据（type 缺失且无 key 时判 missing）', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { copilot: { name: 'Copilot', api: 'openai-completions', models: [{ id: 'c', name: 'C' }] } },
    }))
    // 只有旧字段 token/refreshToken：pi 真实格式没有这些字段名，不应被识别为 oauth
    writePiAgentFile('auth.json', JSON.stringify({
      copilot: { token: 'tok-xxx', refreshToken: 'ref-yyy', expires: 123 },
    }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'copilot')!
    expect(p._credentialType).toBe('missing')
    expect(p.apiKey).toBeUndefined()
  })

  it('wave4-t4d: auth.json key=$$OPENAI_API_KEY（字面量转义）→ _credentialType=plaintext，不剥 $', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { openai: { name: 'OpenAI', api: 'openai-completions', models: [{ id: 'gpt-4', name: 'GPT-4' }] } },
    }))
    // $$ 是 pi 的字面量转义（解析为字面量 $OPENAI_API_KEY），不是 env 引用
    writePiAgentFile('auth.json', JSON.stringify({ openai: { type: 'api_key', key: '$$OPENAI_API_KEY' } }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'openai')!
    expect(p._credentialType).toBe('plaintext')
    expect(p.apiKey).toBe('$$OPENAI_API_KEY') // 保留原转义串，pi 运行时还原字面量
    expect(p._envVarName).toBeUndefined() // 不提取 env var 名
    expect(p._apiKeyExtracted).toBe(true)
  })

  it('wave4-t5: auth.json key=!command → _credentialType=command + apiKey 保留 + warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { openai: { name: 'OpenAI', api: 'openai-completions', models: [{ id: 'gpt-4', name: 'GPT-4' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({ openai: { type: 'api_key', key: '!op read xxx' } }))

    const result = parsePiProviders(home)!
    const p = result.providers.find((x) => x._sourceName === 'openai')!
    expect(p._credentialType).toBe('command')
    expect(p.apiKey).toBe('!op read xxx') // 保留原样，pi 运行时执行 shell 命令
    expect(p._apiKeyExtracted).toBe(true)
    expect(p._warnings.some((w) => w.includes('!') && w.includes('shell command'))).toBe(true)
  })

  // ══ sa3 F1：孤儿凭据扫描（B.1 缺口 4 修复）══
  // auth.json 里有、models.json 没定义的 providerId（pi 内置 provider 的凭据）→ orphanCredentials

  it('sa3-o1: auth.json 有 openai 凭据 + models.json 无 openai → orphanCredentials 输出（不进 providers）', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    // openai 只在 auth.json（pi 内置 provider，models.json 无定义）
    writePiAgentFile('auth.json', JSON.stringify({ openai: { type: 'api_key', key: 'sk-orphan-openai-plain' } }))

    const result = parsePiProviders(home)!

    // 不进 providers（models.json 无定义）
    expect(result.providers.find((x) => x._sourceName === 'openai')).toBeUndefined()
    expect(result.providers).toHaveLength(1)
    // 进 orphanCredentials
    expect(result.orphanCredentials).toHaveLength(1)
    const oc = result.orphanCredentials![0]
    expect(oc.providerId).toBe('openai')
    expect(oc.credentialType).toBe('plaintext')
    // 明文 key 只活在 runtime 内存（测试直接断言对象，preview 脱敏由 provider-importer 负责）
    expect(oc.apiKey).toBe('sk-orphan-openai-plain')
    expect(oc.envVarName).toBeUndefined()
  })

  it('sa3-o2: env 包孤儿 → credentialType=env-bundle + apiKey 不写 + warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      deepseek: { type: 'api_key', key: '$DEEPSEEK_API_KEY', env: { DEEPSEEK_API_KEY: 'sk-from-bundle' } },
    }))

    const result = parsePiProviders(home)!
    const oc = result.orphanCredentials!.find((x) => x.providerId === 'deepseek')!
    expect(oc.credentialType).toBe('env-bundle')
    expect(oc.apiKey).toBeUndefined() // Phase 1 不落盘
    expect(oc.warnings.some((w) => w.includes('env bundle') && w.includes('Phase 1'))).toBe(true)
  })

  it('sa3-o3: oauth 孤儿（access/refresh/expires）→ credentialType=oauth + apiKey 不写 + warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      'github-copilot': { type: 'oauth', access: 'acc-orphan', refresh: 'ref-orphan', expires: 1234567890 },
    }))

    const result = parsePiProviders(home)!
    const oc = result.orphanCredentials!.find((x) => x.providerId === 'github-copilot')!
    expect(oc.credentialType).toBe('oauth')
    expect(oc.apiKey).toBeUndefined()
    expect(oc.warnings.some((w) => w.includes('OAuth') && w.includes('Phase 2'))).toBe(true)
  })

  it('sa3-o4: env 引用孤儿 → credentialType=env + envVarName 去前缀 + apiKey 保留占位串', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({ openai: { type: 'api_key', key: '$OPENAI_API_KEY' } }))

    const result = parsePiProviders(home)!
    const oc = result.orphanCredentials!.find((x) => x.providerId === 'openai')!
    expect(oc.credentialType).toBe('env')
    expect(oc.envVarName).toBe('OPENAI_API_KEY')
    expect(oc.apiKey).toBe('$OPENAI_API_KEY') // 保留原占位串（运行时解析）
    expect(oc.warnings.some((w) => w.includes('env var reference'))).toBe(true)
  })

  it('sa3-o5: models.json 已定义的 provider 不进 orphanCredentials（六态判定仍走主流程）', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { deepseek: { name: 'DeepSeek', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({ deepseek: { type: 'api_key', key: 'sk-deepseek' } }))

    const result = parsePiProviders(home)!
    expect(result.orphanCredentials).toHaveLength(0)
    // 主流程照常：credentialType=plaintext
    expect(result.providers[0]._credentialType).toBe('plaintext')
    expect(result.providers[0].apiKey).toBe('sk-deepseek')
  })

  it('sa3-o6: auth.json 非对象条目（null/字符串）→ 孤儿凭据跳过 + 顶层 warning', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({ weird: 'sk-not-an-object', bad: null }))

    const result = parsePiProviders(home)!
    expect(result.orphanCredentials).toHaveLength(0)
    expect(result.warnings!.some((w) => w.includes('credential weird') && w.includes('malformed'))).toBe(true)
  })

  // ══ W4 补充：分支覆盖缺口锚定 ══

  // RT-5#3：api 字段缺失（undefined）与未知协议同路 skip——pi 的 createProvider 直接
  // `input.api.stream` 取流实现（pi-ai dist/models.js），无 api 的 provider 在 pi 运行时
  // TypeError，放行只会导入不可用空壳（空壳防线③只核八字段挡不住）。
  // 旧行为（保留 + api 透传 undefined）已废弃。
  it('W4-a: api 字段缺失的 provider → skip + 顶层 warning（RT-5#3）', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: {
        noapi: { name: 'NoApi', models: [{ id: 'm', name: 'M' }] },
        normal: { name: 'Normal', api: 'openai-completions', models: [{ id: 'm2', name: 'M2' }] },
      },
    }))

    const result = parsePiProviders(home)!

    expect(result.providers).toHaveLength(1)
    expect(result.providers[0]!._sourceName).toBe('normal')
    expect(result.parseError).toBeUndefined()
    expect(result.warnings!.some((w) => w.includes('noapi') && w.includes('missing protocol (api), skipped'))).toBe(true)
  })

  // 锚定 `authEntry?.key ?? configApiKey` 的 ?? 另一侧：auth entry 存在但无 key 字段
  // → 回退 models.json 的 apiKey（区别于 T9 的「auth 文件不存在」路径）。
  it('W4-b: auth entry 存在但无 key → apiKey 回退 models.json 的值', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', apiKey: 'sk-fake-zhipu-in-models', models: [{ id: 'm', name: 'M' }] } },
    }))
    // zhipu 在 auth.json 有条目，但没有 key 字段（只有无关字段）
    writePiAgentFile('auth.json', JSON.stringify({ zhipu: { type: 'api_key' } }))

    const result = parsePiProviders(home)!
    const zhipu = result.providers.find((x) => x._sourceName === 'zhipu')!
    expect(zhipu.apiKey).toBe('sk-fake-zhipu-in-models')
    expect(zhipu._credentialType).toBe('plaintext')
    expect(zhipu._apiKeyExtracted).toBe(true)
  })

  // 锚定 hasEnvBundle 第三条件（Object.keys().length > 0）的另一侧：空 env 包 `{}` 不算
  // env-bundle，继续按 key 前缀判定（key=$VAR → env 态）。
  it('W4-c: auth entry env 为空包 {} → 不判 env-bundle，按 key 前缀判 env', () => {
    writePiAgentFile('models.json', JSON.stringify({
      providers: { zhipu: { name: 'Zhipu', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] } },
    }))
    writePiAgentFile('auth.json', JSON.stringify({
      zhipu: { type: 'api_key', key: '$ZHIPU_API_KEY', env: {} },
    }))

    const result = parsePiProviders(home)!
    const zhipu = result.providers.find((x) => x._sourceName === 'zhipu')!
    expect(zhipu._credentialType).toBe('env')
    expect(zhipu._envVarName).toBe('ZHIPU_API_KEY')
    expect(zhipu.apiKey).toBe('$ZHIPU_API_KEY')
    expect(zhipu._warnings.some((w) => w.includes('env bundle'))).toBe(false)
  })
})
});

// ======================================================================
// ← src/services/migration/parsers/__tests__/zcode-parser.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('zcode-parser', () => {
describe('parseZcodeProviders', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'zcode-parser-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 把 config.json 写到 <home>/.zcode/v2/config.json。 */
  function writeZcodeConfig(content: string): string {
    const v2Dir = join(home, '.zcode', 'v2')
    mkdirSync(v2Dir, { recursive: true })
    const dest = join(v2Dir, 'config.json')
    writeFileSync(dest, content)
    return dest
  }

  // ── T3：正常解析（2 provider），kind 映射 ──────────────────────────
  it('T3: 解析 2 provider，kind 映射，明文提取 + 加密留空', () => {
    writeZcodeConfig(JSON.stringify(zcodeConfigFixture))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(2)
    expect(result!.parseError).toBeUndefined()

    // bigmodel：kind=anthropic → anthropic-messages，明文 apiKey 提取
    const bigmodel = result!.providers.find((p) => p._sourceName === 'bigmodel')!
    expect(bigmodel.api).toBe('anthropic-messages')
    expect(bigmodel.apiKey).toBe('sk-fake-bigmodel-plaintext')
    expect(bigmodel._apiKeyExtracted).toBe(true)
    expect(bigmodel.baseUrl).toBe('https://open.bigmodel.cn/api/paas/v4')
    expect(bigmodel.name).toBe('BigModel')
    // models 转换：contextWindow / maxTokens / reasoning / thinkingLevelMap
    expect(bigmodel.models).toHaveLength(2)
    const glm46 = bigmodel.models!.find((m) => m.id === 'glm-4.6')!
    expect(glm46.contextWindow).toBe(128000)
    expect(glm46.maxTokens).toBe(16384)
    expect(glm46.reasoning).toBe(true)
    // thinkingLevelMap 从 variants 推断
    expect(glm46.thinkingLevelMap).toEqual({ low: 'low', medium: 'medium', high: 'high' })

    // router：kind=openai-compatible → openai-completions（+ warning），无明文 apiKey
    const router = result!.providers.find((p) => p._sourceName === 'router')!
    expect(router.api).toBe('openai-completions')
    expect(router.apiKey).toBeUndefined()
    expect(router._apiKeyExtracted).toBe(false)
    expect(router.baseUrl).toBe('https://router.example.com/v1')
    // warning：openai-compatible 映射提示
    expect(router._warnings.some((w) => w.includes('mapped to openai-completions'))).toBe(true)
  })

  // ── T4：config.json 损坏 → parseError ──────────────────────────────
  it('T4: config.json JSON 损坏 → parseError 含 cannot parse', () => {
    writeZcodeConfig('{ broken json')

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toMatch(/cannot parse zcode config\.json/)
  })

  // ── T5：源目录不存在 → null ────────────────────────────────────────
  it('T5: ~/.zcode/v2/config.json 不存在 → 返回 null', () => {
    expect(existsSync(join(home, '.zcode'))).toBe(false)

    const result = parseZcodeProviders(home)

    expect(result).toBeNull()
  })

  // ── T6：未知 kind → 该 provider 跳过 ───────────────────────────────
  it('T6: 未知 kind 的 provider 被跳过（不进结果），warning 进顶层 warnings', () => {
    const config = {
      provider: {
        weird: {
          name: 'Weird',
          kind: 'some-unknown-protocol',
          options: { apiKey: 'sk-fake', baseURL: 'https://x.com' },
          models: { m1: { name: 'M1' } },
        },
        anthropic1: {
          name: 'AnthropicOne',
          kind: 'anthropic',
          options: { baseURL: 'https://a.com' },
          models: { m2: { name: 'M2' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    // weird 跳过，只剩 anthropic1
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0]._sourceName).toBe('anthropic1')
    // S5：未知 kind 的 warning 进顶层 warnings（不再被 continue 丢弃）
    expect(result!.warnings).toBeDefined()
    expect(result!.warnings!.some((w) => w.includes('provider weird') && w.includes('unknown kind'))).toBe(true)
  })

  // ── T7：kind 缺失 → 跳过 ───────────────────────────────────────────
  it('T7: kind 缺失的 provider 被跳过', () => {
    const config = {
      provider: {
        nokind: {
          name: 'NoKind',
          options: { apiKey: 'sk-fake' },
          models: { m1: { name: 'M1' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
  })

  // ── B1：单个 entry 为 null → 不中断，其他 provider 正常解析，坏条目进 topWarnings ──
  it('B1: provider 含 null/非对象条目 → 坏条目跳过进 warnings，其他 provider 正常解析', () => {
    const config = {
      provider: {
        bad: null,
        good: {
          name: 'Good',
          kind: 'anthropic',
          options: { apiKey: 'sk-good' },
          models: { m: { name: 'M' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0]._sourceName).toBe('good')
    expect(result!.warnings).toBeDefined()
    expect(result!.warnings!.some((w) => w.includes('provider bad') && w.includes('malformed'))).toBe(true)
  })

  // ── B1：config.json 整体 null → 不 crash，providers=[] ─────────────
  it('B1: config.json 内容为 null → 不 crash，providers=[]', () => {
    writeZcodeConfig('null')

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(0)
    expect(result!.parseError).toBeUndefined()
  })

  // ── S7：enabled 字段传播 ───────────────────────────────────────────
  it('S7: ZCode provider 的 enabled=false 传播到 ParsedProvider.enabled', () => {
    const config = {
      provider: {
        disabled: {
          name: 'Disabled',
          kind: 'anthropic',
          enabled: false,
          options: { apiKey: 'sk-fake' },
          models: { m: { name: 'M' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    expect(result!.providers[0].enabled).toBe(false)
  })

  // ── S8：modalities.input 映射到 PiModelDefinition.input ────────────
  it('S8: model 的 modalities.input 数组直传到 PiModelDefinition.input', () => {
    const config = {
      provider: {
        bigmodel: {
          name: 'BigModel',
          kind: 'anthropic',
          options: { apiKey: 'sk-fake' },
          models: {
            'glm-4.6': {
              name: 'GLM-4.6',
              modalities: { input: ['text', 'image'], output: ['text'] },
            },
          },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    const model = result!.providers[0].models![0]
    expect(model.input).toEqual(['text', 'image'])
  })

  // ── W4 补充：分支覆盖缺口锚定 ──

  // 锚定 `entry.kind && entry.kind.startsWith('openai')` 的纯 'openai' 前缀分支：
  // kind=openai（非 compatible）同样映射 openai-completions，且不产 mapped warning。
  it('W4-a: kind=openai → openai-completions，_warnings 含 mapped 提示（纯 openai 与 compatible 同样提示）', () => {
    const config = {
      provider: {
        plainopenai: {
          name: 'PlainOpenAI',
          kind: 'openai',
          options: { apiKey: 'sk-fake', baseURL: 'https://api.openai.com/v1' },
          models: { m: { name: 'M' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    const provider = result!.providers[0]
    expect(provider.api).toBe('openai-completions')
    expect(provider._warnings.some((w) => w.includes('mapped to openai-completions'))).toBe(true)
    // 顶层也无 warnings（无丢弃条目）
    expect(result!.warnings).toBeUndefined()
  })

  // 锚定 `entry.models ?? {}` 的另一侧：provider 无 models 字段 → models=[]（不崩）。
  it('W4-b: provider 无 models 字段 → models=[]，其余字段正常解析', () => {
    const config = {
      provider: {
        nomodels: {
          name: 'NoModels',
          kind: 'anthropic',
          options: { apiKey: 'sk-fake', baseURL: 'https://a.com' },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    const provider = result!.providers[0]
    expect(provider.models).toHaveLength(0)
    expect(provider.api).toBe('anthropic-messages')
    expect(provider.apiKey).toBe('sk-fake')
    expect(provider._credentialType).toBe('plaintext')
  })

  // 锚定 model 条目 null 的 `?? {}` 兜底：name 回退 modelId，其他字段 undefined，不崩。
  it('W4-c: model 条目为 null → 不崩，name 回退 modelId', () => {
    const config = {
      provider: {
        bigmodel: {
          name: 'BigModel',
          kind: 'anthropic',
          options: { apiKey: 'sk-fake' },
          models: { 'glm-null': null, 'glm-ok': { name: 'GLM OK' } },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    expect(result!.providers).toHaveLength(1)
    const models = result!.providers[0].models!
    expect(models).toHaveLength(2)
    const nullModel = models.find((m) => m.id === 'glm-null')!
    expect(nullModel.name).toBe('glm-null')
    expect(nullModel.contextWindow).toBeUndefined()
    expect(nullModel.thinkingLevelMap).toBeUndefined()
    const okModel = models.find((m) => m.id === 'glm-ok')!
    expect(okModel.name).toBe('GLM OK')
  })

  // 锚定 inferThinkingLevelMap 的另一侧：reasoning 有 enabled 无 variants → thinkingLevelMap undefined。
  it('W4-d: model reasoning 无 variants → thinkingLevelMap undefined，reasoning 布尔仍透传', () => {
    const config = {
      provider: {
        bigmodel: {
          name: 'BigModel',
          kind: 'anthropic',
          options: { apiKey: 'sk-fake' },
          models: {
            'glm-novariants': { name: 'GLM NoVariants', reasoning: { enabled: true } },
          },
        },
      },
    }
    writeZcodeConfig(JSON.stringify(config))

    const result = parseZcodeProviders(home)

    expect(result).not.toBeNull()
    const model = result!.providers[0].models![0]
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toBeUndefined()
  })
})
});
