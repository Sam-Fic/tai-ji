/** @real-impl src/generated/builtin-providers.json, src/infra/installers/extension-resolver.ts, src/infra/model-connection-tester.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/services/auth/auth-storage.ts, src/services/auth/provider-credential-resolver.ts, src/services/config-service.ts, src/services/extension-service.ts, src/services/llm-retry-config-helper.ts, src/services/migration/parsers/__tests__/fixtures/pi-auth.json, src/services/migration/parsers/__tests__/fixtures/pi-models.json, src/services/migration/preview-cache.ts, src/services/migration/provider-importer.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-types.ts, src/services/ports/config.ts, src/services/ports/extension-settings.ts, src/services/ports/installer.ts, src/services/ports/llm-retry-settings.ts, src/services/ports/provider-credential-resolver.ts, src/services/provider-catalog.ts, src/services/provider-config-helper.ts, src/services/provider-extras-store.ts, src/services/provider-instances-service.ts, src/services/provider-instances-store.ts, src/services/provider-write-proxy.ts, src/services/quota-service.ts, src/services/zcode-provider-sync-wiring.ts, src/services/zcode-provider-sync.ts, src/transport/settings-message-handler.ts */
/**
 * provider-store part 3（provider-extras-store / provider-instances-service /
 * provider-write-fields / wool-provider-write-proxy；真实文件系统 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B34 part 3/3）：各来源整文件迁入，块级作用域隔离
 * 同名顶层标识符（makeDeps / dir / stubResolver 等）；provider-instances-service 段
 * 顶层 hook 收进 describe 作用域（防外溢到其他来源用例）。保留各节最外层 describe 名。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { existsSync, mkdirSync, mkdtemp, mkdtempSync, readFileSync, readdirSync, rm, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGGREGATION_PROVIDER_ID,
  ProviderImportPreview,
  ProviderImportResult,
  SourceDetectResult,
  type AggregationRoute,
  type ClientMessage,
  type LlmRetryConfig,
  type ProviderId,
  type ProviderInstance,
} from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { getRemoteConfigCachePath } from '@taiji/shared/provider-store-paths'
import builtinData from '../../generated/builtin-providers.json'
import { ExtensionResolver } from '../../infra/installers/extension-resolver.js'
import { ModelConnectionTester } from '../../infra/model-connection-tester.js'
import { PiConfigStore } from '../../infra/pi/pi-config-store.js'
import { getModelsPath } from '../../infra/pi/pi-paths.js'
import {
  clearEnabledModels,
  ensureProviderInWhitelist,
  refreshModels,
  setEnabledModels,
  setModelsPath,
  type PiModelsConfig,
  type ProviderConfigView,
  writeModels,
} from '../../infra/pi/pi-provider-store.js'
import { getActiveSettingsPath, invalidateSettingsCache, setSettingsPath } from '../../infra/pi/pi-settings-store.js'
import { SettingsMessageHandler, type SettingsHandlerContext } from '../../transport/settings-message-handler.js'
import { AuthStorage } from '../auth/auth-storage.js'
import { ProviderCredentialResolver, type ProviderCredentialResolverDeps } from '../auth/provider-credential-resolver.js'
import { ConfigService } from '../config-service.js'
import { ExtensionService } from '../extension-service.js'
import { mergeRetryConfig, resolveRetryConfig, validateRetryConfigForWrite } from '../llm-retry-config-helper.js'
import piAuthFixture from '../migration/parsers/__tests__/fixtures/pi-auth.json'
import piModelsFixture from '../migration/parsers/__tests__/fixtures/pi-models.json'
import { _resetCacheForTest } from '../migration/preview-cache.js'
import { applyImport, previewImport } from '../migration/provider-importer.js'
import { ConfigModelsConfig, type ConfigProviderConfig, type IConfigStore } from '../ports/config.js'
import type { IExtensionSettings } from '../ports/extension-settings.js'
import type { IInstaller } from '../ports/installer.js'
import { LlmRetryConfigSnapshot, type ILlmRetrySettings } from '../ports/llm-retry-settings.js'
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js'
import { deriveEnabled, getMergedCatalogModels, resolveInstanceModels } from '../provider-catalog.js'
import { deleteProvider, listProviders, type SetProviderInput } from '../provider-config-helper.js'
import { TaijiProviderStore, type ProviderExtras, type ProviderExtrasFile } from '../provider-extras-store.js'
import {
  createProviderInstance,
  deleteProviderInstance,
  describeInstancePayloadProblem,
  INSTANCE_FIELD_LIMITS,
  resolveNextInstanceId,
  setProviderInstanceEnabled,
  updateProviderInstance,
  validateInstanceApiKey,
  type ProviderInstancesServiceDeps,
} from '../provider-instances-service.js'
import { guardCredentialWriter, instanceIdOccupiedError, ProviderInstancesStore } from '../provider-instances-store.js'
import {
  createPluginManifestReader,
  PROVIDERS_CREDENTIAL_METHOD,
  PROVIDERS_DELETE_METHOD,
  PROVIDERS_WRITE_METHOD,
  registerProviderWriteProxy,
  type ProviderWriteProxyDeps,
} from '../provider-write-proxy.js'
import { PluginRpcServer } from '../plugin-service/plugin-rpc-server.js'
import type { RpcRequest } from '../plugin-service/plugin-types.js'
import { QuotaService } from '../quota-service.js'
import {
  instanceToProviderConfigView,
  mapPiProvidersToZcodeRules,
  syncZcodeProviders,
  type InstanceBaseView,
  type MappingModelSource,
  type ZcodeProviderSyncDeps,
} from '../zcode-provider-sync.js'
import { defaultTaijiExtraModels } from '../zcode-provider-sync-wiring.js'
import { flushDelivery } from '../../../test/helpers/flush-delivery.js'

// ======================================================================
// ← src/services/__tests__/provider-extras-store.test.ts
// ======================================================================
{

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← provider-extras-cleanup.test.ts
// ======================================================================

let dir: string


let agentDir: string


let extrasPath: string


let extrasStore: TaijiProviderStore


let configStore: PiConfigStore


function writeModelsJson(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
}


function readModelsRaw(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf-8')).providers
}


function readExtrasRaw(): Record<string, unknown> {
  // 文件不存在 = 空扩展数据（TaijiProviderStore 读路径不落盘文件）
  if (!existsSync(extrasPath)) return {}
  return JSON.parse(readFileSync(extrasPath, 'utf-8')).providers
}


/** 恒注入形态的 resolver 替身（D3/M2fg：removeProviderByKind 经 resolver() 检查强制要求；
 * 本文件用例不关心凭据解析，空集语义 = 无凭据，与生产「无凭据 provider」一致）。 */
const stubResolver: IProviderCredentialResolver = {
  hasProviderCredential: () => false,
  listCredentialBackedProviderIds: () => new Set<string>(),
  resolveProviderCredential: async () => undefined,
  resolveProviderApiKeyRaw: async () => undefined,
  resolveProviderBaseUrl: () => undefined,
}


function makeSvc(): ConfigService {
  return new ConfigService('/tmp/project', configStore, undefined, extrasStore, undefined, stubResolver)
}



let dir_m2: string


let file: string


let store: TaijiProviderStore

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-extras-store', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-extras-cleanup', () => {
// [round6 慢用例治理] 删除推迟 afterAll：每例 mkdtempSync 独占目录（隔离不变——
// env/路径注入各例指向各自目录），rmSync 重试参数收进单次路径。
const cleanupDirs: string[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provider-extras-cleanup-'))
  cleanupDirs.push(dir)
  agentDir = join(dir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
  extrasPath = join(agentDir, 'config', 'providers.json')
  extrasStore = new TaijiProviderStore(extrasPath)
  configStore = new PiConfigStore()
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
})
afterAll(() => {
  for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
// ══ S1: 删除链清 providers.json extras ═══════════════════════════════════════

describe('S1: deleteProvider / removeProviderByKind 清 providers.json extras（M5-05 清残留）', () => {
  it('deleteProvider(custom)：models.json 条目与 providers.json extras（authMethod/quota/modelStates）一并清除', async () => {
    writeModelsJson({
      'my-custom': { apiKey: 'sk-old', baseUrl: 'https://old.example.com' },
      keeper: { apiKey: 'sk-k', baseUrl: 'https://k.example.com' },
    })
    await extrasStore.modify('my-custom', () => ({
      authMethod: 'oauth',
      quota: { enabled: true, fetcher: 'zhipu' },
      modelStates: { m1: { enabled: false } },
    }))
    await extrasStore.modify('keeper', () => ({ authMethod: 'api_key' }))
    const svc = makeSvc()

    const ret = await svc.deleteProvider('my-custom')

    expect(ret.removed).toBe(true)
    expect(readModelsRaw()['my-custom']).toBeUndefined()
    // 修复核心断言：extras 条目不残留（旧实现 deleteProvider 不触碰 providers.json）
    expect(readExtrasRaw()['my-custom']).toBeUndefined()
    // 其他 provider 的 extras 不受影响（delete 单条目）
    expect(readExtrasRaw()['keeper']).toEqual({ authMethod: 'api_key' })
  })

  it('同 id 重建不复活旧配置：删除后重新 setProvider 同 id，旧 quota/authMethod/modelStates 不继承', async () => {
    writeModelsJson({
      'my-custom': { apiKey: 'sk-old', baseUrl: 'https://old.example.com' },
    })
    await extrasStore.modify('my-custom', () => ({
      authMethod: 'oauth',
      quota: { enabled: true, fetcher: 'zhipu' },
      modelStates: { m1: { enabled: false } },
    }))
    const svc = makeSvc()

    await svc.deleteProvider('my-custom')
    await svc.setProvider('my-custom', { apiKey: 'sk-new', baseUrl: 'https://new.example.com' })

    // 新条目只含本次写入语义：不传 authMethod/models → providers.json 不落旧标注/启停/quota
    expect(readExtrasRaw()['my-custom']).toBeUndefined()
    expect(readModelsRaw()['my-custom']).toEqual({
      apiKey: 'sk-new',
      baseUrl: 'https://new.example.com',
    })
  })

  it('removeProviderByKind(catalog)「移除=清用户状态」：quota.enabled 残留一并清除', async () => {
    writeModelsJson({
      openai: { baseUrl: 'https://ovr.example.com' }, // catalog override 条目
    })
    await extrasStore.modify('openai', () => ({ quota: { enabled: true, fetcher: 'zhipu' } }))
    const svc = makeSvc()

    const ret = await svc.removeProviderByKind('openai', 'catalog')

    expect(ret.removed).toBe(true)
    // 修复核心断言：quota.enabled=true 残留会让额度链路继续对无凭证 provider 发查询
    expect(readExtrasRaw()['openai']).toBeUndefined()
  })

  it('removeProviderByKind(custom)：extras 条目清除', async () => {
    writeModelsJson({
      'my-custom': { apiKey: 'sk-old', baseUrl: 'https://old.example.com' },
    })
    await extrasStore.modify('my-custom', () => ({ modelStates: { m1: { enabled: false } } }))
    const svc = makeSvc()

    await svc.removeProviderByKind('my-custom', 'custom')

    expect(readModelsRaw()['my-custom']).toBeUndefined()
    expect(readExtrasRaw()['my-custom']).toBeUndefined()
  })

  it('幂等：providers.json 不存在（无任何 extras）时 deleteProvider 不落盘文件、不抛错', async () => {
    writeModelsJson({ 'my-custom': { apiKey: 'sk-old' } })
    const svc = makeSvc()

    await expect(svc.deleteProvider('my-custom')).resolves.toEqual({ removed: true })
    expect(existsSync(extrasPath)).toBe(false)
  })

  it('extras 清理失败不阻断删除主流程（cleanProviderExtras try-catch warn，与 cleanAuthCredential 同语义）', async () => {
    writeModelsJson({ 'my-custom': { apiKey: 'sk-old' } })
    // cleanScopedModelsResidue 也 resolve：本用例聚焦 extras.delete 失败路径
    // （scoped 清理（scoped-model）不 mock reject，避免两个失败源混淆断言）
    const failingExtras = {
      delete: vi.fn().mockRejectedValue(new Error('disk full')),
      cleanScopedModelsResidue: vi.fn().mockResolvedValue(undefined),
    }

    const ret = await deleteProvider(configStore, undefined, failingExtras, 'my-custom')

    // 条目删除（主语义）已完成并正常返回；extras 清理失败仅 warn
    expect(ret.removed).toBe(true)
    expect(readModelsRaw()['my-custom']).toBeUndefined()
    expect(failingExtras.delete).toHaveBeenCalledWith('my-custom')
  })
})
// ══ S2: setProvider modelStates 残留清理 ═══════════════════════════════════════

describe('S2: setProvider modelStates 按保留集合清理（custom=payload 全集 / catalog=∪builtin）', () => {
  it('custom：删除自定义模型后其 modelStates 条目剔除（payload 即全集）', async () => {
    writeModelsJson({ p1: { apiKey: 'sk-x', baseUrl: 'https://x.example.com' } })
    await extrasStore.modify('p1', () => ({
      modelStates: { m1: { enabled: true }, m2: { enabled: false } },
    }))
    const svc = makeSvc()

    // 第二次保存回传不含 m2（编辑体已删）→ m2 的 disabled 状态须剔除
    await svc.setProvider('p1', { models: [{ id: 'm1', name: 'M1', enabled: true }] })

    expect(readExtrasRaw().p1).toEqual({ modelStates: { m1: { enabled: true } } })
  })

  it('custom：删除后同 id 重加模型不复活旧 disabled 状态（用户以为新模型被莫名禁用的根因）', async () => {
    writeModelsJson({ p1: { apiKey: 'sk-x', baseUrl: 'https://x.example.com' } })
    await extrasStore.modify('p1', () => ({ modelStates: { m2: { enabled: false } } }))
    const svc = makeSvc()

    // 保存不含 m2（模型被删）→ 再重加 m2 且不显式传 enabled（新建默认启用语义）
    await svc.setProvider('p1', { models: [{ id: 'm1', name: 'M1', enabled: true }] })
    await svc.setProvider('p1', { models: [{ id: 'm1', enabled: true }, { id: 'm2', name: 'M2' }] })

    // m2 无状态条目（= 默认启用）；旧 disabled 不复活
    expect(readExtrasRaw().p1).toEqual({ modelStates: { m1: { enabled: true } } })
  })

  it('catalog：builtin 模型启停保留（payload 只含 override 条目，B-2 后 builtin id 不在 payload）', async () => {
    // openai 是 builtin catalog provider；gpt-4o 是其 builtin 模型 id（启停是合法状态）
    writeModelsJson({
      openai: { baseUrl: 'https://ovr.example.com', models: [{ id: 'my-ovr', name: 'OVR' }] },
    })
    await extrasStore.modify('openai', () => ({
      modelStates: { 'gpt-4o': { enabled: false }, 'my-ovr': { enabled: true } },
    }))
    const svc = makeSvc()

    await svc.setProvider('openai', { models: [{ id: 'my-ovr', name: 'OVR v2', enabled: false }] })

    // builtin gpt-4o 的启停保留（不被 override-only payload 清掉）；my-ovr 被覆写
    expect(readExtrasRaw().openai).toEqual({
      modelStates: { 'gpt-4o': { enabled: false }, 'my-ovr': { enabled: false } },
    })
  })

  it('catalog：删除 override 模型后其 modelStates 剔除，builtin 启停仍保留', async () => {
    writeModelsJson({
      openai: { baseUrl: 'https://ovr.example.com', models: [{ id: 'my-ovr', name: 'OVR' }] },
    })
    await extrasStore.modify('openai', () => ({
      modelStates: { 'gpt-4o': { enabled: false }, 'my-ovr': { enabled: true } },
    }))
    const svc = makeSvc()

    // 换一批 override（my-ovr 被删除、换成 ovr-2）→ my-ovr 剔除、gpt-4o 保留
    await svc.setProvider('openai', { models: [{ id: 'ovr-2', name: 'OVR2', enabled: true }] })

    expect(readExtrasRaw().openai).toEqual({
      modelStates: { 'gpt-4o': { enabled: false }, 'ovr-2': { enabled: true } },
    })
  })
})
// ══ S3: setProvider remoteSource 落 providers.json extras（remote-config 域 1）════════════════════════════════════════

describe('S3: setProvider remoteSource 标记落盘（QuickSetup 从 taiji 清单创建时回传）', () => {
  it('payload 回传 remoteSource → extras.remoteSource 落盘；重保存不回传不丢标记', async () => {
    writeModelsJson({ 'relay-provider': { apiKey: 'sk-a', baseUrl: 'https://relay.example.com' } })
    const svc = makeSvc()

    await svc.setProvider('relay-provider', { apiKey: 'sk-a', remoteSource: 'taiji-relay' })
    expect(readExtrasRaw()['relay-provider']).toMatchObject({ remoteSource: 'taiji-relay' })

    // 重保存不回传 = 不动（语义同 persistAuthMethod：既有标记保留，远程模型热更新判据不丢）
    await svc.setProvider('relay-provider', { apiKey: 'sk-b' })
    expect(readExtrasRaw()['relay-provider']).toMatchObject({ remoteSource: 'taiji-relay' })
  })

  it('extrasStore 未注入 + 回传 remoteSource → warn 丢弃（宁丢不写错位，生产恒注入）', async () => {
    writeModelsJson({ 'relay-provider': { apiKey: 'sk-a' } })
    const svc = new ConfigService('/tmp/project', configStore, undefined, undefined, undefined, stubResolver)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await svc.setProvider('relay-provider', { apiKey: 'sk-a', remoteSource: 'taiji-relay' })

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('remoteSource dropped for relay-provider'))
    warn.mockRestore()
    expect(readExtrasRaw()).toEqual({})
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-extras-store', () => {
// [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
const storeDirs: string[] = []
beforeEach(() => {
  dir_m2 = mkdtempSync(join(tmpdir(), 'provider-extras-store-'))
  storeDirs.push(dir_m2)
  mkdirSync(join(dir_m2, 'config'), { recursive: true })
  file = join(dir_m2, 'config', 'providers.json')
  store = new TaijiProviderStore(file)
})
afterAll(() => {
  for (const d of storeDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('TaijiProviderStore', () => {
  it('文件不存在时 readAll 返回空对象且不落盘文件（读路径无副作用）', async () => {
    expect(store.readAllSync()).toEqual({})
    expect(existsSync(file)).toBe(false)
  })

  it('文件不存在时 getExtras 返回 undefined', async () => {
    expect(store.getExtrasSync('zai-coding-cn')).toBeUndefined()
  })

  it('modify 写入后 getExtras/readAll 读回完整数据（含 cookieSet/apiKeySet/modelStates）', async () => {
    await store.modify('zai-coding-cn', () => ({
      authMethod: 'api_key',
      quota: { fetcher: 'zhipu', enabled: true, cookieSet: false, apiKeySet: true },
      modelStates: { 'glm-5.2': { enabled: false } },
    }))
    expect(store.getExtrasSync('zai-coding-cn')).toEqual({
      authMethod: 'api_key',
      quota: { fetcher: 'zhipu', enabled: true, cookieSet: false, apiKeySet: true },
      modelStates: { 'glm-5.2': { enabled: false } },
    })
    const all = store.readAllSync()
    expect(Object.keys(all)).toEqual(['zai-coding-cn'])
  })

  it('modify 不同 provider 互不覆盖', async () => {
    await store.modify('a', () => ({ authMethod: 'api_key' }))
    await store.modify('b', () => ({ authMethod: 'oauth' }))
    expect((store.getExtrasSync('a'))?.authMethod).toBe('api_key')
    expect((store.getExtrasSync('b'))?.authMethod).toBe('oauth')
  })

  it('并发 modify 同一文件：锁互斥，后到者 fail-fast（ELOCKED），文件无交错', async () => {
    const store = new TaijiProviderStore(file)
    // 锁契约 = 互斥 + fail-fast（不重试不等待，ADR-0190）：两个并发 RMW 恰一个进入
    // 临界区，另一个立即抛 ELOCKED；文件最终状态 = 成功方的完整写入（两写入不同字段，
    // 两者字段同时存在即交错，构造上不可能）
    const results = await Promise.allSettled([
      store.modify('shared', current => ({ ...current, authMethod: 'api_key' })),
      store.modify('shared', current => ({ ...current, quota: { enabled: true } })),
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'ELOCKED' })
    const kept = store.getExtrasSync('shared')
    if (kept && 'authMethod' in kept) {
      expect(kept).toEqual({ authMethod: 'api_key' })
    } else {
      expect(kept).toEqual({ quota: { enabled: true } })
    }
    // 串行调用不受锁竞争影响：10 个 modify 各写一个 modelState 条目，全部保留
    for (let i = 0; i < 10; i++) {
      await store.modify('chaos', current => ({
        ...current,
        modelStates: { ...current?.modelStates, [`m${i}`]: { enabled: i % 2 === 0 } },
      }))
    }
    expect(Object.keys((store.getExtrasSync('chaos'))?.modelStates ?? {})).toHaveLength(10)
  })

  it('不同 provider 逐个 modify：全部保留（同一文件锁串行调用）', async () => {
    const store = new TaijiProviderStore(file)
    // 锁是文件级（providers.json.lock）：同文件所有 modify 互斥，并发调用需串行发起
    for (let i = 0; i < 10; i++) {
      await store.modify(`p${i}`, () => ({ quota: { enabled: true, fetcher: `f${i}` } }))
    }
    const all = store.readAllSync()
    expect(Object.keys(all)).toHaveLength(10)
    expect(all.p3?.quota?.fetcher).toBe('f3')
  })

  it('delete 删除条目且幂等；文件不存在时不落盘 providers.json', async () => {
    await store.modify('a', () => ({ authMethod: 'api_key' }))
    await store.delete('a')
    expect(store.getExtrasSync('a')).toBeUndefined()

    // 幂等：条目已不存在再删不抛错、不写盘
    await store.delete('a')
    await store.delete('never-existed')
    expect(store.getExtrasSync('a')).toBeUndefined()

    // 文件不存在时 delete 不落盘（对齐 AuthStorage.remove 语义）
    const freshDir = mkdtempSync(join(tmpdir(), 'provider-extras-store-fresh-'))
    try {
      const freshFile = join(freshDir, 'config', 'providers.json')
      await new TaijiProviderStore(freshFile).delete('x')
      expect(existsSync(freshFile)).toBe(false)
    } finally {
      rmSync(freshDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('损坏容错：非法 JSON → readAll 返回空 + 备份为 providers.json.corrupt-<ts>', async () => {
    writeFileSync(file, '{ not valid json', 'utf-8')
    expect(store.readAllSync()).toEqual({})
    // 备份文件生成（quarantine 是 rename 语义：坏文件移走，原位置恢复可写）
    const corruptions = readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))
    expect(corruptions).toHaveLength(1)
    // 隔离后原文件已移走，后续 modify 正常重建
    await store.modify('a', () => ({ authMethod: 'api_key' }))
    expect(store.getExtrasSync('a')).toMatchObject({ authMethod: 'api_key' })
  })

  it('损坏容错：version 非 1（未来格式）→ 按空配置 + 隔离备份', async () => {
    writeFileSync(file, JSON.stringify({ version: 2, providers: { x: { authMethod: 'api_key' } } }), 'utf-8')
    expect(store.readAllSync()).toEqual({})
    const corruptions = readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))
    expect(corruptions).toHaveLength(1)
  })

  it('损坏容错：结构不匹配（providers 非对象）→ 按空配置 + 隔离备份', async () => {
    writeFileSync(file, JSON.stringify({ version: 1, providers: 'not-an-object' }), 'utf-8')
    expect(store.readAllSync()).toEqual({})
    expect(readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))).toHaveLength(1)
  })

  it('损坏容错：providers 为 null → 按空配置 + 隔离备份（typeof null === "object" 不得穿透校验）', async () => {
    // round 1 review must-fix #5：null 穿透校验会让 readAll 返回 providers:null，
    // 消费方对 null 赋值直接 TypeError 且无隔离自愈
    writeFileSync(file, JSON.stringify({ version: 1, providers: null }), 'utf-8')
    expect(store.readAllSync()).toEqual({})
    expect(readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))).toHaveLength(1)
  })

  it('损坏容错：providers 为数组 → 按空配置 + 隔离备份 + 后续 modify 可写回（typeof [] === "object" 不得穿透校验）', async () => {
    // round 2 review must-fix：数组形态穿透校验后 readAllSync 返回数组，modify 表面成功
    // 但 JSON.stringify 丢弃数组上的字符串键属性 → 写盘静默丢失、文件永久停留损坏形态
    writeFileSync(file, JSON.stringify({ version: 1, providers: [] }), 'utf-8')
    expect(store.readAllSync()).toEqual({})
    expect(readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))).toHaveLength(1)
    // 隔离（rename）后原位置恢复可写，modify 正常重建且读回一致
    await store.modify('a', () => ({ authMethod: 'api_key' }))
    expect(store.getExtrasSync('a')).toMatchObject({ authMethod: 'api_key' })
  })

  it('损坏容错：条目级 null（providers 含 null 值）→ 按空配置 + 隔离备份', async () => {
    // round 2 review suggestion：{"foo": null} 穿透后 getExtrasSync('foo') 返回 null，
    // 与签名 ProviderExtras | undefined 失实，消费方 !== undefined 判定被 null 欺骗
    writeFileSync(file, JSON.stringify({ version: 1, providers: { foo: null, bar: { authMethod: 'api_key' } } }), 'utf-8')
    expect(store.readAllSync()).toEqual({})
    expect(readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))).toHaveLength(1)
  })

  it('空文件内容按空配置处理（不触发隔离）', async () => {
    writeFileSync(file, '', 'utf-8')
    // 空串 JSON.parse 抛错 → 走隔离路径？——JSON.parse('') throws → 隔离 + 空。
    // 语义上空文件等同未初始化，隔离后按空继续（与 AuthStorage 空文件按空不同：
    // providers.json 是 taiji 自有文件（原子写保证非空），空文件只可能来自外部干预，隔离留证）
    expect(store.readAllSync()).toEqual({})
  })

  describe('A1 读写往返（scopedModels）', () => {
    it('modifyScopedModels 写入 → getScopedModels 读回一致', async () => {
      const models = ['openai/gpt-4o', 'anthropic/claude-opus-4-5', 'deepseek/deepseek-v3']
      await store.modifyScopedModels(() => models)
      expect(store.getScopedModelsSync()).toEqual(models)
    })

    it('字段缺失时 getScopedModels 返回 []（文件不存在）', () => {
      expect(store.getScopedModelsSync()).toEqual([])
    })

    it('字段缺失时 getScopedModels 返回 []（providers.json 存在但无 scopedModels 字段）', async () => {
      await store.modify('a', () => ({ authMethod: 'api_key' }))
      expect(store.getScopedModelsSync()).toEqual([])
    })

    it('modifyScopedModels 读取闭包参数为当前值', async () => {
      await store.modifyScopedModels(() => ['openai/gpt-4o'])
      const result = await store.modifyScopedModels((cur) => [...cur, 'anthropic/claude-sonnet-4'])
      expect(result).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
    })
  })

  describe('A2 非法容错（scopedModels）', () => {
    it('非数组 scopedModels → getScopedModels 返回 []、providers 域不受影响', async () => {
      // 手写 providers.json：scopedModels 为字符串（非法），providers 有有效数据
      writeFileSync(file, JSON.stringify({
        version: 1,
        providers: { 'openai': { authMethod: 'api_key' } },
        scopedModels: 'not-an-array',
      }, null, 2), 'utf-8')
      expect(store.getScopedModelsSync()).toEqual([])
      expect(store.readAllSync()).toEqual({ 'openai': { authMethod: 'api_key' } })
    })

    it('非数组 scopedModels（number）→ getScopedModels 返回 []', async () => {
      writeFileSync(file, JSON.stringify({
        version: 1,
        providers: {},
        scopedModels: 42,
      }, null, 2), 'utf-8')
      expect(store.getScopedModelsSync()).toEqual([])
    })

    it('含非法条目（不含/分隔符）→ 过滤掉非法条目并 log warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        writeFileSync(file, JSON.stringify({
          version: 1,
          providers: {},
          scopedModels: ['openai/gpt-4o', 'invalid-no-slash', 'anthropic/claude-sonnet-4'],
        }, null, 2), 'utf-8')
        expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
        expect(warnSpy).toHaveBeenCalledWith(
          '[provider-extras-store] scopedModels: invalid entry format (expected provider/modelId):',
          'invalid-no-slash',
        )
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('含非 string 条目 → 过滤掉并 log warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        writeFileSync(file, JSON.stringify({
          version: 1,
          providers: {},
          scopedModels: ['openai/gpt-4o', 123, null, 'anthropic/claude-sonnet-4'],
        }, null, 2), 'utf-8')
        expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
        expect(warnSpy).toHaveBeenCalledWith(
          '[provider-extras-store] scopedModels: non-string entry filtered out:',
          123,
        )
        expect(warnSpy).toHaveBeenCalledWith(
          '[provider-extras-store] scopedModels: non-string entry filtered out:',
          null,
        )
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('scopedModels 非法时 providers 域数据完全不受影响', async () => {
      writeFileSync(file, JSON.stringify({
        version: 1,
        providers: {
          'openai': { authMethod: 'api_key', modelStates: { 'gpt-4o': { enabled: true } } },
          'anthropic': { authMethod: 'oauth' },
        },
        scopedModels: { not: 'array' },
      }, null, 2), 'utf-8')
      expect(store.readAllSync()).toEqual({
        'openai': { authMethod: 'api_key', modelStates: { 'gpt-4o': { enabled: true } } },
        'anthropic': { authMethod: 'oauth' },
      })
    })
  })

  describe('A3 去重保序（读侧 sanitize 收敛，写侧不改写）', () => {
    it('写入 [] 后文件中 scopedModels 字段保留为空数组', async () => {
      await store.modifyScopedModels(() => ['openai/gpt-4o'])
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o'])

      await store.modifyScopedModels(() => [])
      expect(store.getScopedModelsSync()).toEqual([])

      // 验证文件中 scopedModels 字段保留（非 undefined/缺失）
      const { readFileSync: rf } = await import('node:fs')
      const raw = JSON.parse(rf(file, 'utf-8'))
      expect(raw.scopedModels).toEqual([])
      // key 存在于 JSON 中
      expect('scopedModels' in raw).toBe(true)
    })

    it('写入含重复条目时读取去重保序（读侧 sanitize 首见保留，防 aggregateModels 输出重复模型）', async () => {
      const models = ['openai/gpt-4o', 'openai/gpt-4o', 'anthropic/claude-sonnet-4']
      await store.modifyScopedModels(() => models)
      // 写侧不去重（文件原样保留写入值），读侧唯一入口 sanitizeScopedModels 去重
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
    })
  })

  describe('A4 与 per-provider modify 串行安全', () => {
    it('modifyScopedModels 与 modify 同一文件先后调用，无丢更新', async () => {
      const store = new TaijiProviderStore(file)
      // 先写入初始数据
      await store.modifyScopedModels(() => ['openai/gpt-4o'])
      await store.modify('openai', () => ({ authMethod: 'api_key' }))

      // 同一文件锁串行调用：scopedModels 写入 + per-provider 写入，后者在锁内重读
      // 到前者结果，互不覆盖
      await store.modifyScopedModels((cur) => [...cur, 'anthropic/claude-sonnet-4'])
      await store.modify('anthropic', () => ({ authMethod: 'oauth' }))

      // 两者都成功保留
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4'])
      expect(store.getExtrasSync('openai')).toEqual({ authMethod: 'api_key' })
      expect(store.getExtrasSync('anthropic')).toEqual({ authMethod: 'oauth' })
    })

    it('多次 modifyScopedModels + 多次 modify 混合调用，最终状态一致', async () => {
      const store = new TaijiProviderStore(file)
      // 20 次混合操作：10 个 modifyScopedModels 追加 + 10 个 modify 写入不同 provider
      for (let i = 0; i < 10; i++) {
        await store.modifyScopedModels((cur) => [...cur, `provider-${i}/model-${i}`])
        await store.modify(`provider-${i}`, () => ({ authMethod: 'api_key' as const }))
      }

      // scopedModels 有 10 个条目（追加序）
      const scoped = store.getScopedModelsSync()
      expect(scoped).toHaveLength(10)
      expect(scoped.every(m => /^provider-\d+\/model-\d+$/.test(m))).toBe(true)

      // 10 个 provider 的 extras 都保留
      for (let i = 0; i < 10; i++) {
        expect(store.getExtrasSync(`provider-${i}`)).toEqual({ authMethod: 'api_key' })
      }
    })

    it('先 modify 后 modifyScopedModels 基于最新文件读取', async () => {
      await store.modify('openai', () => ({ authMethod: 'api_key' }))
      await store.modifyScopedModels(() => ['openai/gpt-4o'])

      // 再次 modify 不会丢失 scopedModels
      await store.modify('openai', (cur) => ({ ...cur, quota: { enabled: true } }))
      expect(store.getScopedModelsSync()).toEqual(['openai/gpt-4o'])
      expect(store.getExtrasSync('openai')).toEqual({ authMethod: 'api_key', quota: { enabled: true } })
    })
  })

  describe('crash 残留自愈（round 1 review SUGGESTION）', () => {
    // 残留形态依据 mkdir 锁协议（与 proper-lockfile 4.1.2 磁盘协议同构）：
    // - 锁「文件」实为 mkdir 创建的目录，持有进程 crash 未 release 时残留 `.lock` 目录。
    //   无 stale 时间阈值判死夺取（ADR-0190）：即便锁目录 mtime 早已过期，后来者也不自动
    //   接管——fail-fast 附恢复指引，恢复 = 人工删除锁目录后重试。
    // - atomicWrite 崩溃在 rename 前残留 tmp（RT-3#9 起默认 tmp 名含 pid+序号，名字唯一）
    //   → 后续写入不再「覆写消费」旧 tmp（固定名时代的伪自愈）；孤儿 tmp 是惰性垃圾，
    //   绝不污染正式文件读写，回收归启动期清扫家族（本用例锁定数据完好这一安全属性）。
    it('残留 tmp + 崩溃遗留 .lock → readAll 数据完好；写路径 fail-fast 指引人工删锁，删锁后写入恢复', async () => {
      writeFileSync(file, JSON.stringify({ version: 1, providers: { legacy: { authMethod: 'api_key' } } }, null, 2), 'utf-8')
      // atomicWrite 崩溃在 rename 前：半写 tmp 残留（内容必须是外部半写垃圾，不得污染正式文件）。
      // 用真实孤儿形态（pid+序号名）模拟；另留一个旧版固定 `.tmp` 形态（历史残留）。
      writeFileSync(`${file}.tmp_${process.pid}-7`, '{"version":1,"providers":{"half-written":{}}}', 'utf-8')
      writeFileSync(`${file}.tmp`, '{"version":1,"providers":{"legacy-fixed-name":{}}}', 'utf-8')
      // 持有进程 crash：.lock 目录残留，mtime 回拨 60s——即便锁早已陈旧也不被自动接管
      mkdirSync(`${file}.lock`)
      const staleTime = new Date(Date.now() - 60_000)
      utimesSync(`${file}.lock`, staleTime, staleTime)

      // 读路径不持锁：既有数据完好（tmp 半写内容未泄漏进正式文件）
      expect(store.readAllSync()).toEqual({ legacy: { authMethod: 'api_key' } })

      // 写路径：锁冲突 fail-fast，错误附恢复指引（不静默、不接管、不等待）
      await expect(store.modify('new-entry', () => ({ quota: { enabled: true } }))).rejects.toThrow(
        /写锁获取失败：锁被占用.*恢复指引：稍后重试/,
      )
      // fail-fast 零写入：new-entry 未落盘，既有数据原样
      expect(store.getExtrasSync('new-entry')).toBeUndefined()

      // 人工按恢复指引删除锁目录后写入恢复；孤儿 tmp 不入正式文件（数据断言覆盖），
      // 亦不被写入消费（名字唯一）——仍留盘等待启动期回收家族
      rmSync(`${file}.lock`, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      await store.modify('new-entry', () => ({ quota: { enabled: true } }))

      expect(store.getExtrasSync('legacy')).toEqual({ authMethod: 'api_key' })
      expect(store.getExtrasSync('new-entry')).toEqual({ quota: { enabled: true } })
      expect(existsSync(`${file}.lock`)).toBe(false)
      expect(JSON.parse(readFileSync(file, 'utf-8')).providers['half-written']).toBeUndefined()
    })

    it('持锁期间 .lock 目录被外部替换为普通文件 → release 递归删除静默清场、modify 结果仍返回', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const result = await store.modify('a', () => {
          // fn 在锁内同步执行：锁目录现含属主记录 owner.json（file-lock BG3-01 起），
          // 旧版「rmdir 清目录→写文件→release 撞 ENOTDIR→warn」路径随释放改为
          // 递归删除（容忍 ENOENT）而不存在——目录被换成文件同样被静默清除
          rmSync(`${file}.lock`, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
          writeFileSync(`${file}.lock`, 'tampered', 'utf-8')
          return { authMethod: 'api_key' }
        })
        expect(result).toEqual({ authMethod: 'api_key' })
        expect(warnSpy).not.toHaveBeenCalled()
        expect(existsSync(`${file}.lock`)).toBe(false)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('A5 routes 域（provider-aggregation U1：读侧损坏隔离呈报 + RMW 往返）', () => {
    /** 合法路由条目（shared isValidRoute 全字段合法：id kebab-case / name 非空 / 端点 ≥1）。 */
    const validRoute: AggregationRoute = {
      id: 'work-route',
      name: '工作路由',
      modelId: 'work-route',
      enabled: true,
      mode: 'advanced',
      members: [{ id: 'm1', providerId: 'p1', modelId: 'model-1', type: 'none' }],
      specials: [],
    }

    function corruptFiles(): string[] {
      return readdirSync(join(dir_m2, 'config')).filter(f => f.startsWith('providers.json.corrupt-'))
    }

    it('键缺失 = 空域：文件不存在与无 routes 键两形态下 getAggregationRoutesSync 返回 []', async () => {
      // 文件不存在（读路径不落盘文件）
      expect(store.getAggregationRoutesSync()).toEqual([])
      expect(existsSync(file)).toBe(false)
      // 文件在但无 routes 键（向后兼容，不迁移不报错）
      await store.modify('a', () => ({ authMethod: 'api_key' }))
      expect(store.getAggregationRoutesSync()).toEqual([])
      expect(store.getAggregationRoutesWithDiagnosticsSync().quarantine).toBeUndefined()
    })

    it('modifyAggregationRoutes RMW 往返：写入 → 读回一致；闭包参数为当前全集', async () => {
      const result = await store.modifyAggregationRoutes(() => [validRoute])
      expect(result).toEqual([validRoute])
      expect(store.getAggregationRoutesSync()).toEqual([validRoute])
      // RMW：闭包拿到的是当前全集（追加形态验证）
      const appended = await store.modifyAggregationRoutes(cur => [
        ...cur,
        { ...validRoute, id: 'night-route', name: '夜间路由', modelId: 'night-route' },
      ])
      expect(appended).toHaveLength(2)
      expect(store.getAggregationRoutesSync().map(r => r.id)).toEqual(['work-route', 'night-route'])
    })

    it('空数组也落全形态键 {version:1, routes:[]}（显式空域，写侧不回删键）', async () => {
      await store.modifyAggregationRoutes(() => [])
      const raw = JSON.parse(readFileSync(file, 'utf-8')) as { routes?: { version: number; routes: unknown[] } }
      expect(raw.routes).toEqual({ version: 1, routes: [] })
      expect(store.getAggregationRoutesSync()).toEqual([])
    })

    it('routes 段损坏 → 整文件隔离（.corrupt-<ts> 副本生成）+ 路由域读空 + 呈报 quarantine', async () => {
      // 非法 routes 段：条目缺 name（isValidRoute 判损坏——schema 必填字段的隔离重演）
      const invalidRoutes = {
        version: 1,
        routes: [{
          id: 'broken-route', modelId: 'broken-route', enabled: true, mode: 'simple',
          members: [{ id: 'm1', providerId: 'p1', modelId: 'model-1', type: 'none' }], specials: [],
        }],
      }
      writeFileSync(file, JSON.stringify({ version: 1, providers: { a: { authMethod: 'api_key' } }, routes: invalidRoutes }), 'utf-8')
      // 呈报读取必须先行（隔离是 rename 语义且读路径无缓存：首次读取消费坏文件并返回
      // quarantine；文件移走后的后续读取 = 空域、quarantine undefined）
      const { routes, quarantine } = store.getAggregationRoutesWithDiagnosticsSync()
      expect(routes).toEqual([])
      expect(quarantine?.corrupted).toBe(true)
      // .corrupt-<ts> 副本生成（取证留盘）+ 副本路径进呈报
      const corruptions = corruptFiles()
      expect(corruptions).toHaveLength(1)
      expect(quarantine?.corruptedFilePath).toBe(join(dir_m2, 'config', corruptions[0]!))
      // 隔离后原文件已移走：后续路由域读取 = 空域且不再呈报
      expect(store.getAggregationRoutesSync()).toEqual([])
      expect(store.getAggregationRoutesWithDiagnosticsSync().quarantine).toBeUndefined()
    })

    it('文件级损坏（非法 JSON）同样使路由域呈报「已隔离」（routes 段没入坏文件）', () => {
      writeFileSync(file, '{ not valid json', 'utf-8')
      const { routes, quarantine } = store.getAggregationRoutesWithDiagnosticsSync()
      expect(routes).toEqual([])
      expect(quarantine?.corrupted).toBe(true)
      expect(corruptFiles()).toHaveLength(1)
    })

    it('合法 routes 段与 providers 域混存往返：两域互不干扰', async () => {
      await store.modify('a', () => ({ authMethod: 'api_key' }))
      await store.modifyAggregationRoutes(() => [validRoute])
      expect(store.getExtrasSync('a')).toEqual({ authMethod: 'api_key' })
      expect(store.getAggregationRoutesSync()).toEqual([validRoute])
      // routes 写不丢 providers 域；providers 写不丢 routes 域（RMW 锁内重读全文件）
      await store.modify('b', () => ({ authMethod: 'oauth' }))
      await store.modifyAggregationRoutes(cur => cur.filter(r => r.id !== 'work-route'))
      expect(store.getExtrasSync('a')).toEqual({ authMethod: 'api_key' })
      expect(store.getExtrasSync('b')).toEqual({ authMethod: 'oauth' })
      expect(store.getAggregationRoutesSync()).toEqual([])
    })
  })
})
});
});

// ======================================================================
// ← config-bundle.test.ts
// ======================================================================

function mockWs() {
  return { send: vi.fn(), readyState: 1 } as unknown as Parameters<SettingsMessageHandler['handleSettingsMessage']>[1]
}


/**
 * 构造仅满足 config.detectSources case 所需的最小 ctx。
 * 其余字段用 vi.fn() 占位以满足类型（handleSettingsMessage 只在 detectSources 分支用到 reply/configService）。
 */
function mockContext(detectSourcesResult: SourceDetectResult[]): SettingsHandlerContext {
  return {
    reply: vi.fn(),
    send: vi.fn(),
    sendError: vi.fn(),
    configService: {
      detectSources: vi.fn(() => detectSourcesResult),
    } as unknown as SettingsHandlerContext['configService'],
    sessionService: {} as SettingsHandlerContext['sessionService'],
    modelService: {} as SettingsHandlerContext['modelService'],
    skillRegistry: {} as SettingsHandlerContext['skillRegistry'],
    projectRoot: '/tmp/project',
    nextPushId: vi.fn(() => 'push-1'),
    broadcast: vi.fn(),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    connectionTester: new ModelConnectionTester(),
  } as unknown as SettingsHandlerContext
}


function msg(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}


// ======================================================================
// ← src/services/__tests__/config-provider-import.test.ts
// ======================================================================

// ── mock helpers ─────────────────────────────────────────────

function mockWs_m2() {
  return { send: vi.fn(), readyState: 1 } as unknown as Parameters<SettingsMessageHandler['handleSettingsMessage']>[1]
}


/**
 * 构造满足 preview/apply case 所需的最小 ctx。
 * previewImportProviders / applyImportProviders 是 vi.fn()，各 test 用 mockReturnValue 覆盖返回值。
 */
function mockContext_m2(): SettingsHandlerContext {
  return {
    reply: vi.fn(),
    send: vi.fn(),
    sendError: vi.fn(),
    configService: {
      previewImportProviders: vi.fn(),
      // applyImportProviders 后 handler 调 getDefaultModel（重选 default + 广播 config.defaults），mock 补全
      getDefaultModel: vi.fn(() => null),
      applyImportProviders: vi.fn(),
      // D9：导入成功后 handler fire-and-forget 调 refreshProviderCatalogs（完成后二次广播），
      // mock 缺失会 TypeError 拖垮 handler 成功分支
      refreshProviderCatalogs: vi.fn().mockResolvedValue({ refreshed: [], failed: [] }),
    } as unknown as SettingsHandlerContext['configService'],
    sessionService: {} as SettingsHandlerContext['sessionService'],
    modelService: {} as SettingsHandlerContext['modelService'],
    skillRegistry: {} as SettingsHandlerContext['skillRegistry'],
    projectRoot: '/tmp/project',
    nextPushId: vi.fn(() => 'push-1'),
    broadcast: vi.fn(),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    connectionTester: new ModelConnectionTester(),
  } as unknown as SettingsHandlerContext
}


function msg_m2(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}


// ======================================================================
// ← src/services/__tests__/config-service-catalog-overlay.test.ts
// ======================================================================

const GENERATED_AT = (builtinData as { catalogGeneratedAt?: number }).catalogGeneratedAt ?? 0


let dataDir: string


function makeService(opts: { models?: ConfigModelsConfig['providers']; authIds?: string[] } = {}): ConfigService {
  const store = {
    readModels: vi.fn(() => ({ providers: opts.models ?? {} })),
    getEnabledModels: vi.fn(() => []),
  } as unknown as IConfigStore
  const auth = {
    listCredentialIds: vi.fn(() => opts.authIds ?? []),
    get: vi.fn(async () => undefined),
    hasCredentialSync: vi.fn(() => true),
    // resolver 同步判定读条目内容（RX2-01 收口）：与 listCredentialIds 同源生成可用条目
    getAllSync: vi.fn(() => Object.fromEntries((opts.authIds ?? []).map(id => [id, { type: 'api_key', key: 'k' }]))),
  } as unknown as Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'set' | 'hasCredentialSync' | 'listCredentialIds' | 'getAllSync'>
  // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（同源于上方 auth/store mock）
  const resolver = new ProviderCredentialResolver({
    authService: { getCredential: async () => undefined },
    authStorage: auth,
    configStore: store,
  })
  return new ConfigService('/tmp/project', store, auth, undefined, undefined, resolver)
}


function writeOwnCache(entries: unknown): void {
  writeFileSync(join(dataDir, 'provider-catalog-overlay.json'), JSON.stringify({ version: 1, entries }))
}


// ======================================================================
// ← src/services/__tests__/extension-load-dedupe.test.ts
// ======================================================================

// 测试包名必须是非 builtin 包：builtin（mandatory-extensions.json SSOT）中的 infrastructure
// 级（pi-session-reader 等 3 包）不可禁（disabled 记录无效、强加载），「受管版 disabled 占位」
// 语义只适用于 user/feature 级扩展。pi-vision 不在 builtin 清单。
const EXT_NAME = '@zhushanwen/pi-vision'


/** 写一个有效 pi extension 的 package.json（keywords 含 pi-package）。 */
function writeExtensionPkg(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      keywords: ['pi-package'],
      peerDependencies: { 'pi-coding-agent': '^0.82.0' },
    }),
    'utf-8',
  )
}


/** 构造 discovery 目录下的扩展（复刻 ~/.pi/agent/extensions 平铺布局：子目录 = 一个扩展）。 */
function writeDiscoveryExtension(discoveryRoot: string, leafName: string, name: string): string {
  const dir = join(discoveryRoot, leafName)
  writeExtensionPkg(dir, name)
  writeFileSync(join(dir, 'index.ts'), 'export const tools = []\n', 'utf-8')
  return dir
}


function createMockInstaller(): IInstaller {
  return {
    installNpm: vi.fn().mockResolvedValue(undefined),
    uninstallNpm: vi.fn().mockResolvedValue(undefined),
    installDeps: vi.fn().mockResolvedValue({ failed: [] }),
    installGit: vi.fn().mockResolvedValue(undefined),
    getLatestVersion: vi.fn().mockResolvedValue('1.0.0'),
  }
}


interface Fixture {
  service: ExtensionService
  /** npm 安装目录下的扩展路径（settings 源定位） */
  npmPkgDir: string
  /** discovery 物理目录（按 opts.discoveryDirs 下标） */
  discoveryDirs: string[]
  root: string
}


/** 注册的临时根目录，afterEach 统一清理。 */
const registeredRoots: string[] = []


/**
 * 构造 ExtensionService fixture：真实 ExtensionResolver + 真实 tmpdir 文件系统。
 * - settings.json 写入 packages[]（经 setSettingsPath 指向，模拟 settings 源）
 * - npmDir 下构造 node_modules/<pkg>（settings 源定位的 npm 安装版）
 * - discoveryDirs 按下标创建物理目录（getExtensionDirs 返回）
 */
function setup(opts: { discoveryDirs: string[]; packages: string[]; disabled: string[] }): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'ext-dedupe-'))
  registeredRoots.push(root)
  const settingsDir = join(root, 'settings')
  const npmDir = join(root, 'npm')

  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ packages: opts.packages }), 'utf-8')
  setSettingsPath(join(settingsDir, 'settings.json'))

  const discoveryDirs = opts.discoveryDirs.map((_, i) => join(root, `discovery-${i}`))
  for (const d of discoveryDirs) mkdirSync(d, { recursive: true })

  const npmPkgDir = join(npmDir, 'node_modules', EXT_NAME)
  if (opts.packages.includes(`npm:${EXT_NAME}`)) {
    writeExtensionPkg(npmPkgDir, EXT_NAME)
  }

  const service = new ExtensionService({
    settingsDir,
    projectRoot: root,
    packaged: false,
    installer: createMockInstaller(),
    resolver: new ExtensionResolver({ npmDir, settingsDir }),
    extensionSettings: {
      getPackages: () => opts.packages,
      getDisabled: () => opts.disabled,
      getAutoUpgrade: () => [],
      addPackage: vi.fn().mockResolvedValue(undefined),
      removePackage: vi.fn().mockResolvedValue(undefined),
      setEnabled: vi.fn().mockResolvedValue(undefined),
      setAutoUpgrade: vi.fn().mockResolvedValue(undefined),
    } as unknown as IExtensionSettings,
    configStore: { getExtensionDirs: () => discoveryDirs } as unknown as IConfigStore,
    extensionsDir: join(root, 'extensions'),
    npmDir,
    tmpDir: join(root, 'tmp'),
  })

  return { service, npmPkgDir, discoveryDirs, root }
}


// ======================================================================
// ← src/services/__tests__/llm-retry-config.test.ts
// ======================================================================

const VALID = { enabled: true, maxRetries: 3, baseDelayMs: 2000 }

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-detect-sources', () => {
// ── tests ────────────────────────────────────────────────────

describe('config.detectSources WS round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reply config.sourcesDetected，payload.sources 是数组（含检测项）', async () => {
    const detected: SourceDetectResult[] = [
      { source: 'claude', installed: true, dir: '/h/.claude/skills', skillCount: 2, agentCount: 1 },
      { source: 'codex', installed: false, dir: '/h/.codex/skills' },
      { source: 'pi', installed: true, dir: '/h/.pi/agent/skills', skillCount: 0 },
      { source: 'zcode', installed: false, dir: '/h/.zcode/skills' },
    ]
    const ctx = mockContext(detected)
    const handler = new SettingsMessageHandler(ctx)

    const handled = await handler.handleSettingsMessage(msg('config.detectSources', {}), mockWs())

    expect(handled).toBe(true)
    expect(ctx.configService.detectSources).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(
      mockWs() && expect.anything(),  // ws（不深比对象身份）
      'msg-1',
      'config.sourcesDetected',
      { sources: detected },
    )
  })

  it('无源安装时仍 reply 空数组（不报错）', async () => {
    const detected: SourceDetectResult[] = [
      { source: 'claude', installed: false, dir: '/h/.claude/skills' },
      { source: 'codex', installed: false, dir: '/h/.codex/skills' },
      { source: 'pi', installed: false, dir: '/h/.pi/agent/skills' },
      { source: 'zcode', installed: false, dir: '/h/.zcode/skills' },
    ]
    const ctx = mockContext(detected)
    const handler = new SettingsMessageHandler(ctx)

    await handler.handleSettingsMessage(msg('config.detectSources', {}), mockWs())

    const replyCall = vi.mocked(ctx.reply).mock.calls[0]
    expect(replyCall[2]).toBe('config.sourcesDetected')
    expect(replyCall[3]).toEqual({ sources: detected })
    expect((replyCall[3] as { sources: unknown[] }).sources).toHaveLength(4)
  })

  it('reply 的 sources 内容与 configService.detectSources 返回值一致', async () => {
    const detected: SourceDetectResult[] = [
      { source: 'claude', installed: true, dir: '/h/.claude/skills', skillCount: 5, agentCount: 3 },
    ]
    const ctx = mockContext(detected)
    const handler = new SettingsMessageHandler(ctx)

    await handler.handleSettingsMessage(msg('config.detectSources', {}, 'abc-123'), mockWs())

    // reply 第 4 参（payload）与 detectSources 返回值同构
    const payload = vi.mocked(ctx.reply).mock.calls[0][3] as { sources: SourceDetectResult[] }
    expect(payload.sources).toBe(detected)
    // id 透传正确
    expect(vi.mocked(ctx.reply).mock.calls[0][1]).toBe('abc-123')
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-provider-import', () => {
// ── tests ────────────────────────────────────────────────────

describe('config.previewImportProviders / config.applyImportProviders WS round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('T8: preview {source:pi} → reply config.providersPreviewed，importId 非空 + providers 是数组', async () => {
    const ctx = mockContext_m2()
    const preview: ProviderImportPreview = {
      source: 'pi',
      providers: [
        {
          id: 'deepseek-router',
          name: 'deepseek-router',
          protocol: 'anthropic-messages',
          modelCount: 2,
          apiKeyExtracted: true,
          credentialType: 'plaintext',
          conflict: 'none',
          warnings: [],
        },
      ],
    }
    vi.mocked(ctx.configService.previewImportProviders).mockReturnValue({
      importId: 'import-uuid-123',
      preview,
    })
    const handler = new SettingsMessageHandler(ctx)

    const handled = await handler.handleSettingsMessage(msg_m2('config.previewImportProviders', { source: 'pi' }), mockWs_m2())

    expect(handled).toBe(true)
    expect(ctx.configService.previewImportProviders).toHaveBeenCalledWith('pi')
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.anything(),
      'msg-1',
      'config.providersPreviewed',
      { importId: 'import-uuid-123', preview },
    )
    // payload 形状断言
    const payload = vi.mocked(ctx.reply).mock.calls[0][3] as { importId: string; preview: ProviderImportPreview }
    expect(payload.importId).toBe('import-uuid-123')
    expect(Array.isArray(payload.preview.providers)).toBe(true)
    expect(payload.preview.providers).toHaveLength(1)
  })

  it('T9: preview 拿 importId → apply → reply config.providersImported + broadcastProviderList', async () => {
    const ctx = mockContext_m2()
    const importId = 'round-trip-import-id'
    const result: ProviderImportResult = {
      source: 'pi',
      imported: [
        { id: 'deepseek-router', name: 'deepseek-router', status: 'imported' },
        { id: 'existing-one', name: 'existing-one', status: 'skipped', reason: 'duplicate' },
      ],
      failedCount: 0,
    }
    // preview 返回 importId（apply 测试复用同一 importId）
    vi.mocked(ctx.configService.previewImportProviders).mockReturnValue({
      importId,
      preview: { source: 'pi', providers: [] },
    })
    vi.mocked(ctx.configService.applyImportProviders).mockResolvedValue({ result })
    const handler = new SettingsMessageHandler(ctx)

    // Step1 preview
    await handler.handleSettingsMessage(msg_m2('config.previewImportProviders', { source: 'pi' }, 'preview-id'), mockWs_m2())

    // Step2 apply —— 复用 preview reply 里的 importId
    await handler.handleSettingsMessage(
      msg_m2('config.applyImportProviders', { importId, selectedIds: ['deepseek-router', 'existing-one'] }, 'apply-id'),
      mockWs_m2(),
    )

    // apply reply 断言
    const applyReply = vi.mocked(ctx.reply).mock.calls.find((c) => c[2] === 'config.providersImported')
    expect(applyReply).toBeDefined()
    // vi.mocked().mock.calls.find 返回 T | undefined；tsc 不会因 expect(toBeDefined) 收窄，故用非空断言。
    expect(applyReply![1]).toBe('apply-id')
    expect(applyReply![3]).toEqual({ result })
    // apply 成功 → 广播 provider 列表（让所有 panel 同步新增的 provider）
    // D9 后共 2 次：导入同步广播 1 次 + fire-and-forget refresh 完成后广播 1 次（refresh mock
    // 已 resolve，await 恢复前其 .then 回调已入 microtask 队列先执行）
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(2)
    // apply 传入的参数：importId + selectedIds
    expect(ctx.configService.applyImportProviders).toHaveBeenCalledWith(importId, ['deepseek-router', 'existing-one'])
  })

  it('T8b: preview 返回 error（源未安装）→ reply config.providersPreviewed 含 error 字段，不报错', async () => {
    const ctx = mockContext_m2()
    vi.mocked(ctx.configService.previewImportProviders).mockReturnValue({
      error: { code: 'SOURCE_NOT_INSTALLED', message: 'claude not installed' },
    })
    const handler = new SettingsMessageHandler(ctx)

    const handled = await handler.handleSettingsMessage(
      msg_m2('config.previewImportProviders', { source: 'claude' }, 'err-id'),
      mockWs_m2(),
    )

    expect(handled).toBe(true)
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.anything(),
      'err-id',
      'config.providersPreviewed',
      { error: { code: 'SOURCE_NOT_INSTALLED', message: 'claude not installed' } },
    )
    // preview 失败不广播（无副作用）
    expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
  })

  it('T9b: apply 返回 error（缓存过期）→ reply config.providersImported 含 error，不广播', async () => {
    const ctx = mockContext_m2()
    vi.mocked(ctx.configService.applyImportProviders).mockResolvedValue({
      error: { code: 'PREVIEW_EXPIRED', message: '预览已过期' },
    })
    const handler = new SettingsMessageHandler(ctx)

    await handler.handleSettingsMessage(
      msg_m2('config.applyImportProviders', { importId: 'expired-id', selectedIds: ['A'] }, 'apply-err-id'),
      mockWs_m2(),
    )

    expect(ctx.reply).toHaveBeenCalledWith(
      expect.anything(),
      'apply-err-id',
      'config.providersImported',
      { error: { code: 'PREVIEW_EXPIRED', message: '预览已过期' } },
    )
    // apply 失败不广播（result 不含 result 字段）
    expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
  })
})
// ══════════════════════════════════════════════════════════════════
// D9（pi-evolution-consistency-and-project-switcher §3.3）：导入成功后触发
// 远程目录刷新（fire-and-forget）。锁定 handler 层接线：成功路径调
// configService.refreshProviderCatalogs 且完成后二次广播；失败路径零触发；
// refresh reject 不影响导入 reply（不阻塞、不上抛）。
// ══════════════════════════════════════════════════════════════════
describe('D9: applyImportProviders 成功路径触发 refreshProviderCatalogs（fire-and-forget）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function applyMsg(): ClientMessage {
    return msg_m2('config.applyImportProviders', { importId: 'd9-id', selectedIds: ['deepseek-router'] }, 'd9-apply-id')
  }

  const OK_RESULT: ProviderImportResult = {
    source: 'pi',
    imported: [{ id: 'deepseek-router', name: 'deepseek-router', status: 'imported' }],
    failedCount: 0,
  }

  it('apply 成功 → refreshProviderCatalogs 被调用 + refresh 完成后二次广播（overlay 新模型推给前端）', async () => {
    const ctx = mockContext_m2()
    vi.mocked(ctx.configService.applyImportProviders).mockResolvedValue({ result: OK_RESULT })
    const handler = new SettingsMessageHandler(ctx)

    await handler.handleSettingsMessage(applyMsg(), mockWs_m2())

    // 成功路径触发 refresh（经 config-service 薄包装，范围=聚合列表内 catalog provider）
    expect(ctx.configService.refreshProviderCatalogs).toHaveBeenCalledTimes(1)
    // 导入同步广播 + refresh 完成广播 = 2 次
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(2)
    // 导入 reply 不被 refresh 阻塞：providersImported 已在 refresh 前正常回给发起端
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.anything(),
      'd9-apply-id',
      'config.providersImported',
      { result: OK_RESULT },
    )
  })

  it('apply 失败（缓存过期）→ 不触发 refresh，也不广播', async () => {
    const ctx = mockContext_m2()
    vi.mocked(ctx.configService.applyImportProviders).mockResolvedValue({
      error: { code: 'PREVIEW_EXPIRED', message: '预览已过期' },
    })
    const handler = new SettingsMessageHandler(ctx)

    await handler.handleSettingsMessage(applyMsg(), mockWs_m2())

    expect(ctx.configService.refreshProviderCatalogs).not.toHaveBeenCalled()
    expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
  })

  it('payload 校验失败（selectedIds 非字符串数组）→ sendError 短路，不触发 refresh', async () => {
    const ctx = mockContext_m2()
    const handler = new SettingsMessageHandler(ctx)

    const handled = await handler.handleSettingsMessage(
      msg_m2('config.applyImportProviders', { importId: 'd9-id', selectedIds: [123] }, 'bad-id'),
      mockWs_m2(),
    )

    expect(handled).toBe(true)
    expect(ctx.sendError).toHaveBeenCalled()
    expect(ctx.configService.applyImportProviders).not.toHaveBeenCalled()
    expect(ctx.configService.refreshProviderCatalogs).not.toHaveBeenCalled()
  })

  it('refresh reject → 仅日志，导入 reply 不受影响，handler 不上抛（fire-and-forget 契约）', async () => {
    const ctx = mockContext_m2()
    vi.mocked(ctx.configService.applyImportProviders).mockResolvedValue({ result: OK_RESULT })
    vi.mocked(ctx.configService.refreshProviderCatalogs).mockRejectedValue(new Error('disk full'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handler = new SettingsMessageHandler(ctx)

    // handler 不因 refresh 失败而上抛（失败不影响导入结果）
    await expect(handler.handleSettingsMessage(applyMsg(), mockWs_m2())).resolves.toBe(true)

    expect(ctx.reply).toHaveBeenCalledWith(
      expect.anything(),
      'd9-apply-id',
      'config.providersImported',
      { result: OK_RESULT },
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[settings-handler] applyImportProviders: provider catalog refresh failed:'),
      expect.any(Error),
    )
    warnSpy.mockRestore()
  })
})
// ══════════════════════════════════════════════════════════════════
// T10 端到端：previewImport('pi') 走真实 parseProviders（不 mock）+ 真实 Pi fixture
// ══════════════════════════════════════════════════════════════════
//
// W2 的 WS round-trip 测试（上方 describe）vi.mock 了 parseProviders，验证的是 handler↔configService
// 的接线，与真实解析逻辑解耦。本测试不 mock parseProviders / provider-parser，
// 把真实 Pi fixture（pi-models.json + pi-auth.json）写到临时 HOME 的 ~/.pi/agent/，
// 调真实的 previewImport('pi')，断言 preview.providers 含真实 Pi provider 数据
// （deepseek-router + zhipu，gemini 被丢弃），而非 W2 Mock 的固定值。
//
// 安全：apiKey 明文绝不进 preview（脱敏红线）。fixture 全用假 key。

describe('T10: previewImport 端到端（真实 parseProviders + 真实 Pi fixture）', () => {
  let prevHome: string | undefined
  let fakeHome: string
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const previewE2eDirs: string[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    _resetCacheForTest()
    prevHome = process.env.HOME
    fakeHome = mkdtempSync(join(tmpdir(), 'pi-e2e-'))
    previewE2eDirs.push(fakeHome)
    // 写真实 Pi fixture 到 <fakeHome>/.pi/agent/
    const piAgentDir = join(fakeHome, '.pi', 'agent')
    mkdirSync(piAgentDir, { recursive: true })
    writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify(piModelsFixture))
    writeFileSync(join(piAgentDir, 'auth.json'), JSON.stringify(piAuthFixture))
    process.env.HOME = fakeHome
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
  })

  afterAll(() => {
    for (const d of previewE2eDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('previewImport(pi) 返回真实 Pi provider（deepseek-router + zhipu，gemini 丢弃），非 Mock 固定值', () => {
    const out = previewImport('pi')

    // 成功（有 importId）
    expect('importId' in out).toBe(true)
    if (!('importId' in out)) throw new Error('preview should succeed')
    expect(out.importId).toBeTruthy()

    // 真实 Pi fixture：deepseek-router + zhipu（gemini 协议不支持被丢弃）
    expect(out.preview.source).toBe('pi')
    const ids = out.preview.providers.map((p) => p.id)
    expect(ids).toEqual(expect.arrayContaining(['deepseek-router', 'zhipu']))
    expect(ids).not.toContain('gemini')
    expect(out.preview.providers).toHaveLength(2)

    // deepseek-router 真实数据（非 W2 Mock 固定值）
    const deepseek = out.preview.providers.find((p) => p.id === 'deepseek-router')!
    expect(deepseek.protocol).toBe('anthropic-messages')
    expect(deepseek.modelCount).toBe(2) // deepseek-chat + deepseek-reasoner
    expect(deepseek.apiKeyExtracted).toBe(true)
    expect(deepseek.conflict).toBe('none')

    // zhipu：auth.json 提取到 key（注意：preview 只暴露 apiKeyExtracted 布尔，不暴露 key 值）
    const zhipu = out.preview.providers.find((p) => p.id === 'zhipu')!
    expect(zhipu.protocol).toBe('openai-completions')
    expect(zhipu.modelCount).toBe(2) // glm-4.6 + glm-4.5-air
    expect(zhipu.apiKeyExtracted).toBe(true)
  })

  it('previewImport 脱敏红线：preview JSON 不含 Pi fixture 的明文 key', () => {
    const out = previewImport('pi')
    const serialized = JSON.stringify(out)

    // 红线：apiKey 明文绝不进 preview 序列化结果
    expect(serialized).not.toContain('sk-fake-deepseek-from-auth')
    expect(serialized).not.toContain('sk-fake-zhipu-from-auth')
    expect(serialized).not.toContain('sk-fake-zhipu-in-models')
  })
})
// ══════════════════════════════════════════════════════════════════
// T11 端到端（sa3 F1）：孤儿凭据 preview 组 2 → apply → 真实 models.json 落盘
// ══════════════════════════════════════════════════════════════════
//
// 完整链路：真实 parsePiProviders（含孤儿凭据扫描）→ previewImport（组 2）→
// applyImport（内置模板补全）→ 真实 upsertProvider 写临时 models.json。
// 验收标准：
//   1. 孤儿凭据（auth.json 有、models.json 无的 openai）→ preview 组 2（builtinTemplateMatched）
//   2. [D1④ 契约变更] credentialWriter 未注入时 catalog 孤儿凭据**不写 models.json**——
//      旧实现用内置模板（tpl.api/tpl.baseUrl = 快照 artifact）+ oc.apiKey 落盘，是 artifact
//      捏造 + M5-01 同族 apiKey 错位写；现返回 failed 并引导用户经 UI 配置凭据
//      （imported 状态语义只对真实落盘成立）。组 1 的非 catalog provider 照常落盘（对照）。
//   3. 脱敏红线：preview 载荷无明文 key；models.json 亦无该明文 key

describe('T11: 孤儿凭据端到端（sa3 F1 · B.3/B.4/B.6）', () => {
  let prevHome: string | undefined
  let prevModelsPath: string | undefined
  let fakeHome: string
  let fakeModelsPath: string
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const orphanE2eDirs: string[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    _resetCacheForTest()
    prevHome = process.env.HOME
    fakeHome = mkdtempSync(join(tmpdir(), 'pi-orphan-e2e-'))
    orphanE2eDirs.push(fakeHome)
    // 写真实 Pi fixture：models.json 只有 zhipu（无 openai）+ auth.json 含 openai 孤儿凭据
    const piAgentDir = join(fakeHome, '.pi', 'agent')
    mkdirSync(piAgentDir, { recursive: true })
    writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify(piModelsFixture))
    writeFileSync(join(piAgentDir, 'auth.json'), JSON.stringify({
      ...piAuthFixture,
      // 孤儿凭据：models.json 未定义的 openai（内置 provider 的 key）
      openai: { type: 'api_key', key: 'sk-orphan-e2e-openai' },
    }))
    process.env.HOME = fakeHome
    // 真实 upsertProvider 写入路径指向临时 models.json（getProviderNames 同源）
    prevModelsPath = getModelsPath()
    fakeModelsPath = join(fakeHome, 'models-target.json')
    setModelsPath(fakeModelsPath)
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevModelsPath !== undefined) setModelsPath(prevModelsPath)
  })

  afterAll(() => {
    for (const d of orphanE2eDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('孤儿凭据 auth.json → preview 组 2 → catalog 无 credentialWriter → failed，且不写模板 artifact/apiKey 进 models.json（D1④）', async () => {
    const out = previewImport('pi')
    if (!('importId' in out)) throw new Error('preview should succeed')

    // 组 2：孤儿凭据 openai 匹配内置模板
    expect(out.preview.orphanCredentials).toHaveLength(1)
    const item = out.preview.orphanCredentials![0]
    expect(item.providerId).toBe('openai')
    expect(item.builtinTemplateMatched).toBe(true)
    expect(item.name).toBe('OpenAI')
    expect(item.credentialType).toBe('plaintext')
    expect(item.apiKeyExtracted).toBe(true)
    // 脱敏红线：组 2 载荷不含明文 key
    expect(JSON.stringify(out)).not.toContain('sk-orphan-e2e-openai')

    // apply：组 1（zhipu/deepseek-router）+ 组 2（openai）一起导入
    const applyOut = await applyImport(out.importId, ['zhipu', 'deepseek-router', 'openai'])
    if (!('result' in applyOut)) throw new Error('apply should succeed')

    // 设计 D1④：catalog provider 定义来自 pi 内置 catalog、凭据只允许落 auth.json（0600）
    // ——credentialWriter 未注入时无处安放，宁丢不写错位：不再有「写模板进 models.json」的
    // 降级（tpl.api/tpl.baseUrl 是快照 artifact，oc.apiKey 落 models.json 是 M5-01 同族错位写），
    // 返回 failed 并给出可操作的指引（经 UI 配置凭据）。
    const openaiResult = applyOut.result.imported.find((i) => i.id === 'openai')!
    expect(openaiResult.status).toBe('failed')
    expect(openaiResult.reason).toContain('credential writer')

    // 真实 models.json 落盘验证：catalog 孤儿凭据不产生任何条目（无 artifact、无 apiKey 错位写）
    const raw = readFileSync(fakeModelsPath, 'utf8')
    const written = JSON.parse(raw)
    expect(written.providers.openai).toBeUndefined()
    // 明文 key 绝不进 models.json（与 auth.json 凭据归属一致）
    expect(raw).not.toContain('sk-orphan-e2e-openai')

    // 组 1 非 catalog provider 不受影响：照常落盘（对照，证明 failed 只针对 catalog 降级分支）
    expect(written.providers.zhipu).toBeDefined()
    expect(written.providers['deepseek-router']).toBeDefined()
  })

  it('实例占用的 id 并入冲突跳过集：preview 标 duplicate-id，apply 跳过——凭据不写 auth.json（catalog 孤儿）、定义不写 models.json', async () => {
    const credentialWriter = { saveCredential: vi.fn().mockResolvedValue(undefined) }
    // 首实例的 id 就是 base id：openai（孤儿凭据）与 zhipu（组 1）已被 provider 实例占用
    const occupied = ['openai', 'zhipu']
    const out = previewImport('pi', undefined, occupied)
    if (!('importId' in out)) throw new Error('preview should succeed')
    expect(out.preview.providers.find((p) => p.id === 'zhipu')?.conflict).toBe('duplicate-id')
    // 对照：未被实例占用的 provider 不受影响
    expect(out.preview.providers.find((p) => p.id === 'deepseek-router')?.conflict).toBe('none')

    const applyOut = await applyImport(out.importId, ['zhipu', 'deepseek-router', 'openai'], credentialWriter, undefined, occupied)
    if (!('result' in applyOut)) throw new Error('apply should succeed')
    const statusOf = (id: string) => applyOut.result.imported.find((item) => item.id === id)
    expect(statusOf('zhipu')).toMatchObject({ status: 'skipped', reason: 'duplicate' })
    expect(statusOf('openai')).toMatchObject({ status: 'skipped', reason: 'duplicate' })
    expect(statusOf('deepseek-router')).toMatchObject({ status: 'imported' })
    // auth.json 写通道零调用；models.json 只落未被占用的条目
    expect(credentialWriter.saveCredential).not.toHaveBeenCalled()
    const raw = readFileSync(fakeModelsPath, 'utf8')
    const written = JSON.parse(raw)
    expect(written.providers.zhipu).toBeUndefined()
    expect(written.providers['deepseek-router']).toBeDefined()
    expect(raw).not.toContain('sk-fake-zhipu-in-models')
  })

  it('冲突集取值之后实例才落盘：凭据写通道的锁内占用裁决拒绝 → 两条 catalog 分路都按 skipped/duplicate 收口；非占用错误仍是 failed', async () => {
    // 组 1 的 catalog 分路需要一个 models.json 里的内置 provider 条目（fixture 的 zhipu /
    // deepseek-router 都是自定义 provider，不进凭据写通道）：往假 HOME 的 pi models.json 追加
    // anthropic（带 pi 终值协议——解析器对无协议条目按未知 api 丢弃）
    writeFileSync(join(fakeHome, '.pi', 'agent', 'models.json'), JSON.stringify({
      ...piModelsFixture,
      providers: { ...piModelsFixture.providers, anthropic: { api: 'anthropic-messages', apiKey: 'sk-fake-anthropic-in-models' } },
    }))
    // 冲突集在 apply 入口取值时 anthropic（组 1）与 openai（孤儿凭据）尚未被实例占用；凭据落盘前
    // 实例已落盘——ConfigService 交给导入的凭据写通道以 instance_id_occupied 拒绝
    // （ProviderInstancesStore.runIfIdNotInstance），导入条目按冲突跳过集的同一形态呈现
    const freshImportId = (): string => {
      const out = previewImport('pi', undefined, [])
      if (!('importId' in out)) throw new Error('preview should succeed')
      return out.importId
    }
    const itemOf = (result: ProviderImportResult, id: string) => result.imported.find((item) => item.id === id)

    const rejected = { saveCredential: vi.fn(async (id: string) => { throw instanceIdOccupiedError(id) }) }
    const occupiedOut = await applyImport(freshImportId(), ['anthropic', 'openai'], rejected, undefined, [])
    if (!('result' in occupiedOut)) throw new Error('apply should succeed')
    expect(itemOf(occupiedOut.result, 'anthropic')).toEqual({ id: 'anthropic', name: 'anthropic', status: 'skipped', reason: 'duplicate' })
    expect(itemOf(occupiedOut.result, 'openai')).toEqual({ id: 'openai', name: 'openai', status: 'skipped', reason: 'duplicate' })
    expect(rejected.saveCredential).toHaveBeenCalledTimes(2)

    // 对照：其它写入错误不被归并成 duplicate——仍是 failed 并带原始原因
    const failing = { saveCredential: vi.fn(async () => { throw new Error('EACCES: permission denied, auth.json') }) }
    const failedOut = await applyImport(freshImportId(), ['openai'], failing, undefined, [])
    if (!('result' in failedOut)) throw new Error('apply should succeed')
    expect(itemOf(failedOut.result, 'openai')).toMatchObject({ status: 'failed', reason: 'EACCES: permission denied, auth.json' })
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-service-catalog-overlay', () => {
// [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
const overlayDirs: string[] = []
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'overlay-integration-'))
  overlayDirs.push(dataDir)
  mkdirSync(join(dataDir, 'agent'), { recursive: true })
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})
afterEach(() => {
  vi.unstubAllEnvs()
})
afterAll(() => {
  for (const d of overlayDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('catalog 聚合 ⊕ 远程 overlay', () => {
  it('overlay 新 id 追加到快照模型之后（glm-5.3 场景）', () => {
    writeOwnCache({
      zai: {
        models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
        checkedAt: 1,
        lastModified: GENERATED_AT + 1000,
      },
    })
    const svc = makeService({ authIds: ['zai'] })
    const zai = svc.listProviders().find(p => p.id === 'zai')
    expect(zai).toBeDefined()
    const ids = zai!.models.map(m => m.id)
    expect(ids).toContain('glm-5.3')
    // 快照打底模型仍在（overlay 只追加/覆盖，不替换整个列表）
    expect(ids).toContain('glm-5.2')
  })

  it('overlay 同 id 覆盖快照版本（contextWindow 取 overlay 值）', () => {
    writeOwnCache({
      zai: {
        models: [{ id: 'glm-5.2', name: 'GLM-5.2 (remote)', contextWindow: 999999 }],
        checkedAt: 1,
        lastModified: GENERATED_AT + 1000,
      },
    })
    const svc = makeService({ authIds: ['zai'] })
    const zai = svc.listProviders().find(p => p.id === 'zai')!
    const m = zai.models.find(x => x.id === 'glm-5.2')
    expect(m?.name).toBe('GLM-5.2 (remote)')
    expect(m?.contextWindow).toBe(999999)
    // 同 id 覆盖后仍标 builtin 源（合并点在 builtin 集合内部，override 边界不变）
    expect(zai.models.find(x => x.id === 'glm-5.2')?.source).toBe('builtin')
  })

  it('override 用户定义最高优先：override 同 id 模型不被 overlay 改写', () => {
    writeOwnCache({
      zai: {
        models: [{ id: 'glm-5.2', name: 'GLM-5.2 (remote)', contextWindow: 999999 }],
        checkedAt: 1,
        lastModified: GENERATED_AT + 1000,
      },
    })
    const svc = makeService({
      authIds: ['zai'],
      models: { zai: { apiKey: 'k', models: [{ id: 'glm-5.2', name: 'my-override' }] } },
    })
    const zai = svc.listProviders().find(p => p.id === 'zai')!
    const m = zai.models.find(x => x.id === 'glm-5.2')
    expect(m?.name).toBe('my-override')
    expect(m?.source).toBe('override')
  })

  it('stale overlay（lastModified <= catalogGeneratedAt）不影响列表', () => {
    writeOwnCache({
      zai: {
        models: [{ id: 'glm-future', name: 'STALE' }],
        checkedAt: 1,
        lastModified: GENERATED_AT,
      },
    })
    const svc = makeService({ authIds: ['zai'] })
    const zai = svc.listProviders().find(p => p.id === 'zai')!
    expect(zai.models.map(m => m.id)).not.toContain('glm-future')
  })

  it('无 overlay 文件（离线/首次）→ 列表与纯快照一致', () => {
    const svc = makeService({ authIds: ['zai'] })
    const zai = svc.listProviders().find(p => p.id === 'zai')!
    expect(zai.models.length).toBeGreaterThan(0)
    expect(zai.models.map(m => m.id)).not.toContain('glm-future')
  })
})
});
// ======================================================================
// ← src/services/__tests__/config-service-providers.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-service-providers', () => {
// ════════════════ 来源: config-service-listproviders.test.ts ════════════════
describe('config-service-listproviders', () => {
  /**
   * listProviders 双源聚合测试（wave2，provider-dual-system-r2::list-providers-aggregate）。
   *
   * 测试框架：vitest（从 vitest 导入 describe/it/expect/vi，禁 node:test）。
   * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-listproviders.test.ts
   *
   * 策略：不 mock provider-catalog（用真实 builtin-providers.json + 真实 deriveEnabled），
   * mock configStore（readModels + getEnabledModels）+ authStorage（listCredentialIds +
   * hasCredentialSync）。覆盖 design TC1-TC5/TC7（聚合 / kind / enabled 派生 / override /
   * apiKeySet / 兼容）。TC6（findValidDefaultModel catalog 兜底过滤）见
   * pi-provider-store-finddefault.test.ts。
   */

  /** ConfigService 构造函数期望的 authStorage Pick（全方法，mock 只实现被调用的）。 */
  type FullAuthPick = Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'set' | 'hasCredentialSync' | 'listCredentialIds' | 'getAllSync'>

  interface MakeOpts { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    /** models.json providers（默认空）。 */
    models?: ConfigModelsConfig['providers']
    /** settings.json.enabledModels（默认空 = 全启用，DM3）。 */
    enabledModels?: string[]
    /** auth.json 顶层 providerId 列表（catalog 凭据源）。 */
    authIds?: string[]
    /** authStorage.hasCredentialSync 的判定函数（custom status 派生用）。 */
    hasCredential?: (id: string) => boolean
  }

  /** 构造 ConfigService + mock store/auth，返回 svc 供断言。 */
  function makeService(opts: MakeOpts = {}): ConfigService {
    const {
      models = {},
      enabledModels = [],
      authIds = [],
      hasCredential = () => false,
    } = opts
    const store = {
      readModels: vi.fn(() => ({ providers: models })),
      getEnabledModels: vi.fn(() => enabledModels),
    } as unknown as IConfigStore
    const auth = {
      listCredentialIds: vi.fn(() => authIds),
      hasCredentialSync: vi.fn((id: string) => hasCredential(id)),
      // resolver 同步判定读条目内容（RX2-01 收口）：与 listCredentialIds 同源生成可用条目
      getAllSync: vi.fn(() => Object.fromEntries(authIds.map(id => [id, { type: 'api_key', key: 'k' }]))),
    } as unknown as FullAuthPick
    // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（auth.json ∪ models.json），
    // 与旧内联判定（auth.json 集合）同源于上方 auth/store mock。
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: auth,
      configStore: store,
    })
    return new ConfigService('/tmp/project', store, auth, undefined, undefined, resolver)
  }

  /** listProviders 结果按 id 索引，便于断言。 */
  function byId(svc: ConfigService): Record<string, ReturnType<ConfigService['listProviders']>[number]> {
    return Object.fromEntries(svc.listProviders().map(p => [p.id, p]))
  }

  describe('TC1: listProviders 双源聚合——catalog 凭据在 auth.json 时也显示（F1 修复核心）', () => {
    it('models.json 只有 custom，auth.json 有 catalog 凭据 → 两者都出现', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', models: [{ id: 'm1' }] } },
        authIds: ['openai'],
      })
      const ids = svc.listProviders().map(p => p.id)
      expect(ids).toContain('my-custom')
      expect(ids).toContain('openai')
    })

    it('catalog 凭据在 auth.json 但 models.json 完全无该条目（F1 根因场景）', () => {
      const svc = makeService({ authIds: ['openai'] })
      const ids = svc.listProviders().map(p => p.id)
      expect(ids).toContain('openai')
      expect(ids).not.toContain('my-custom')
    })
  })

  describe('TC2: kind 标注——custom/catalog 分类', () => {
    it('混合 providers：custom（models.json ∉ builtin）+ catalog（auth.json ∩ builtin）', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', models: [] } },
        authIds: ['openai', 'anthropic'],
      })
      const m = byId(svc)
      expect(m['my-custom'].kind).toBe('custom')
      expect(m['openai'].kind).toBe('catalog')
      expect(m['anthropic'].kind).toBe('catalog')
    })
  })

  describe('TC3: deriveEnabled 算法（DM3）', () => {
    it('enabledModels 空/undefined → 全启用（pi 白名单语义）', () => {
      expect(deriveEnabled('openai', [])).toBe(true)
      expect(deriveEnabled('openai', undefined)).toBe(true)
    })

    it('enabledModels 非空 → 白名单匹配（<id>/* 或 <id>/model）', () => {
      expect(deriveEnabled('openai', ['openai/*'])).toBe(true)
      expect(deriveEnabled('openai', ['openai/gpt-4'])).toBe(true)
      expect(deriveEnabled('anthropic', ['openai/*'])).toBe(false)
    })

    it('startsWith 带斜杠防前缀碰撞：openai/* 不匹配 openai-compatible', () => {
      expect(deriveEnabled('openai-compatible', ['openai/*'])).toBe(false)
      expect(deriveEnabled('openai-compatible', ['openai-compatible/*'])).toBe(true)
    })

    it('经 listProviders 体现：enabledModels=["openai/*"] 时 openai→true, anthropic→false', () => {
      const svc = makeService({ enabledModels: ['openai/*'], authIds: ['openai', 'anthropic'] })
      const m = byId(svc)
      expect(m['openai'].enabled).toBe(true)
      expect(m['anthropic'].enabled).toBe(false)
    })
  })

  describe('TC4: catalog override——hasOverride + 字段优先取 override', () => {
    it('catalog provider 在 models.json 有 override → hasOverride=true + override 字段优先', () => {
      const svc = makeService({
        models: { openai: { name: 'My OpenAI', baseUrl: 'https://my.proxy' } },
      })
      const openai = byId(svc)['openai']
      expect(openai.kind).toBe('catalog')
      expect(openai.hasOverride).toBe(true)
      expect(openai.name).toBe('My OpenAI')
      expect(openai.baseUrl).toBe('https://my.proxy')
    })

    it('catalog provider 无 override（仅 auth.json 凭据）→ hasOverride=false + 用 builtin 副本', () => {
      const svc = makeService({ authIds: ['openai'] })
      const openai = byId(svc)['openai']
      expect(openai.hasOverride).toBe(false)
      // builtin openai 有 models（37 provider 之一），兜底非空
      expect(openai.models.length).toBeGreaterThan(0)
    })
  })

  describe('headers/authHeader 读侧回显——装配下发（幽灵数据修复）', () => {
    // 事故背景：装配函数漏带这两个字段，models.json 已存的 headers 成「界面看不见、
    // 保存「空=不动」语义又删不掉」的幽灵数据（空值 x-opencode-session 压制 pi 自动注入）
    it('catalog override 带 headers/authHeader → ProviderInfo 原值下发', () => {
      const svc = makeService({
        models: { openai: { headers: { 'x-flag': 'v1' }, authHeader: true } },
      })
      const openai = byId(svc)['openai']
      expect(openai.kind).toBe('catalog')
      expect(openai.headers).toEqual({ 'x-flag': 'v1' })
      expect(openai.authHeader).toBe(true)
    })

    it('custom config 带 headers/authHeader → ProviderInfo 原值下发', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', headers: { trace: 'on' }, authHeader: false, models: [] } },
      })
      const custom = byId(svc)['my-custom']
      expect(custom.kind).toBe('custom')
      expect(custom.headers).toEqual({ trace: 'on' })
      expect(custom.authHeader).toBe(false)
    })

    it('未配置 → headers/authHeader 缺省 undefined', () => {
      const svc = makeService({ models: { openai: {} } })
      const openai = byId(svc)['openai']
      expect(openai.headers).toBeUndefined()
      expect(openai.authHeader).toBeUndefined()
    })
  })

  // ── W2 重构特征锚定补充（listProviders 提取 helper 后的分支缺口）──

  describe('TC5 补充: catalog apiKeySet 双源判定——override.apiKey（models.json 手填 key 旧数据）', () => {
    it('auth.json 无凭据但 override.apiKey 非空 → apiKeySet=true + status=connected', () => {
      const svc = makeService({
        models: { openai: { apiKey: 'sk-manual', models: [{ id: 'gpt-x' }] } },
        authIds: [],
      })
      const openai = byId(svc)['openai']
      expect(openai.kind).toBe('catalog')
      expect(openai.apiKeySet).toBe(true)
      expect(openai.status).toBe('connected')
    })

    it('catalog 无 override 且 auth.json 无凭据 → apiKeySet=false + status=not_configured', () => {
      const svc = makeService({
        models: { openai: { name: 'Renamed OpenAI' } },
        authIds: [],
      })
      const openai = byId(svc)['openai']
      expect(openai.apiKeySet).toBe(false)
      expect(openai.status).toBe('not_configured')
      // override 只改 name：name 覆盖生效、hasOverride=true
      expect(openai.name).toBe('Renamed OpenAI')
      expect(openai.hasOverride).toBe(true)
    })

    it('catalog 无 override → name 回退 builtinP.name（非 id）', () => {
      const svc = makeService({ authIds: ['anthropic'] })
      const anthropic = byId(svc)['anthropic']
      expect(anthropic.hasOverride).toBe(false)
      // builtin anthropic 模板 name 非空且不等于 id
      expect(anthropic.name).toBeTruthy()
      expect(anthropic.name).not.toBe('anthropic')
    })
  })

  describe('TC5: apiKeySet 派生——catalog 来自 auth.json，custom 来自 models.json', () => {
    it('catalog 凭据在 auth.json（models.json 无 apiKey）→ apiKeySet=true', () => {
      const svc = makeService({ authIds: ['openai'] })
      expect(byId(svc)['openai'].apiKeySet).toBe(true)
    })

    it('custom provider apiKeySet 来自 models.json apiKey', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-c', models: [{ id: 'm1' }] } },
      })
      expect(byId(svc)['my-custom'].apiKeySet).toBe(true)
    })

    it('custom provider 无 apiKey → apiKeySet=false', () => {
      const svc = makeService({
        models: { 'my-custom': { models: [{ id: 'm1' }] } },
      })
      expect(byId(svc)['my-custom'].apiKeySet).toBe(false)
    })
  })

  describe('TC7: custom provider 行为兼容（apiKeySet/status/models 兜底，与旧实现一致）', () => {
    it('custom 有 apiKey → apiKeySet=true, status=connected', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', models: [{ id: 'm1' }] } },
      })
      const p = byId(svc)['my-custom']
      expect(p.apiKeySet).toBe(true)
      expect(p.status).toBe('connected')
      expect(p.kind).toBe('custom')
    })

    it('custom 无 apiKey 但 auth.json 有凭据 → status=connected（沿用旧 M6 逻辑）', () => {
      const svc = makeService({
        models: { 'my-custom': { models: [{ id: 'm1' }] } },
        // B3：custom status 改用 authIdSet（listCredentialIds 批量读），不再逐个 hasCredentialSync
        authIds: ['my-custom'],
        hasCredential: id => id === 'my-custom',
      })
      const p = byId(svc)['my-custom']
      expect(p.apiKeySet).toBe(false)
      expect(p.status).toBe('connected')
    })

    it('custom 无 apiKey 无凭据 → status=not_configured', () => {
      const svc = makeService({
        models: { 'my-custom': { models: [{ id: 'm1' }] } },
      })
      expect(byId(svc)['my-custom'].status).toBe('not_configured')
    })

    it('custom 空 models（非 builtin id）→ models 兜底为空数组', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', models: [] } },
      })
      expect(byId(svc)['my-custom'].models).toEqual([])
    })
  })

  describe('B-4b 读侧：model 级 headers 经 ProviderInfo.models 透传（读写对称）', () => {
    it('custom provider 模型带 headers → listProviders 输出含 headers', () => {
      const svc = makeService({
        models: {
          'my-custom': {
            apiKey: 'sk-x',
            models: [{ id: 'm1', name: 'M1', headers: { 'X-Model': 'v1' } }],
          },
        },
      })
      const model = byId(svc)['my-custom'].models.find(m => m.id === 'm1')
      expect(model?.headers).toEqual({ 'X-Model': 'v1' })
    })

    it('catalog override 模型带 headers → override 条目同样透传', () => {
      const svc = makeService({
        models: {
          openai: {
            models: [{ id: 'gpt-4o', name: 'GPT-4o', headers: { 'X-Ovr': 'y' } }],
          },
        },
      })
      const ovr = byId(svc)['openai'].models.find(m => m.id === 'gpt-4o')
      expect(ovr?.headers).toEqual({ 'X-Ovr': 'y' })
      expect(ovr?.source).toBe('override')
    })

    it('无 headers 的模型 → 字段缺省（行为兼容，不带 headers 键语义不变）', () => {
      const svc = makeService({
        models: { 'my-custom': { apiKey: 'sk-x', models: [{ id: 'm1', name: 'M1' }] } },
      })
      const model = byId(svc)['my-custom'].models.find(m => m.id === 'm1')
      expect(model?.headers).toBeUndefined()
    })
  })
});
// ════════════════ 来源: config-service-model-source.test.ts ════════════════
describe('config-service-model-source', () => {
  /**
   * B-2 聚合层 source 标注测试（provider-config-quota-architecture design §3.6 决策 2 /
   * Phase B-2「聚合层配合」）。
   *
   * catalog provider 的混合模型列表（builtin 副本未被覆盖的 + models.json override）逐条标注
   * source：'builtin' | 'override'。custom provider 全部是用户定义，不标（undefined）。
   *
   * 测试框架：vitest（从 vitest 导入 describe/it/expect，禁 node:test）。
   * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-model-source.test.ts
   *
   * 策略：真实文件系统（临时目录 + setModelsPath/setSettingsPath + TAIJI_AGENT_DATA_DIR env），
   * 与 provider-read-source-switch.test.ts 同模式。zai-coding-cn 是真实 builtin catalog
   * provider（builtin 副本含 glm-4.5-air/glm-4.7/glm-5-turbo/glm-5.1/glm-5.2/glm-5v-turbo），
   * 同 id 替换用例用真实存在的 glm-5.2，新增 id 用例用 glm-my-alias。
   */

  let dir: string
  let agentDir: string
  let configStore: PiConfigStore

  function writeModelsJson(providers: Record<string, unknown>): void {
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
  }

  function makeSvc(authIds: string[] = []): ConfigService {
    const auth = authIds.length > 0
      ? { listCredentialIds: () => authIds, hasCredentialSync: () => true, getAllSync: () => Object.fromEntries(authIds.map(id => [id, { type: 'api_key', key: 'k' }])) } as never
      : undefined
    // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（真 PiConfigStore 读同一 models.json）
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: auth ?? { getAllSync: () => ({}) },
      configStore,
    })
    return new ConfigService('/tmp/project', configStore, auth, undefined, undefined, resolver)
  }

  function providerModels(svc: ConfigService, id: string): ReturnType<ConfigService['listProviders']>[number]['models'] {
    const p = svc.listProviders().find(x => x.id === id)
    expect(p).toBeDefined()
    return p!.models
  }

  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const modelSourceDirs: string[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-service-model-source-'))
    modelSourceDirs.push(dir)
    agentDir = join(dir, 'agent')
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    process.env.TAIJI_AGENT_DATA_DIR = dir
    setModelsPath(join(agentDir, 'models.json'))
    setSettingsPath(join(agentDir, 'settings.json'))
    invalidateSettingsCache()
    configStore = new PiConfigStore()
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
  })

  afterAll(() => {
    for (const d of modelSourceDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('B-2：catalog provider 无 override → 全部标 source:"builtin"', () => {
    it('凭据在 auth.json、models.json 无条目 → builtin 副本逐条 builtin 标注', () => {
      writeModelsJson({})
      const models = providerModels(makeSvc(['zai-coding-cn']), 'zai-coding-cn')

      expect(models.length).toBeGreaterThan(0)
      for (const m of models) {
        expect(m.source).toBe('builtin')
      }
      // 真实 builtin 副本非空（防御生成物损坏导致的假通过；清单锚 pi-ai 1.0.0 快照）
      expect(models.map(m => m.id)).toContain('glm-5.3')
    })
  })

  describe('B-2：catalog provider 有 override models → 混合列表逐条标注', () => {
    it('新增 id + 同 id 替换：override 条目（含覆盖 builtin 同 id 的）标 override，其余标 builtin，同 id 不重复', () => {
      writeModelsJson({
        'zai-coding-cn': {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          models: [
            // 同 id 替换 builtin 的 glm-5.3（用户覆写 contextWindow）
            { id: 'glm-5.3', name: 'GLM 5.3 (custom)', contextWindow: 111000 },
            // 新增自定义模型（builtin 无此 id）
            { id: 'glm-my-alias', name: 'My Alias', contextWindow: 200000 },
          ],
        },
      })

      const models = providerModels(makeSvc(), 'zai-coding-cn')
      const bySource = (s: 'builtin' | 'override') => models.filter(m => m.source === s).map(m => m.id)

      // override 两条均标 'override'——同 id 被 override 替换的也标 'override'（已被用户定义覆盖）
      expect(bySource('override')).toEqual(['glm-5.3', 'glm-my-alias'])
      // 其余 builtin 条目标 'builtin'（混合列表：override 存在时未被覆盖的内置条目仍在，
      // 对齐 pi 真实行为 design D1 探针——旧「override 非空即整体替换」与 pi 漂移）
      expect(bySource('builtin')).not.toContain('glm-5.3')
      expect(bySource('builtin')).toContain('glm-5.3-flash')
      expect(bySource('builtin')).toContain('glm-5.4')
      // 同 id 不重复出现（覆盖而非并列）
      expect(models.filter(m => m.id === 'glm-5.3')).toHaveLength(1)
      // 覆盖条目取 override 定义值
      const overridden = models.find(m => m.id === 'glm-5.3')!
      expect(overridden.name).toBe('GLM 5.3 (custom)')
      expect(overridden.contextWindow).toBe(111000)
      // 混合列表顺序：builtin 在前、override 追加在后（design §3.1 场景 A 形态）
      const lastSource = models[models.length - 1].source
      expect(lastSource).toBe('override')
    })

    it('override 空数组（models: []）→ 退回纯 builtin 列表全标 builtin', () => {
      writeModelsJson({
        'zai-coding-cn': { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models: [] },
      })

      const models = providerModels(makeSvc(), 'zai-coding-cn')
      expect(models.length).toBeGreaterThan(0)
      for (const m of models) {
        expect(m.source).toBe('builtin')
      }
    })
  })

  describe('B-2：custom provider → 不标 source（全部用户定义，无歧义）', () => {
    it('custom provider 的 models 元素 source 为 undefined', () => {
      writeModelsJson({
        'my-proxy': { apiKey: 'sk-x', models: [{ id: 'm1', name: 'M1' }, { id: 'm2' }] },
      })

      const models = providerModels(makeSvc(), 'my-proxy')
      expect(models.map(m => m.id)).toEqual(['m1', 'm2'])
      for (const m of models) {
        expect(m.source).toBeUndefined()
      }
    })
  })
});
// ════════════════ 来源: config-service-removebykind.test.ts ════════════════
describe('config-service-removebykind', () => {
  /**
   * removeProviderByKind 测试（wave4，provider-dual-system-r2::provider-ui-by-kind IF3）。
   *
   * 测试框架：vitest（从 vitest 导入 describe/it/expect/vi/beforeEach，禁 node:test）。
   * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-removebykind.test.ts
   *
   * 覆盖 design TC2/TC3 + 边界3(a)：
   *   - TC2 catalog 分支：清 auth.json 凭据 + 清 models.json override（removeProvider）+ 清 enabledModels 残留。
   *     不删 pi catalog 定义（本测试只验证 taiji 侧清理动作，pi 定义不可触达故不断言）。
   *   - TC3 custom 分支：删 models.json 条目（removeProvider）+ 清残留。
   *   - 边界3(a) 残留清除空数组检查：清完残留后白名单空 → cleanEnabledModelsResidue 调 clearEnabledModels（非 setEnabledModels([])）。
   *
   * 策略：mock IConfigStore（写方法 vi.fn 断言路由）+ mock authStorage.remove 断言清凭据调用。
   * makeStore 借鉴 config-service-toggle.test.ts 的状态化 mock 模式，但本测试聚焦「调用路由」
   * 而非 read-after-write，故 store 用最小 mock（getEnabledModels 返固定白名单即可）。
   */

  type FullAuthPick = Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'set' | 'hasCredentialSync' | 'listCredentialIds' | 'getAllSync'>

  interface StoreOpts { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    /** models.json providers（默认空）。 */
    models?: ConfigModelsConfig['providers']
    /** settings.json.enabledModels（默认空 = 全启用）。 */
    enabledModels?: string[]
  }

  /**
   * 最小 mock IConfigStore：写方法 vi.fn 供断言路由，读方法返固定值。
   * removeProvider 返回 removed:true（catalog override 存在时；custom 删除时）。
   */
  function makeStore(opts: StoreOpts = {}) {
    const models: ConfigModelsConfig['providers'] = opts.models ? JSON.parse(JSON.stringify(opts.models)) : {}
    return {
      readModels: vi.fn(() => ({ providers: models })),
      getEnabledModels: vi.fn(() => [...(opts.enabledModels ?? [])]),
      getDefaultModel: vi.fn(() => null),
      getProviderConfig: vi.fn((id: string) => (id in models ? JSON.parse(JSON.stringify(models[id])) : undefined)),
      setEnabledModels: vi.fn(),
      clearEnabledModels: vi.fn(),
      setDefaultModel: vi.fn(),
      ensureProviderInWhitelist: vi.fn(),
      cleanEnabledModelsResidue: vi.fn(),
      upsertProvider: vi.fn(),
      applyTypeTranslation: vi.fn((t: string) => t),
      removeProvider: vi.fn(() => ({ removed: true })),
    } as unknown as IConfigStore & {
      setEnabledModels: ReturnType<typeof vi.fn>
      clearEnabledModels: ReturnType<typeof vi.fn>
      cleanEnabledModelsResidue: ReturnType<typeof vi.fn>
      removeProvider: ReturnType<typeof vi.fn>
    }
  }

  function makeAuth(): FullAuthPick {
    return {
      listCredentialIds: vi.fn(() => []),
      hasCredentialSync: vi.fn(() => false),
      // resolver 同步判定读条目内容（RX2-01 收口，fd0b313d5 起）：本节 auth 表恒空
      getAllSync: vi.fn(() => ({})),
      remove: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      hasOAuth: vi.fn(() => false),
      hasOAuthSync: vi.fn(() => false),
    } as unknown as FullAuthPick
  }

  function makeService(opts: StoreOpts = {}): { svc: ConfigService; store: ReturnType<typeof makeStore>; auth: FullAuthPick } {
    const store = makeStore(opts)
    const auth = makeAuth()
    // M2fg 恒注入形态：凭据判定（含 M5-03 重选凭据优先）经 resolver 批量 sync 版，
    // 同源于上方 store/auth mock
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: auth,
      configStore: store,
    })
    const svc = new ConfigService('/tmp/project', store, auth, undefined, undefined, resolver)
    return { svc, store, auth }
  }

  // ══ TC2: catalog 分支——清 auth.json 凭据 + 清 override + 清残留 ═══════════════════════

  describe('TC2: removeProviderByKind(catalog) 清 auth.json 凭据 + override + enabledModels 残留', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('调 authStorage.remove（清 catalog 凭据）', async () => {
      const { svc, auth } = makeService({ enabledModels: ['openai/*'] })
      await svc.removeProviderByKind('openai', 'catalog')
      expect(auth.remove).toHaveBeenCalledWith('openai')
    })

    it('调 configStore.removeProvider（清 models.json override 条目，若有）', async () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      await svc.removeProviderByKind('openai', 'catalog')
      expect(store.removeProvider).toHaveBeenCalledWith('openai')
    })

    it('调 configStore.cleanEnabledModelsResidue（清 enabledModels 残留 <id>/* 与 <id>/model）', async () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*', 'openai/gpt-4', 'anthropic/*'] })
      await svc.removeProviderByKind('openai', 'catalog')
      expect(store.cleanEnabledModelsResidue).toHaveBeenCalledWith('openai')
    })

    it('返回 removed:true（catalog 定义不可删，用户侧状态已清即视为移除成功）', async () => {
      const { svc } = makeService({ enabledModels: ['openai/*'] })
      const ret = await svc.removeProviderByKind('openai', 'catalog')
      expect(ret).toEqual({ removed: true })
    })

    it('MF1（exec-review must-fix）：catalog override 承载 default 时透传 removeProvider 的 newDefault', async () => {
      // 场景：catalog provider openai 有 override 且承载 defaultModel，removeProvider 删 override 时
      // 内部重选 default（anthropic/claude-3）+ mutate settings.json。catalog 分支须透传 newDefault，
      // 否则 handler 不广播 config.defaults → renderer 收不到重选通知（confirmDelete 防御性清空仅缓解显示）。
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({
        removed: true,
        newDefault: { provider: 'anthropic', modelId: 'claude-3' },
      })
      const ret = await svc.removeProviderByKind('openai', 'catalog')
      expect(ret).toEqual({ removed: true, newDefault: { provider: 'anthropic', modelId: 'claude-3' } })
    })

    it('authStorage.remove 失败（reject）不阻塞移除主流程（cleanAuthCredential try-catch warn）', async () => {
      const { svc, store, auth } = makeService({ enabledModels: ['openai/*'] })
      ;(auth.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('disk full'))
      // await 完成：cleanAuthCredential try-catch 吞掉凭据清理异常，删除主流程不阻断
      const ret = await svc.removeProviderByKind('openai', 'catalog')
      expect(ret).toEqual({ removed: true })
      expect(store.cleanEnabledModelsResidue).toHaveBeenCalledWith('openai')
    })

    it('回归：catalog 删除 await 凭据清理完成，返回后 listProviders 即不含该 provider（修复广播 stale）', async () => {
      // 模拟真实 AuthStorage.remove 的异步性：withFileLock 获锁有延迟。本测试构造受控挂起的
      // remove（deferred gate）：验证 removeProviderByKind await 其完成才返回 → 返回后
      // listProviders 立即反映凭据已清（广播拿到的就是干净列表）。
      const credentialIds = new Set<string>(['openai'])
      let releaseRemove!: () => void
      const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve })
      const auth = {
        listCredentialIds: vi.fn(() => [...credentialIds]),
        hasCredentialSync: vi.fn((id: string) => credentialIds.has(id)),
        // resolver 同步判定读条目内容（RX2-01 收口）：每次调用现算，remove 后集合变化随之反映
        getAllSync: vi.fn(() => Object.fromEntries([...credentialIds].map(id => [id, { type: 'api_key', key: 'k' }]))),
        remove: vi.fn(async (id: string) => {
          await removeGate
          credentialIds.delete(id)
        }),
        set: vi.fn().mockResolvedValue(undefined),
        hasOAuth: vi.fn(() => false),
        hasOAuthSync: vi.fn(() => false),
      } as unknown as FullAuthPick
      const store = makeStore({})
      // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（同源于本用例 auth mock——
      // remove 后 listCredentialIds 返回的集合随之变化，resolver 读同一 mock）
      const resolver = new ProviderCredentialResolver({
        authService: { getCredential: async () => undefined },
        authStorage: auth,
        configStore: store,
      })
      const svc = new ConfigService('/tmp/project', store, auth, undefined, undefined, resolver)

      // 删除前：openai 凭据在 auth.json → listProviders catalog 聚合显示
      expect(svc.listProviders().some(p => p.id === 'openai')).toBe(true)

      let settled = false
      const pending = svc.removeProviderByKind('openai', 'catalog').then(() => { settled = true })
      await flushDelivery(30)
      // 凭据清理未放行前 removeProviderByKind 不得返回（fire-and-forget 时此处已 settle）
      expect(settled).toBe(false)
      releaseRemove()
      await pending

      // 关键回归断言：await 返回时凭据已清，listProviders 不再显示 openai。
      expect(svc.listProviders().some(p => p.id === 'openai')).toBe(false)
    })

    it('M5-03：catalog 无 override（removeProvider 返回 removed:false）且 default 承载该 provider → 显式重选并持久化', async () => {
      // 场景：catalog provider openai 无 models.json override（导入后常态形态），但 settings.json
      // default 承载它。removeProvider 提前 return {removed:false} 跳过默认清理（旧实现残留
      // 指向无凭据 provider 的 default）。修复：显式 pickEnabledDefaultModel 重选
      // + setDefaultModel 持久化 + 透传 newDefault 供广播。
      // 候选用 custom id（B-2 混合合并后 catalog 候选的 models 含 builtin 条目，重选结果随
      // builtin 目录漂移——custom 候选集固定为 mock 的 models，聚焦重选触发本身）。
      const { svc, store } = makeService({
        models: { 'other-llm': { models: [{ id: 'their-m' }] } },
        enabledModels: ['openai/*', 'other-llm/*'],
      })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({ removed: false })
      ;(store.getDefaultModel as ReturnType<typeof vi.fn>).mockReturnValueOnce({ provider: 'openai', modelId: 'gpt-4' })

      const ret = await svc.removeProviderByKind('openai', 'catalog')

      expect(store.setDefaultModel).toHaveBeenCalledWith('other-llm', 'their-m')
      expect(ret).toEqual({ removed: true, newDefault: { provider: 'other-llm', modelId: 'their-m' } })
    })

    it('M5-03：catalog 无 override + default 承载该 provider + 无其他启用 provider → 不重选（无候选）', async () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({ removed: false })
      ;(store.getDefaultModel as ReturnType<typeof vi.fn>).mockReturnValueOnce({ provider: 'openai', modelId: 'gpt-4' })

      const ret = await svc.removeProviderByKind('openai', 'catalog')

      expect(store.setDefaultModel).not.toHaveBeenCalled()
      expect(ret).toEqual({ removed: true })
    })

    it('M5-03：catalog 无 override 且 default 不承载该 provider → 不重选', async () => {
      const { svc, store } = makeService({
        models: { anthropic: { models: [{ id: 'claude-3' }] } },
        enabledModels: ['anthropic/*'],
      })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({ removed: false })
      ;(store.getDefaultModel as ReturnType<typeof vi.fn>).mockReturnValueOnce({ provider: 'anthropic', modelId: 'claude-3' })

      const ret = await svc.removeProviderByKind('openai', 'catalog')

      expect(store.setDefaultModel).not.toHaveBeenCalled()
      expect(ret).toEqual({ removed: true })
    })

    it('MF-2：cleanEnabledModelsResidue 改白名单后 getDefaultModel auto-fix 不应跳过重选（预读修复）', async () => {
      // 复现生产缺陷：PiConfigStore.getDefaultModel 内部 findValidDefaultModel 在白名单变更后
      // auto-fix 重选。旧实现在 cleanEnabledModelsResidue（白名单变更）之后才读 default，
      // oldDefault.provider 已被 auto-fix 成别的 provider，oldDefault.provider === providerId
      // 恒 false，M5-03 显式 B1 凭据优先重选不可达。
      // 状态化 mock：getDefaultModel 在 cleanEnabledModelsResidue 前返 openai（真旧 default），
      // 之后返 other-llm（auto-fix 重选值）。修复（预读）后 getDefaultModel 在 clean 前被调用 →
      // oldDefault=openai，重选触发。旧实现该断言失败（setDefaultModel 未调用）。
      // 候选用 custom id（B-2 混合合并后 catalog 候选的 models 含 builtin 条目，重选结果随
      // builtin 目录漂移——custom 候选集固定为 mock 的 models）。
      const { svc, store } = makeService({
        models: { 'other-llm': { models: [{ id: 'their-m' }] } },
        enabledModels: ['openai/*', 'other-llm/*'],
      })
      let cleanCalled = false
      ;(store.getDefaultModel as ReturnType<typeof vi.fn>).mockImplementation(() =>
        cleanCalled ? { provider: 'other-llm', modelId: 'their-m' } : { provider: 'openai', modelId: 'gpt-4' },
      )
      ;(store.cleanEnabledModelsResidue as ReturnType<typeof vi.fn>).mockImplementation(() => { cleanCalled = true })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({ removed: false })

      const ret = await svc.removeProviderByKind('openai', 'catalog')

      // 修复后：预读 oldDefault=openai（clean 前），重选触发，setDefaultModel 被调
      expect(store.setDefaultModel).toHaveBeenCalledWith('other-llm', 'their-m')
      expect(ret).toEqual({ removed: true, newDefault: { provider: 'other-llm', modelId: 'their-m' } })
    })

    // [2026-09 测试舰队审查 r2-24] MF-3（M5-03 路径）用例已删：与 config-service-toggle.test.ts
    // MF-3（M5-02 路径）同测 pickEnabledDefaultModel 跳过禁用 model，二留一保留 toggle 版
    // （其状态化 mock 更接近生产路径）。
  })

  // ══ TC3: custom 分支——删 models.json 条目 + 清残留 ═══════════════════════════════════

  describe('TC3: removeProviderByKind(custom) 删 models.json 条目 + 清 enabledModels 残留', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('调 configStore.removeProvider（删 custom 定义条目）', async () => {
      const { svc, store } = makeService({ enabledModels: ['my-custom/*'] })
      await svc.removeProviderByKind('my-custom', 'custom')
      expect(store.removeProvider).toHaveBeenCalledWith('my-custom')
    })

    it('调 configStore.cleanEnabledModelsResidue（清残留）', async () => {
      const { svc, store } = makeService({ enabledModels: ['my-custom/*', 'openai/*'] })
      await svc.removeProviderByKind('my-custom', 'custom')
      expect(store.cleanEnabledModelsResidue).toHaveBeenCalledWith('my-custom')
    })

    it('不调 authStorage.remove（custom 凭据在 models.json，删条目即清，不走 auth.json）', async () => {
      const { svc, auth } = makeService({ enabledModels: ['my-custom/*'] })
      await svc.removeProviderByKind('my-custom', 'custom')
      expect(auth.remove).not.toHaveBeenCalled()
    })

    it('透传 removeProvider 返回值（含 default 重选 newDefault）', async () => {
      const { svc, store } = makeService({ enabledModels: ['my-custom/*'] })
      ;(store.removeProvider as ReturnType<typeof vi.fn>).mockReturnValueOnce({
        removed: true,
        newDefault: { provider: 'openai', modelId: 'gpt-4' },
      })
      const ret = await svc.removeProviderByKind('my-custom', 'custom')
      expect(ret).toEqual({ removed: true, newDefault: { provider: 'openai', modelId: 'gpt-4' } })
    })
  })

  // ══ 边界3(a): cleanEnabledModelsResidue 空数组检查（pi-provider-store 层） ════════════
  // 注：removeProviderByKind 调 configStore.cleanEnabledModelsResidue（port），实际检查逻辑
  // 在 pi-provider-store.cleanEnabledModelsResidue。此用例直接测 pi-provider-store 导出函数，
  // 验证「重算空 → clearEnabledModels（delete 字段，非 setEnabledModels([])）」的边界3(a) 检查。


  describe('边界3(a): cleanEnabledModelsResidue 重算空 → clearEnabledModels（delete 字段，CL2）', () => {
    let dir: string
    let agentDir: string
    // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
    const residueDirs: string[] = []

    beforeEach(() => {
      vi.clearAllMocks()
      dir = mkdtempSync(join(tmpdir(), 'clean-residue-'))
      residueDirs.push(dir)
      agentDir = join(dir, 'agent')
      mkdirSync(agentDir, { recursive: true })
      process.env.TAIJI_AGENT_DATA_DIR = dir
    })

    afterEach(() => {
      delete process.env.TAIJI_AGENT_DATA_DIR
    })

    afterAll(() => {
      for (const d of residueDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('多 pattern 移除后非空 → setEnabledModels(remaining)；再清至空 → delete enabledModels 字段', async () => {
      // 动态 import：测试体内拿函数引用，确保 setModelsPath/setSettingsPath 已指向临时目录后再调用
      const { cleanEnabledModelsResidue, setEnabledModels, setModelsPath } = await import('../../infra/pi/pi-provider-store.js')
      const { setSettingsPath, invalidateSettingsCache } = await import('../../infra/pi/pi-settings-store.js')
      setModelsPath(join(agentDir, 'models.json'))
      setSettingsPath(join(agentDir, 'settings.json'))
      invalidateSettingsCache()

      // 先写非空白名单（含 openai 多个 pattern + anthropic）
      setEnabledModels(['openai/*', 'openai/gpt-4', 'anthropic/*'])

      // 清 openai 残留 → 剩 anthropic/*（非空）→ setEnabledModels(['anthropic/*'])
      cleanEnabledModelsResidue('openai')
      let raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw.enabledModels).toEqual(['anthropic/*'])

      // 再清 anthropic 残留 → 剩空 → clearEnabledModels（delete 字段，CL2——非写空数组）
      cleanEnabledModelsResidue('anthropic')
      raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect('enabledModels' in raw).toBe(false)
    })

    it('startsWith 带斜杠防前缀碰撞：清 openai 不误删 openai-compatible/*', async () => {
      const { cleanEnabledModelsResidue, setEnabledModels, setModelsPath } = await import('../../infra/pi/pi-provider-store.js')
      const { setSettingsPath, invalidateSettingsCache } = await import('../../infra/pi/pi-settings-store.js')
      setModelsPath(join(agentDir, 'models.json'))
      setSettingsPath(join(agentDir, 'settings.json'))
      invalidateSettingsCache()

      setEnabledModels(['openai/*', 'openai-compatible/*'])
      cleanEnabledModelsResidue('openai')
      const raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw.enabledModels).toEqual(['openai-compatible/*'])
    })

    it('幂等：provider 不在白名单时 no-op（文件不重复写）', async () => {
      const { cleanEnabledModelsResidue, setEnabledModels, setModelsPath } = await import('../../infra/pi/pi-provider-store.js')
      const { setSettingsPath, invalidateSettingsCache } = await import('../../infra/pi/pi-settings-store.js')
      setModelsPath(join(agentDir, 'models.json'))
      setSettingsPath(join(agentDir, 'settings.json'))
      invalidateSettingsCache()

      setEnabledModels(['anthropic/*'])
      cleanEnabledModelsResidue('openai') // openai 本不在白名单
      const raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw.enabledModels).toEqual(['anthropic/*']) // 无变化
    })
  })
});
// ════════════════ 来源: config-service-toggle.test.ts ════════════════
describe('config-service-toggle', () => {
  /**
   * toggleProviderEnabled + 边界检查 + setProvider 停用 enabled 测试（wave3，provider-dual-system-r2::enabledmodels-dual-consume）。
   *
   * 测试框架：vitest（从 vitest 导入 describe/it/expect/vi/beforeEach，禁 node:test）。
   * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-toggle.test.ts
   *
   * 策略：
   *   - TC1/TC2/TC3/TC6：mock configStore，断言写方法调用路由（setEnabledModels vs clearEnabledModels、
   *     setProvider merged 不含 provider 级 enabled）。
   *   - TC4/TC7：状态化 mock（写反映到读），验证 defaultModel 重选 + listProviders 联动。
   *   - 边界3 持久化（CL2）：真实 pi-settings-store（临时 settings 文件），验证 clearEnabledModels
   *     后 settings.json 物理无 enabledModels key（JSON.stringify 丢弃 delete 后的 undefined）。
   *
   * 覆盖 design TC1-TC4/TC6/TC7 + CL1（toggle(true) 空白名单 no-op）+ setProvider 边界1 检查。
   */
  // M5-02：mock 镜像生产 getDefaultModel 的 auto-fix 语义需要 deriveEnabled（与
  // pi-provider-store.findValidDefaultModel 同源判定）。本文件不 mock provider-catalog。
  // 真实 pi-settings-store（边界3 持久化验证用）

  type FullAuthPick = Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'set' | 'hasCredentialSync' | 'listCredentialIds' | 'getAllSync'>

  interface StoreOpts { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    /** models.json providers（默认空）。 */
    models?: ConfigModelsConfig['providers']
    /** settings.json.enabledModels（默认空 = 全启用，DM3）。 */
    enabledModels?: string[]
    /** settings.json defaultProvider/defaultModel（默认 null）。 */
    defaultModel?: { provider: string; modelId: string } | null
    /** auth.json 顶层 providerId 列表（catalog 凭据源，listProviders 联动用）。 */
    authIds?: string[]
  }

  /**
   * 状态化 mock IConfigStore：写操作（setEnabledModels/clearEnabledModels/setDefaultModel/
   * ensureProviderInWhitelist/upsertProvider）反映到后续读（getEnabledModels/getDefaultModel/
   * readModels/getProviderConfig）。TC4 边界2 重选 + TC7 联动需要 read-after-write 一致性。
   */
  function makeStore(opts: StoreOpts = {}) {
    let enabledModels = [...(opts.enabledModels ?? [])]
    let defaultModel = opts.defaultModel ?? null
    const models: ConfigModelsConfig['providers'] = opts.models ? JSON.parse(JSON.stringify(opts.models)) : {}
    return {
      readModels: vi.fn(() => ({ providers: models })),
      getEnabledModels: vi.fn(() => [...enabledModels]),
      getDefaultModel: vi.fn(() => {
        // M5-02：镜像生产 PiConfigStore.getDefaultModel（findValidDefaultModel + wasFixed
        // auto-fix 写回）。default 有效（provider 在 models、有 models、启用、modelId 存在）
        // → 原值返回；无效 → 重选 models 中第一个启用且有 models 的 provider 并写回
        //（wasFixed 语义）；无可用 → null（生产 catalog 兜底 wasFixed:false 不写回，mock 简化为 null）。
        // 若 mock 仍是「无条件返回初值」，TC4 测的是生产不可达路径（旧实现顺序 bug 漏网）。
        if (!defaultModel) return null
        const cur = defaultModel
        const cfg = models[cur.provider]
        const isEnabled = deriveEnabled(cur.provider, enabledModels)
        if (cfg?.models?.length && isEnabled && cfg.models.some(m => m.id === cur.modelId)) {
          return cur
        }
        for (const [pid, pcfg] of Object.entries(models)) {
          if (pcfg.models?.length && deriveEnabled(pid, enabledModels)) {
            defaultModel = { provider: pid, modelId: pcfg.models[0].id }
            return defaultModel
          }
        }
        return null
      }),
      getProviderConfig: vi.fn((id: string) => (id in models ? JSON.parse(JSON.stringify(models[id])) : undefined)),
      setEnabledModels: vi.fn((p: string[]) => { enabledModels = [...p] }),
      clearEnabledModels: vi.fn(() => { enabledModels = [] }),
      setDefaultModel: vi.fn((provider: string, modelId: string) => { defaultModel = { provider, modelId } }),
      ensureProviderInWhitelist: vi.fn((id: string) => {
        // 与 pi-provider-store.ensureProviderInWhitelist 同语义（状态化镜像，供 TC4/TC7 read-after-write）
        if (enabledModels.length === 0) return
        const pattern = `${id}/*`
        if (enabledModels.includes(pattern)) return
        enabledModels = [...enabledModels, pattern]
      }),
      upsertProvider: vi.fn((id: string, merged: ConfigProviderConfig) => {
        models[id] = merged
        return {}
      }),
      applyTypeTranslation: vi.fn((t: string) => t),
      removeProvider: vi.fn(() => ({ removed: true })),
    } as unknown as IConfigStore & {
      setEnabledModels: ReturnType<typeof vi.fn>
      clearEnabledModels: ReturnType<typeof vi.fn>
      setDefaultModel: ReturnType<typeof vi.fn>
      ensureProviderInWhitelist: ReturnType<typeof vi.fn>
      upsertProvider: ReturnType<typeof vi.fn>
    }
  }

  function makeAuth(authIds: string[] = []): FullAuthPick {
    return {
      listCredentialIds: vi.fn(() => authIds),
      hasCredentialSync: vi.fn(() => false),
      getAllSync: vi.fn(() => Object.fromEntries(authIds.map(id => [id, { type: 'api_key', key: 'k' }]))),
      remove: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      hasOAuth: vi.fn(() => false),
      hasOAuthSync: vi.fn(() => false),
    } as unknown as FullAuthPick
  }

  function makeService(opts: StoreOpts = {}): { svc: ConfigService; store: ReturnType<typeof makeStore> } {
    const store = makeStore(opts)
    const auth = makeAuth(opts.authIds ?? [])
    // M2fg 恒注入形态：凭据判定（含 B1 重选凭据优先）经 resolver 批量 sync 版，
    // 同源于上方 store/auth mock
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: auth,
      configStore: store,
    })
    const svc = new ConfigService('/tmp/project', store, auth, undefined, undefined, resolver)
    return { svc, store }
  }

  // ══ TC1: toggleProviderEnabled(true) 加 <id>/* 到 enabledModels ════════════════════

  describe('TC1: toggleProviderEnabled(true) 加 <id>/* 到 enabledModels', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('enabledModels 非空 → 加 <id>/*', () => {
      const { svc, store } = makeService({ enabledModels: ['anthropic/*'] })
      svc.toggleProviderEnabled('openai', true)
      expect(store.setEnabledModels).toHaveBeenCalledWith(['anthropic/*', 'openai/*'])
    })

    it('CL1: enabledModels 空（全可用）→ no-op（不加 pattern，避免禁用其他）', () => {
      const { svc, store } = makeService({ enabledModels: [] })
      const ret = svc.toggleProviderEnabled('openai', true)
      expect(store.setEnabledModels).not.toHaveBeenCalled()
      expect(ret).toEqual({})
    })

    it('CL1: enabledModels undefined（全可用）→ no-op', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      svc.toggleProviderEnabled('openai', true)
      // 幂等：pattern 已在白名单，不重复加
      expect(store.setEnabledModels).not.toHaveBeenCalled()
    })
  })

  // ══ TC2: toggleProviderEnabled(false) 移除 <id>/* 与 <id>/model pattern ═════════════

  describe('TC2: toggleProviderEnabled(false) 移除 <id>/* 与 <id>/model pattern', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('移除 provider 级（<id>/*）+ model 级（<id>/<model>）所有 pattern', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*', 'openai/gpt-4', 'anthropic/*'] })
      svc.toggleProviderEnabled('openai', false)
      expect(store.setEnabledModels).toHaveBeenCalledWith(['anthropic/*'])
    })

    it('startsWith 带斜杠防前缀碰撞：openai 不误删 openai-compatible/*', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*', 'openai-compatible/*'] })
      svc.toggleProviderEnabled('openai', false)
      expect(store.setEnabledModels).toHaveBeenCalledWith(['openai-compatible/*'])
    })

    it('幂等：provider 不在白名单时 no-op', () => {
      const { svc, store } = makeService({ enabledModels: ['anthropic/*'] })
      svc.toggleProviderEnabled('openai', false)
      expect(store.setEnabledModels).not.toHaveBeenCalled()
      expect(store.clearEnabledModels).not.toHaveBeenCalled()
    })
  })

  // ══ TC3: 边界3 空数组检查——重算空时 clearEnabledModels（非写空数组）══════════════════

  describe('TC3: 边界3 空数组检查——重算空时 clearEnabledModels（delete 字段，CL2）', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('移除最后一个 pattern → clearEnabledModels 调用，setEnabledModels 不调用（非写空数组）', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      svc.toggleProviderEnabled('openai', false)
      expect(store.clearEnabledModels).toHaveBeenCalledTimes(1)
      expect(store.setEnabledModels).not.toHaveBeenCalled()
    })

    it('model 级 pattern 移除至空 → 同样 clearEnabledModels', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/gpt-4'] })
      svc.toggleProviderEnabled('openai', false)
      expect(store.clearEnabledModels).toHaveBeenCalledTimes(1)
      expect(store.setEnabledModels).not.toHaveBeenCalled()
    })
  })

  // ══ TC4: 边界2 defaultModel 检查——禁用承载 default 的 provider 时重选 ════════════════

  describe('TC4: 边界2 defaultModel 检查——禁用承载 default 的 provider 时重选', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('defaultModel=openai/gpt-4，禁用 openai → 重选为剩余 provider 的 model，返回 newDefault', () => {
      // B-2 混合合并后：catalog provider（如 anthropic）的 models 含 builtin 副本条目，
      // 重选结果随 builtin 目录漂移。候选用 custom id（other-llm）固定 mock 的 models 集，
      // 本用例聚焦「重选发生 + 写回」本身。
      const { svc, store } = makeService({
        models: {
          openai: { models: [{ id: 'gpt-4' }] },
          'other-llm': { models: [{ id: 'their-m' }] },
        },
        enabledModels: ['openai/*', 'other-llm/*'],
        defaultModel: { provider: 'openai', modelId: 'gpt-4' },
      })
      const ret = svc.toggleProviderEnabled('openai', false)
      // 重选写入 other-llm/their-m
      expect(store.setDefaultModel).toHaveBeenCalledWith('other-llm', 'their-m')
      expect(ret.newDefault).toEqual({ provider: 'other-llm', modelId: 'their-m' })
    })

    it('禁用的 provider 不承载 default → 不重选，返回空对象', () => {
      const { svc, store } = makeService({
        models: {
          openai: { models: [{ id: 'gpt-4' }] },
          anthropic: { models: [{ id: 'claude-3' }] },
        },
        enabledModels: ['openai/*', 'anthropic/*'],
        defaultModel: { provider: 'anthropic', modelId: 'claude-3' },
      })
      const ret = svc.toggleProviderEnabled('openai', false)
      expect(store.setDefaultModel).not.toHaveBeenCalled()
      expect(ret).toEqual({})
    })

    it('M5-02：剩余可用 provider 是 auth.json-only catalog → 重选凭据优先的 anthropic（生产真实路径）', () => {
      // 场景：openai 承载 default，禁用后唯一剩余可用是 auth.json 凭据的 catalog provider
      // anthropic（不在 models.json——生产 findValidDefaultModel 的 fallback 只扫 models.json，
      // 看不到它；pickEnabledDefaultModel 的 B1 凭据优先经 listProviders 双源聚合能看到）。
      const { svc, store } = makeService({
        models: { openai: { models: [{ id: 'gpt-4' }] } },
        enabledModels: ['openai/*'],
        defaultModel: { provider: 'openai', modelId: 'gpt-4' },
        authIds: ['anthropic'],
      })
      const ret = svc.toggleProviderEnabled('openai', false)
      // 白名单更新前读到旧 default（openai）→ 重选 anthropic 并持久化
      expect(store.setDefaultModel).toHaveBeenCalledWith('anthropic', expect.any(String))
      expect(ret.newDefault?.provider).toBe('anthropic')
      // 关键：setDefaultModel 被调用（非惰性等下次 getDefaultModel auto-fix）
      expect(store.setDefaultModel).toHaveBeenCalledTimes(1)
    })

    it('MF-3：重选 default 时跳过候选 provider 的已禁用 model（model 级 enabled 校验，M5-02 路径）', () => {
      // 场景：openai 承载 default，禁用 openai 后重选到候选 provider，但其 models[0]
      // 被用户显式禁用（enabled:false）。旧实现 pickEnabledDefaultModel 只校验 provider 级
      // p.enabled + p.models[0] 存在性，会把已禁用 model 写成新 default。修复后 find 首个启用 model。
      // 候选用 custom id（B-2 混合合并后 catalog 候选的 models 含 builtin 条目，会掩盖
      // 「跳过禁用 model」的意图——custom 候选集固定为 mock 的 models）。
      const { svc, store } = makeService({
        models: {
          openai: { models: [{ id: 'gpt-4' }] },
          'other-llm': { models: [{ id: 'disabled-m', enabled: false }, { id: 'enabled-m', enabled: true }] },
        },
        enabledModels: ['openai/*', 'other-llm/*'],
        defaultModel: { provider: 'openai', modelId: 'gpt-4' },
      })
      const ret = svc.toggleProviderEnabled('openai', false)
      // 重选跳过 disabled-m，选 enabled-m（首个启用 model）
      expect(store.setDefaultModel).toHaveBeenCalledWith('other-llm', 'enabled-m')
      expect(ret.newDefault).toEqual({ provider: 'other-llm', modelId: 'enabled-m' })
    })
  })

  // ══ TC6: setProvider 停用 provider 级 enabled 写入 ══════════════════════════════════

  describe('TC6: setProvider 停用 provider 级 enabled 写入（C5）', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('provider 级 enabled（data.enabled）不写入 models.json', () => {
      const { svc, store } = makeService({
        models: { openai: { name: 'OpenAI', models: [{ id: 'gpt-4' }] } },
      })
      svc.setProvider('openai', { enabled: false })
      const merged = store.upsertProvider.mock.calls[0][1] as Record<string, unknown>
      // provider 级 enabled 不写入（停用——改由 enabledModels 承载）
      expect('enabled' in merged).toBe(false)
    })

    it('model 级 enabled（data.models[].enabled）不写入 models.json（G3 写侧切换，0161efce4）', () => {
      // model 级启停迁 config/providers.json modelStates（providers.json 侧的写入断言见
      // provider-write-side-switch.test.ts「model enabled 写 providers.json modelStates」），
      // models.json 不再落 pi schema 外的寄生 enabled 字段。
      const { svc, store } = makeService({
        models: { openai: { name: 'OpenAI', models: [{ id: 'gpt-4' }] } },
      })
      svc.setProvider('openai', { models: [{ id: 'gpt-4', enabled: false }] })
      const merged = store.upsertProvider.mock.calls[0][1] as { models: Array<{ id: string; enabled?: boolean }> }
      expect('enabled' in merged.models[0]).toBe(false)
    })
  })

  // ══ setProvider 边界1 检查——新建 provider 加白名单 ══════════════════════════════════

  describe('setProvider 边界1检查：新建 provider 时 ensureProviderInWhitelist（TC5 setProvider 路径）', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('新建 provider（existingConfig===undefined）→ ensureProviderInWhitelist 调用', () => {
      const { svc, store } = makeService({ enabledModels: ['openai/*'] })
      svc.setProvider('my-custom', { name: 'My', models: [{ id: 'm1' }] })
      expect(store.ensureProviderInWhitelist).toHaveBeenCalledWith('my-custom')
    })

    it('已有 provider（existingConfig!==undefined）→ ensureProviderInWhitelist 不调用', () => {
      const { svc, store } = makeService({
        models: { openai: { name: 'OpenAI', models: [{ id: 'gpt-4' }] } },
        enabledModels: ['openai/*'],
      })
      svc.setProvider('openai', { name: 'OpenAI Renamed' })
      expect(store.ensureProviderInWhitelist).not.toHaveBeenCalled()
    })
  })

  // ══ TC7: 联动验证——toggle 后 listProviders 的 enabled 派生正确 ═══════════════════════

  describe('TC7: 联动——toggle 后 listProviders 的 enabled 派生正确反映', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('toggle(openai,false) 后 listProviders：openai→false，anthropic→true', () => {
      const { svc } = makeService({
        models: {
          openai: { models: [{ id: 'gpt-4' }] },
          anthropic: { models: [{ id: 'claude-3' }] },
        },
        enabledModels: ['openai/*', 'anthropic/*'],
      })
      svc.toggleProviderEnabled('openai', false)
      const byId = Object.fromEntries(svc.listProviders().map(p => [p.id, p]))
      expect(byId['openai'].enabled).toBe(false)
      expect(byId['anthropic'].enabled).toBe(true)
    })

    it('toggle(openai,true) 加白名单后 listProviders：openai→true', () => {
      const { svc } = makeService({
        models: {
          openai: { models: [{ id: 'gpt-4' }] },
          anthropic: { models: [{ id: 'claude-3' }] },
        },
        enabledModels: ['anthropic/*'],
      })
      // toggle 前 openai 未在白名单 → enabled=false
      expect(Object.fromEntries(svc.listProviders().map(p => [p.id, p]))['openai'].enabled).toBe(false)
      svc.toggleProviderEnabled('openai', true)
      expect(Object.fromEntries(svc.listProviders().map(p => [p.id, p]))['openai'].enabled).toBe(true)
    })
  })

  // ══ 边界3 持久化（CL2）：真实 pi-settings-store 验证 delete 字段后 settings.json 无 key ════

  describe('边界3 持久化（CL2）：clearEnabledModels 后 settings.json 物理无 enabledModels key', () => {
    let dir: string
    let agentDir: string
    // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
    const bd3Dirs: string[] = []

    beforeEach(() => {
      vi.clearAllMocks()
      dir = mkdtempSync(join(tmpdir(), 'toggle-bd3-'))
      bd3Dirs.push(dir)
      agentDir = join(dir, 'agent')
      mkdirSync(agentDir, { recursive: true })
      process.env.TAIJI_AGENT_DATA_DIR = dir
      setModelsPath(join(agentDir, 'models.json'))
      setSettingsPath(join(agentDir, 'settings.json'))
      invalidateSettingsCache()
    })

    afterEach(() => {
      delete process.env.TAIJI_AGENT_DATA_DIR
    })

    afterAll(() => {
      for (const d of bd3Dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it("setEnabledModels(['openai/*']) 后 clearEnabledModels → settings.json 无 enabledModels key", () => {
      // 先写一个非空白名单
      setEnabledModels(['openai/*'])
      let raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw.enabledModels).toEqual(['openai/*'])

      // clearEnabledModels 用 updateSettingsFields('model', delete) 删字段
      clearEnabledModels()
      // 文件仍存在（只删 key，非删文件）
      expect(existsSync(join(agentDir, 'settings.json'))).toBe(true)
      // JSON.stringify 丢弃 undefined 字段 → settings.json 物理无 enabledModels key
      raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect('enabledModels' in raw).toBe(false)
    })

    it("ensureProviderInWhitelist：enabledModels 非空时加 <id>/*，空时 no-op（真实行为）", () => {
      // 空（全可用）→ no-op，settings.json 不出现 enabledModels
      ensureProviderInWhitelist('openai')
      expect(existsSync(join(agentDir, 'settings.json'))).toBe(false)

      // 非空 → 加 pattern
      setEnabledModels(['anthropic/*'])
      ensureProviderInWhitelist('openai')
      const raw = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw.enabledModels).toEqual(['anthropic/*', 'openai/*'])

      // 幂等：重复加同 id 不重复
      ensureProviderInWhitelist('openai')
      const raw2 = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
      expect(raw2.enabledModels).toEqual(['anthropic/*', 'openai/*'])
    })
  })
});
// ════════════════ 来源: provider-read-source-switch.test.ts ════════════════
describe('provider-read-source-switch', () => {
  /**
   * A1-3 读源切换测试：listProviders 聚合层的 taiji 私有字段（authMethod/quota/modelStates）
   * 从 config/providers.json 双读回退（providers.json 优先 + models.json 旧寄生字段兜底）。
   *
   * 测试框架：vitest（从 vitest 导入 describe/it/expect，禁 node:test）。
   * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/provider-read-source-switch.test.ts
   *
   * 策略：真实文件系统（临时目录 + setModelsPath/setSettingsPath + TAIJI_AGENT_DATA_DIR env），
   * 与 provider-write-side-switch.test.ts 同模式。isCatalogProvider 走真实实现
   * （zai-coding-cn 是 builtin catalog provider）。
   */

  let dir: string
  let agentDir: string
  let extrasStore: TaijiProviderStore
  let configStore: PiConfigStore

  function writeModelsJson(providers: Record<string, unknown>): void {
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
  }

  function writeExtrasJson(providers: ProviderExtrasFile['providers']): void {
    const file: ProviderExtrasFile = { version: 1, providers }
    writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify(file, null, 2))
  }

  function makeSvc(authIds: string[] = []): ConfigService {
    // catalog 源候选 = (auth.json keys ∪ models.json catalog keys) ∩ builtinData——
    // builtin 副本路径测试需注入 authStorage 让凭据型 catalog provider 进入聚合
    const auth = authIds.length > 0
      ? { listCredentialIds: () => authIds, hasCredentialSync: () => true, getAllSync: () => Object.fromEntries(authIds.map(id => [id, { type: 'api_key', key: 'k' }])) } as never
      : undefined
    // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（真 PiConfigStore 读同一 models.json）
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: auth ?? { getAllSync: () => ({}) },
      configStore,
    })
    return new ConfigService('/tmp/project', configStore, auth, extrasStore, undefined, resolver)
  }

  function byId(svc: ConfigService): Record<string, ReturnType<ConfigService['listProviders']>[number]> {
    return Object.fromEntries(svc.listProviders().map(p => [p.id, p]))
  }

  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const readSwitchDirs: string[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provider-read-source-switch-'))
    readSwitchDirs.push(dir)
    agentDir = join(dir, 'agent')
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    process.env.TAIJI_AGENT_DATA_DIR = dir
    setModelsPath(join(agentDir, 'models.json'))
    setSettingsPath(join(agentDir, 'settings.json'))
    invalidateSettingsCache()
    extrasStore = new TaijiProviderStore(join(agentDir, 'config', 'providers.json'))
    configStore = new PiConfigStore()
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
  })

  afterAll(() => {
    for (const d of readSwitchDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('A1-3 验收 1：聚合层读源（providers.json 优先）', () => {
    it('providers.json 有 authMethod/quota → catalog 与 custom 均读到（models.json 无寄生字段）', () => {
      writeModelsJson({
        'zai-coding-cn': { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' },
        'my-proxy': { apiKey: 'sk-x', baseUrl: 'https://proxy.example.com' },
      })
      writeExtrasJson({
        'zai-coding-cn': { authMethod: 'api_key', quota: { fetcher: 'zhipu', enabled: true, apiKeySet: true } },
        'my-proxy': { authMethod: 'env_var', quota: { fetcher: 'kimi', enabled: false } },
      })

      const m = byId(makeSvc())

      // catalog 源：显式 authMethod 标注 + quota 来自 providers.json
      expect(m['zai-coding-cn'].authMethod).toBe('api_key')
      expect(m['zai-coding-cn'].quota).toEqual({ fetcher: 'zhipu', enabled: true, apiKeySet: true })
      // custom 源同
      expect(m['my-proxy'].authMethod).toBe('env_var')
      expect(m['my-proxy'].quota).toEqual({ fetcher: 'kimi', enabled: false })
    })

    it('fallback：providers.json 无条目 + models.json 有旧寄生字段（迁移失败窗口）→ 仍能读到', () => {
      writeModelsJson({
        'zai-coding-cn': {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          authMethod: 'oauth',
          quota: { fetcher: 'zhipu', enabled: true, cookieSet: true },
        },
        'my-proxy': {
          apiKey: '$MY_KEY',
          authMethod: 'env_var',
          quota: { fetcher: 'kimi', enabled: true },
        },
      })
      // providers.json 文件不存在（无条目）→ 双读回退 models.json 旧寄生字段

      const m = byId(makeSvc())

      expect(m['zai-coding-cn'].authMethod).toBe('oauth')
      expect(m['zai-coding-cn'].quota).toEqual({ fetcher: 'zhipu', enabled: true, cookieSet: true })
      expect(m['my-proxy'].authMethod).toBe('env_var')
      expect(m['my-proxy'].quota).toEqual({ fetcher: 'kimi', enabled: true })
    })

    it('providers.json 优先级：两处同 id 时 providers.json 胜（models.json 旧值不复活）', () => {
      writeModelsJson({
        'zai-coding-cn': {
          authMethod: 'oauth',
          quota: { fetcher: 'stale-fetcher', enabled: false },
        },
      })
      writeExtrasJson({
        'zai-coding-cn': { authMethod: 'api_key', quota: { fetcher: 'zhipu', enabled: true } },
      })

      const m = byId(makeSvc())

      expect(m['zai-coding-cn'].authMethod).toBe('api_key')
      expect(m['zai-coding-cn'].quota).toEqual({ fetcher: 'zhipu', enabled: true })
    })

    it('两处皆无 → authMethod 走 derive 推断、quota 为 undefined', () => {
      writeModelsJson({
        'zai-coding-cn': { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' },
        'env-provider': { apiKey: '$MY_TOKEN', baseUrl: 'https://x.example.com' },
        'key-provider': { apiKey: 'sk-plain', baseUrl: 'https://y.example.com' },
        'bare-provider': { baseUrl: 'https://z.example.com' },
      })

      const m = byId(makeSvc())

      // catalog 无 override 凭据且无标注 → undefined；apiKey 推断：$开头→env_var / 非空→api_key / 缺省→undefined
      expect(m['zai-coding-cn'].authMethod).toBeUndefined()
      expect(m['env-provider'].authMethod).toBe('env_var')
      expect(m['key-provider'].authMethod).toBe('api_key')
      expect(m['bare-provider'].authMethod).toBeUndefined()
      // quota 双读皆 miss → undefined
      expect(m['zai-coding-cn'].quota).toBeUndefined()
      expect(m['env-provider'].quota).toBeUndefined()
    })
  })

  describe('A1-3 验收 2：modelStates 过滤（models[].enabled 迁移后等价）', () => {
    it('override models 路径：providers.json modelStates enabled=false → 聚合输出过滤行为与迁移前一致', () => {
      // 迁移前形态（models.json 寄生 enabled）——等价基准
      writeModelsJson({
        'zai-coding-cn': {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          models: [
            { id: 'glm-5.3', name: 'GLM 5.3' },
            { id: 'glm-5.2', name: 'GLM 5.2', enabled: false },
          ],
        },
      })
      const before = byId(makeSvc())['zai-coding-cn'].models
      expect(before.find(x => x.id === 'glm-5.3')?.enabled).toBe(true)
      expect(before.find(x => x.id === 'glm-5.2')?.enabled).toBe(false)

      // 迁移后形态（providers.json modelStates）——同一过滤结果
      writeModelsJson({
        'zai-coding-cn': {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          models: [
            { id: 'glm-5.3', name: 'GLM 5.3' },
            { id: 'glm-5.2', name: 'GLM 5.2' },
          ],
        },
      })
      writeExtrasJson({
        'zai-coding-cn': { modelStates: { 'glm-5.2': { enabled: false } } },
      })
      const after = byId(makeSvc())['zai-coding-cn'].models
      expect(after.find(x => x.id === 'glm-5.3')?.enabled).toBe(true)
      expect(after.find(x => x.id === 'glm-5.2')?.enabled).toBe(false)
    })

    it('custom provider 的 modelStates 同样生效', () => {
      writeModelsJson({
        'my-proxy': {
          apiKey: 'sk-x',
          models: [{ id: 'm1' }, { id: 'm2' }],
        },
      })
      writeExtrasJson({ 'my-proxy': { modelStates: { m1: { enabled: false } } } })

      const models = byId(makeSvc())['my-proxy'].models
      expect(models.find(x => x.id === 'm1')?.enabled).toBe(false)
      expect(models.find(x => x.id === 'm2')?.enabled).toBe(true)
    })

    it('builtin 副本路径：modelStates 对 catalog 内置模型生效（providers.json 手写场景）', () => {
      // catalog provider 无 override、凭据在 auth.json → models 兜底 builtin 副本；modelStates 仍应用
      writeModelsJson({})
      writeExtrasJson({ 'zai-coding-cn': { modelStates: {} } })
      // 先取一个真实 builtin model id 构造禁用态
      const svc = makeSvc(['zai-coding-cn'])
      const firstModel = byId(svc)['zai-coding-cn'].models[0]
      expect(firstModel).toBeDefined()

      writeExtrasJson({ 'zai-coding-cn': { modelStates: { [firstModel.id]: { enabled: false } } } })
      const models = byId(makeSvc(['zai-coding-cn']))['zai-coding-cn'].models
      expect(models.find(x => x.id === firstModel.id)?.enabled).toBe(false)
    })
  })
});
// ════════════════ 来源: config-service.test.ts ════════════════
describe('config-service', () => {
  /**
   * ConfigService — runtime enabled 读写链路（W2）端到端单测。
   *
   * 用真实 PiConfigStore（指向临时目录的 models.json）验证：
   * U1 listProviders 返回 provider 级 api 字段（修复编辑回填丢失 api，P0-1）+ enabled
   * U2 setProvider 写入 enabled 并被 listProviders 读回（真实读写 models.json，非硬编码）
   * U3 setProvider 写入 model 级 enabled 并被 aggregateModels 过滤（在 model-service.test.ts 验证过滤逻辑，
   *    此处只验证 listProviders 读回 model 级 enabled 字段）
   *
   * setup 模式复用 pi-provider-store.test.ts：setModelsPath/setSettingsPath 指向临时目录 +
   * writeModels 落盘 + refreshModels 刷缓存。
   */


  const mkdtempP = promisify(mkdtemp)
  const rmP = promisify(rm)

  let tmpDir: string
  let configStore: PiConfigStore
  let configService: ConfigService

  /**
   * M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（D3 唯一通道）。
   * auth.json 路径指向临时目录（零凭据 miss），models.json 路径经真 configStore。
   */
  function makeResolver(store: PiConfigStore): ProviderCredentialResolver {
    return new ProviderCredentialResolver({
      authService: { getCredential: async () => undefined },
      authStorage: new AuthStorage(join(tmpDir, 'agent', 'auth.json')),
      configStore: store,
    })
  }

  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtemp 独占目录，隔离不变）。
  const configSvcDirs: string[] = []

  beforeEach(async () => {
    tmpDir = await mkdtempP(join(tmpdir(), 'config-service-test-'))
    configSvcDirs.push(tmpDir)
    mkdirSync(join(tmpDir, 'agent'), { recursive: true })
    // 指向临时目录，避免污染真实 ~/.taiji/agent
    setModelsPath(join(tmpDir, 'agent', 'models.json'))
    setSettingsPath(join(tmpDir, 'agent', 'settings.json'))
    refreshModels()
    // ConfigService 接受 IConfigStore；用真实 PiConfigStore 走完整读写链路
    configStore = new PiConfigStore()
    configService = new ConfigService(tmpDir, configStore, undefined, undefined, undefined, makeResolver(configStore))
  })

  afterAll(async () => {
    for (const d of configSvcDirs) await rmP(d, { recursive: true, force: true })
  })

  // ── U1: listProviders 返回 provider 级 api 字段 ────────────────────
  // 修复编辑回填丢失 api：前端编辑 provider 时需用 api 字段回填 type 下拉，
  // listProviders 不返回 api 会导致编辑后 type 丢失（P0-1）。
  describe('ConfigService.listProviders · provider 级 api 字段（U1，修复 P0-1）', () => {
    it('返回 provider 的 api 字段（非 undefined）', () => {
      const models: PiModelsConfig = {
        providers: {
          p1: {
            api: 'anthropic-messages',
            apiKey: 'sk-x',
            enabled: true,
            models: [],
          },
        },
      }
      writeModels(models)
      refreshModels()

      const providers = configService.listProviders()
      // 目录自 K8 起恒含附加段渠道定义行（opendesign，catalog），按 id 取行不首行解构
      const p1 = providers.find(p => p.id === 'p1')
      expect(p1).toBeDefined()
      // 关键断言：api 字段必须回填，否则前端编辑 provider 时 type 下拉丢失
      expect(p1!.api).toBe('anthropic-messages')
    })

    it('enabled=true 的 provider 返回 enabled === true', () => {
      const models: PiModelsConfig = {
        providers: {
          p1: {
            apiKey: 'sk-x',
            enabled: true,
            models: [],
          },
        },
      }
      writeModels(models)
      refreshModels()

      const providers = configService.listProviders()
      expect(providers.find(p => p.id === 'p1')!.enabled).toBe(true)
    })
  })

  // ── U2: provider 级 enabled 读写链路（enabledModels 白名单模型）────────
  // wave3/wave4 演进：provider 级 enabled 从「models.json provider.enabled 字段」迁移到
  // 「settings.json enabledModels 白名单」。setProvider 不再写 provider.enabled（wave3 C5/TC6：
  // 前端 provider 启用切换改走 toggleProviderEnabled），listProviders 的 enabled 从
  // deriveEnabled(id, enabledModels) 派生（DM3/F2，不读 models.json provider.enabled）。
  //
  // 故 U2 的读写链路 = toggleProviderEnabled 写 enabledModels 白名单 → listProviders 经
  // deriveEnabled 读回。白名单空/undefined = 全可用（deriveEnabled 恒 true）；非空 = 白名单匹配才启用。
  // 要测「禁用」语义，须先让白名单非空（模拟用户已显式收窄启用范围）——空白名单下 toggle(false) 幂等 no-op。
  describe('ConfigService · provider 级 enabled 读写链路（U2，enabledModels 白名单模型）', () => {
    it('toggleProviderEnabled(p1, false) 后 listProviders 读回 enabled === false', () => {
      writeModels({
        providers: {
          p1: { apiKey: 'sk-x', models: [{ id: 'm1', name: 'M1' }] },
          p2: { apiKey: 'sk-y', models: [{ id: 'm2', name: 'M2' }] },
        },
      })
      refreshModels()
      // 建立非空白名单（模拟用户已显式启用部分 provider）。空白名单=全可用，toggle(false) 幂等 no-op。
      configStore.setEnabledModels(['p1/*', 'p2/*'])

      configService.toggleProviderEnabled('p1', false)

      const providers = configService.listProviders()
      // p1 被移出白名单 → deriveEnabled(p1) === false
      expect(providers.find(p => p.id === 'p1')?.enabled).toBe(false)
      // 副作用断言：禁用 p1 不误伤 p2（startsWith('p1/') 不匹配 'p2/*'，防 openai vs openai-compatible 前缀碰撞）
      expect(providers.find(p => p.id === 'p2')?.enabled).toBe(true)
    })

    it('toggleProviderEnabled(p1, true) 把已禁用的 p1 加回白名单后读回 enabled === true', () => {
      writeModels({
        providers: {
          p1: { apiKey: 'sk-x', models: [{ id: 'm1', name: 'M1' }] },
          p2: { apiKey: 'sk-y', models: [{ id: 'm2', name: 'M2' }] },
        },
      })
      refreshModels()
      // p1 不在白名单（已被禁用），p2 在 → 非空白名单下 deriveEnabled(p1) === false
      configStore.setEnabledModels(['p2/*'])
      expect(configService.listProviders().find(p => p.id === 'p1')?.enabled).toBe(false)

      // toggle(true) 在白名单非空时补加 p1/*（空白名单下 no-op，故前置条件必须非空）
      configService.toggleProviderEnabled('p1', true)

      expect(configService.listProviders().find(p => p.id === 'p1')?.enabled).toBe(true)
    })

    it('toggleProviderEnabled(p1, false) 后盘上 settings.json 持久化移除 p1 pattern（端到端非硬编码）', () => {
      writeModels({
        providers: {
          p1: { apiKey: 'sk-x', models: [{ id: 'm1', name: 'M1' }] },
          p2: { apiKey: 'sk-y', models: [{ id: 'm2', name: 'M2' }] },
        },
      })
      refreshModels()
      configStore.setEnabledModels(['p1/*', 'p2/*'])

      configService.toggleProviderEnabled('p1', false)

      // 直接读盘验证（绕过 service 缓存）：enabledModels 白名单落盘到 settings.json（非 models.json）
      const raw = readFileSync(
        join(tmpDir, 'agent', 'settings.json'),
        'utf-8',
      )
      const parsed = JSON.parse(raw) as { enabledModels?: string[] }
      // p1 的 pattern 被移除，仅剩 p2（startsWith('p1/') 统一匹配 provider 级与 model 级 pattern）
      expect(parsed.enabledModels).toEqual(['p2/*'])
      expect(parsed.enabledModels?.some(p => p.startsWith('p1/'))).toBe(false)
    })
  })

  // ── 向上兼容：存量 provider 无 enabled 字段时默认视为启用 ──────────
  // config.enabled !== false 语义：undefined 和 true 都视为启用，
  // 只有显式 false 才禁用（向上兼容存量无此字段的 provider）。
  describe('ConfigService.listProviders · 向上兼容（无 enabled 字段默认 true）', () => {
    it('存量 provider 无 enabled 字段时 enabled === true（向上兼容）', () => {
      // 故意不写 enabled 字段（模拟存量 models.json）
      const models: PiModelsConfig = {
        providers: {
          legacy: {
            apiKey: 'sk-legacy',
            models: [{ id: 'm1' }],
          },
        },
      }
      writeModels(models)
      refreshModels()

      const providers = configService.listProviders()
      expect(providers.find(p => p.id === 'legacy')!.enabled).toBe(true)
    })
  })

  // ── U3 前置：listProviders 读回 model 级 enabled（aggregateModels 过滤在 model-service.test.ts 验证）──
  describe('ConfigService.listProviders · model 级 enabled 透传', () => {
    it('model 级 enabled=false 透传到 listProviders 结果', () => {
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            models: [
              { id: 'm1', name: 'M1', enabled: false },
              { id: 'm2', name: 'M2', enabled: true },
            ],
          },
        },
      })
      refreshModels()

      const providers = configService.listProviders()
      const models = providers.find(p => p.id === 'p1')!.models
      // model 级 enabled 透传，供 aggregateModels 过滤判断
      expect(models.find(m => m.id === 'm1')?.enabled).toBe(false)
      expect(models.find(m => m.id === 'm2')?.enabled).toBe(true)
    })
  })

  // ── U3b: setProvider 的 model 合并写路径必须保留传入的 enabled/api/baseUrl ──
  // review 发现：setProvider 的 model 合并循环只写 name/contextWindow/input/thinkingLevelMap，
  // 前端回传的 api/baseUrl/enabled 被丢弃。新模型（base={}）和编辑现有模型场景都会丢字段。
  // 此 describe 走 setProvider 写路径（而非 writeModels 直写），断言字段真落盘。
  // [G3 写侧切换] enabled 的落点改为 providers.json modelStates（models.json 不再写寄生字段）。
  describe('ConfigService.setProvider · model 级字段写路径（U3b，修复 review must_fix #1）', () => {
    it('新模型经 setProvider 保存后 enabled 生效（G3：落 providers.json modelStates，models.json 不落 enabled）', async () => {
      // 先建空 provider
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            models: [],
          },
        },
      })
      refreshModels()

      // [G3] enabled 落 providers.json modelStates——注入 extrasStore（生产恒注入）；
      // 未注入时 enabled 丢弃 + warn（宁丢不写错位，provider-write-side-switch.test.ts 覆盖）
      const extrasStore = new TaijiProviderStore(join(tmpDir, 'agent', 'config', 'providers.json'))
      const svc = new ConfigService(tmpDir, configStore, undefined, extrasStore, undefined, makeResolver(configStore))

      // setProvider 传入含 enabled 的 model（新模型，base={}）。modelStates 写入经
      // withFileLock 异步 RMW——必须 await 落盘后再断言
      await svc.setProvider('p1', {
        models: [
          { id: 'm1', enabled: false },
          { id: 'm2', enabled: true },
        ],
      })

      // 聚合层读 modelStates：enabled 语义保留（编辑保存不丢失）
      const providers = svc.listProviders()
      const models = providers.find(p => p.id === 'p1')!.models
      expect(models.find(m => m.id === 'm1')?.enabled).toBe(false)
      expect(models.find(m => m.id === 'm2')?.enabled).toBe(true)

      // models.json 不再序列化 enabled（pi schema 外寄生字段禁复活）
      const raw = JSON.parse(readFileSync(join(tmpDir, 'agent', 'models.json'), 'utf-8'))
      const rawModels = raw.providers.p1.models as Array<Record<string, unknown>>
      expect(rawModels.find(m => m.id === 'm1')).not.toHaveProperty('enabled')
      expect(rawModels.find(m => m.id === 'm2')).not.toHaveProperty('enabled')
    })

    it('model 级 api/baseUrl 经 setProvider 保存后落盘（编辑场景）', () => {
      // 先建含 m1 的 provider（m1 无 api/baseUrl）
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            api: 'anthropic-messages',
            models: [{ id: 'm1', name: 'M1' }],
          },
        },
      })
      refreshModels()

      // 编辑 m1，补 model 级 api/baseUrl（覆盖 provider 默认）
      configService.setProvider('p1', {
        models: [
          { id: 'm1', name: 'M1', api: 'openai-completions', baseUrl: 'https://m1.example.com' },
        ],
      })

      const providers = configService.listProviders()
      const m1 = providers.find(p => p.id === 'p1')!.models.find(m => m.id === 'm1')
      expect(m1?.api).toBe('openai-completions')
      expect(m1?.baseUrl).toBe('https://m1.example.com')
    })

    it('model 级 compat 经 setProvider 保存后落盘（修复隐性数据丢失 bug）', () => {
      // 先建含 m1 的 provider（m1 已有 compat——模拟用户手改 json 配好的）
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            api: 'openai-completions',
            models: [{
              id: 'm1',
              name: 'M1',
              compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek' },
            }],
          },
        },
      })
      refreshModels()

      // 前端编辑 provider（不改 m1 的 compat——localModels 经 ...m 展开回传）
      // bug 复现：setProvider 合并逻辑若不透传 compat，m1.compat 会被静默丢弃
      configService.setProvider('p1', {
        models: [
          { id: 'm1', name: 'M1', compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek' } },
        ],
      })

      const providers = configService.listProviders()
      const m1 = providers.find(p => p.id === 'p1')!.models.find(m => m.id === 'm1')
      expect(m1?.compat).toEqual({ supportsDeveloperRole: false, thinkingFormat: 'deepseek' })
    })

    it('model 级 compat 显式覆盖：编辑后 compat 更新落盘', () => {
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            api: 'openai-completions',
            models: [{ id: 'm1', compat: { supportsDeveloperRole: true } }],
          },
        },
      })
      refreshModels()

      // 用户在 UI 把 supportsDeveloperRole 改成 false
      configService.setProvider('p1', {
        models: [
          { id: 'm1', compat: { supportsDeveloperRole: false } },
        ],
      })

      const m1 = configService.listProviders().find(p => p.id === 'p1')!.models.find(m => m.id === 'm1')
      expect(m1?.compat).toEqual({ supportsDeveloperRole: false })
    })

    it('setProvider 删除已存在的 compat（compat === undefined 触发删除）', () => {
      // 1. 先写一个带 compat 的 model（模拟用户已配好的 compat）
      writeModels({
        providers: {
          p1: {
            apiKey: 'sk-x',
            api: 'openai-completions',
            models: [{ id: 'm1', compat: { thinkingFormat: 'xml' } }],
          },
        },
      })
      refreshModels()

      // 2. setProvider 传 models 不含 compat 字段（compat 为 undefined）——模拟前端 clearAll 按钮
      //    buildMap() 全 passthrough 时 buildCompat 返回 undefined，前端整体提交 models 时
      //    该 model 无 compat 键，应触发 else if 删除分支。
      configService.setProvider('p1', {
        models: [{ id: 'm1' }],
      })

      // 3. 读回的 compat 应为 undefined（被 delete，而非保留盘上旧值）
      const m1 = configService.listProviders()[0]!.models.find(m => m.id === 'm1')
      expect(m1?.compat).toBeUndefined()
    })
  })

  // ── W1: loadAgents sourceType 必须随来源目录推断（不再恒 'pi'）──────
  // 背景：config-service.loadAgents 旧版把每个 agent 硬编码 source/sourceType = 'pi'，
  // 导致 Settings Agent 页按 Claude/Agents tab 过滤时永远空（即便文件来自 ~/.claude/agents）。
  // W1 修复：agent-crud.listAgentFiles 扫描时按 discovered 目录 inferSourceType 填 sourceType，
  // config-service.loadAgents 透传该字段。
  // 这里 mock configStore.listAgentFiles 返回带不同 sourceType 的 entry，
  // 验证 loadAgents 不再恒 pi，而是如实透传。
  describe('ConfigService.loadAgents · sourceType 随来源推断（W1，修复 tab 过滤失效）', () => {
    /**
     * 构造一个最小 fake configStore：只实现 loadAgents 用到的方法。
     * listAgentFiles 按 mockFiles 返回（含 sourceType），其余方法返回安全空值。
     * 跳过真实 PiConfigStore 是为了隔离：本测只验证「f.sourceType → AgentInfo.sourceType 透传」，
     * 不关心目录扫描/去重逻辑（那部分在 agent-crud 层，由真实文件验证更合适）。
     */
    function makeFakeStore(
      mockFiles: Array<{ name: string; path: string; content: string; sourceType: string }>,
    ) {
      return {
        getPiAgentDir: () => '/fake/agent',
        getAgentDirs: () => [] as string[],
        listAgentFiles: () => mockFiles,
        // 以下方法 loadAgents 不会触达，给空实现满足 ConfigService 构造签名
        getDefaultModel: () => null,
        setDefaultModel: () => undefined,
        readModels: () => ({ providers: {} }),
        getProviderConfig: () => undefined,
        upsertProvider: () => ({}),
        removeProvider: () => ({ removed: false }),
        applyTypeTranslation: (t: string) => t,
        getSkillPaths: () => [] as string[],
        setSkillPaths: () => undefined,
        addSkillPath: () => undefined,
        removeSkillPath: () => undefined,
        migrateSettingsSkillsToDiscovery: () => undefined,
        setAgentDirs: () => undefined,
        writeAgentFile: () => undefined,
        deleteAgentFile: () => false,
        getConfigDir: () => '/fake/config',
      }
    }

    it('claude 目录来源的 agent sourceType === "claude"（非 pi）', () => {
      const store = makeFakeStore([
        {
          name: 'code-review',
          path: '/home/u/.claude/agents/code-review.md',
          content: '---\nname: Code Review\n---\nreview code',
          sourceType: 'claude',
        },
      ])
      const svc = new ConfigService('/fake/project', store as unknown as InstanceType<typeof PiConfigStore>)

      const agents = svc.loadAgents('/fake/project')
      expect(agents).toHaveLength(1)
      // 关键断言：sourceType 必须如实透传，不能恒 pi（否则 Claude tab 过滤失效）
      expect(agents[0]!.sourceType).toBe('claude')
      expect(agents[0]!.source).toBe('claude')
    })

    it('agents 目录来源的 agent sourceType === "agents"', () => {
      const store = makeFakeStore([
        {
          name: 'builder',
          path: '/home/u/.agents/agents/builder.md',
          content: '---\nname: Builder\n---\nbuild things',
          sourceType: 'agents',
        },
      ])
      const svc = new ConfigService('/fake/project', store as unknown as InstanceType<typeof PiConfigStore>)

      const agents = svc.loadAgents('/fake/project')
      expect(agents[0]!.sourceType).toBe('agents')
      expect(agents[0]!.source).toBe('agents')
    })

    it('混合来源各自透传（claude / agents / pi 共存）', () => {
      const store = makeFakeStore([
        {
          name: 'reviewer',
          path: '/h/.claude/agents/reviewer.md',
          content: '---\nname: Reviewer\n---',
          sourceType: 'claude',
        },
        {
          name: 'planner',
          path: '/h/.agents/agents/planner.md',
          content: '---\nname: Planner\n---',
          sourceType: 'agents',
        },
        {
          name: 'default',
          path: '/h/.taiji/agent/agents/default.md',
          content: '---\nname: Default\n---',
          sourceType: 'pi',
        },
      ])
      const svc = new ConfigService('/fake/project', store as unknown as InstanceType<typeof PiConfigStore>)

      const agents = svc.loadAgents('/fake/project')
      const byId = new Map(agents.map(a => [a.id, a]))
      expect(byId.get('reviewer')?.sourceType).toBe('claude')
      expect(byId.get('planner')?.sourceType).toBe('agents')
      expect(byId.get('default')?.sourceType).toBe('pi')
    })

    it('sourceType 缺失时兜底为 pi（向后兼容旧 entry 无此字段）', () => {
      // 旧版 agent-crud 不填 sourceType（字段缺失 = undefined，非空串）；
      // config-service 用 ?? 'pi' 兜底，避免 undefined 污染前端。
      // 注意：?? 只兜底 null/undefined，不兜底空串——而 inferSourceType 运行时
      // 至少返回 'custom'，不会产出空串，故这里只测 undefined 这条兜底路径。
      const store = makeFakeStore([
        {
          name: 'legacy',
          path: '/h/somewhere/legacy.md',
          content: '---\nname: Legacy\n---',
          sourceType: '',
        },
      ])
      // 模拟「字段缺失」：删除 sourceType（等价于旧 entry 无此字段）
      delete (store.listAgentFiles()[0] as { sourceType?: string }).sourceType
      const svc = new ConfigService('/fake/project', store as unknown as InstanceType<typeof PiConfigStore>)

      const agents = svc.loadAgents('/fake/project')
      // undefined → 兜底 pi
      expect(agents[0]!.sourceType).toBe('pi')
      expect(agents[0]!.source).toBe('pi')
    })
  })

  // ── LLM retry 域委托（llm-retry-settings 设计 §3.4：单行委托注入 port）──────────

  describe('ConfigService · resolver 显式检查访问器（R2 S-1 修复契约机器锁定，R3 S-4 补测）', () => {
    it('两参构造 + 调 provider 三方法 → 带恢复指引的 Error（非静默成功 / 非深处 TypeError）', async () => {
      // 与上方 llmRetrySettings 未注入抛错用例同模式：少参构造 = 测试构造错误，报错指向恢复动作
      const svc = new ConfigService(tmpDir, configStore)
      const expected = '[config-service] providerCredentialResolver 未注入'
      expect(() => svc.listProviders()).toThrow(expected)
      expect(() => svc.toggleProviderEnabled('p1', true)).toThrow(expected)
      // removeProviderByKind 是 async 方法：同步段抛错 → 拒绝的 Promise，用 rejects 断言
      await expect(svc.removeProviderByKind('p1', 'custom')).rejects.toThrow(expected)
      // 恢复指引文案可操作：指向注入 resolver / 改用 provider 无关实例（错误 → 权威源 → 重试闭环）
      try {
        svc.listProviders()
        expect.unreachable('listProviders should have thrown')
      } catch (e) {
        expect((e as Error).message).toContain('注入 resolver')
        expect((e as Error).message).toContain('listProviders / toggleProviderEnabled / removeProviderByKind')
      }
    })
  })

  describe('ConfigService · LLM retry 域（llmRetrySettings port）', () => {
    it('未注入 port：getRetryConfig / setRetryConfig 抛错（可选注入防御，生产恒注入）', () => {
      // beforeEach 构造的 configService 只传 2 个参数（未注入 llmRetrySettings）
      expect(() => configService.getRetryConfig()).toThrow('[config-service] llmRetrySettings not available (getRetryConfig)')
      expect(() => configService.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1000 })).toThrow(
        '[config-service] llmRetrySettings not available (setRetryConfig)',
      )
    })

    it('注入 port：读写单行委托（参数与返回值透传，ConfigService 不做 retry 域业务）', () => {
      const snapshot: LlmRetryConfigSnapshot = {
        configured: false,
        config: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
      }
      const getRetryConfig = vi.fn(() => snapshot)
      const setRetryConfig = vi.fn((): { ok: boolean; error?: string } => ({ ok: true }))
      const svc = new ConfigService(tmpDir, configStore, undefined, undefined, {
        getRetryConfig,
        setRetryConfig,
      } as unknown as ILlmRetrySettings)

      expect(svc.getRetryConfig()).toBe(snapshot)
      expect(getRetryConfig).toHaveBeenCalledTimes(1)

      const arg: LlmRetryConfig = { enabled: true, maxRetries: 1, baseDelayMs: 1000 }
      expect(svc.setRetryConfig(arg)).toEqual({ ok: true })
      expect(setRetryConfig).toHaveBeenCalledWith(arg)
    })
  })

  // ── M2c：D3 链 5 接线（构造器注入 → listProviders 消费）────────────────────────
  // 「装配点真的传了」的落点 = ConfigService 构造器（组合根 index.ts 以第 6 参传入）与
  // listProviders 的透传。本组用真实 ConfigService 构造 + 真实 PiConfigStore，证明 resolver
  // 经构造器到达 listProvidersImpl 并真实参与凭据判定（而非只测「listProvidersImpl 注入了就生效」）。
  describe('M2c: ConfigService 构造器注入 providerCredentialResolver（D3 链 5 接线）', () => {
    /** 假 resolver：仅暴露接口三方法（批量方法返回值可控，用于证明其输出被消费）。 */
    function makeSetResolver(credentialIds: string[]) {
      const listCredentialBackedProviderIds = vi.fn(() => new Set(credentialIds))
      return {
        resolver: {
          hasProviderCredential: vi.fn(() => false),
          listCredentialBackedProviderIds,
          resolveProviderCredential: vi.fn(async () => undefined),
          resolveProviderApiKeyRaw: async () => undefined,
          resolveProviderBaseUrl: vi.fn(() => undefined),
        },
        listCredentialBackedProviderIds,
      }
    }

    it('注入后 listProviders 经 resolver 批量 sync 版判定凭据（调用 + 输出被消费）', () => {
      // 该 provider 在 models.json 无 apiKey：status=connected 只能来自 resolver 的批量结果
      writeModels({ providers: { 'custom-no-key': { name: 'NoKey', models: [{ id: 'm1' }] } } })
      refreshModels()
      const { resolver, listCredentialBackedProviderIds } = makeSetResolver(['custom-no-key'])
      const svc = new ConfigService(tmpDir, configStore, undefined, undefined, undefined, resolver)

      const providers = svc.listProviders()

      expect(listCredentialBackedProviderIds).toHaveBeenCalledTimes(1)
      expect(providers.find(p => p.id === 'custom-no-key')?.status).toBe('connected')
      expect(providers.find(p => p.id === 'custom-no-key')?.apiKeySet).toBe(false)
    })

    it('对照：resolver 空集 → 同一份数据不判 connected（差异证明 resolver 输出被消费；M2fg 恒注入形态）', () => {
      writeModels({ providers: { 'custom-no-key': { name: 'NoKey', models: [{ id: 'm1' }] } } })
      refreshModels()
      const { resolver } = makeSetResolver([])
      const svc = new ConfigService(tmpDir, configStore, undefined, undefined, undefined, resolver)

      const providers = svc.listProviders()

      expect(providers.find(p => p.id === 'custom-no-key')?.status).toBe('not_configured')
    })
  })
});
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-load-dedupe', () => {
describe('ExtensionService.getExtensionPaths 同名去重（P7）', () => {
  beforeEach(() => {
    // 静默 dev 模式 builtin 路径缺失 warn + 去重 skip warn
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    setSettingsPath(getActiveSettingsPath())
  })

  // [round6 慢用例治理] 删除推迟 afterAll：registeredRoots 每例各一条（mkdtempSync
  // 独占目录，隔离不变），汇总一次删替代逐例删。
  afterAll(() => {
    for (const r of registeredRoots.splice(0)) {
      rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('双路径同名：discovery 目录 + settings npm 版 → 注入列表只含 npm 版一份', async () => {
    const { service, npmPkgDir, discoveryDirs } = setup({
      discoveryDirs: [EXT_NAME],
      packages: [`npm:${EXT_NAME}`],
      disabled: [],
    })
    writeDiscoveryExtension(discoveryDirs[0], 'pi-session-reader', EXT_NAME)

    const paths = await service.getExtensionPaths()
    expect(paths).toEqual([npmPkgDir])
    expect(paths).toHaveLength(1)
  })

  it('单路径（仅 discovery 目录）：注入 discovery 版，行为不变', async () => {
    const { service, discoveryDirs } = setup({ discoveryDirs: [EXT_NAME], packages: [], disabled: [] })
    const discoveryPkgDir = writeDiscoveryExtension(discoveryDirs[0], 'pi-session-reader', EXT_NAME)
    // discovery 源注入的是入口文件路径（复刻 pi collectAutoExtensionEntries，--extension 接受文件入口）
    const paths = await service.getExtensionPaths()
    expect(paths).toEqual([join(discoveryPkgDir, 'index.ts')])
  })

  it('单路径（仅 settings npm 版）：注入 npm 版，行为不变', async () => {
    const { service, npmPkgDir } = setup({ discoveryDirs: [], packages: [`npm:${EXT_NAME}`], disabled: [] })

    const paths = await service.getExtensionPaths()
    expect(paths).toEqual([npmPkgDir])
  })

  it('双路径不同名扩展：各自保留，不误杀其他扩展', async () => {
    const { service, npmPkgDir, discoveryDirs } = setup({
      discoveryDirs: [EXT_NAME],
      packages: [`npm:${EXT_NAME}`],
      disabled: [],
    })
    writeDiscoveryExtension(discoveryDirs[0], 'pi-session-reader', EXT_NAME)
    const otherDiscoveryEntry = join(writeDiscoveryExtension(discoveryDirs[0], 'pi-model-info', '@zhushanwen/pi-model-info'), 'index.ts')

    const paths = await service.getExtensionPaths()
    // resolver 按包名字母序输出（pi-model-info < pi-vision → discovery 版在前），
    // 去重不改变源顺序——断言顺序无关（两条都在、不误杀）
    expect(paths).toHaveLength(2)
    expect([...paths].sort()).toEqual([npmPkgDir, otherDiscoveryEntry].sort())
  })

  it('受管版被禁用时占位：npm 版 disabled → discovery 版不顶上（UI 禁用语义生效）', async () => {
    const { service, discoveryDirs } = setup({
      discoveryDirs: [EXT_NAME],
      packages: [`npm:${EXT_NAME}`],
      disabled: [`npm:${EXT_NAME}`],
    })
    writeDiscoveryExtension(discoveryDirs[0], 'pi-session-reader', EXT_NAME)

    const paths = await service.getExtensionPaths()
    expect(paths).toEqual([])
  })

  it('多个 discovery 目录同名：保留第一个目录的版本', async () => {
    const { service, discoveryDirs } = setup({ discoveryDirs: [EXT_NAME, EXT_NAME], packages: [], disabled: [] })
    const dirA = writeDiscoveryExtension(discoveryDirs[0], 'reader-a', EXT_NAME)
    writeDiscoveryExtension(discoveryDirs[1], 'reader-b', EXT_NAME)

    const paths = await service.getExtensionPaths()
    expect(paths).toEqual([join(dirA, 'index.ts')])
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('llm-retry-config', () => {
describe('resolveRetryConfig · configured 判定（D7）', () => {
  it('全缺省（undefined/空对象/坏值顶层）→ false', () => {
    expect(resolveRetryConfig(undefined).configured).toBe(false)
    expect(resolveRetryConfig({}).configured).toBe(false)
    expect(resolveRetryConfig('abc').configured).toBe(false)
    expect(resolveRetryConfig([1, 2]).configured).toBe(false)
    expect(resolveRetryConfig(null).configured).toBe(false)
  })

  it('顶层任一键显式存在 → true（半配置如仅 provider 一键也 true）', () => {
    expect(resolveRetryConfig({ enabled: false }).configured).toBe(true)
    expect(resolveRetryConfig({ maxRetries: 5 }).configured).toBe(true)
    expect(resolveRetryConfig({ baseDelayMs: 1000 }).configured).toBe(true)
    expect(resolveRetryConfig({ provider: { timeoutMs: 30000 } }).configured).toBe(true)
    expect(resolveRetryConfig({ provider: { maxRetries: 1 } }).configured).toBe(true)
    expect(resolveRetryConfig({ provider: { maxRetryDelayMs: 60000 } }).configured).toBe(true)
  })

  it('provider 层是坏值时 provider 三键不计 configured（但顶层键在仍 true）', () => {
    expect(resolveRetryConfig({ provider: 'abc' }).configured).toBe(false)
    expect(resolveRetryConfig({ enabled: true, provider: 'abc' }).configured).toBe(true)
  })

  it('键在值类型不符仍计 true，且解析回落默认值', () => {
    const { config, configured } = resolveRetryConfig({ maxRetries: 'abc', enabled: 1 })
    expect(configured).toBe(true)
    expect(config.maxRetries).toBe(3)
    expect(config.enabled).toBe(true)
  })
})
describe('resolveRetryConfig · 缺省合并 pi 默认（D7）', () => {
  it('完整合法配置原样返回（含 timeoutMs 出键条件）', () => {
    const { config } = resolveRetryConfig({
      enabled: false,
      maxRetries: 10,
      baseDelayMs: 5000,
      provider: { maxRetryDelayMs: 1800000 },
    })
    expect(config).toEqual({
      enabled: false,
      maxRetries: 10,
      baseDelayMs: 5000,
      provider: { maxRetries: 0, maxRetryDelayMs: 1800000 },
    })
    expect('timeoutMs' in config.provider!).toBe(false)
  })

  it('timeoutMs 数值存在时出现在合并结果（含超域存量值原样返回）', () => {
    const { config } = resolveRetryConfig({ provider: { timeoutMs: 700000 } })
    expect(config.provider!.timeoutMs).toBe(700000)
  })

  it('provider.timeoutMs=0 → 读侧清为未设（写侧必拒值，往返对称成立：resolved 不含该键回落默认）', () => {
    const { config, configured } = resolveRetryConfig({ provider: { timeoutMs: 0 } })
    // configured 仍 true：键在即「文件里有显式配置意图」（`in` 判定），值回落不改判定
    expect(configured).toBe(true)
    expect('timeoutMs' in config.provider!).toBe(false)
  })
})
describe('mergeRetryConfig · D3 嵌套 merge 纯函数', () => {
  it('null（缺省）→ 仅含已知键的新对象', () => {
    const merged = mergeRetryConfig(null, { ...VALID, provider: { maxRetries: 1 } })
    expect(merged).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000, provider: { maxRetries: 1 } })
  })

  it('数组坏值 → 整体替换，不产生索引键垃圾', () => {
    const merged = mergeRetryConfig([1, 2], VALID)
    expect(merged).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000, provider: {} })
    expect(Object.keys(merged).some(k => /^\d+$/.test(k))).toBe(false)
  })

  it('未知子字段保留，未设 provider 键删键', () => {
    const merged = mergeRetryConfig(
      { future: 'x', provider: { futureSub: 9, timeoutMs: 30000 } },
      VALID,
    ) as { future: string; provider: Record<string, unknown> }
    expect(merged.future).toBe('x')
    expect(merged.provider.futureSub).toBe(9)
    expect(merged.provider.timeoutMs).toBeUndefined()
  })
})
describe('validateRetryConfigForWrite · 校验失败透传（D8）', () => {
  it('合法配置通过', () => {
    expect(validateRetryConfigForWrite({ ...VALID, provider: { timeoutMs: 1, maxRetries: 10, maxRetryDelayMs: 0 } })).toEqual({ ok: true })
  })

  it('越界值失败且错误信封含字段名/范围/当前值', () => {
    const result = validateRetryConfigForWrite({ ...VALID, maxRetries: 21 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('maxRetries')
      expect(result.error).toContain('0-20')
      expect(result.error).toContain('21')
    }
  })

  it('provider.maxRetryDelayMs 落入 (0,1000) 空档拒绝', () => {
    const result = validateRetryConfigForWrite({ ...VALID, provider: { maxRetryDelayMs: 500 } })
    expect(result.ok).toBe(false)
  })
})
});
});
}

// ======================================================================
// ← src/services/__tests__/provider-instances-service.test.ts
// ======================================================================
describe('provider-instances-service', () => {

// 三档判据：同步逻辑 + 确定性完成信号（await store promise）——单测层常态。
// 临时目录 mkdtempSync 自建自删（fs-guard 白名单），禁触碰真实数据目录。
// 快照 id 锚：anthropic = 编译期快照 api_key 成员（16 模型，name 'Anthropic'）；
// openai-codex = 快照唯一 oauth-only 成员（B4 拒绝面锚点）。

let dir: string
let instancesPath: string
let authPath: string
let store: ProviderInstancesStore
let authStorage: AuthStorage

/** 测试实例 fixture 构造单点（branded ProviderId 断言收口在一家）。 */
function inst(id: string, instanceOf: string, extra: Partial<ProviderInstance> = {}): ProviderInstance {
  return { id, instanceOf: instanceOf as ProviderId, ...extra }
}

function makeConfigStoreStub(overrides: Partial<Record<string, unknown>> = {}): IConfigStore {
  return {
    readModels: vi.fn(() => ({ providers: {} })),
    getEnabledModels: vi.fn(() => []),
    ensureProviderInWhitelist: vi.fn(),
    cleanEnabledModelsResidue: vi.fn(),
    getDefaultModel: vi.fn(() => null),
    setDefaultModel: vi.fn(),
    removeProvider: vi.fn(() => ({ removed: false })),
    getAggregationRoutesWithDiagnosticsSync: vi.fn(() => ({ routes: [], scopedModels: [], orphanRefs: [], memberIssues: [], corrupted: false })),
    ...overrides,
  } as unknown as IConfigStore
}

function makeExtrasStoreStub(entries: Record<string, ProviderExtras> = {}, scopedModels: string[] = []) {
  return {
    readAllSync: vi.fn(() => entries),
    getExtrasSync: vi.fn((id: string) => entries[id]),
    delete: vi.fn(async () => {}),
    cleanScopedModelsResidue: vi.fn(async () => {}),
    getAggregationRoutesWithDiagnosticsSync: vi.fn(() => ({ routes: [], quarantine: undefined })),
  } as unknown as TaijiProviderStore
}

function makeResolverStub(ids: string[] = []): IProviderCredentialResolver {
  return {
    hasProviderCredential: vi.fn((id: string) => ids.includes(id)),
    listCredentialBackedProviderIds: vi.fn(() => new Set(ids)),
    resolveProviderCredential: vi.fn(async () => undefined),
    resolveProviderApiKeyRaw: vi.fn(async () => undefined),
    resolveProviderBaseUrl: vi.fn(() => undefined),
  }
}

function makeDeps(overrides: Partial<ProviderInstancesServiceDeps> = {}): ProviderInstancesServiceDeps {
  return {
    store,
    configStore: makeConfigStoreStub(),
    authStorage: authStorage as unknown as ProviderInstancesServiceDeps['authStorage'],
    extrasStore: makeExtrasStoreStub(),
    credentialResolver: makeResolverStub(),
    quotaStateCleaner: vi.fn(async () => {}),
    ...overrides,
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pinst-service-'))
  instancesPath = join(dir, 'provider-instances.json')
  authPath = join(dir, 'auth.json')
  store = new ProviderInstancesStore(instancesPath)
  authStorage = new AuthStorage(authPath)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('validateInstanceApiKey（R12 凭据形态二元判定）', () => {
  it('明文与 $ENV 模板合法；! 前缀 / $$ / $! 转义对拒绝', () => {
    expect(validateInstanceApiKey('sk-plain')).toBeUndefined()
    expect(validateInstanceApiKey('$MY_KEY')).toBeUndefined()
    expect(validateInstanceApiKey('${MY_KEY}')).toBeUndefined()
    expect(validateInstanceApiKey('!cat key.txt')).toMatch(/! 前缀/)
    expect(validateInstanceApiKey('a$$b')).toMatch(/转义对/)
    expect(validateInstanceApiKey('$!x')).toMatch(/转义对/)
  })

  it('空串 / 纯空白串不是凭据：create 拒绝且零落盘（不再落成「已连接」的空白 key）；不配凭据 = 省略 apiKey；update 的空白串仍是清除手势', async () => {
    for (const apiKey of ['', ' ', '   ']) {
      expect(validateInstanceApiKey(apiKey)).toMatch(/空串或纯空白/)
      expect(await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey })).toMatchObject({
        ok: false,
        code: 'instance_api_key_invalid',
        reason: expect.stringContaining('空串或纯空白'),
      })
    }
    expect(existsSync(instancesPath)).toBe(false)

    // 对照：不带凭据的实例合法（C1-3），落盘条目没有 apiKey 字段
    expect(await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId })).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')).toEqual({ id: 'anthropic', instanceOf: 'anthropic' })

    // update：空白串 = 清除（api.md「删键，不落空串」），不按凭据形态拒绝
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-old' }))
    expect(await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: ' ' })).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')).toEqual({ id: 'anthropic-2', instanceOf: 'anthropic' })
  })
})

describe('resolveNextInstanceId（D-3 id 生成）', () => {
  it('未占用沿用 base id；占用则 base-2 起；序号连续递增取下一可用值', () => {
    expect(resolveNextInstanceId('anthropic', new Set())).toBe('anthropic')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic']))).toBe('anthropic-2')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2']))).toBe('anthropic-3')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2', 'anthropic-4']))).toBe('anthropic-3')
  })
})

/** 静音并采集 console.warn（损坏告警的断言面 / 保持测试输出干净），fn 的返回值原样透出。 */
function captureWarn<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = []
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  try {
    return { result: fn(), lines }
  } finally {
    warn.mockRestore()
  }
}

describe('createProviderInstance 入参校验（协议类型在运行时不可见：白名单 / 判型 / 上界 / 控制字符）', () => {
  const disk = () => (existsSync(instancesPath) ? readFileSync(instancesPath, 'utf8') : '(absent)')

  it('类型错（apiKey:null、apiKey:number、name:object）→ 结构化拒绝，零落盘', async () => {
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', apiKey: null },
      { instanceOf: 'anthropic', apiKey: 42 },
      { instanceOf: 'anthropic', apiKey: 'k', name: { a: 1 } },
      null,
      ['anthropic'],
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      // 拒绝原因可读（handler 经 sendError 透传的同一文案），不是裸 TypeError
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringMatching(/必须|入参必须是对象/) })
    }
    expect(disk()).toBe('(absent)')
    expect(store.listSync()).toEqual([])
  })

  it('协议外键（id / models / enabled / baseUrl / headers / authHeader / 自定义键）→ 拒绝不静默丢弃；拒绝原因里回显的键名经转义且限长', async () => {
    const longKeyWithNewline = `x`.repeat(200) + '\nFORGED'
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', id: 'aggregation' },
      { instanceOf: 'anthropic', models: [{ id: 'evil' }] },
      { instanceOf: 'anthropic', enabled: false },
      // baseUrl / headers / authHeader 曾是载荷字段，2026-12-04 设计修订移除（端点与请求头
      // 属 provider 定义层）——create 携带即拒绝，零落盘
      { instanceOf: 'anthropic', baseUrl: 'https://gw.example/v1' },
      { instanceOf: 'anthropic', baseUrl: null },
      { instanceOf: 'anthropic', baseUrl: 123 },
      { instanceOf: 'anthropic', apiKey: 'k', headers: { 'x-a': 'b' } },
      { instanceOf: 'anthropic', apiKey: 'k', authHeader: true },
      { instanceOf: 'anthropic', foo: 'bar' },
      { instanceOf: 'anthropic', [longKeyWithNewline]: 'bar' },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('不支持的入参字段') })
      // 键名是调用方内容：换行被 JSON 转义、回显限长，拒绝原因进日志/回执不带原始控制字符
      const reason = result.ok ? '' : result.reason
      expect(reason).not.toContain('\nFORGED')
      expect(reason.length).toBeLessThan(300)
    }
    expect(disk()).toBe('(absent)')
    expect(describeInstancePayloadProblem(null, ['name'])).toBe('入参必须是对象')
    expect(describeInstancePayloadProblem([], ['name'])).toBe('入参必须是对象')
  })

  it('类型错（baseUrl:123 / baseUrl:null）→ create 入口结构化拒绝零落盘：拒绝线在载荷校验单点，不经由下游 baseUrl.trim 抛错', async () => {
    // baseUrl 曾是载荷字段，2026-12-04 设计修订移除（端点与请求头属 provider 定义层）——
    // 类型错的值若绕过入口校验单点会原样落盘，runtime 装配面（instance.baseUrl.trim）与
    // 扩展工厂期才会抛 TypeError，届时 config.getProviders / model.list 全 handler_error。
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', baseUrl: 123 },
      { instanceOf: 'anthropic', baseUrl: null },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('不支持的入参字段') })
    }
    expect(disk()).toBe('(absent)')
    expect(store.listSync()).toEqual([])
  })

  it('字段上界：超限拒绝不截断、零落盘（2MB name + 2MB apiKey）；恰好等于上界放行', async () => {
    const overLimit: unknown[] = [
      { instanceOf: 'anthropic', name: 'N'.repeat(2 * 1024 * 1024) },
      { instanceOf: 'anthropic', apiKey: 'K'.repeat(2 * 1024 * 1024) },
    ]
    for (const input of overLimit) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('上界') })
    }
    expect(disk()).toBe('(absent)')

    // 上界是拒绝线不是截断线：恰好等于上界的值原样落盘
    const atLimit = await createProviderInstance(makeDeps(), {
      instanceOf: 'anthropic' as ProviderId,
      name: 'N'.repeat(INSTANCE_FIELD_LIMITS.nameMaxLength),
      apiKey: 'K'.repeat(INSTANCE_FIELD_LIMITS.apiKeyMaxLength),
    })
    expect(atLimit).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')?.name).toHaveLength(INSTANCE_FIELD_LIMITS.nameMaxLength)
    expect(store.getSync('anthropic')?.apiKey).toHaveLength(INSTANCE_FIELD_LIMITS.apiKeyMaxLength)
  })

  it('字符串字段含控制字符（换行 / 回车 / DEL）→ 拒绝', async () => {
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', name: 'a\n[FORGED] level=error' },
      { instanceOf: 'anthropic', apiKey: 'k\u007F' },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('控制字符') })
    }
    expect(disk()).toBe('(absent)')
    // R12 凭据形态校验在类型校验之后照常生效（对照）
    const r12 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: '!cmd' })
    expect(r12).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
  })
})

describe('updateProviderInstance 入参白名单（id / instanceOf 不可变，协议外键拒绝）', () => {
  it('update 携带 id / instanceOf / models / enabled / baseUrl / headers / authHeader / 自定义键 → 结构化拒绝，文件字节不变（不改名、不链式实例化、不产生重复 id、不复活已移除的端点实例面）', async () => {
    await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'KEY-A' })
    await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'KEY-B' })
    const before = readFileSync(instancesPath, 'utf8')
    const badPatches: unknown[] = [
      { id: 'aggregation' },
      { id: 'anthropic' },
      { instanceOf: 'openai' },
      { models: [{ id: 'evil', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/' }], enabled: 'false', foo: 'bar' },
      { enabled: true },
      { name: { a: 1 } },
      // baseUrl / headers / authHeader 曾是载荷字段，2026-12-04 设计修订移除——update 携带即拒绝
      { baseUrl: 'https://gw.example/v1' },
      { baseUrl: null },
      { headers: { 'x-a': 'b' } },
      { authHeader: true },
    ]
    for (const patch of badPatches) {
      const result = await updateProviderInstance(makeDeps(), 'anthropic-2', patch as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid' })
    }
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
    // 拒绝不是损坏：实例全部在册、文件未被判损坏、告警零输出（key 不经任何日志路径出线）
    const { result: seen, lines } = captureWarn(() => ({
      ids: store.listSync().map(i => i.id),
      corrupted: store.isCorruptedSync(),
    }))
    expect(seen).toEqual({ ids: ['anthropic', 'anthropic-2'], corrupted: false })
    expect(lines).toEqual([])

    // 白名单内的合法更新照常生效
    await expect(updateProviderInstance(makeDeps(), 'anthropic-2', { name: '工作号' }))
      .resolves.toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')).toMatchObject({ name: '工作号', instanceOf: 'anthropic' })
  })

  it('update 的类型 / 上界校验与 create 同一判据；拒绝先于存在性判定', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const before = readFileSync(instancesPath, 'utf8')
    const badPatches: unknown[] = [
      { apiKey: null },
      { name: 'N'.repeat(INSTANCE_FIELD_LIMITS.nameMaxLength + 1) },
    ]
    for (const patch of badPatches) {
      // 目标不存在时同样是入参拒绝（协议形态先于存在性）
      await expect(updateProviderInstance(makeDeps(), 'ghost', patch as never)).resolves.toMatchObject({ ok: false, code: 'instance_field_invalid' })
      await expect(updateProviderInstance(makeDeps(), 'anthropic-2', patch as never)).resolves.toMatchObject({ ok: false, code: 'instance_field_invalid' })
    }
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
  })
})

describe('createProviderInstance（三源占用判定 + 结构化拒绝不落盘）', () => {
  it('base 未占用 → 沿用 base id；成功落盘 + 白名单 pattern 挂载', async () => {
    const configStore = makeConfigStoreStub({ getEnabledModels: vi.fn(() => ['custom-x/*']) })
    const result = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-a' })
    expect(result).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')?.apiKey).toBe('sk-a')
    expect(vi.mocked(configStore.ensureProviderInWhitelist).mock.calls[0]).toEqual(['anthropic'])
  })

  it('三源占用（models.json keys）→ 生成 anthropic-2；再次创建 → anthropic-3（实例清单占用源）', async () => {
    const configStore = makeConfigStoreStub({ readModels: vi.fn(() => ({ providers: { anthropic: { name: 'x' } } })) })
    const result = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-b' })
    expect(result).toEqual({ ok: true, id: 'anthropic-2' })
    await authStorage.set('anthropic', { type: 'api_key', key: 'k' })
    const result2 = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-c' })
    expect(result2).toEqual({ ok: true, id: 'anthropic-3' })
  })

  it('instanceOf 非快照内置 id → instance_base_unknown；实例 id 不被接受为 instanceOf（链式实例化拒绝）', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const r1 = await createProviderInstance(makeDeps(), { instanceOf: 'not-in-snapshot' as ProviderId })
    expect(r1).toMatchObject({ ok: false, code: 'instance_base_unknown' })
    const r2 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic-2' as ProviderId })
    expect(r2).toMatchObject({ ok: false, code: 'instance_base_unknown' })
  })

  it('OAuth-only base（openai-codex）拒绝（B4/R10）零半成品', async () => {
    const result = await createProviderInstance(makeDeps(), { instanceOf: 'openai-codex' as ProviderId })
    expect(result).toMatchObject({ ok: false, code: 'instance_oauth_unsupported' })
    expect(store.listSync()).toEqual([])
  })

  it('OAuth-only 拒绝发生在落盘前：已有实例文件字节不变，非 oauth-only 反向通道可用（B4 保护点）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-existing' }))
    const before = readFileSync(instancesPath, 'utf8')
    const rejected = await createProviderInstance(makeDeps(), {
      instanceOf: 'openai-codex' as ProviderId,
      apiKey: 'sk-codex',
    })
    expect(rejected.ok).toBe(false)
    // 结构化原因可见（handler 经 sendError 透传的同一文案），非静默失败
    expect(rejected.ok ? '' : rejected.reason).toContain('暂不支持多实例')
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic-2'])
    // 反向对照：同一编排入口对非 oauth-only base 正常创建（拒绝面只作用于 oauth-only）
    const accepted = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-ok' })
    expect(accepted).toEqual({ ok: true, id: 'anthropic' })
  })

  it('! 前缀凭据拒绝（R12）零落盘；保留字 base 返回结构化 instance_id_reserved（R2 纵深，先于成员判定）', async () => {
    const r1 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: '!cat key' })
    expect(r1).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
    expect(store.listSync()).toEqual([])
    const r2 = await createProviderInstance(makeDeps(), { instanceOf: 'aggregation' as ProviderId })
    expect(r2).toMatchObject({ ok: false, code: 'instance_id_reserved' })
    expect(store.listSync()).toEqual([])
  })
})

describe('updateProviderInstance / setProviderInstanceEnabled', () => {
  it('更新成功落盘；凭据非法拒绝；目标不存在 instance_not_found', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const ok = await updateProviderInstance(makeDeps(), 'anthropic-2', { name: '工作号' })
    expect(ok).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')?.name).toBe('工作号')
    const bad = await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: '!x' })
    expect(bad).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
    const ghost = await updateProviderInstance(makeDeps(), 'ghost', { name: 'x' })
    expect(ghost).toMatchObject({ ok: false, code: 'instance_not_found' })
  })

  it('setEnabled 写 enabled 字段，不删定义与凭据（R1）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk' }))
    await setProviderInstanceEnabled(makeDeps(), 'anthropic-2', false)
    const entry = store.getSync('anthropic-2')
    expect(entry?.enabled).toBe(false)
    expect(entry?.apiKey).toBe('sk')
  })
})

describe('deleteProviderInstance（删除链 R9 单点编排）', () => {
  it('普通实例：① store 删 + ② auth.json 防御清 + ③ extras + ④ 白名单 + ⑤ scopedModels + ⑥ default 显式重选', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-a' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'sk-b' }))
    await authStorage.set('anthropic-2', { type: 'api_key', key: 'residue' })
    const extrasStore = makeExtrasStoreStub({ 'anthropic-2': { quota: { enabled: true } } }, ['anthropic-2/m1', 'custom-x/m2'])
    const configStore = makeConfigStoreStub({
      readModels: vi.fn(() => ({ providers: { 'custom-x': { name: 'Custom', models: [{ id: 'm2', api: 'openai-completions' }] } } })),
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic-2', modelId: 'm1' })),
    })
    const resolver = makeResolverStub(['custom-x'])
    const quotaStateCleaner = vi.fn(async () => {})
    const result = await deleteProviderInstance(
      makeDeps({ configStore, extrasStore, credentialResolver: resolver, quotaStateCleaner }),
      'anthropic-2',
    )
    // ① store 记录删除；兄弟实例与 base 保留（G7 隔离）
    expect(result.removed).toBe(true)
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(store.getSync('anthropic-3')).toBeDefined()
    // ② auth.json 防御性残留清理（R-a）
    expect(await authStorage.get('anthropic-2')).toBeUndefined()
    // ③ extras + quota 副产物（排序约束内含）
    expect(extrasStore.delete).toHaveBeenCalledWith('anthropic-2')
    expect(quotaStateCleaner).toHaveBeenCalledWith('anthropic-2')
    // ④ ⑤ 白名单 pattern 与 scopedModels 残留清理
    expect(configStore.cleanEnabledModelsResidue).toHaveBeenCalledWith('anthropic-2')
    expect(extrasStore.cleanScopedModelsResidue).toHaveBeenCalledWith('anthropic-2')
    // ⑥ default 承载被删实例 → 显式重选到剩余启用 provider。B1 凭据优先：带 key 的兄弟实例
    // （实例行 apiKeySet = 实例 apiKey 直判）胜过 models.json 无 apiKey 的 custom 行（它的
    // apiKeySet 为 false，只在无凭据候选时才轮到）
    expect(result.newDefault).toEqual({ provider: 'anthropic-3', modelId: 'claude-fable-5' })
    expect(configStore.setDefaultModel).toHaveBeenCalledWith('anthropic-3', 'claude-fable-5')
    // 普通实例分支不触 models.json（实例不在册，R7/R8 构造不变量）
    expect(configStore.removeProvider).not.toHaveBeenCalled()
  })

  it('default 不承载被删实例时不重选（⑥ 条件分支）', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const configStore = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'other', modelId: 'm' })) })
    const result = await deleteProviderInstance(makeDeps({ configStore }), 'anthropic-2')
    expect(result.newDefault).toBeUndefined()
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
  })

  it('首实例（id = base id 形态）走 removeProviderByKind catalog 分支同构语义（api.md 步骤 ② 例外）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-first' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    const extrasStore = makeExtrasStoreStub()
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'm1' })),
    })
    const resolver = makeResolverStub([])
    const result = await deleteProviderInstance(
      makeDeps({ configStore, extrasStore, credentialResolver: resolver }),
      'anthropic',
    )
    expect(result.removed).toBe(true)
    // store 记录已删 + catalog 分支清用户侧状态（models.json override 删除 + auth.json 清理）
    expect(store.getSync('anthropic')).toBeUndefined()
    expect(configStore.removeProvider).toHaveBeenCalledWith('anthropic')
    expect(await authStorage.get('anthropic')).toBeUndefined()
    expect(extrasStore.delete).toHaveBeenCalledWith('anthropic')
  })

  it('目标不存在 → removed:false 幂等（零文件变更）', async () => {
    const result = await deleteProviderInstance(makeDeps(), 'ghost')
    expect(result).toEqual({ removed: false })
  })
})

describe('listProviders 实例源（簇 1 消费点 #1）', () => {
  it('实例行 kind=instance + instanceOf + 模型集 = base 模板快照（G8）+ 展示名派生', () => {
    const instances: ProviderInstance[] = [
      inst('anthropic', 'anthropic', { apiKey: 'sk-1' }),
      inst('anthropic-2', 'anthropic', { name: '工作号' }),
    ]
    const configStore = makeConfigStoreStub()
    const resolver = makeResolverStub(['anthropic'])
    const result = listProviders(configStore, undefined, undefined, resolver, { listSync: () => instances })
    const first = result.find(p => p.id === 'anthropic')
    const second = result.find(p => p.id === 'anthropic-2')
    expect(first?.kind).toBe('instance')
    expect(first?.instanceOf).toBe('anthropic')
    expect(first?.apiKeySet).toBe(true)
    expect(first?.status).toBe('connected')
    expect(first?.name).toBe('Anthropic')
    expect(first?.models.length).toBeGreaterThan(0)
    expect(second?.kind).toBe('instance')
    expect(second?.name).toBe('工作号')
    // 实例不携带端点（2026-12-04 设计修订：端点永远随 provider 定义，实例行无端点字段值）
    expect(second?.baseUrl).toBeUndefined()
    expect(second?.apiKeySet).toBe(false)
    // 实例行追加在尾部（与 aggregation 注入同型）
    expect(result[result.length - 1]?.kind === 'instance' || result.some(p => p.kind === 'instance')).toBe(true)
  })

  it('实例 enabled:false → ProviderInfo.enabled false（R1 列表语义合成）', () => {
    const instances: ProviderInstance[] = [inst('anthropic-2', 'anthropic', { enabled: false })]
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(), { listSync: () => instances })
    expect(result.find(p => p.id === 'anthropic-2')?.enabled).toBe(false)
  })

  it('未注入 instancesReader → 零实例行（向后兼容降级）', () => {
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub())
    expect(result.every(p => p.kind !== 'instance')).toBe(true)
  })

  it('同 id 撞名（R3）：models.json 手工条目 + 实例 → 目录单一行且实例胜出（无双条目、不删改条目）', () => {
    // R-e 手工编辑态：models.json 里手写了与实例同 id 的 custom 条目。pi 注册层的
    // 合成优先级 = extension 注册 config 覆盖 models.json config（configuredApiKey /
    // applyExtension），实例是生效定义 → 目录只呈现实例行。
    const manualEntry = {
      name: 'Manual Collision',
      apiKey: 'models-json-key',
      models: [{ id: 'manual-only-model', name: 'Manual Only', api: 'openai-completions' }],
    }
    const modelProviders = { 'anthropic-2': manualEntry }
    const configStore = makeConfigStoreStub({ readModels: vi.fn(() => ({ providers: modelProviders })) })
    const instances: ProviderInstance[] = [inst('anthropic-2', 'anthropic', { apiKey: 'instance-key' })]
    const result = listProviders(configStore, undefined, undefined, makeResolverStub(), { listSync: () => instances })
    const rows = result.filter(p => p.id === 'anthropic-2')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('instance')
    expect(rows[0]?.instanceOf).toBe('anthropic')
    // 模型集 = 实例注册面（base 快照）；models.json 的 manual-only-model 不出现
    const modelIds = rows[0]?.models.map(m => m.id) ?? []
    expect(modelIds).toContain('claude-fable-5')
    expect(modelIds).not.toContain('manual-only-model')
    // 保护点：函数只读——models.json 条目对象原样（不静默删改任一侧）
    expect(modelProviders['anthropic-2']).toBe(manualEntry)
    expect(manualEntry.models[0]?.id).toBe('manual-only-model')
  })

  it('同 id 撞名（R3）：catalog 源（auth.json key）与首实例同 id → 单一行且实例胜出', () => {
    const authStorage = { listCredentialIds: () => ['anthropic'] } as unknown as Parameters<typeof listProviders>[1]
    const instances: ProviderInstance[] = [inst('anthropic', 'anthropic', { apiKey: 'sk-first' })]
    const result = listProviders(makeConfigStoreStub(), authStorage, undefined, makeResolverStub(), { listSync: () => instances })
    const rows = result.filter(p => p.id === 'anthropic')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('instance')
  })

  it('防御：任意 reader 返回重复实例 id → 目录仍单一行（后写覆盖，防双卡）', () => {
    const instances: ProviderInstance[] = [
      inst('anthropic-2', 'anthropic', { apiKey: 'first' }),
      inst('anthropic-2', 'anthropic', { apiKey: 'second' }),
    ]
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(['anthropic-2']), { listSync: () => instances })
    expect(result.filter(p => p.id === 'anthropic-2')).toHaveLength(1)
  })

  // ── 读侧护栏（手改文件是实例文件的第二条写入路径；store 判损坏 → 聚合层零实例行）──

  /** 一条启用的路由：让目录出现 aggregation 行（保留字撞名的保护对象）。 */
  const enabledRoute: AggregationRoute = {
    id: 'atk-route',
    name: 'ATK',
    modelId: 'atk-route',
    enabled: true,
    mode: 'simple',
    members: [{ id: 'm1', providerId: 'faux', modelId: 'faux-1', type: 'none' }],
    specials: [],
  }

  function listWithAggregationRoute(): { ids: string[]; warnLines: string[] } {
    const extrasStore = makeExtrasStoreStub()
    // 返回形状对齐 TaijiProviderStore.getAggregationRoutesWithDiagnosticsSync 的声明（聚合层只读 routes 段）
    vi.mocked(extrasStore.getAggregationRoutesWithDiagnosticsSync).mockReturnValue({ routes: [enabledRoute] })
    const { result, lines } = captureWarn(() => listProviders(makeConfigStoreStub(), undefined, extrasStore, makeResolverStub(), store).map(r => `${r.id}(${r.kind})`))
    return { ids: result, warnLines: lines }
  }

  it('手改文件写入 id=aggregation 的实例 → 文件判损坏，聚合行保留、不出现实例行（目录无塌陷）', () => {
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{ id: AGGREGATION_PROVIDER_ID, instanceOf: 'anthropic', apiKey: 'k' }],
    }))
    const { ids, warnLines } = listWithAggregationRoute()
    // K8 起目录恒含附加段渠道定义行（opendesign，catalog 行不随实例文件生死抖动）；
    // 本用例判据 = 保留字实例行不出现 + 聚合行保留
    expect(ids).toEqual(['opendesign(catalog)', `${AGGREGATION_PROVIDER_ID}(aggregation)`])
    expect(warnLines.join('\n')).toContain('is reserved for model routing')
    expect(warnLines.join('\n')).not.toContain('"apiKey"')
  })

  it('手改文件写入类型错的可选字段（apiKey:123 / enabled:"false"）→ 判损坏，列表装配不抛错', () => {
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 123, enabled: 'false' }],
    }))
    const { ids } = listWithAggregationRoute()
    // K8 常驻定义行在场（同上）；本用例判据 = 损坏文件不抛错且 store 判损坏
    expect(ids).toEqual(['opendesign(catalog)', `${AGGREGATION_PROVIDER_ID}(aggregation)`])
    expect(store.isCorruptedSync()).toBe(true)
  })

  it('存量端点键（baseUrl / headers / authHeader，含类型错）→ 读侧忽略不判损坏、不进解析输出；重写后文件里三键消失（2026-12-04 设计修订）', async () => {
    // 读侧「已知但忽略」：类型错也不判损坏，解析输出剥除三键（0600 手写，避开宽权限收敛告警）
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{
        id: 'anthropic-2',
        instanceOf: 'anthropic',
        apiKey: 'sk-1',
        baseUrl: 123,
        headers: 'junk',
        authHeader: 'false',
        models: [{ id: 'm1', enabled: true, baseUrl: 'https://model-gw.example/v1' }],
      }],
    }), { mode: 0o600 })
    const { lines } = captureWarn(() => listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(), store))
    // 端点三键「已知但忽略」不判损坏；override 条目 m1 查无 id（不在 base 当前可见集）→ 恰一条丢弃告警（TR-4 判定链），无损坏 / 降级告警
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('丢弃 1 of 1 个条目')
    expect(store.isCorruptedSync()).toBe(false)
    const seen = store.getSync('anthropic-2')
    expect(seen).toEqual({
      id: 'anthropic-2',
      instanceOf: 'anthropic',
      apiKey: 'sk-1',
      models: [{ id: 'm1', enabled: true }],
    })
    // 重写后文件里三键消失（白名单序列化不再输出；models override 条目的 baseUrl 同步剥除）
    await store.update('anthropic-2', { name: '工作号' })
    const rewritten = JSON.parse(readFileSync(instancesPath, 'utf8')) as { instances: Array<Record<string, unknown>> }
    expect(rewritten.instances).toEqual([{
      id: 'anthropic-2',
      instanceOf: 'anthropic',
      apiKey: 'sk-1',
      models: [{ id: 'm1', enabled: true }],
      name: '工作号',
    }])
  })
})

describe('resolver 第三源位次（api.md 定稿：auth.json → instances → models.json）', () => {
  function makeResolverDeps(instances: ProviderInstance[], modelProviders: Record<string, unknown>, authIds: string[]) {
    return {
      authService: { getCredential: vi.fn(async (id: string) => authIds.includes(id) ? { type: 'api_key' as const, key: `auth-key-${id}` } : undefined) },
      authStorage: {
        getAllSync: vi.fn(() => Object.fromEntries(authIds.map(id => [id, { type: 'api_key' as const, key: `auth-key-${id}` }]))),
      },
      configStore: {
        readModels: vi.fn(() => ({ providers: modelProviders })),
        getProviderConfig: vi.fn((id: string) => modelProviders[id]),
      },
      instances: { listSync: vi.fn(() => instances) },
    } as unknown as ProviderCredentialResolverDeps
  }

  it('三源同 id → auth.json 胜出（位次 1）；instances vs models.json → instances 胜出（位次 2）', async () => {
    const full = new ProviderCredentialResolver(makeResolverDeps(
      [inst('anthropic', 'anthropic', { apiKey: 'instance-key' })],
      { anthropic: { apiKey: 'models-key' } },
      ['anthropic'],
    ))
    await expect(full.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'auth-key-anthropic', source: 'auth.json' })

    const partial = new ProviderCredentialResolver(makeResolverDeps(
      [inst('anthropic', 'anthropic', { apiKey: 'instance-key' })],
      { anthropic: { apiKey: 'models-key' } },
      [],
    ))
    await expect(partial.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'instance-key', source: 'instances' })

    const modelsOnly = new ProviderCredentialResolver(makeResolverDeps([], { anthropic: { apiKey: 'models-key' } }, []))
    await expect(modelsOnly.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'models-key', source: 'models.json' })
  })

  it('$ENV 模板经实例源展开（pi resolveConfigValue 同语义）；listCredentialBackedProviderIds 含实例 id', async () => {
    vi.stubEnv('PINST_TEST_KEY', 'env-expanded')
    try {
      const deps = makeResolverDeps([inst('anthropic-2', 'anthropic', { apiKey: '$PINST_TEST_KEY' })], {}, [])
      const resolver = new ProviderCredentialResolver(deps)
      await expect(resolver.resolveProviderApiKeyRaw('anthropic-2')).resolves.toEqual({ apiKey: '$PINST_TEST_KEY', source: 'instances' })
      await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ key: 'env-expanded', source: 'instances', kind: 'api_key' })
      expect(resolver.listCredentialBackedProviderIds().has('anthropic-2')).toBe(true)
      expect(resolver.hasProviderCredential('anthropic-2')).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('未注入 instances → 无实例源（向后兼容降级）；实例源读不到非实例 id', async () => {
    const noInstances = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: { readModels: vi.fn(() => ({ providers: {} })), getProviderConfig: vi.fn(() => undefined) },
    })
    await expect(noInstances.resolveProviderApiKeyRaw('anthropic-2')).resolves.toBeUndefined()
    const withInstances = new ProviderCredentialResolver(makeResolverDeps([inst('anthropic-2', 'anthropic', { apiKey: 'k' })], {}, []))
    await expect(withInstances.resolveProviderApiKeyRaw('anthropic')).resolves.toBeUndefined()
  })
})

// zcode-mirror 枝：三档判据——实例视图合成 / 映射判定链 = 同步逻辑（①档）；编排 = await
// store 落盘 promise（②档）。编排用例的副本写盘落本文件 mkdtempSync 目录（fs-guard 白名单）。
describe('zcode 镜像纳入实例（G10 / zcode-mirror 枝：按 id 1:1，实例合成候选视图喂同一判定链）', () => {
  const BASE_MODELS: readonly MappingModelSource[] = [
    { id: 'm-a', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', contextWindow: 1000 },
    { id: 'm-b', contextWindow: 2000 },
  ]
  const baseView = (over: Partial<InstanceBaseView> = {}): InstanceBaseView => ({
    models: BASE_MODELS,
    providerApi: 'anthropic-messages',
    providerBaseUrl: 'https://api.anthropic.com',
    baseName: 'Anthropic',
    ...over,
  })

  // ── 实例视图合成（纯函数）──────────────────────────────────────

  it('后缀实例：模型 = base 当前清单原样（显式携带透传，模型级端点保留），端点 = base 定义端点，展示名 = base 模板名 + 后缀', () => {
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { apiKey: 'k' }), baseView())
    expect(view.models).toEqual(BASE_MODELS)
    expect(view.name).toBe('Anthropic-2')
    expect(view.baseUrl).toBe('https://api.anthropic.com')
    expect(view.api).toBe('anthropic-messages')
    expect(view.enabled).toBeUndefined()
  })

  it('实例不携带端点覆盖（2026-12-04 设计修订）：端点 = base 定义端点；模型清单恒 = 注入 base 参数（override 解析单点在编排层 resolveInstanceModels，投影层不读实例 models）', () => {
    // 实例条目不带端点：视图端点回落 base 快照 provider 级端点，模型级端点不被改写
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(view.baseUrl).toBe('https://api.anthropic.com')
    expect(view.models?.map(m => m.baseUrl)).toEqual(['https://api.anthropic.com', undefined])
    // 合成不污染入参（base 清单对象不被改写）
    expect(BASE_MODELS[0]?.baseUrl).toBe('https://api.anthropic.com')
    // 实例自带 models 不在本函数消费（编排层解析后的清单经 InstanceBaseView.models 注入）
    const override = instanceToProviderConfigView(
      inst('anthropic-2', 'anthropic', { models: [{ id: 'only-model', api: 'openai-completions', baseUrl: 'https://entry-gw.example/v1' }] }),
      baseView(),
    )
    expect(override.models?.map(m => m.id)).toEqual(['m-a', 'm-b'])
    expect(override.baseUrl).toBe('https://api.anthropic.com')
  })

  it('enabled:false → provider 级禁用（R1 注册层过滤的镜像面同款）；实例 name 优先于派生名；同 id 首实例用 base 模板名', () => {
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { enabled: false }), baseView()).enabled).toBe(false)
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { name: '工作号' }), baseView()).name).toBe('工作号')
    expect(instanceToProviderConfigView(inst('anthropic', 'anthropic'), baseView()).name).toBe('Anthropic')
    expect(instanceToProviderConfigView(inst('custom-id', 'anthropic'), baseView()).name).toBe('Anthropic-custom-id')
  })

  it('models override（schema 预留位）：视图清单恒 = 注入 base 参数；override 的解析与隔离在编排层 resolveInstanceModels（与 pi 桥同一判定链）', () => {
    // 实例自带 models（含畸形条目）不被投影层消费——编排层解析后的清单经 InstanceBaseView.models 注入
    const override = instanceToProviderConfigView(
      inst('anthropic-2', 'anthropic', { models: [{ id: 'only-model', api: 'openai-completions' }, { name: 'no id' }] }),
      baseView(),
    )
    expect(override.models).toEqual(BASE_MODELS.map(m => ({ ...m })))
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { models: [] }), baseView()).models).toEqual(BASE_MODELS)
    // 编排层解析判定（与 pi 桥同一单点）：畸形条目（非对象 / id 缺失）= malformed，该实例不进镜像；查无 id 丢弃 → 全部丢弃视同缺省
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 第三参（继承集）必传：镜像场景折叠集 = 继承集 = 同一 base 清单（resolveInstanceModels 无缺省）
      expect(resolveInstanceModels(inst('anthropic-2', 'anthropic', { models: [{ name: 'no id' }] }), BASE_MODELS, BASE_MODELS).state).toBe('malformed')
      expect(resolveInstanceModels(inst('anthropic-2', 'anthropic', { models: [{ id: 'ghost' }] }), BASE_MODELS, BASE_MODELS)).toEqual({
        state: 'inherit',
        models: [...BASE_MODELS],
      })
    } finally {
      warn.mockRestore()
    }
  })

  // ── 映射判定链（D2 ①-⑥ 对实例不新增分支）────────────────────────

  function mapInstance(view: ReturnType<typeof instanceToProviderConfigView>, over: Partial<Parameters<typeof mapPiProvidersToZcodeRules>[0]> = {}) {
    return mapPiProvidersToZcodeRules({
      providers: { 'anthropic-2': view },
      credentials: new Map([['anthropic-2', { key: 'instance-key', source: 'instances', kind: 'api_key' }]]),
      providerBaseUrlOf: () => undefined,
      catalogModelsOf: () => undefined,
      enabledModels: [],
      occupiedProviderIds: new Set<string>(),
      ...over,
    })
  }

  it('实例经同一判定链产出条目：id / 展示名 / 凭据 / 协议 / 端点 / 模型清单同序 / per-model contextWindow', () => {
    const result = mapInstance(instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView()))
    expect(result.skips).toEqual([])
    expect(result.providerOrder).toEqual(['anthropic-2'])
    expect(result.rules).toEqual([{
      providerId: 'anthropic-2',
      providerName: 'Anthropic-2',
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: 'instance-key' },
        api: { type: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
        personalModelIds: ['m-a', 'm-b'],
        modelOrder: ['m-a', 'm-b'],
      },
    }])
    expect(result.modelRules).toEqual([
      { providerId: 'anthropic-2', modelId: 'm-a', config: { properties: { contextWindow: 1000 } } },
      { providerId: 'anthropic-2', modelId: 'm-b', config: { properties: { contextWindow: 2000 } } },
    ])
  })

  it('端点解析 = provider 定义值，不随实例变：模型级端点透传保留；无模型级端点时回落 provider 级定义值；三链全空 → no-base-url', () => {
    // 编排层对实例 id 的 provider 级端点 = 视图 baseUrl（base 定义端点，实例侧无覆盖），此处同口径供数
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(mapInstance(view, { providerBaseUrlOf: () => view.baseUrl }).rules[0]?.config.api.baseUrl).toBe('https://api.anthropic.com')
    // 无模型级端点的模型回落 provider 级定义值（models.json 网关值经 providerBaseUrlOf 供数；实例侧无端点覆盖）
    const bareModelsView = instanceToProviderConfigView(inst('anthropic-2', 'x'), { models: [{ id: 'm' }], providerApi: 'anthropic-messages' })
    expect(mapInstance(bareModelsView, { providerBaseUrlOf: () => 'https://models-gw.example/v1' }).rules[0]?.config.api.baseUrl).toBe('https://models-gw.example/v1')
    // 端点三链全空（模型无端点 + provider 级定义无值）→ no-base-url，与其他 provider 同一判定
    expect(mapInstance(bareModelsView, { providerBaseUrlOf: () => bareModelsView.baseUrl }).skips[0]?.rule).toBe('no-base-url')
  })

  it('同一判定链的跳过分支对实例同样生效：provider-disabled / no-credential / yield-to-zcode / 白名单禁用', () => {
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(mapInstance(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { enabled: false }), baseView())).skips[0]?.rule).toBe('provider-disabled')
    expect(mapInstance(view, { credentials: new Map() }).skips[0]?.rule).toBe('no-credential')
    expect(mapInstance(view, { occupiedProviderIds: new Set(['anthropic-2']) }).skips[0]?.rule).toBe('yield-to-zcode')
    expect(mapInstance(view, { enabledModels: ['other/*'] }).skips[0]?.rule).toBe('provider-disabled')
    // 白名单 `<id>/*` 放行实例全部模型
    expect(mapInstance(view, { enabledModels: ['anthropic-2/*'] }).rules).toHaveLength(1)
  })

  it('翻译通道按 id 判定：id = zai-coding-cn 的首实例不映射（ADR-0142 零 key 注入），后缀实例按 1:1 映射', () => {
    const providers: Record<string, ProviderConfigView> = {
      'zai-coding-cn': { name: 'Zai', api: 'openai-completions', baseUrl: 'https://z.example', models: [{ id: 'm1' }] },
      'zai-coding-cn-2': { name: 'Zai-2', api: 'openai-completions', baseUrl: 'https://z.example', models: [{ id: 'm1' }] },
    }
    const result = mapPiProvidersToZcodeRules({
      providers,
      credentials: new Map([
        ['zai-coding-cn', { key: 'k1', source: 'instances', kind: 'api_key' }],
        ['zai-coding-cn-2', { key: 'k2', source: 'instances', kind: 'api_key' }],
      ]),
      providerBaseUrlOf: id => providers[id]?.baseUrl,
      catalogModelsOf: () => undefined,
      enabledModels: [],
      occupiedProviderIds: new Set<string>(),
    })
    expect(result.rules.map(r => r.providerId)).toEqual(['zai-coding-cn-2'])
    expect(result.skips.map(s => s.rule)).toEqual(['translation-channel'])
  })

  // ── 编排（syncZcodeProviders：实例源进候选集 → 落盘副本）──────────────

  const syncedCopyPath = () => join(dir, 'engines', 'zcode', 'pi-synced-provider-config.json')
  interface CopyRule { providerId: string; providerName: string; config: { access: { apiKey: string }; api: { type: string; baseUrl: string }; personalModelIds: string[] } }
  const readCopyRules = (): CopyRule[] =>
    (JSON.parse(readFileSync(syncedCopyPath(), 'utf8')) as { config: { providerConfigRules: { providerRules: CopyRule[] } } }).config.providerConfigRules.providerRules

  function makeSyncDeps(over: Partial<ZcodeProviderSyncDeps> = {}): ZcodeProviderSyncDeps {
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: { readModels: vi.fn(() => ({ providers: {} })), getProviderConfig: vi.fn(() => undefined) },
      instances: store,
    } as unknown as ProviderCredentialResolverDeps)
    return {
      configStore: { readModels: () => ({ providers: {} }), getEnabledModels: () => [] },
      credentialResolver: resolver,
      paths: {
        realProviderConfigPath: join(dir, 'zcode-home', 'provider_config.json'),
        v2ConfigPath: join(dir, 'zcode-home', 'config.json'),
        cliConfigPath: join(dir, 'zcode-home', 'cli-config.json'),
        syncedCopyPath: syncedCopyPath(),
      },
      isModelsCorrupted: () => false,
      getMergedCatalogModels,
      instances: store,
      warn: () => {},
      ...over,
    }
  }

  it('编排：副本含实例条目，key = provider-instances.json 实例凭据（resolver 第三源），模型集 = base 快照，协议/端点 = base 定义值（不随实例变）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'instance-key-2' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'instance-key-3' }))
    const outcome = await syncZcodeProviders(makeSyncDeps())
    expect(outcome.status).toBe('written')
    expect(outcome.ruleCount).toBe(2)
    const rules = readCopyRules()
    const first = rules.find(r => r.providerId === 'anthropic-2')
    expect(first?.providerName).toBe('Anthropic-2')
    expect(first?.config.access.apiKey).toBe('instance-key-2')
    expect(first?.config.api).toEqual({ type: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' })
    expect(first?.config.personalModelIds).toEqual(getMergedCatalogModels('anthropic')?.models.map(m => m.id))
    // 兄弟实例凭据独立、端点同源：同一 base 定义端点（实例差异 = 凭据 key / 实例 id / 模型启停）
    expect(rules.find(r => r.providerId === 'anthropic-3')?.config.api.baseUrl).toBe('https://api.anthropic.com')
    // 实例与 base 凭据各自独立：两条目 key 互不相同
    expect(rules.map(r => r.config.access.apiKey)).toEqual(['instance-key-2', 'instance-key-3'])
  })

  it('编排：停用实例（R1）与无凭据实例不产条目，skip 登记原因（候选入集只为「为何不同步」可见）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'k2', enabled: false }))
    await store.add(inst('anthropic-3', 'anthropic'))
    const outcome = await syncZcodeProviders(makeSyncDeps())
    expect(outcome.status).toBe('skipped-empty')
    expect(outcome.skips).toEqual([
      expect.objectContaining({ providerId: 'anthropic-2', rule: 'provider-disabled' }),
      expect.objectContaining({ providerId: 'anthropic-3', rule: 'no-credential' }),
    ])
    expect(existsSync(syncedCopyPath())).toBe(false)
  })

  it('编排：未注入 instances → 实例不产条目（向后兼容降级；凭据源并集入集的实例 id 按 no-models 跳过）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'k2' }))
    const outcome = await syncZcodeProviders(makeSyncDeps({ instances: undefined }))
    expect(outcome.status).toBe('skipped-empty')
    expect(outcome.skips).toEqual([expect.objectContaining({ providerId: 'anthropic-2', rule: 'no-models' })])
  })

  it('编排：附加段实例（opendesign-2）模型清单取 getTaijiExtraModels 注入源，协议回落模板 api；未注入退化为快照模板', async () => {
    await store.add(inst('opendesign-2', 'opendesign', { apiKey: 'od-key' }))
    const injected = await syncZcodeProviders(makeSyncDeps({
      getTaijiExtraModels: () => [{ id: 'remote-added-model' }, { id: 'claude-haiku-5.5', baseUrl: 'https://amr-link.open-design.ai/v1', contextWindow: 1000000 }],
    }))
    expect(injected.status).toBe('written')
    const rule = readCopyRules()[0]
    expect(rule?.config.api).toEqual({ type: 'openai-chat-completions', baseUrl: 'https://amr-link.open-design.ai/v1' })
    expect(rule?.config.personalModelIds).toEqual(['remote-added-model', 'claude-haiku-5.5'])
    expect(rule?.config.access.apiKey).toBe('od-key')

    // 未注入：模型清单退化为合并视图 = 纯快照模板（远程追加模型缺席），条目照常产出
    const degraded = await syncZcodeProviders(makeSyncDeps())
    expect(degraded.status).toBe('written')
    expect(readCopyRules()[0]?.config.personalModelIds).toEqual(getMergedCatalogModels('opendesign')?.models.map(m => m.id))
  })

  it('编排：同 id 撞名（R3）——实例视图覆盖同 id models.json 条目，实例是生效定义（key / 展示名 / 模型集均取实例注册面）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'instance-key', name: '工作号' }))
    const modelProviders = {
      anthropic: { name: 'Manual Collision', apiKey: 'models-json-key', models: [{ id: 'manual-only-model', api: 'openai-completions', baseUrl: 'https://manual.example' }] },
    }
    const outcome = await syncZcodeProviders(makeSyncDeps({
      configStore: { readModels: () => ({ providers: modelProviders }), getEnabledModels: () => [] },
    }))
    expect(outcome.status).toBe('written')
    const rules = readCopyRules()
    expect(rules).toHaveLength(1)
    expect(rules[0]?.providerName).toBe('工作号')
    expect(rules[0]?.config.access.apiKey).toBe('instance-key')
    expect(rules[0]?.config.api.type).toBe('anthropic-messages')
    expect(rules[0]?.config.personalModelIds).not.toContain('manual-only-model')
    expect(rules[0]?.config.personalModelIds).toContain('claude-fable-5')
  })

  it('wiring 缺省附加段模型源：模板 ⊕ 远程元数据补丁（远程追加模型的 api/baseUrl 回落模板 provider 级值）；非附加段 id = undefined', () => {
    expect(defaultTaijiExtraModels('anthropic')).toBeUndefined()
    const templateIds = (getMergedCatalogModels('opendesign')?.models ?? []).map(m => m.id)
    expect(defaultTaijiExtraModels('opendesign')?.map(m => m.id)).toEqual(templateIds)
    // 远程元数据域缓存（runtime remote-config-fetch 落盘 envelope；路径公式与读侧同源）：追加一条省略
    // api/baseUrl 的模型、下线一条模板模型
    const cachePath = getRemoteConfigCachePath(getDataDir(), 'provider-model-metadata')
    const firstTemplateId = templateIds[0] ?? ''
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({
      checkedAt: Date.now(),
      data: { version: 1, providers: [{ id: 'opendesign', models: [{ id: 'remote-added-model' }], removeModels: [firstTemplateId] }] },
    }), 'utf8')
    try {
      const patched = defaultTaijiExtraModels('opendesign') ?? []
      expect(patched.map(m => m.id)).toEqual([...templateIds.slice(1), 'remote-added-model'])
      expect(patched.find(m => m.id === 'remote-added-model')).toMatchObject({
        api: 'openai-completions',
        baseUrl: 'https://amr-link.open-design.ai/v1',
      })
    } finally {
      rmSync(cachePath, { force: true })
    }
  })
})

// ── defaultModel 显式重选：停用 / 删除承载默认的实例（开关表 R1）──────────────────
// 候选 = 排除该 id 后的启用 provider（含启用的兄弟实例），有凭据者优先；不依赖
// getDefaultModel 的惰性 auto-fix（那条链看不到启用的兄弟实例）。

describe('实例变更后的 defaultModel 重选（R1）', () => {
  const FIRST_MODEL = 'claude-fable-5'

  it('停用 default 承载的后缀实例 → 显式重选到启用且带凭据的兄弟实例并写回，结果随返回值透传；预读先于 mutation（MF-2）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'sk-3' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore = makeConfigStoreStub({ getDefaultModel })
    const updateSpy = vi.spyOn(store, 'update')
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic-2', false)
    expect(result).toEqual({ ok: true, id: 'anthropic-2', newDefault: { provider: 'anthropic-3', modelId: FIRST_MODEL } })
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-3', FIRST_MODEL)
    expect(getDefaultModel.mock.invocationCallOrder[0]).toBeLessThan(updateSpy.mock.invocationCallOrder[0])
  })

  it('停用同 id 首实例（default 承载者）→ 不重选回已停用的自身：选带凭据的启用兄弟实例', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)
    expect(result).toEqual({ ok: true, id: 'anthropic', newDefault: { provider: 'anthropic-2', modelId: FIRST_MODEL } })
  })

  it('停用同 id 首实例且无任何候选 → 不重选回自身，也不改写默认（默认无可用承载是事实）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)).toEqual({ ok: true, id: 'anthropic' })
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
  })

  it('停用同 id 首实例、无带凭据的兄弟实例 → 无凭据回退：落到其余启用 provider（不重选回自身）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    const configStore = makeConfigStoreStub({
      readModels: vi.fn(() => ({ providers: { 'custom-x': { name: 'Custom', models: [{ id: 'm2', api: 'openai-completions' }] } } })),
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)
    expect(result).toEqual({ ok: true, id: 'anthropic', newDefault: { provider: 'custom-x', modelId: 'm2' } })
  })

  it('实例不是 default 承载者 → 不重选；启用（enabled=true）既不预读也不重选', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const off = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'openai', modelId: 'gpt-x' })) })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore: off }), 'anthropic-2', false)).toEqual({ ok: true, id: 'anthropic-2' })
    expect(off.setDefaultModel).not.toHaveBeenCalled()
    const on = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'anthropic-2', modelId: 'm' })) })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore: on }), 'anthropic-2', true)).toEqual({ ok: true, id: 'anthropic-2' })
    expect(on.getDefaultModel).not.toHaveBeenCalled()
    expect(on.setDefaultModel).not.toHaveBeenCalled()
  })

  it('首实例被删且承载 default → 重选到启用的兄弟实例（候选含实例源）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await deleteProviderInstance(makeDeps({ configStore }), 'anthropic')
    expect(result).toEqual({ removed: true, newDefault: { provider: 'anthropic-2', modelId: FIRST_MODEL } })
    expect(configStore.setDefaultModel).toHaveBeenLastCalledWith('anthropic-2', FIRST_MODEL)
  })
})

// ── 占用判定在落盘锁内（R2「自动判定生成使撞名结构性不可达」）────────────────────

describe('createProviderInstance 占用判定在落盘锁内', () => {
  /** 真实 store，仅 addWithId 推迟到 wait 之后——复现「先到者落盘完成时后到者才进锁」的交叠。 */
  function delayedStore(wait: Promise<unknown>): ProviderInstancesServiceDeps['store'] {
    return {
      listSync: () => store.listSync(),
      getSync: id => store.getSync(id),
      add: instance => store.add(instance),
      addWithId: async (externalOccupied, assign) => {
        await wait
        return store.addWithId(externalOccupied, assign)
      },
      update: (id, patch) => store.update(id, patch),
      remove: id => store.remove(id),
    }
  }

  it('交叠的两次同 base 创建：后到者进锁时先到者已落盘 → 按锁内占用集顺延到 -2，不以「已存在同 id 实例」被拒', async () => {
    const first = createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'k-a' })
    const firstOutcome = first.then(() => undefined, () => undefined)
    const second = createProviderInstance(
      makeDeps({ store: delayedStore(firstOutcome) }),
      { instanceOf: 'anthropic' as ProviderId, apiKey: 'k-b' },
    )
    expect(await first).toEqual({ ok: true, id: 'anthropic' })
    expect(await second).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic', 'anthropic-2'])
  })

  it('同拍并发创建同一 base：结果只有「各自唯一 id」或 ELOCKED（锁冲突即拒绝），不出现同 id 拒绝', async () => {
    const settled = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: `k-${i}` }),
    ))
    for (const settledItem of settled) {
      if (settledItem.status === 'fulfilled') expect(settledItem.value).toMatchObject({ ok: true })
      else expect((settledItem.reason as NodeJS.ErrnoException).code).toBe('ELOCKED')
    }
    const ids = store.listSync().map(i => i.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

// ── 跨写通道占用竞态：首实例 id 与通用写入对同一 id 的并发占用 ─────────────
// 首实例 id = base id。创建实例与通用 provider 保存（QuickSetup）各写各的文件，没有共同临界区
// 时两边都在对方落盘前通过检查：provider-instances.json 与 auth.json 同存一条 base id，pi 侧
// stored 凭据优先，实例 key 被 auth.json 那条静默遮蔽。修复 = 两边的「读对方 + 写自己」同在
// 实例文件锁内（store.addWithId 锁内读外部源 / store.runIfIdNotInstance 锁内裁决），两种先后
// 次序各只有一个结局。真实 ConfigService + 真实 store + 真实 auth.json。

describe('跨写通道占用竞态：创建实例与通用保存对同一 base id 的并发占用', () => {
  const INSTANCE_KEY = 'INSTANCE-KEY-A'
  const GENERIC_KEY = 'GENERIC-KEY-B'
  const authJson = (): Record<string, { type: string; key?: string }> =>
    JSON.parse(existsSync(authPath) ? readFileSync(authPath, 'utf-8') : '{}')
  const passThrough = (): NonNullable<ConstructorParameters<typeof ConfigService>[8]> => ({
    listSync: () => store.listSync(),
    getSync: id => store.getSync(id),
    add: instance => store.add(instance),
    addWithId: (externalOccupied, assign) => store.addWithId(externalOccupied, assign),
    update: (id, patch) => store.update(id, patch),
    remove: id => store.remove(id),
    isCorruptedSync: () => store.isCorruptedSync(),
  })
  /** 事件驱动闸门：到达即信号（reached），放行由测试显式触发（open → opened 兑现）；不靠等待时长制造交错。 */
  function gate(): { reached: Promise<void>; arrive: () => void; opened: Promise<void>; open: () => void } {
    let signal!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => { signal = resolve })
    const opened = new Promise<void>(resolve => { release = resolve })
    return { reached, opened, arrive: () => { signal() }, open: () => { release() } }
  }
  /**
   * 真实 ConfigService：真实实例 store + 真实 auth.json；凭据写通道 = 写 auth.json（生产
   * AuthService.saveCredential 的同款落点）。configStore 用桩：setProvider 路径只读到
   * 「无既有条目」，载荷只带 apiKey 时不落盘 models.json 条目（与通用保存的真实行为一致）。
   */
  function makeConfigService(instancesStore: ConstructorParameters<typeof ConfigService>[8] = store): ConfigService {
    const service = new ConfigService(
      dir,
      makeConfigStoreStub({
        getProviderConfig: vi.fn(() => undefined),
        upsertProvider: vi.fn(() => ({})),
      }),
      authStorage,
      undefined,
      undefined,
      makeResolverStub(),
      undefined,
      undefined,
      instancesStore,
    )
    service.setCredentialWriter({ saveCredential: (id, credential) => authStorage.set(id, credential) })
    return service
  }

  it('通用保存先落 auth.json、创建随后才进锁（攻击者交错）→ 创建按锁内读到的占用顺延到 -2，两个 id 各持各的 key', async () => {
    const beforeLock = gate()
    const service = makeConfigService({
      ...passThrough(),
      addWithId: async (externalOccupied, assign) => { beforeLock.arrive(); await beforeLock.opened; return store.addWithId(externalOccupied, assign) },
    })
    const creating = service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })
    await beforeLock.reached
    await service.setProvider('anthropic', { apiKey: GENERIC_KEY })
    beforeLock.open()

    expect(await creating).toEqual({ ok: true, id: 'anthropic-2' })
    expect(authJson()).toEqual({ anthropic: { type: 'api_key', key: GENERIC_KEY } })
    expect(store.getSync('anthropic-2')?.apiKey).toBe(INSTANCE_KEY)
    expect(store.getSync('anthropic')).toBeUndefined()
  })

  it('入口快检通过后在途登记先于一切 await 写就 → 保存中途插入的创建按在途集顺延（竞态窗口被结构性封死），保存随后合法落盘', async () => {
    const beforeAdmission = gate()
    const service = makeConfigService({
      ...passThrough(),
      isCorruptedSync: () => store.isCorruptedSync(),
      // 闸门设在裁决入口：快检已通过（当时无实例），保存登记在途、落盘悬而未决
      runIfIdNotInstance: async <T>(id: string, write: () => Promise<T>) => {
        beforeAdmission.arrive()
        await beforeAdmission.opened
        return store.runIfIdNotInstance(id, write)
      },
    })
    const saving = service.setProvider('anthropic', { apiKey: GENERIC_KEY })
    // 守卫被拆掉时 saving 不经裁决直接完成——这里不等待闸门，让后面的断言转红而不是挂死
    await Promise.race([beforeAdmission.reached, saving])
    // 创建的占用判定并入了在途登记集：base id 在保存进行中不可被创建占用，顺延到下一序号
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic-2' })
    beforeAdmission.open()

    // anthropic 始终无实例占用：保存合法完成（创建与保存各持各的 id，两条记录不冲突）
    await saving
    expect(authJson()).toEqual({ anthropic: { type: 'api_key', key: GENERIC_KEY } })
    expect(store.getSync('anthropic-2')?.apiKey).toBe(INSTANCE_KEY)
    expect(store.getSync('anthropic')).toBeUndefined()
  })

  it('无竞态对照：实例在册后通用保存被入口快检拒绝（既有行为不变）；通用保存在册后创建顺延', async () => {
    const service = makeConfigService()
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic' })
    await expect(service.setProvider('anthropic', { apiKey: GENERIC_KEY })).rejects.toMatchObject({ code: 'instance_id_occupied' })

    const other = makeConfigService()
    await other.setProvider('openai', { apiKey: 'sk-generic' })
    expect(await other.createProviderInstance({ instanceOf: 'openai' as ProviderId, apiKey: 'sk-instance' })).toEqual({ ok: true, id: 'openai-2' })
    expect(authJson()).toEqual({ openai: { type: 'api_key', key: 'sk-generic' } })
  })

  it('快检与落盘点裁决之间创建插队落盘（快检拿到旧快照）→ 凭据写通道的锁内裁决以 instance_id_occupied 拒绝，auth.json 零写入', async () => {
    // 入口快检（assertNotInstanceId，同步读）与凭据落盘点的锁内裁决（runIfIdNotInstance）之间
    // 没有共同临界区——快检通过后实例创建仍可插队落盘，权威判定必须落在锁内那次重读上。
    // 回放该次序：getSync 首调返回快检时刻的旧快照（实例尚未在册），其后转调真实 store；
    // 锁内裁决读的是真实实例文件，不受回放影响。凭据写通道按生产同款接线（组合根
    // guardCredentialWriter 包装 AuthService.saveCredential 后回填）。
    let entryCheckReplayed = false
    const service = makeConfigService({
      ...passThrough(),
      getSync: (id: string) => {
        if (!entryCheckReplayed) {
          entryCheckReplayed = true
          return undefined // 快检时刻的旧快照：实例尚未在册
        }
        return store.getSync(id)
      },
    })
    service.setCredentialWriter(guardCredentialWriter(store, {
      saveCredential: (id, credential) => authStorage.set(id, credential),
    }))

    // 创建先落盘（首实例 id = base id 形态，真实实例文件在册）
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic' })

    // 通用保存：快检拿到旧快照通过，凭据落盘点的锁内裁决读到同 id 实例 → 拒绝，auth.json 零写入
    await expect(service.setProvider('anthropic', { apiKey: GENERIC_KEY })).rejects.toMatchObject({ code: 'instance_id_occupied' })
    expect(authJson()).toEqual({})
  })
})

// ── 实例降级态查询（设置页损坏提示的数据源）：ConfigService 两个投影出自实例 store ──

describe('ConfigService 实例降级态查询', () => {
  const writeInstances = (raw: string): void => {
    writeFileSync(instancesPath, raw, { mode: 0o600 })
  }

  it('instancesStoreCorruption 委托实例 store：降级态带路径与原因，与 isInstancesStoreCorrupted 同一次判定；修复后下一次查询即恢复', () => {
    const service = new ConfigService(dir, makeConfigStoreStub(), authStorage, undefined, undefined, makeResolverStub(), undefined, undefined, store)
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)

    writeInstances('{"version":1,"instances":[{')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(service.instancesStoreCorruption()).toMatchObject({ path: instancesPath, kind: 'corrupt' })
      expect(service.isInstancesStoreCorrupted()).toBe(true)
    } finally {
      warn.mockRestore()
    }

    // BOM 开头的合法文件不是降级态
    writeInstances(`\uFEFF${JSON.stringify({ version: 1, instances: [inst('anthropic-2', 'anthropic', { apiKey: 'k' })] })}`)
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)
  })

  it('未注入实例 store → 两个查询都是「未降级」（向后兼容降级，不抛）', () => {
    const service = new ConfigService(dir, makeConfigStoreStub(), undefined, undefined, undefined, makeResolverStub())
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)
  })
})

// ── 删除在途窗口：① 删记录之后到链尾之前，被删 id 对新创建视为已占用 ─────────────

/** 白名单 pattern 的最小语义桩：记录 pattern 增删，供断言「清理步不误伤新实例」与「残留是否清尽」。 */
function whitelistStub(initial: string[], hooks: { cleanEnabledModelsResidue?: () => void } = {}): { configStore: IConfigStore; patterns: Set<string> } {
  const patterns = new Set(initial)
  const configStore = makeConfigStoreStub({
    getEnabledModels: vi.fn(() => [...patterns]),
    ensureProviderInWhitelist: vi.fn((id: string) => { patterns.add(`${id}/*`) }),
    cleanEnabledModelsResidue: vi.fn((id: string) => {
      hooks.cleanEnabledModelsResidue?.()
      for (const pattern of [...patterns]) {
        if (pattern.startsWith(`${id}/`)) patterns.delete(pattern)
      }
    }),
  })
  return { configStore, patterns }
}

/** scopedModels 残留的最小语义桩（providers.json 侧清理步 ⑤）：按 `<id>/` 前缀清，可注入一次失败。 */
function scopedModelsStub(initial: string[]): { extrasStore: TaijiProviderStore; scoped: Set<string>; failNext: () => void } {
  const scoped = new Set(initial)
  let fail = false
  const cleanScopedModelsResidue = vi.fn(async (id: string) => {
    if (fail) {
      fail = false
      throw Object.assign(new Error('ELOCKED providers.json'), { code: 'ELOCKED' })
    }
    for (const model of [...scoped]) {
      if (model.startsWith(`${id}/`)) scoped.delete(model)
    }
  })
  return {
    extrasStore: { ...makeExtrasStoreStub(), cleanScopedModelsResidue } as unknown as TaijiProviderStore,
    scoped,
    failNext: () => { fail = true },
  }
}

describe('deleteProviderInstance 删除在途窗口', () => {
  it('删除链 await 窗口内到达的同 base 创建顺延到下一序号；清理步按被删 id 寻址，新实例的白名单 pattern 存活；链尾后被删 id 恢复可复用', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ configStore, extrasStore })

    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    const created = await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })
    openGate()
    expect(await deletion).toEqual({ removed: true })
    expect(created).toEqual({ ok: true, id: 'anthropic-3' })
    expect([...patterns]).toContain('anthropic-3/*')
    expect([...patterns]).not.toContain('anthropic-2/*')
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('create 先入册（入口的恢复记录快照尚无登记）、删除链后启动 → 锁内生成按在途登记顺延，清理步不误伤新实例', async () => {
    // 创建入口对恢复记录只快照一次（interruptedDeleteIds 取值先于一切 await）：删除链晚于创建
    // 入口启动时，锁内生成的占用判定不能依赖那份空快照——在途登记是唯一能拦住「快照已过时、
    // ① 又已删记录」窗口的防线。恢复记录三面照常透传（运行日志与内存登记并存时本行为不变）。
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    let createArrived!: () => void
    const createArrivedP = new Promise<void>(resolve => { createArrived = resolve })
    let openCreate!: () => void
    const createGate = new Promise<void>(resolve => { openCreate = resolve })
    let tailReached!: () => void
    const tailReachedP = new Promise<void>(resolve => { tailReached = resolve })
    let openTail!: () => void
    const tailGate = new Promise<void>(resolve => { openTail = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { tailReached(); await tailGate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({
      configStore,
      extrasStore,
      store: {
        listSync: () => store.listSync(),
        getSync: id => store.getSync(id),
        add: instance => store.add(instance),
        addWithId: async (externalOccupied, assign) => {
          createArrived()
          await createGate
          return store.addWithId(externalOccupied, assign)
        },
        update: (id, patch) => store.update(id, patch),
        remove: id => store.remove(id),
        isCorruptedSync: () => store.isCorruptedSync(),
        recordInterruptedDelete: record => store.recordInterruptedDelete(record),
        listInterruptedDeletes: () => store.listInterruptedDeletes(),
        clearInterruptedDelete: id => store.clearInterruptedDelete(id),
      },
    })

    // create 先入册：入口处的恢复记录快照为空（删除链尚未启动），落盘悬在闸外
    const creating = createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })
    await createArrivedP
    // 删除链后启动：中断登记写就（恢复记录 + 内存），① 删记录，清理步闸口悬着——在途窗口全开
    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await tailReachedP
    try {
      // 放行创建的锁内生成：interruptedDeleteIds 快照是空的，占用判定只剩在途登记可拦
      openCreate()
      expect(await creating).toEqual({ ok: true, id: 'anthropic-3' })
      // 新实例的凭据与白名单 pattern 都在：清理步按被删 id 寻址，没有把残留过户给新实例
      expect(store.getSync('anthropic-3')?.apiKey).toBe('new')
      expect([...patterns]).toContain('anthropic-3/*')
    } finally {
      // 断言失败也要放行并收干删除链：中断登记是模块级单例，悬链会把中断态泄漏进后续测试
      openTail()
      await deletion.catch(() => {})
    }
    expect(await deletion).toEqual({ removed: true })
    // 链尾后被删 id 恢复可复用
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('① 之前失败（store.remove 抛 ELOCKED，记录未删）→ 不算中断：在途登记随 finally 清除，记录仍在，重试是一次全新删除', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    let failOnce = true
    const remove = vi.fn(async (id: string) => {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('ELOCKED provider-instances.json'), { code: 'ELOCKED' })
      }
      return store.remove(id)
    })
    const deps = makeDeps({
      store: {
        listSync: () => store.listSync(),
        getSync: id => store.getSync(id),
        add: instance => store.add(instance),
        addWithId: (externalOccupied, assign) => store.addWithId(externalOccupied, assign),
        update: (id, patch) => store.update(id, patch),
        remove,
      },
    })
    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(store.getSync('anthropic-2')).toBeDefined()
    // 重试走 ①（再次删记录并真的删掉），不是跳过 ① 的续删
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect(remove).toHaveBeenCalledTimes(2)
    await expect(remove.mock.results[1].value).resolves.toBe(true)
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic'])
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-2' })
  })
})

// ── 删除中断与续删：① 删记录已落盘、其后清理步抛错 ────────────────────────────────
// 记录已不在清单里，残留（白名单 pattern / scopedModels / 未重选的 default）只能靠再跑一次
// 清理步收回。同 id 的删除请求重试 = 续删，不是「无此实例」的幂等空回。

describe('deleteProviderInstance 删除中断与续删', () => {
  it.each(['④ 白名单清理', '⑤ scopedModels 清理'] as const)('清理步 %s 抛错 → 记录已删、错误上抛；重试从 ② 续删并返回 removed:true，残留清尽', async (failAt) => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    await authStorage.set('anthropic-2', { type: 'api_key', key: 'residue' })
    let failWhitelist = failAt.startsWith('④')
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const scopedModels = scopedModelsStub(['anthropic-2/m1', 'custom-x/m2'])
    if (failAt.startsWith('⑤')) scopedModels.failNext()
    const deps = makeDeps({ configStore, extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow(failAt.startsWith('④') ? 'settings io' : 'ELOCKED providers.json')
    // 中断态：① 已落盘，失败步及其后的步未执行——残留留在盘上
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(await authStorage.get('anthropic-2')).toBeUndefined()
    if (failAt.startsWith('④')) {
      expect([...patterns]).toContain('anthropic-2/*')
      expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    } else {
      expect([...patterns]).not.toContain('anthropic-2/*')
      expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    }

    // 中断期间：删除仍在途，同 base 创建顺延，不把残留（auth.json 遮蔽条目等）过户给新实例
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    // 重试 = 续删（不是 removed:false 的空回）
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect([...patterns]).not.toContain('anthropic-2/*')
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(scopedModels.scoped.has('custom-x/m2')).toBe(true)
    // 续删按被删 id 寻址：中断期间新建的实例不受影响
    expect(store.getSync('anthropic-3')).toBeDefined()
    expect([...patterns]).toContain('anthropic-3/*')
    // 续删完成 = 链尾：被删 id 恢复可复用
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('续删的步骤 ⑥ 沿用首删的 default 预读：default 承载被删实例时显式重选到启用的兄弟实例，newDefault 随续删返回', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore = makeConfigStoreStub({ getDefaultModel })
    const scopedModels = scopedModelsStub([])
    scopedModels.failNext()
    const deps = makeDeps({ configStore, extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true, newDefault: { provider: 'anthropic', modelId: 'claude-fable-5' } })
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic', 'claude-fable-5')
    // default 只在首删预读一次（① 之前）；续删不再读盘——读盘会触发惰性 auto-fix 改写判定基准
    expect(getDefaultModel).toHaveBeenCalledTimes(1)
  })

  it('首实例分支中断 → 重试续删走 removeProviderByKind catalog 分支并显式重选 default（与首删同一分支）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    let failWhitelist = true
    const { configStore } = whitelistStub(['anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const oldDefault = { provider: 'anthropic' as ProviderId, modelId: 'claude-sonnet-4-5' }
    vi.mocked(configStore.getDefaultModel).mockReturnValue(oldDefault)
    const extrasStore = makeExtrasStoreStub()
    const deps = makeDeps({ configStore, extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic')).rejects.toThrow('settings io')
    expect(store.getSync('anthropic')).toBeUndefined()
    expect(await authStorage.get('anthropic')).toBeDefined()
    expect(await deleteProviderInstance(deps, 'anthropic')).toEqual({ removed: true, newDefault: { provider: 'anthropic-2', modelId: 'claude-fable-5' } })
    expect(configStore.removeProvider).toHaveBeenCalledTimes(2)
    expect(await authStorage.get('anthropic')).toBeUndefined()
    // 首删在 cleanEnabledModelsResidue 处中断，凭据与 extras 清理未执行；续删补齐，各执行一次
    expect(vi.mocked(extrasStore.delete).mock.calls).toEqual([['anthropic']])
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-2', 'claude-fable-5')
    expect(store.getSync('anthropic-2')).toBeDefined()
  })

  it('重试仍失败 → 中断态保留、错误上抛，可再次重试；并发重试合并为一次续删', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scopedModels = scopedModelsStub(['anthropic-2/m1'])
    scopedModels.failNext()
    const cleanScopedModelsResidue = vi.mocked(scopedModels.extrasStore.cleanScopedModelsResidue)
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    // 闸门只拦第三次（并发重试）那一次续删的 ③；前两次失败尝试照常放行
    let gateArmed = false
    const extrasStore = {
      ...scopedModels.extrasStore,
      delete: vi.fn(async () => {
        if (gateArmed) {
          gateArmed = false
          markReached()
          await gate
        }
      }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    scopedModels.failNext()
    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    // 第三次：两个重试并发，续删在 ③ 处闸住——两个调用方拿到同一次续删的结果，清理步只跑一遍
    gateArmed = true
    const first = deleteProviderInstance(deps, 'anthropic-2')
    const second = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    const callsBeforeRelease = cleanScopedModelsResidue.mock.calls.length
    openGate()
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual({ removed: true })
    expect(a).toBe(b)
    expect(cleanScopedModelsResidue.mock.calls.length).toBe(callsBeforeRelease + 1)
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: false })
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('中断期间同 id 被直接写入 store 重建 → 再删除是整链重跑（记录与该 id 残留一并清），中断态了结', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scopedModels = scopedModelsStub(['anthropic-2/m1'])
    scopedModels.failNext()
    const deps = makeDeps({ extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'rebuilt' }))
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic'])
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: false })
  })
})

describe('updateProviderInstance 空白串 = 清除', () => {
  it('apiKey 传空白串 → 删键不落空串', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-old', name: '工作号' }))
    expect(await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: '  ' })).toEqual({ ok: true, id: 'anthropic-2' })
    expect(JSON.parse(readFileSync(instancesPath, 'utf8')).instances).toEqual([{ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId, name: '工作号' }])
  })
})

// ── resolveProviderBaseUrl：端点解析只走 provider 定义层（2026-12-04 设计修订）──
// 消费方 = tts-service 的 MiMo baseUrl 预填（按 Key 带入命中的 id 取端点）。Key 可以从
// 实例源命中（首实例 id = base id）；实例不携带端点覆盖，端点 = base 定义端点（models.json
// provider 级网关 → 内置 catalog），凭据与端点同属该 provider 的生效定义，不存在错配。

describe('resolveProviderBaseUrl（provider 定义层两级）', () => {
  /** xiaomi-token-plan-cn 在内置 catalog 的 provider 级端点（未配网关时的实际生效值）。 */
  const CLUSTER = 'https://token-plan-cn.xiaomimimo.com/v1'

  function makeRealResolver(
    instances: ProviderInstance[] | undefined,
    modelsProviders: Record<string, { baseUrl?: string }> = {},
  ): ProviderCredentialResolver {
    return new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: authStorage as unknown as ProviderCredentialResolverDeps['authStorage'],
      configStore: makeConfigStoreStub({
        readModels: vi.fn(() => ({ providers: modelsProviders })),
        getProviderConfig: vi.fn((id: string) => modelsProviders[id]),
      }) as unknown as ProviderCredentialResolverDeps['configStore'],
      ...(instances === undefined ? {} : { instances: { listSync: () => instances } }),
    })
  }

  it('Key 命中实例源（首实例 id = base id 与后缀实例同规则）→ 端点 = base 定义端点，不随实例变', async () => {
    const resolver = makeRealResolver([
      inst('xiaomi-token-plan-cn', 'xiaomi-token-plan-cn', { apiKey: 'gw-key' }),
      inst('xiaomi-token-plan-cn-2', 'xiaomi-token-plan-cn', { apiKey: 'gw-key-2' }),
    ])
    await expect(resolver.resolveProviderCredential('xiaomi-token-plan-cn')).resolves.toEqual({ key: 'gw-key', source: 'instances', kind: 'api_key' })
    // 同 provider 的多实例共享同一端点（实例侧无端点覆盖——存量实例条目也不再有 baseUrl 分支）
    expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn')).toBe(CLUSTER)
    expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn-2')).toBe(CLUSTER)
  })

  it('实例源命中不压过 models.json 网关：端点取 provider 定义层第 ① 级（models.json 网关 → 内置 catalog）', () => {
    const resolver = makeRealResolver(
      [inst('xiaomi', 'xiaomi', { apiKey: 'k' })],
      { xiaomi: { baseUrl: 'https://models-gw.example/v1' } },
    )
    expect(resolver.resolveProviderBaseUrl('xiaomi')).toBe('https://models-gw.example/v1')
  })

  it('非实例 id 与未注入实例源：同一两级行为（models.json 网关 → 内置 catalog → 未知 id 为 undefined）', () => {
    const modelsProviders = { 'custom-x': { baseUrl: 'https://custom-gw.example/v1' } }
    const withInstances = makeRealResolver([inst('anthropic-2', 'anthropic', { apiKey: 'k' })], modelsProviders)
    const withoutInstances = makeRealResolver(undefined, modelsProviders)
    for (const resolver of [withInstances, withoutInstances]) {
      expect(resolver.resolveProviderBaseUrl('custom-x')).toBe('https://custom-gw.example/v1')
      expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn')).toBe(CLUSTER)
      expect(resolver.resolveProviderBaseUrl('anthropic')).toBe('https://api.anthropic.com')
      expect(resolver.resolveProviderBaseUrl('not-a-provider')).toBeUndefined()
    }
  })
})

// ── 删除中断跨进程恢复：中断登记落盘为恢复记录，进程退出后下次启动按它续删 ──
// 「重启」的模拟：进程内登记（interruptedDeletes / retiringInstanceIds）是 service 模块的
// 模块级状态——vi.resetModules() 后重新导入得到一份空登记的新模块（= 新进程），配一个指向
// 同一实例文件的新 store 实例。首个生命周期里中断的删除在原模块的进程内登记里不再了结
// （了结发生在「重启后」的新模块里）；停在链上的删除用例在收尾处放行，免得后续用例的同 id
// 删除请求并入这条在途链（deleteInflight 按 id 合并）。

describe('deleteProviderInstance 删除中断跨进程恢复（恢复记录 + 启动期续删）', () => {
  const runLogPath = (): string => `${instancesPath}.delete-pending.json`
  const runLog = (): unknown => JSON.parse(readFileSync(runLogPath(), 'utf-8'))

  /** 「重启」：空登记的新 service 模块 + 同一实例文件的新 store。healthy = 清理步全部可用的编排依赖。 */
  async function restart() {
    vi.resetModules()
    const fresh = await import('../provider-instances-service.js')
    const restartedStore = new ProviderInstancesStore(instancesPath)
    const restartedAuthStorage = new AuthStorage(authPath)
    const healthy = (overrides: Partial<ProviderInstancesServiceDeps> = {}): ProviderInstancesServiceDeps => ({
      ...makeDeps(overrides),
      store: restartedStore,
      authStorage: restartedAuthStorage as unknown as ProviderInstancesServiceDeps['authStorage'],
    })
    return { fresh, restartedStore, healthy }
  }

  it('中断登记先于清理步写就、链尾清除：链在 ③ 停住时恢复记录已在盘上；放行到链尾后恢复记录删除；① 之前失败不写登记', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-SECRET-INSTANCE-KEY' }))
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ extrasStore })

    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(runLog()).toEqual({ version: 1, deletes: [{ id: 'anthropic-2', firstInstance: false, oldDefault: null }] })
    expect(readFileSync(runLogPath(), 'utf-8')).not.toContain('sk-SECRET-INSTANCE-KEY')
    openGate()
    expect(await deletion).toEqual({ removed: true })
    expect(existsSync(runLogPath())).toBe(false)

    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'again' }))
    const remove = vi.fn(async () => { throw Object.assign(new Error('ELOCKED provider-instances.json'), { code: 'ELOCKED' }) })
    const failingBeforeStep1 = Object.assign(Object.create(store), { remove }) as unknown as ProviderInstancesServiceDeps['store']
    await expect(deleteProviderInstance(makeDeps({ store: failingBeforeStep1 }), 'anthropic-2')).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(existsSync(runLogPath())).toBe(false)
  })

  it('进程在清理步中途被杀（① 已落盘、清理步未完成）→ 重启后被删 id 仍视为占用；启动期续删清尽残留并删除恢复记录，id 恢复可复用', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-SECRET-INSTANCE-KEY' }))
    const lifetime1 = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    const scoped1 = scopedModelsStub(['anthropic-2/m1', 'custom-x/m2'])
    // 链停在 ③（extras 清理）：重启前闸门不放行 = 进程在此被杀，调用方没等到任何结果
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...scoped1.extrasStore,
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const parked = deleteProviderInstance(makeDeps({ configStore: lifetime1.configStore, extrasStore }), 'anthropic-2')
    await reached
    expect(existsSync(runLogPath())).toBe(true)
    expect(readFileSync(runLogPath(), 'utf-8')).not.toContain('sk-SECRET-INSTANCE-KEY')
    expect([...lifetime1.patterns]).toContain('anthropic-2/*')
    expect(scoped1.scoped.has('anthropic-2/m1')).toBe(true)

    const { fresh, healthy } = await restart()
    const lifetime2 = whitelistStub([...lifetime1.patterns])
    const scoped2 = scopedModelsStub([...scoped1.scoped])
    const deps2 = healthy({ configStore: lifetime2.configStore, extrasStore: scoped2.extrasStore })
    // 续删入口尚未执行：创建期占用判定直接读恢复记录——复用被删 id 会让续删的清理步清掉新实例的白名单 pattern
    expect(await fresh.createProviderInstance(deps2, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(deps2)).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
      expect(warn.mock.calls.map(args => args.join(' ')).some(line => line.includes('已续删上次中断的实例删除 1 条') && line.includes('anthropic-2'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    expect([...lifetime2.patterns]).not.toContain('anthropic-2/*')
    expect([...lifetime2.patterns]).toContain('anthropic-3/*')
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(false)
    expect(scoped2.scoped.has('custom-x/m2')).toBe(true)
    expect(existsSync(runLogPath())).toBe(false)
    expect(await fresh.createProviderInstance(deps2, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })

    // 收尾：放行停在链上的那条删除，让原模块的在途登记了结（后续用例的同 id 删除请求不再并入它）
    openGate()
    expect(await parked).toEqual({ removed: true })
  })

  it('清理步抛错中断 → 重启后同 id 的删除请求是续删（removed:true），不是「无此实例」的空回；续删完成恢复记录删除', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scoped1 = scopedModelsStub(['anthropic-2/m1'])
    scoped1.failNext()
    await expect(deleteProviderInstance(makeDeps({ extrasStore: scoped1.extrasStore }), 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(existsSync(runLogPath())).toBe(true)

    const { fresh, healthy } = await restart()
    const scoped2 = scopedModelsStub(['anthropic-2/m1'])
    const deps2 = healthy({ extrasStore: scoped2.extrasStore })
    expect(await fresh.deleteProviderInstance(deps2, 'anthropic-2')).toEqual({ removed: true })
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(false)
    expect(existsSync(runLogPath())).toBe(false)
    expect(await fresh.deleteProviderInstance(deps2, 'anthropic-2')).toEqual({ removed: false })
  })

  it('启动期续删仍失败 → 该条留在回执 pending（带原因）、恢复记录保留、其余条目照常续删；再次启动续删完成', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    await store.add(inst('anthropic-4', 'anthropic', { apiKey: 'old-4' }))
    const scoped1 = scopedModelsStub(['anthropic-2/m1', 'anthropic-4/m1'])
    const deps1 = makeDeps({ extrasStore: scoped1.extrasStore })
    scoped1.failNext()
    await expect(deleteProviderInstance(deps1, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    scoped1.failNext()
    await expect(deleteProviderInstance(deps1, 'anthropic-4')).rejects.toThrow('ELOCKED providers.json')
    const record2 = { id: 'anthropic-2', firstInstance: false, oldDefault: null }
    const record4 = { id: 'anthropic-4', firstInstance: false, oldDefault: null }
    expect(runLog()).toEqual({ version: 1, deletes: [record2, record4] })

    const first = await restart()
    const scoped2 = scopedModelsStub(['anthropic-2/m1', 'anthropic-4/m1'])
    // 一次性失败落在恢复记录的首条（anthropic-2）上
    scoped2.failNext()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await first.fresh.resumeInterruptedDeletes(first.healthy({ extrasStore: scoped2.extrasStore }))).toEqual({
        resumed: ['anthropic-4'],
        pending: [{ id: 'anthropic-2', reason: 'ELOCKED providers.json' }],
        withdrawn: [],
      })
      expect(warn.mock.calls.map(args => args.join(' ')).some(line => line.includes('续删未完成') && line.includes('anthropic-2') && line.includes('ELOCKED providers.json'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    expect(runLog()).toEqual({ version: 1, deletes: [record2] })
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(true)
    expect(scoped2.scoped.has('anthropic-4/m1')).toBe(false)

    const second = await restart()
    const scoped3 = scopedModelsStub(['anthropic-2/m1'])
    const warnAgain = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await second.fresh.resumeInterruptedDeletes(second.healthy({ extrasStore: scoped3.extrasStore }))).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
    } finally {
      warnAgain.mockRestore()
    }
    expect(existsSync(runLogPath())).toBe(false)
  })

  it('首删预读的 default 基准随登记落盘：default 承载被删实例时，重启后的续删显式重选到启用的兄弟实例，续删不再读盘', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const scoped1 = scopedModelsStub([])
    scoped1.failNext()
    await expect(deleteProviderInstance(
      makeDeps({ configStore: makeConfigStoreStub({ getDefaultModel }), extrasStore: scoped1.extrasStore }),
      'anthropic-2',
    )).rejects.toThrow('ELOCKED providers.json')
    expect(runLog()).toEqual({
      version: 1,
      deletes: [{ id: 'anthropic-2', firstInstance: false, oldDefault: { provider: 'anthropic-2', modelId: 'claude-sonnet-4-5' } }],
    })

    const { fresh, healthy } = await restart()
    const getDefaultModel2 = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore2 = makeConfigStoreStub({ getDefaultModel: getDefaultModel2 })
    const scoped2 = scopedModelsStub([])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy({ configStore: configStore2, extrasStore: scoped2.extrasStore }))).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
    } finally {
      warn.mockRestore()
    }
    expect(configStore2.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic', 'claude-fable-5')
    expect(getDefaultModel2).not.toHaveBeenCalled()
  })

  it('首实例分支：登记带首实例标记，重启后的续删走 removeProviderByKind catalog 分支（凭据残留 + extras 条目清尽，显式重选 default）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    let failWhitelist = true
    const lifetime1 = whitelistStub(['anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const oldDefault = { provider: 'anthropic' as ProviderId, modelId: 'claude-sonnet-4-5' }
    vi.mocked(lifetime1.configStore.getDefaultModel).mockReturnValue(oldDefault)
    await expect(deleteProviderInstance(makeDeps({ configStore: lifetime1.configStore }), 'anthropic')).rejects.toThrow('settings io')
    expect(await authStorage.get('anthropic')).toBeDefined()
    expect(runLog()).toEqual({ version: 1, deletes: [{ id: 'anthropic', firstInstance: true, oldDefault }] })

    const { fresh, restartedStore, healthy } = await restart()
    const configStore2 = makeConfigStoreStub()
    vi.mocked(configStore2.getDefaultModel).mockReturnValue(oldDefault)
    const extrasStore2 = makeExtrasStoreStub()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy({ configStore: configStore2, extrasStore: extrasStore2 }))).toEqual({ resumed: ['anthropic'], pending: [], withdrawn: [] })
    } finally {
      warn.mockRestore()
    }
    expect(await authStorage.get('anthropic')).toBeUndefined()
    expect(vi.mocked(extrasStore2.delete).mock.calls).toEqual([['anthropic']])
    expect(configStore2.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-2', 'claude-fable-5')
    expect(restartedStore.getSync('anthropic-2')).toBeDefined()
    expect(existsSync(runLogPath())).toBe(false)
  })

  it('登记指向的 id 现为现存实例（中断后被手工写回同 id）→ 登记陈述的「① 已提交」不成立：撤回登记、不清任何残留（自动续删会连带删掉现存实例）；显式删除该实例时整链重跑', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    store.recordInterruptedDelete({ id: 'anthropic-2', firstInstance: false, oldDefault: null })
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'rebuilt' }))

    const { fresh, restartedStore, healthy } = await restart()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy())).toEqual({
        resumed: [],
        pending: [],
        withdrawn: ['anthropic-2'],
      })
    } finally {
      warn.mockRestore()
    }
    expect(restartedStore.getSync('anthropic-2')).toMatchObject({ apiKey: 'rebuilt' })
    expect(existsSync(runLogPath())).toBe(false)

    // 显式删除 = 整链重跑（记录在册，走首删分支），残留与新实例一并清尽
    expect(await fresh.deleteProviderInstance(healthy(), 'anthropic-2')).toEqual({ removed: true })
    expect(restartedStore.getSync('anthropic-2')).toBeUndefined()
    expect(existsSync(runLogPath())).toBe(false)
  })
})
})

// ======================================================================
// ← src/services/__tests__/provider-write-fields.test.ts
// ======================================================================
{

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


let dir: string

let agentDir: string

let configStore: PiConfigStore

let svc: ConfigService


function writeModelsJson(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
}


/**
 * models.json 落盘形态的最小断言窄化（JSON.parse 边界不裸 any，下游字段保持类型检查；
 * 只声明本测试断言用到的字段，非法值路径经 reject 不落盘、不会读到这些类型之外的数据）。
 */
interface WrittenModel {
  name?: string
  reasoning?: boolean
  maxTokens?: number
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: unknown }
  headers?: Record<string, string>
  /** W2 补充用例断言用（模型合并分支：input 过滤 / thinkingLevelMap 删除） */
  input?: unknown[]
  thinkingLevelMap?: Record<string, unknown>
}


interface WrittenProvider {
  name?: string
  baseUrl?: string
  apiKey?: string
  headers?: Record<string, string>
  authHeader?: boolean
  models?: WrittenModel[]
}


interface WrittenModelsJson {
  providers: Record<string, WrittenProvider>
}


function readModelsJson(): WrittenModelsJson {
  return JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf-8')) as WrittenModelsJson
}


/** 读回指定 provider 的首个模型条目（本测试写入路径保证存在，缺失即断言前置失败） */
function readModel(providerId: string): WrittenModel {
  const model = readModelsJson().providers[providerId]?.models?.[0]
  if (!model) throw new Error(`models.json "${providerId}" 缺少模型条目（断言前置失败）`)
  return model
}


function modelsJsonRaw(): string {
  return readFileSync(join(agentDir, 'models.json'), 'utf-8')
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-write-fields', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provider-write-fields-'))
  agentDir = join(dir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
  configStore = new PiConfigStore()
  svc = new ConfigService('/tmp/project', configStore)
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('B-4a：headers/authHeader 写入 models.json provider 条目（断链修复）', () => {
  it('传 headers + authHeader → 落盘且值正确', async () => {
    await svc.setProvider('my-proxy', {
      name: 'My Proxy',
      baseUrl: 'https://proxy.example.com',
      headers: { 'X-Custom': 'abc', Authorization: 'Bearer tok' },
      authHeader: true,
    })
    const entry = readModelsJson().providers['my-proxy']
    expect(entry.headers).toEqual({ 'X-Custom': 'abc', Authorization: 'Bearer tok' })
    expect(entry.authHeader).toBe(true)
  })

  it('不传（undefined）→ 既有值保留（不覆盖）', async () => {
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      headers: { 'X-Keep': 'me' },
      authHeader: true,
    })
    // 后续保存不带 headers/authHeader（前端编辑其它字段时的形态）
    await svc.setProvider('my-proxy', { name: 'Renamed' })
    const entry = readModelsJson().providers['my-proxy']
    expect(entry.headers).toEqual({ 'X-Keep': 'me' })
    expect(entry.authHeader).toBe(true)
    expect(entry.name).toBe('Renamed')
  })

  it('headers 传空对象 {} → 清空（undefined=不变 / {}=清空的两态语义）', async () => {
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      headers: { 'X-Old': 'v1' },
      authHeader: true,
    })
    await svc.setProvider('my-proxy', { headers: {} })
    const entry = readModelsJson().providers['my-proxy']
    expect(entry.headers).toEqual({})
  })

  it('authHeader 显式 false → 覆盖既有 true（boolean 不能用 truthiness 判定）', async () => {
    await svc.setProvider('my-proxy', { baseUrl: 'https://proxy.example.com', authHeader: true })
    await svc.setProvider('my-proxy', { authHeader: false })
    expect(readModelsJson().providers['my-proxy'].authHeader).toBe(false)
  })

  it('headers 非法（数组 / value 非 string）→ reject 且 models.json 不被写坏', async () => {
    writeModelsJson({ 'my-proxy': { baseUrl: 'https://proxy.example.com' } })
    const before = modelsJsonRaw()

    await expect(svc.setProvider('my-proxy', { headers: ['X-Bad'] as unknown as Record<string, string> }))
      .rejects.toThrow(/Invalid headers for provider "my-proxy"/)
    await expect(svc.setProvider('my-proxy', { headers: { 'X-Num': 123 as unknown as string } }))
      .rejects.toThrow(/value of "X-Num" must be a string/)

    expect(modelsJsonRaw()).toBe(before)
  })

  it('authHeader 非法（非 boolean）→ reject 且不落盘', async () => {
    writeModelsJson({ 'my-proxy': { baseUrl: 'https://proxy.example.com' } })
    const before = modelsJsonRaw()

    await expect(svc.setProvider('my-proxy', { authHeader: 'yes' as unknown as boolean }))
      .rejects.toThrow(/authHeader for provider "my-proxy": must be a boolean/)

    expect(modelsJsonRaw()).toBe(before)
  })

  it('headers 含 __proto__/constructor key → 清洗后落盘（prototype-pollution 防护）', async () => {
    const malicious: Record<string, string> = JSON.parse('{"__proto__":{"polluted":"x"},"constructor":{"y":"z"},"X-Safe":"ok"}')
    await svc.setProvider('my-proxy', { baseUrl: 'https://proxy.example.com', headers: malicious })

    const entry = readModelsJson().providers['my-proxy']
    expect(entry.headers).toEqual({ 'X-Safe': 'ok' })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
describe('B-4b：模型写入白名单 reasoning/maxTokens/cost/headers', () => {
  it('四字段落盘且值正确（cost 含 tiers 可选透传）', async () => {
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      models: [{
        id: 'my-model',
        name: 'My Model',
        reasoning: true,
        maxTokens: 8192,
        cost: { input: 3, output: 15, cacheRead: 0.6, cacheWrite: 3.75 },
        headers: { 'X-Model-Header': 'v' },
      }],
    })
    const model = readModel('my-proxy')
    expect(model.reasoning).toBe(true)
    expect(model.maxTokens).toBe(8192)
    expect(model.cost).toEqual({ input: 3, output: 15, cacheRead: 0.6, cacheWrite: 3.75 })
    expect(model.headers).toEqual({ 'X-Model-Header': 'v' })
  })

  it('cost tiers 存在时透传', async () => {
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      models: [{
        id: 'my-model',
        cost: {
          input: 3, output: 15, cacheRead: 0.6, cacheWrite: 3.75,
          tiers: [{ inputTokensAbove: 200000, input: 6, output: 30, cacheRead: 1.2, cacheWrite: 7.5 }],
        },
      }],
    })
    const model = readModel('my-proxy')
    // cost 未落盘时 ?. 得 undefined ≠ 预期数组，断言语义不变
    expect(model.cost?.tiers).toEqual([{ inputTokensAbove: 200000, input: 6, output: 30, cacheRead: 1.2, cacheWrite: 7.5 }])
  })

  it('未传的字段沿用盘上既有值（base spread 兜底，undefined=不变）', async () => {
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      models: [{ id: 'my-model', maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } }],
    })
    // 编辑保存：回传同 id 只改 name（前端编辑名称场景），其余字段不回传
    await svc.setProvider('my-proxy', {
      models: [{ id: 'my-model', name: 'Renamed Model' }],
    })
    const model = readModel('my-proxy')
    expect(model.name).toBe('Renamed Model')
    expect(model.maxTokens).toBe(4096)
    expect(model.cost).toEqual({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 })
  })

  it('非法值 → reject 且 models.json 不被写坏（不静默丢弃）', async () => {
    writeModelsJson({ 'my-proxy': { baseUrl: 'https://proxy.example.com' } })
    const before = modelsJsonRaw()

    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', maxTokens: -1 }],
    })).rejects.toThrow(/Invalid maxTokens for model "m1"/)
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', maxTokens: 1.5 }],
    })).rejects.toThrow(/Invalid maxTokens for model "m1"/)
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', reasoning: 'yes' as unknown as boolean }],
    })).rejects.toThrow(/Invalid reasoning for model "m1"/)
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', cost: { input: 'x' } as unknown as { input: number } }],
    })).rejects.toThrow(/Invalid cost for model "m1"/)
    await expect(svc.setProvider('my-proxy', {
      // pi ModelCostSchema 四字段必填：缺字段写入会让 pi 拒载整个 models.json
      models: [{ id: 'm1', cost: { input: 1 } }],
    })).rejects.toThrow(/Invalid cost for model "m1".*"output"/)
    // round-1 review MUST_FIX #3：sanitizeModelCost 两个 throw 检查——
    // cost 非对象（传入整体非法形状）/ tiers 非数组（可选字段存在时类型错）
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', cost: 'x' as unknown as Record<string, unknown> }],
    })).rejects.toThrow(/Invalid cost for model "m1": expected an object with input\/output\/cacheRead\/cacheWrite numbers/)
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2, tiers: 'no' as unknown as Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }> } }],
    })).rejects.toThrow(/Invalid cost for model "m1": "tiers" must be an array/)
    await expect(svc.setProvider('my-proxy', {
      models: [{ id: 'm1', headers: ['bad'] as unknown as Record<string, string> }],
    })).rejects.toThrow(/Invalid headers for model "m1"/)

    expect(modelsJsonRaw()).toBe(before)
  })
})
// ── W2 重构特征锚定补充（模型合并提取 helper 后的分支缺口）──

describe('模型合并分支缺口（input 过滤 / thinkingLevelMap 删除 / compat 删除与清洗）', () => {
  it('input 非法值剔除（只保留 text/image），合法值保留', async () => {
    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1', input: ['text', 'voice', 'image', 42] as unknown as Array<'text' | 'image'> }],
    })
    const model = readModel('my-proxy')
    expect(model.input).toEqual(['text', 'image'])
  })

  it('thinkingLevelMap 显式 undefined + 盘上有旧值 → 删除该字段', async () => {
    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1', thinkingLevelMap: { reasoning: 'high' } }],
    })
    expect(readModel('my-proxy').thinkingLevelMap).toEqual({ reasoning: 'high' })

    // 前端 buildMap 全 passthrough 回 undefined → 删除（不再继承盘上旧值）
    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1' }],
    })
    const model = readModelsJson().providers['my-proxy']?.models?.[0] as Record<string, unknown> | undefined
    expect(model).toBeDefined()
    expect('thinkingLevelMap' in (model as Record<string, unknown>)).toBe(false)
  })

  it('compat 显式 undefined + 盘上有旧值 → 删除该字段（clearAll 语义）', async () => {
    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1', compat: { keep: 'v1' } }],
    })
    expect((readModel('my-proxy') as Record<string, unknown>).compat).toEqual({ keep: 'v1' })

    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1' }],
    })
    const model = readModelsJson().providers['my-proxy']?.models?.[0] as Record<string, unknown> | undefined
    expect(model).toBeDefined()
    expect('compat' in (model as Record<string, unknown>)).toBe(false)
  })

  it('compat 清洗：__proto__/prototype/constructor key 与 undefined value 剔除', async () => {
    const malicious = JSON.parse('{"__proto__":{"bad":"x"},"constructor":{"y":1},"keep":"v"}') as Record<string, unknown>
    // JSON.parse 不产 undefined value，显式补一个 undefined value 键
    malicious.drop = undefined
    await svc.setProvider('my-proxy', {
      models: [{ id: 'm1', compat: malicious }],
    })
    const model = readModel('my-proxy') as Record<string, unknown>
    expect(model.compat).toEqual({ keep: 'v' })
    expect(({} as Record<string, unknown>).bad).toBeUndefined()
  })

  it('id 缺省/空串/纯空白 → 该模型整条丢弃（防线② 模型级，不产生 id:"" 条目）', async () => {
    // baseUrl 在场保证条目仍非空壳、upsert 真发生（否则 skipUpsert 不落盘，读不到文件态）
    await svc.setProvider('my-proxy', {
      baseUrl: 'https://proxy.example.com',
      models: [
        { name: 'No Id Model' } as unknown as { id: string },
        { id: '   ', name: 'Blank Id' },
      ],
    })
    const models = readModelsJson().providers['my-proxy']?.models ?? []
    expect(models).toHaveLength(0)
    expect(models.some(m => (m as Record<string, unknown>).id === '')).toBe(false)
  })
})
/**
 * M1b：写侧防线②③ 端到端（设计 §4 验收场景 1 的单元级形态——P0 毒化链拆除）。
 * 真实 models.json + 真实 PiConfigStore：断言「一次 catalog 保存不会把空串写进文件、
 * 同文件其他 custom provider 的原值不受影响」。
 */
describe('M1b：写侧防线②③ 端到端（P0 毒化链拆除）', () => {
  it('已导入 catalog 保存空串 baseUrl → 条目无空串 baseUrl 键；同文件 custom 的 apiKey 原样保留', async () => {
    writeModelsJson({
      // 已导入的 catalog override：带历史 artifact baseUrl（非空）
      'opencode-go': { name: 'OpenCode Go', baseUrl: 'https://artifact.example/v1' },
      // 同文件的 custom provider（带凭据）——防御线必须不波及它
      'my-proxy': { name: 'My Proxy', baseUrl: 'https://proxy.example.com', apiKey: 'sk-keep' },
    })

    // 编辑体保存形态：catalog 回传空串 baseUrl（清除网关）+ 一条无关 headers 修改
    await svc.setProvider('opencode-go', { baseUrl: '', headers: { 'X-Custom': 'v' } })

    const raw = modelsJsonRaw()
    expect(raw).not.toContain('"baseUrl": ""')
    const providers = readModelsJson().providers
    expect(providers['opencode-go']).toBeDefined()
    expect('baseUrl' in (providers['opencode-go'] as Record<string, unknown>)).toBe(false)
    expect(providers['my-proxy']?.apiKey).toBe('sk-keep')
  })
})

// ======================================================================
// D4 ③（provider-aggregation）：聚合 provider 保留 id——新建撞名拒绝（U4 一致性修复）
// ======================================================================
describe('D4 ③：setProvider 新建撞聚合保留 id 拒绝', () => {
  it('新建 id="aggregation" → reject 携带 shared 词表 code，models.json 不落条目', async () => {
    await expect(
      svc.setProvider('aggregation', { name: 'My Aggregation', baseUrl: 'https://x.example.com', apiKey: 'sk-1' }),
    ).rejects.toMatchObject({ code: 'aggregation_provider_id_reserved' })
    // 写盘前拦截：文件未落盘，或落盘后（其他用例先写过）无该条目
    if (existsSync(join(agentDir, 'models.json'))) {
      expect(readModelsJson().providers['aggregation']).toBeUndefined()
    }
  })

  it('编辑既有同名条目（存量形态）→ 不拒，保存生效', async () => {
    writeModelsJson({ aggregation: { name: 'legacy', baseUrl: 'https://legacy.example.com' } })
    await expect(svc.setProvider('aggregation', { name: 'legacy-renamed' })).resolves.toBeDefined()
    expect(readModelsJson().providers['aggregation']?.name).toBe('legacy-renamed')
  })

  it('非保留 id 新建不受影响（同参数形态正常落盘）', async () => {
    await expect(
      svc.setProvider('aggregation-custom', { name: 'My Aggregation', baseUrl: 'https://x.example.com', apiKey: 'sk-1' }),
    ).resolves.toBeDefined()
    expect(readModelsJson().providers['aggregation-custom']).toBeDefined()
  })
})
});

// ======================================================================
// ← provider-write-side-switch.test.ts
// ======================================================================

/** 恒注入形态的 resolver 替身（M2fg：QuotaService 构造必需；configure 路径不消费凭据）。 */
const stubResolver: IProviderCredentialResolver = {
  hasProviderCredential: () => false,
  listCredentialBackedProviderIds: () => new Set<string>(),
  resolveProviderCredential: async () => undefined,
  resolveProviderApiKeyRaw: async () => undefined,
  resolveProviderBaseUrl: () => undefined,
}


let dir_m2: string

let agentDir_m2: string

let extrasPath: string

let extrasStore: TaijiProviderStore

let configStore_m2: PiConfigStore


function writeModelsJson_m2(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir_m2, 'models.json'), JSON.stringify({ providers }, null, 2))
}


function readModelsRaw(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(agentDir_m2, 'models.json'), 'utf-8')).providers
}


function readExtrasRaw(): Record<string, unknown> {
  // 文件不存在 = 空扩展数据（TaijiProviderStore 读路径不落盘文件）
  if (!existsSync(extrasPath)) return {}
  return JSON.parse(readFileSync(extrasPath, 'utf-8')).providers
}


function makeQuotaService(providerExists: (id: string) => boolean): QuotaService {
  return new QuotaService({ dataDir: dir_m2, providerExtrasStore: extrasStore, providerExists, providerCredentialResolver: stubResolver })
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-write-side-switch', () => {
beforeEach(() => {
  dir_m2 = mkdtempSync(join(tmpdir(), 'provider-write-side-switch-'))
  agentDir_m2 = join(dir_m2, 'agent')
  mkdirSync(join(agentDir_m2, 'config'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir_m2
  setModelsPath(join(agentDir_m2, 'models.json'))
  setSettingsPath(join(agentDir_m2, 'settings.json'))
  invalidateSettingsCache()
  extrasPath = join(agentDir_m2, 'config', 'providers.json')
  extrasStore = new TaijiProviderStore(extrasPath)
  configStore_m2 = new PiConfigStore()
})
afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('QuotaService.configure 写侧切换（A1-5 路径 1）', () => {
  it('configure 成功：providers.json 更新 quota（enabled/fetcher），models.json 无 quota 字段', async () => {
    writeModelsJson_m2({
      'zai-coding-cn': { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKey: 'sk-x' },
    })
    const svc = makeQuotaService(() => true)

    const result = await svc.configure({ providerId: 'zai-coding-cn', enabled: true, fetcher: 'zhipu' })

    expect(result).toEqual({ ok: true })
    expect(readExtrasRaw()['zai-coding-cn']).toEqual({
      quota: { fetcher: 'zhipu', enabled: true },
    })
    // models.json 不落 quota（寄生字段禁复活）
    expect(readModelsRaw()['zai-coding-cn']?.quota).toBeUndefined()
    expect(existsSync(extrasPath)).toBe(true)
  })

  it('场景 E：models.json 无条目但聚合层存在（oauth-only catalog provider）→ configure 成功', async () => {
    writeModelsJson_m2({}) // models.json 完全无该 provider
    const svc = makeQuotaService(id => id === 'kimi-coding')

    const result = await svc.configure({ providerId: 'kimi-coding', enabled: true })

    expect(result).toEqual({ ok: true })
    expect(readExtrasRaw()['kimi-coding']).toEqual({ quota: { enabled: true } })
  })

  it('聚合层不存在的 provider → 拒绝（ok:false，不落盘）', async () => {
    const svc = makeQuotaService(() => false)
    const result = await svc.configure({ providerId: 'nonexistent', enabled: true })
    expect(result.ok).toBe(false)
    // §7.3 改动 2：存在性检查移进 modify 回调后，modify 的锁前 ensureFileExists 会落盘
    // 空的 providers.json（原检查在 modify 之前完全不触文件）——文件被落盘但**无该
    // provider 条目**（回调抛 ProviderGoneError → 写入被跳过，僵尸条目未产生）
    expect(existsSync(extrasPath)).toBe(true)
    expect(readExtrasRaw()['nonexistent']).toBeUndefined()
  })

  it('fetcher 未传时继承既有值：providers.json 已有 fetcher 优先', async () => {
    writeModelsJson_m2({
      p1: { baseUrl: 'https://x.example.com', quota: { fetcher: 'legacy-kimi', enabled: false } },
    })
    await extrasStore.modify('p1', () => ({ quota: { fetcher: 'zhipu', enabled: false } }))
    const svc = makeQuotaService(() => true)

    await svc.configure({ providerId: 'p1', enabled: true }) // fetcher 未传

    // providers.json 的 zhipu 优先，models.json 旧值 legacy-kimi 不复活
    expect(readExtrasRaw()['p1']).toEqual({ quota: { fetcher: 'zhipu', enabled: true } })
  })

  it('fetcher 未传时继承既有值：providers.json 无条目回退 models.json 旧 quota（迁移失败窗口）', async () => {
    writeModelsJson_m2({
      p1: {
        baseUrl: 'https://x.example.com',
        quota: { fetcher: 'legacy-kimi', enabled: false, cookieSet: true },
      },
    })
    const svc = makeQuotaService(() => true)

    await svc.configure({ providerId: 'p1', enabled: true }) // fetcher 未传

    expect(readExtrasRaw()['p1']).toEqual({
      quota: { fetcher: 'legacy-kimi', enabled: true, cookieSet: true },
    })
  })

  it('注入 getProviderConfig 通道（arch-boundary S2 port 化）时 legacy quota 兜底经注入读，不碰 infra 模块函数', async () => {
    // models.json 物理写入一个 legacy quota；注入通道返回哨兵 fetcher——若兜底读的是
    // 注入通道，继承 from-injection；若仍直读 infra（getProviderConfig 模块函数，
    // 读真实 models.json），继承 from-models-json。断言锁定生产装配路径走注入。
    writeModelsJson_m2({
      p1: { baseUrl: 'https://x.example.com', quota: { fetcher: 'from-models-json', enabled: false } },
    })
    const svc = new QuotaService({
      dataDir: dir_m2,
      providerExtrasStore: extrasStore,
      providerExists: () => true,
      getProviderConfig: (id) =>
        id === 'p1' ? { quota: { fetcher: 'from-injection', enabled: false } } : undefined,
      providerCredentialResolver: stubResolver,
    })

    await svc.configure({ providerId: 'p1', enabled: true }) // fetcher 未传 → readQuotaFallback 兜底

    expect(readExtrasRaw()['p1']).toEqual({
      quota: { fetcher: 'from-injection', enabled: true },
    })
  })

  it('未注入 providerExtrasStore → 持久化失败返回（宁失败不写错位）', async () => {
    writeModelsJson_m2({ p1: { baseUrl: 'https://x.example.com' } })
    const svc = new QuotaService({ dataDir: dir_m2, providerExists: () => true, providerCredentialResolver: stubResolver })

    const result = await svc.configure({ providerId: 'p1', enabled: true })

    expect(result.ok).toBe(false)
    expect(existsSync(extrasPath)).toBe(false)
  })
})
describe('setProvider 写侧切换（A1-5 路径 2/3）', () => {
  function makeSvc(): ConfigService {
    return new ConfigService('/tmp/project', configStore_m2, undefined, extrasStore)
  }

  it('authMethod 写 providers.json，models.json 不落 authMethod（路径 2）', async () => {
    writeModelsJson_m2({})
    const svc = makeSvc()

    await svc.setProvider('my-custom', {
      apiKey: 'sk-x',
      authMethod: 'api_key',
      baseUrl: 'https://x.example.com',
      models: [{ id: 'm1', name: 'M1' }],
    })

    const providers = readModelsRaw()
    expect(providers['my-custom']?.authMethod).toBeUndefined()
    // 其余写入（apiKey/baseUrl/models）不变——models.json 保留 pi 原生语义字段
    expect(providers['my-custom']).toEqual({
      apiKey: 'sk-x',
      baseUrl: 'https://x.example.com',
      models: [{ id: 'm1', name: 'M1' }],
    })
    expect(readExtrasRaw()['my-custom']).toEqual({ authMethod: 'api_key' })
  })

  it('二次保存更新 authMethod：providers.json 覆写、models.json 始终干净', async () => {
    writeModelsJson_m2({})
    const svc = makeSvc()

    await svc.setProvider('my-custom', { apiKey: 'sk-x', authMethod: 'api_key', baseUrl: 'https://x.example.com' })
    await svc.setProvider('my-custom', { authMethod: 'oauth' })

    expect(readExtrasRaw()['my-custom']).toEqual({ authMethod: 'oauth' })
    expect(readModelsRaw()['my-custom']?.authMethod).toBeUndefined()
  })

  it('setProvider 不传 authMethod → providers.json 既有 authMethod 保留（modify 只覆写该字段）', async () => {
    writeModelsJson_m2({ p1: { baseUrl: 'https://x.example.com' } })
    await extrasStore.modify('p1', () => ({ authMethod: 'api_key' }))
    const svc = makeSvc()

    await svc.setProvider('p1', { name: 'Renamed' })

    expect(readExtrasRaw()['p1']).toEqual({ authMethod: 'api_key' })
  })

  it('防复活（路径 3）：调用方恶意传 quota → models.json 与 providers.json 均不落 quota', async () => {
    writeModelsJson_m2({})
    const svc = makeSvc()

    // quota 字段已从 SetProviderInput 类型删除——cast 模拟绕过类型的恶意调用方
    const malicious = {
      apiKey: 'sk-x',
      baseUrl: 'https://x.example.com',
      quota: { fetcher: 'zhipu', enabled: true },
    } as unknown as SetProviderInput
    await svc.setProvider('evil', malicious)

    expect(readModelsRaw()['evil']?.quota).toBeUndefined()
    expect(readExtrasRaw()['evil']).toBeUndefined()
  })

  it('未注入 extrasStore 时 authMethod 丢弃 + 不抛错（宁丢不写错位）', async () => {
    writeModelsJson_m2({})
    const svc = new ConfigService('/tmp/project', configStore_m2, undefined, undefined)

    await svc.setProvider('my-custom', {
      apiKey: 'sk-x',
      authMethod: 'api_key',
      baseUrl: 'https://x.example.com',
    })

    expect(readModelsRaw()['my-custom']?.authMethod).toBeUndefined()
    expect(existsSync(extrasPath)).toBe(false)
  })
})
describe('setProvider 写侧切换（G3 残留：models[].enabled → providers.json modelStates）', () => {
  function makeSvc(): ConfigService {
    return new ConfigService('/tmp/project', configStore_m2, undefined, extrasStore)
  }

  it('model enabled 写 providers.json modelStates，models.json 不再落 enabled 字段', async () => {
    writeModelsJson_m2({
      'my-custom': { apiKey: 'sk-x', baseUrl: 'https://x.example.com' },
    })
    const svc = makeSvc()

    await svc.setProvider('my-custom', {
      models: [
        { id: 'm1', name: 'M1', enabled: false },
        { id: 'm2', name: 'M2' }, // 未传 enabled：不产生 modelStates 条目
      ],
    })

    // models.json：models[].enabled 不再序列化（pi schema 外寄生字段）
    const models = readModelsRaw()['my-custom']?.models as Array<Record<string, unknown>>
    expect(models).toHaveLength(2)
    expect(models[0]).toEqual({ id: 'm1', name: 'M1' })
    expect(models[1]).toEqual({ id: 'm2', name: 'M2' })
    // providers.json：modelStates 记录启停（仅含显式传 enabled 的条目）
    expect(readExtrasRaw()['my-custom']).toEqual({
      modelStates: { m1: { enabled: false } },
    })
  })

  it('base 残留的旧 enabled（迁移失败窗口数据）写入时一并剥除', async () => {
    writeModelsJson_m2({
      p1: {
        baseUrl: 'https://x.example.com',
        models: [{ id: 'm1', name: 'M1', enabled: true }], // 旧寄生数据
      },
    })
    const svc = makeSvc()

    // 回传不带 enabled：base spread 会把旧 enabled 带进 model 对象——G3 修复后 delete 剥除
    await svc.setProvider('p1', { models: [{ id: 'm1', name: 'M1' }] })

    const models = readModelsRaw().p1?.models as Array<Record<string, unknown>>
    expect(models[0]).toEqual({ id: 'm1', name: 'M1' })
    // 未显式传 enabled → 不写 modelStates（旧值也不搬运——读侧双读兜底仍能读到旧数据）
    expect(readExtrasRaw().p1).toBeUndefined()
  })

  it('modelStates RMW 合并（S2 语义）：authMethod 等其他字段保留；custom provider 的 payload 即全集，未回传的 model 条目剔除', async () => {
    writeModelsJson_m2({ p1: { baseUrl: 'https://x.example.com' } })
    await extrasStore.modify('p1', () => ({
      authMethod: 'api_key',
      modelStates: { 'deleted-model': { enabled: false }, m1: { enabled: true } },
    }))
    const svc = makeSvc()

    // 回传不含 deleted-model（编辑体已删该模型）→ 其 modelStates 残留须剔除（S2 修复，
    // 旧实现 {...current, ...updates} 合并导致残留、同 id 重加旧 disabled 复活）
    await svc.setProvider('p1', { models: [{ id: 'm1', name: 'M1', enabled: false }] })

    expect(readExtrasRaw().p1).toEqual({
      authMethod: 'api_key',
      modelStates: { m1: { enabled: false } },
    })
    expect(readModelsRaw().p1?.authMethod).toBeUndefined()
  })

  it('未注入 extrasStore 时 model enabled 丢弃 + 不抛错（宁丢不写错位，与 authMethod 对称）', async () => {
    writeModelsJson_m2({})
    const svc = new ConfigService('/tmp/project', configStore_m2, undefined, undefined)

    await svc.setProvider('my-custom', {
      apiKey: 'sk-x',
      baseUrl: 'https://x.example.com',
      models: [{ id: 'm1', name: 'M1', enabled: false }],
    })

    const models = readModelsRaw()['my-custom']?.models as Array<Record<string, unknown>>
    expect(models[0]).toEqual({ id: 'm1', name: 'M1' })
    expect(existsSync(extrasPath)).toBe(false)
  })
})
});
}

// ======================================================================
// ← src/services/__tests__/wool-provider-write-proxy.test.ts
// ======================================================================
{

/** 羊毛形态插件清单：WorkBuddy 插件（ns=wool-workbuddy，含 network.http）。 */
const WORKBUDDY_MANIFEST = { pkgName: '@zhushanwen/plugin-wool-workbuddy', capabilities: ['network.http'] as const }

function makeDeps(overrides: Partial<ProviderWriteProxyDeps> = {}): ProviderWriteProxyDeps {
  const deps: ProviderWriteProxyDeps = {
    setProvider: vi.fn(async () => ({ newDefault: undefined })),
    deleteProvider: vi.fn(async () => ({ removed: true })),
    resolveProviderCredential: vi.fn(async () => ({
      key: 'sk-wool-secret-key',
      source: 'models.json' as const,
      kind: 'api_key' as const,
    })),
    readPluginManifest: vi.fn((pluginId: string) => (pluginId === 'plugin-wool-workbuddy' ? { ...WORKBUDDY_MANIFEST } : undefined)),
    notifyProvidersMutated: vi.fn(),
  }
  return { ...deps, ...overrides }
}

/** 收集定向 response 的 worker port stub。 */
function makeWorkerPort() {
  const responses: Array<Record<string, unknown>> = []
  return {
    port: { postMessage: (msg: unknown) => { responses.push(msg as Record<string, unknown>) } },
    responses,
  }
}

async function dispatch(rpcServer: PluginRpcServer, workerId: string, method: string, params: Record<string, unknown>): Promise<void> {
  const request: RpcRequest = { jsonrpc: '2.0', id: 1, method, params }
  await rpcServer.dispatch(workerId, request)
}

/** 从 worker port 收集的 response 提取 plugin 域字符串错误码（replyHandlerError 透传到 error.code）。 */
function errorCodeOf(responses: Array<Record<string, unknown>>): string | undefined {
  const response = responses[responses.length - 1]?.response as { error?: { code?: unknown } } | undefined
  const raw = response?.error?.code
  return typeof raw === 'string' ? raw : undefined
}

describe('providers.* 代理（provider-plugin-access D4）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('S20 正向：network.http 已声明 + 命名空间内 → credential 定向 reply 携本命名空间明文', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-workbuddy' })

    expect(vi.mocked(deps.resolveProviderCredential)).toHaveBeenCalledWith('wool-workbuddy')
    const response = responses[0]?.response as { result?: { key?: string; source?: string; kind?: string; providerId?: string } }
    expect(response.result).toEqual({
      providerId: 'wool-workbuddy',
      key: 'sk-wool-secret-key',
      source: 'models.json',
      kind: 'api_key',
    })
  })

  it('S21-① 越权：请求他插件命名空间的 providerId → NAMESPACE_MISMATCH，resolver 零调用（无凭据外泄）', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-trae' })

    expect(errorCodeOf(responses)).toBe('NAMESPACE_MISMATCH')
    expect(vi.mocked(deps.resolveProviderCredential)).not.toHaveBeenCalled()
  })

  it('S21-② 未声明 network.http → PERMISSION_DENIED，resolver 零调用', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps({
      readPluginManifest: vi.fn(() => ({ pkgName: '@zhushanwen/plugin-wool-workbuddy', capabilities: [] })),
      notifyProvidersMutated: vi.fn(),
    })
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-workbuddy' })

    expect(errorCodeOf(responses)).toBe('PERMISSION_DENIED')
    expect(vi.mocked(deps.resolveProviderCredential)).not.toHaveBeenCalled()
  })

  it('凭据 resolver 走 unsupported 形态时如实透传（不猜明文）', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps({
      resolveProviderCredential: vi.fn(async () => ({ unsupported: 'command' as const })),
    })
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-workbuddy' })

    const response = responses[0]?.response as { result?: { unsupported?: string } }
    expect(response.result).toEqual({ providerId: 'wool-workbuddy', unsupported: 'command' })
  })

  it('write 正向：载荷映射进 setProvider 写策略链（displayName→name、headers/models 透传）', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_WRITE_METHOD, {
      providerId: 'wool-workbuddy',
      apiKey: 'sk-new',
      displayName: 'WorkBuddy',
      headers: { 'x-wool-refresh-token': 'rt-1', bad: 42 },
      models: [{ id: 'deepseek-v4.1', name: 'DeepSeek' }, 'glm-5.3'],
    })

    expect(vi.mocked(deps.setProvider)).toHaveBeenCalledWith('wool-workbuddy', {
      name: 'WorkBuddy',
      apiKey: 'sk-new',
      headers: { 'x-wool-refresh-token': 'rt-1' },
      models: [{ id: 'deepseek-v4.1', name: 'DeepSeek' }, 'glm-5.3'],
    })
    const response = responses[0]?.response as { result?: { written?: boolean } }
    expect(response.result?.written).toBe(true)
  })

  it('write 越权：ns 前缀边界外（无连字符粘尾）→ NAMESPACE_MISMATCH，setProvider 零调用', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_WRITE_METHOD, { providerId: 'wool-workbuddy2', apiKey: 'sk-x' })

    expect(errorCodeOf(responses)).toBe('NAMESPACE_MISMATCH')
    expect(vi.mocked(deps.setProvider)).not.toHaveBeenCalled()
  })

  it('write 前缀边界内：ns-<suffix> 形态放行', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_WRITE_METHOD, { providerId: 'wool-workbuddy-extra', apiKey: 'sk-x' })

    expect(vi.mocked(deps.setProvider)).toHaveBeenCalledWith('wool-workbuddy-extra', { apiKey: 'sk-x' })
  })

  it('delete：命名空间内放行走既有删除链；越权拒绝', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_DELETE_METHOD, { providerId: 'wool-workbuddy' })
    expect(vi.mocked(deps.deleteProvider)).toHaveBeenCalledWith('wool-workbuddy')
    const ok = responses[0]?.response as { result?: { deleted?: boolean } }
    expect(ok.result?.deleted).toBe(true)

    await dispatch(rpcServer, 'w1', PROVIDERS_DELETE_METHOD, { providerId: 'wool-qoder' })
    expect(errorCodeOf(responses)).toBe('NAMESPACE_MISMATCH')
  })

  it('trusted 共享 Worker（无唯一身份）fail-closed 拒绝', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const { port, responses } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'trusted' })

    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-workbuddy' })

    expect(errorCodeOf(responses)).toBe('PERMISSION_DENIED')
    expect(vi.mocked(deps.resolveProviderCredential)).not.toHaveBeenCalled()
  })

  it('帧审计：明文只出现在发起 worker 的定向 reply——第二 worker、notify 广播通道、console 三通道零命中', async () => {
    const rpcServer = new PluginRpcServer()
    const deps = makeDeps()
    registerProviderWriteProxy(rpcServer, deps)
    const initiator = makeWorkerPort()
    const bystander = makeWorkerPort()
    rpcServer.registerWorker('w-init', initiator.port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })
    rpcServer.registerWorker('w-other', bystander.port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-qoder' })
    const notifySpy = vi.spyOn(rpcServer, 'notify')
    const consoleSpy = vi.spyOn(console, 'log')
    const consoleWarnSpy = vi.spyOn(console, 'warn')
    const consoleErrorSpy = vi.spyOn(console, 'error')

    await dispatch(rpcServer, 'w-init', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-workbuddy' })

    // 定向 reply：发起 worker 收到明文
    expect(JSON.stringify(initiator.responses)).toContain('sk-wool-secret-key')
    // 非发起插件：零消息
    expect(bystander.responses).toEqual([])
    // 广播通道：零调用
    expect(notifySpy).not.toHaveBeenCalled()
    // 控制台：零命中
    for (const spy of [consoleSpy, consoleWarnSpy, consoleErrorSpy]) {
      expect(spy.mock.calls.map((call) => call.join(' ')).join('\n')).not.toContain('sk-wool-secret-key')
    }
  })
})

describe('S20/S21 磁盘断言（唯一权威落盘 + 拒绝路径零副作用）', () => {
  let dataDir: string | undefined

  afterEach(() => {
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    dataDir = undefined
  })

  /** fixture 数据目录全量快照（相对路径 → 内容）：拒绝路径「零新增 / 零改动」的逐字节比对源。 */
  function snapshotDataDir(dir: string): Array<[string, string]> {
    const out: Array<[string, string]> = []
    const walk = (abs: string, rel: string): void => {
      for (const name of readdirSync(abs)) {
        const childAbs = join(abs, name)
        const childRel = rel === '' ? name : `${rel}/${name}`
        if (statSync(childAbs).isDirectory()) walk(childAbs, childRel)
        else out.push([childRel, readFileSync(childAbs, 'utf8')])
      }
    }
    walk(dir, '')
    return out.sort(([a], [b]) => a.localeCompare(b))
  }

  /** models.json 写入通道 fixture（代理注入面 = setProvider；生产实现 = ConfigService 写策略链）。 */
  function diskDeps(dir: string): ProviderWriteProxyDeps {
    const modelsPath = join(dir, 'models.json')
    const readStore = (): { providers: Record<string, Record<string, unknown>> } =>
      JSON.parse(readFileSync(modelsPath, 'utf8')) as { providers: Record<string, Record<string, unknown>> }
    return {
      setProvider: vi.fn(async (providerId, data) => {
        const store = readStore()
        store.providers[providerId] = { ...store.providers[providerId], ...data }
        writeFileSync(modelsPath, JSON.stringify(store, null, 2), 'utf8')
        return {}
      }),
      deleteProvider: vi.fn(async (providerId) => {
        const store = readStore()
        const existed = providerId in store.providers
        delete store.providers[providerId]
        writeFileSync(modelsPath, JSON.stringify(store, null, 2), 'utf8')
        return { removed: existed }
      }),
      resolveProviderCredential: vi.fn(async (providerId: string) => {
        const entry = readStore().providers[providerId]
        const key = entry?.apiKey
        return typeof key === 'string'
          ? { key, source: 'models.json' as const, kind: 'api_key' as const }
          : undefined
      }),
      readPluginManifest: vi.fn((pluginId: string) => (pluginId === 'plugin-wool-workbuddy' ? { ...WORKBUDDY_MANIFEST } : undefined)),
      notifyProvidersMutated: vi.fn(),
    }
  }

  it('S20 磁盘：providers.write 落盘后明文只出现在 models.json 一处（插件侧/宿主侧无第二落点）', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'wool-proxy-disk-'))
    writeFileSync(join(dataDir, 'models.json'), JSON.stringify({ providers: {} }), 'utf8')
    const rpcServer = new PluginRpcServer()
    registerProviderWriteProxy(rpcServer, diskDeps(dataDir))
    const { port } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })

    await dispatch(rpcServer, 'w1', PROVIDERS_WRITE_METHOD, { providerId: 'wool-workbuddy', apiKey: 'sk-disk-secret' })

    const files = snapshotDataDir(dataDir)
    // 目录增量：只有 models.json（代理自身不落任何其它文件——无插件 sidecar、无凭据缓存）
    expect(files.map(([rel]) => rel)).toEqual(['models.json'])
    // 唯一权威承载明文
    expect(files[0]?.[1]).toContain('sk-disk-secret')
    const carriers = files.filter(([, content]) => content.includes('sk-disk-secret'))
    expect(carriers.map(([rel]) => rel)).toEqual(['models.json'])
  })

  it('S21 磁盘：越权拒绝（write + credential 跨命名空间）前后数据目录逐字节相同', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'wool-proxy-disk-'))
    writeFileSync(
      join(dataDir, 'models.json'),
      JSON.stringify({ providers: { 'wool-trae': { apiKey: 'sk-trae-other-ns' } } }, null, 2),
      'utf8',
    )
    const rpcServer = new PluginRpcServer()
    registerProviderWriteProxy(rpcServer, diskDeps(dataDir))
    const { port } = makeWorkerPort()
    rpcServer.registerWorker('w1', port, { trustLevel: 'sandbox', pluginId: 'plugin-wool-workbuddy' })
    const before = snapshotDataDir(dataDir)

    await dispatch(rpcServer, 'w1', PROVIDERS_WRITE_METHOD, { providerId: 'wool-trae', apiKey: 'sk-attacker' })
    await dispatch(rpcServer, 'w1', PROVIDERS_CREDENTIAL_METHOD, { providerId: 'wool-trae' })

    expect(snapshotDataDir(dataDir)).toEqual(before)
    expect(JSON.stringify(snapshotDataDir(dataDir))).not.toContain('sk-attacker')
  })
})

describe('createPluginManifestReader（descriptor 透传窄化：manifest 数据经 registry 注入）', () => {
  it('descriptor pkgName/capabilities 透传投影（entry 在子目录形态同判——包根定位归 registry.scan）', () => {
    const read = createPluginManifestReader({
      getDescriptor: (id) => (id === 'plugin-wool-x' ? { pkgName: '@zhushanwen/plugin-wool-x', capabilities: ['network.http', 'crypto'] } : undefined),
    })

    expect(read('plugin-wool-x')).toEqual({
      pkgName: '@zhushanwen/plugin-wool-x',
      capabilities: ['network.http', 'crypto'],
    })
    expect(read('unknown-plugin')).toBeUndefined()
  })

  it('descriptor 缺 pkgName / 空串 → undefined（fail-closed 输入，不猜测 ns）', () => {
    const missing = createPluginManifestReader({ getDescriptor: () => ({}) })
    expect(missing('plugin-bad')).toBeUndefined()

    const empty = createPluginManifestReader({ getDescriptor: () => ({ pkgName: '' }) })
    expect(empty('plugin-bad')).toBeUndefined()

    // capabilities 缺省 = 空表（合法态：无能力声明的插件仍可走 providers.write/delete 命名空间判定）
    const noCaps = createPluginManifestReader({ getDescriptor: () => ({ pkgName: 'pkg-ok' }) })
    expect(noCaps('plugin-ok')).toEqual({ pkgName: 'pkg-ok', capabilities: [] })
  })
})
}
