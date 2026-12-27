/** @real-impl src/generated/builtin-providers.json, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/services/auth/auth-storage.ts, src/services/auth/provider-credential-resolver.ts, src/services/config-service.ts, src/services/model-tiers/model-tiers-store.ts, src/services/ports/config.ts, src/services/provider-catalog-refresh.ts, src/services/provider-catalog.ts, src/services/quota-providers/index.ts */
/**
 * provider-config（真实 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B32 part 1）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BuiltinProviderTemplate, TerminalConfig } from '@taiji/shared'
import snapshot from '../../generated/builtin-providers.json'
import builtinData from '../../generated/builtin-providers.json'
import { flushDelivery } from '../../../test/helpers/flush-delivery.js'
import { AuthStorage, type CredentialWriter } from '../auth/auth-storage.js'
import { ProviderCredentialResolver } from '../auth/provider-credential-resolver.js'
import { ConfigService } from '../config-service.js'
import type { IConfigStore } from '../ports/config.js'
import { getMergedCatalogModels } from '../provider-catalog.js'
import { getCatalogGeneratedAt, getCatalogOverlayState } from '../provider-catalog-refresh.js'
import { listQuotaPresets } from '../quota-providers/index.js'
import {
  findValidDefaultModel,
  getDefaultModel,
  getProviderConfig,
  initProviderCredentialResolver,
  readModels,
  setModelsPath,
} from '../../infra/pi/pi-provider-store.js'
import { invalidateSettingsCache, setSettingsPath } from '../../infra/pi/pi-settings-store.js'
import {
  clearSessionModelTiers,
  readGlobalModelTiersView,
  readSessionModelTiersView,
  setGlobalModelTiers,
  setSessionModelTiers,
} from '../model-tiers/model-tiers-store.js'

const spies = vi.hoisted(() => ({
  readEffectiveModelTiers: vi.fn<(sid?: string, agentDir?: string) => unknown>(),
}))

// 本节原为整模块替换，合并后同文件其他节也 import @zhushanwen/subagent-core（如 provider-extras-store
// 的 isModelRef）——spread actual + 单出口打桩，保持本节桩语义同时不外溢破坏他节。
vi.mock('@zhushanwen/subagent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/subagent-core')>()
  return { ...actual, readEffectiveModelTiers: spies.readEffectiveModelTiers }
})


// ======================================================================
// ← src/__tests__/model-tiers-store-behavior.test.ts
// ======================================================================
describe('model-tiers-store-behavior', () => {
const SID = '019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1'

let dataDir: string
let originalDataDir: string | undefined
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mt-store-'))
  originalDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  spies.readEffectiveModelTiers.mockReset()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
  if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function sessionPath(): string {
  return join(dataDir, 'ext-sessions', SID, 'model-tiers.json')
}

function globalPath(): string {
  return join(dataDir, 'agent', 'config', 'model-tiers.json')
}

const TIERS = [
  { id: 'fast', model: 'prov/model-a', thinkingLevel: 'low' },
  { id: 'deep', model: 'prov/model-b', thinkingLevel: 'high' },
]

describe('readSessionModelTiersView 三态映射', () => {
  it('ok/session → source=session + tiers 原样 + path=会话覆盖路径', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'session',
      table: { version: 1, tiers: TIERS },
    })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'ok',
      source: 'session',
      tiers: TIERS,
      path: sessionPath(),
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('ok/global → path=全局路径（生效内容来自全局表，定位指向真源文件）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'global',
      table: { version: 1, tiers: [] },
    })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'ok',
      source: 'global',
      tiers: [],
      path: globalPath(),
    })
  })

  it('empty → source=none + 空 tiers + path=会话覆盖期望路径（唯一可操作落点）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({ status: 'empty', source: 'none' })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'empty',
      source: 'none',
      tiers: [],
      path: sessionPath(),
    })
  })

  it('invalid → 显式错误态（path=损坏文件 + error=原因），warn 一条且被拒字段值脱敏（valueLen 摘要）', () => {
    const reason = 'tiers[0].model "provider/:high:model" must be a "provider/modelId" ref without a ":high" suffix'
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'invalid',
      source: 'session',
      path: sessionPath(),
      reason,
    })
    const view = readSessionModelTiersView(SID)
    expect(view.status).toBe('invalid')
    if (view.status !== 'invalid') return
    expect(view.path).toBe(sessionPath())
    expect(view.error).toBe(reason)
    // C-P11：日志摘要剥字符串字面量原值（valueLen=<N>），warn 只此一条
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = String(warnSpy.mock.calls[0]?.[0])
    expect(logged).toContain('valueLen=')
    expect(logged).not.toContain('provider/:high:model')
  })
})

describe('readGlobalModelTiersView 三态映射', () => {
  it('ok → path=全局路径；invalid → warn（全局损坏不静默当空表）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'global',
      table: { version: 1, tiers: TIERS },
    })
    expect(readGlobalModelTiersView()).toEqual({
      status: 'ok',
      source: 'global',
      tiers: TIERS,
      path: globalPath(),
    })

    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'invalid',
      source: 'global',
      path: globalPath(),
      reason: 'not an object with version/tiers',
    })
    const view = readGlobalModelTiersView()
    expect(view.status).toBe('invalid')
    // 无字段路径的结构性 reason 本身不含用户值，原样透传（不套 valueLen 摘要）
    expect(view.status === 'invalid' && view.error).toBe('not an object with version/tiers')
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })
})

describe('setSessionModelTiers 写链', () => {
  it('校验拒绝零写入：errors 逐条可读，文件不落地', () => {
    const mutation = setSessionModelTiers(SID, [{ id: 'BAD ID!', model: 'no-slash' }])
    expect(mutation.ok).toBe(false)
    if (mutation.ok) return
    expect(mutation.errors.length).toBeGreaterThan(0)
    expect(existsSync(sessionPath())).toBe(false)
  })

  it('合法表落盘：2 空格缩进 + 尾换行；ok 携带读回终态 view（mkdir 先行）', () => {
    spies.readEffectiveModelTiers.mockImplementation((_sid: string | undefined) => {
      // 读回经 readEffectiveModelTiers 桩：写后读回返回 session 态（模拟覆盖文件已生效）
      return existsSync(sessionPath())
        ? { status: 'ok', source: 'session', table: { version: 1, tiers: TIERS } }
        : { status: 'empty', source: 'none' }
    })
    const mutation = setSessionModelTiers(SID, TIERS)
    expect(mutation.ok).toBe(true)
    if (!mutation.ok) return
    expect(mutation.view).toEqual({
      status: 'ok',
      source: 'session',
      tiers: TIERS,
      path: sessionPath(),
    })
    const raw = readFileSync(sessionPath(), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw).toContain('\n  "tiers": [')
    // 落盘形态 = { version, tiers } 表（写侧校验规范化补齐 version）
    expect(JSON.parse(raw)).toEqual({ version: 1, tiers: TIERS })
  })

  it('IO 失败统一三段信封：消息含「现象 + 目标路径 + 恢复指引」，cause 挂原始错误', () => {
    // 会话 id 目录被同名**文件**占位 → mkdir(recursive) EEXIST → 包成可操作信封
    mkdirSync(join(dataDir, 'ext-sessions'), { recursive: true })
    writeFileSync(join(dataDir, 'ext-sessions', SID), 'not-a-dir', 'utf8')
    try {
      setSessionModelTiers(SID, TIERS)
      expect.unreachable('IO 失败必须上抛')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).toContain('[model-tiers] 档位表写入失败')
      expect(msg).toContain(join(dataDir, 'ext-sessions', SID))
      expect(msg).toContain('恢复指引')
    }
  })
})

describe('setGlobalModelTiers 写链', () => {
  it('合法表落全局路径并读回 ok/global view', () => {
    spies.readEffectiveModelTiers.mockImplementation(() =>
      existsSync(globalPath())
        ? { status: 'ok', source: 'global', table: { version: 1, tiers: TIERS } }
        : { status: 'empty', source: 'none' },
    )
    const mutation = setGlobalModelTiers(TIERS)
    expect(mutation.ok).toBe(true)
    if (!mutation.ok) return
    expect(mutation.view).toEqual({
      status: 'ok',
      source: 'global',
      tiers: TIERS,
      path: globalPath(),
    })
    expect(existsSync(globalPath())).toBe(true)
  })
})

describe('clearSessionModelTiers 删覆盖链', () => {
  it('有覆盖文件 → 锁内删除 + 读回回落 view；无覆盖 → 幂等（不建文件）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({ status: 'empty', source: 'none' })
    // 无覆盖：幂等短路（不 mkdir 不 rm）
    const idempotent = clearSessionModelTiers(SID)
    expect(idempotent.status).toBe('empty')
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)

    // 有覆盖：预检命中 → 锁内 rm → 读回回落 view
    mkdirSync(join(dataDir, 'ext-sessions', SID), { recursive: true })
    writeFileSync(sessionPath(), '{"version":1,"tiers":[]}\n', 'utf8')
    const cleared = clearSessionModelTiers(SID)
    expect(cleared.status).toBe('empty')
    expect(existsSync(sessionPath())).toBe(false)
  })

  it('删除 IO 失败（rm 权限形态模拟：目录占位）→ 三段信封上抛', () => {
    // 覆盖「路径」被同名目录占位：existsSync 命中但 rmSync 报错（EISDIR 形态）
    mkdirSync(join(dataDir, 'ext-sessions', SID), { recursive: true })
    const target = sessionPath()
    mkdirSync(target) // 同名目录占位（非空才难删——放一个子条目）
    writeFileSync(join(target, 'child'), 'x', 'utf8')
    try {
      clearSessionModelTiers(SID)
      expect.unreachable('删除失败必须上抛')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).toContain('[model-tiers] 档位表恢复继承（删除覆盖文件）失败')
      expect(msg).toContain('恢复指引')
    }
  })
})
})

// ======================================================================
// ← src/services/__tests__/config-service.test.ts
// ======================================================================
describe('config-service', () => {
describe('config-service-catalog', () => {
/**
 * setProvider catalog 分支测试（M5-01，P0 修复验证）。
 *
 * 测试框架：vitest（从 vitest 导入 describe/it/expect/vi，禁 node:test）。
 * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-catalog.test.ts
 *
 * 策略：**不 mock provider-catalog**——isCatalogProvider 走真实实现（builtin-providers.json
 * 判定）。补 config-service.test.ts 的测试盲区（该文件 vi.mock 把 isCatalogProvider 恒置
 * false，catalog 分支从未被真实路径覆盖，setProvider 的 apiKey 双写 bug 因此漏网）。
 *
 * A1-4 收敛：catalog apiKey 写入经 credentialWriter（AuthService.saveCredential 的窄
 * 接口），不再直接持有 authStorage.set——断言对象同步切换。
 */
type AuthPick = Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'hasCredentialSync' | 'listCredentialIds'>

function makeStore() {
  return {
    // 无既有 models.json 条目（catalog 定义来自 pi 内置 catalog，条目只是可选 override）——
    // 用于验证防线③「不写入**新**空壳」：apiKey 归 auth.json 后 models.json 无条目可写
    getProviderConfig: vi.fn(() => undefined),
    upsertProvider: vi.fn(() => ({})),
    // 无既有条目 → existingConfig === undefined → setProvider 末尾走白名单检查（新建语义）
    ensureProviderInWhitelist: vi.fn(),
    removeProvider: vi.fn(() => ({ removed: true })),
    cleanEnabledModelsResidue: vi.fn(),
  } as unknown as IConfigStore & { upsertProvider: ReturnType<typeof vi.fn> }
}

function makeAuth(): AuthPick {
  return {
    listCredentialIds: vi.fn(() => []),
    get: vi.fn(async () => undefined),
    hasCredentialSync: vi.fn(() => false),
    remove: vi.fn().mockResolvedValue(undefined),
    hasOAuth: vi.fn(() => false),
    hasOAuthSync: vi.fn(() => false),
  } as unknown as AuthPick
}

function makeCredentialWriter(): CredentialWriter & { saveCredential: ReturnType<typeof vi.fn> } {
  return { saveCredential: vi.fn().mockResolvedValue(undefined) }
}

describe('M5-01: setProvider catalog 分支（真实 isCatalogProvider，不 mock）', () => {
  it('catalog provider（anthropic）保存 apiKey → 只写 auth.json，不落盘 models.json 条目', async () => {
    const store = makeStore()
    const auth = makeAuth()
    const writer = makeCredentialWriter()
    const svc = new ConfigService('/tmp/project', store, auth)
    svc.setCredentialWriter(writer)

    await svc.setProvider('anthropic', { apiKey: 'sk-secret' })

    // catalog 凭据归 auth.json（pi-alignment 决策 1）；A1-4 收敛后经 credentialWriter
    expect(writer.saveCredential).toHaveBeenCalledWith('anthropic', { type: 'api_key', key: 'sk-secret' })
    // 防线③（不写入新空壳）：models.json 无既有条目 + apiKey 归 auth.json → 不产生条目
    // （凭据只归 auth.json 0600，不写 0644 明文 models.json；G5 迁移的安全动机）
    expect(store.upsertProvider).not.toHaveBeenCalled()
  })

  it('catalog provider 不传 apiKey（只改 baseUrl）→ 不写 auth.json，merged 无 apiKey', () => {
    const store = makeStore()
    const auth = makeAuth()
    const writer = makeCredentialWriter()
    const svc = new ConfigService('/tmp/project', store, auth)
    svc.setCredentialWriter(writer)

    svc.setProvider('anthropic', { baseUrl: 'https://proxy.example.com' })

    expect(writer.saveCredential).not.toHaveBeenCalled()
    const merged = store.upsertProvider.mock.calls[0][1] as Record<string, unknown>
    expect('apiKey' in merged).toBe(false)
  })

  it('custom provider（my-custom）保存 apiKey → merged 含 apiKey（回归：custom 分支仍写 models.json + I9 清 auth.json oauth）', async () => {
    const store = makeStore()
    const auth = makeAuth()
    const writer = makeCredentialWriter()
    const svc = new ConfigService('/tmp/project', store, auth)
    svc.setCredentialWriter(writer)

    // RT-7#3：custom 分支 auth.json 清理 await 化（resolver 源优先级 auth.json 在前，
    // 清理未落盘会残留旧 oauth）——upsert 在清理完成后才发生，断言需 await
    await svc.setProvider('my-custom', { apiKey: 'sk-x' })

    // custom 凭据写 models.json（apiKey 字段），auth.json 反而要清（I9 清理①）
    expect(writer.saveCredential).not.toHaveBeenCalled()
    expect(auth.remove).toHaveBeenCalledWith('my-custom')
    const merged = store.upsertProvider.mock.calls[0][1] as Record<string, unknown>
    expect(merged.apiKey).toBe('sk-x')
  })

  it('catalog provider + 未注入 credentialWriter → 不抛错，不落盘 models.json 条目（凭据无处安放宁丢不写错位）', () => {
    const store = makeStore()
    const svc = new ConfigService('/tmp/project', store)

    expect(() => svc.setProvider('anthropic', { apiKey: 'sk-secret' })).not.toThrow()
    expect(store.upsertProvider).not.toHaveBeenCalled()
  })

  it('MF-1：catalog provider 保存 apiKey 时 await 落盘后才 upsertProvider（防 stale 广播）', async () => {
    // 复现生产缺陷：fire-and-forget 时 setProvider 同步返回，handler 立即 broadcastProviderList
    // 裸读 auth.json——withFileLock 尚未落盘 → catalog 瞬时显示 not_configured。修复（await）后
    // 写返回时凭据已落盘。构造受控挂起的写（deferred gate）：验证 await 挂起直到写入完成。
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve })
    let setDone = false
    const writer = {
      saveCredential: vi.fn(async (_id: string, _cred: unknown) => {
        await writeGate
        setDone = true
      }),
    }
    const store = makeStore()
    const svc = new ConfigService('/tmp/project', store, makeAuth())
    svc.setCredentialWriter(writer)

    let settled = false
    const pending = svc.setProvider('anthropic', { apiKey: 'sk-secret' }).then(() => { settled = true })
    await flushDelivery(30)
    // 写未放行前 setProvider 不得返回（fire-and-forget 时此处已 settle）
    expect(settled).toBe(false)
    releaseWrite()
    await pending

    // await 返回时写已完成
    expect(setDone).toBe(true)
    expect(writer.saveCredential).toHaveBeenCalledWith('anthropic', { type: 'api_key', key: 'sk-secret' })
  })

  it('MF-1：catalog provider 保存 apiKey 时写 auth.json 失败 → setProvider reject（不静默吞凭据丢失）', async () => {
    // 复现生产缺陷：fire-and-forget + .catch(warn) 时写失败只 warn，apiKey 既未进 auth.json
    // 又已从 models.json 删 → 用户收成功但凭据丢失无错误出口。修复（await 无 catch）后失败直接 reject。
    const writer = {
      saveCredential: vi.fn().mockRejectedValueOnce(new Error('disk full')),
    }
    const store = makeStore()
    const svc = new ConfigService('/tmp/project', store, makeAuth())
    svc.setCredentialWriter(writer)

    await expect(svc.setProvider('anthropic', { apiKey: 'sk-secret' })).rejects.toThrow('disk full')
    // 失败时 upsertProvider 不应被调用（原子失败，不残留半写入的 models.json）
    expect(store.upsertProvider).not.toHaveBeenCalled()
  })
})
})

describe('config-service-remote-quota-fetchers', () => {
/**
 * ConfigService.refreshRemoteProviders 域 2（quota-fetchers）拉取触发点单测。
 *
 * 回归锚点：quota-fetchers 远程域曾只有读侧（quota-providers/index.ts 的 loadRemoteConfig）
 * 没有拉取触发点——`<getDataDir()>/remote-config/quota-fetchers.json` 的唯一写方是
 * persistCache，只由 refreshRemoteConfig 触达，而全仓生产调用点恒为域 1
 * （remote-provider-sync.ts 的 DOMAIN='builtin-providers'）→ 该缓存文件永不被写入，
 * 远程 presets/fetcher 热更新端到端不可达（设计 .tmp/tech-design/remote-config-and-quota.md
 * §5.3 验收项「改远程 JSON 修一个字段映射错误，push 后不升级应用，额度查询恢复正确」无法达成）。
 *
 * 本文件锁定：refreshRemoteProviders() 一次调用同时触发两个域拉取，且域 2 落盘缓存被
 * listQuotaPresets() 读侧消费（读侧零改动即吃到新数据）。
 *
 * 测试框架：vitest（从 vitest 导入 describe/it/expect，禁 node:test）。
 * 运行命令：cd packages/runtime && npx vitest run src/services/__tests__/config-service-remote-quota-fetchers.test.ts
 *
 * 策略同 remote-config-fetch.test.ts：TAIJI_AGENT_DATA_DIR stub 到临时目录 + fetch 全局
 * mock（按 URL 路由两域响应体）。不 resetModules——config-service 与 quota-providers 经
 * 同一 remote-config-fetch 模块实例共享 cacheSnapshots，正是生产形态。
 */
let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'csrq-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 域 1 合法响应体（sync 链会先拉它；extrasStore 未注入 → 拉完即早退，不触写盘）。 */
const PROVIDERS_BODY = { version: 1, providers: [] }

/** 域 2 合法响应体：presets 段整体替换基线（isQuotaPreset 逐元素校验形状）。 */
const QUOTA_BODY = {
  version: 1,
  presets: [
    {
      fetcher: 'zhipu-glm-coding',
      label: 'Zhipu Coding Plan（远程热更新）',
      auth: ['api-key'],
      match: { baseUrlPattern: 'bigmodel.cn' },
    },
  ],
}

function quotaCachePath(): string {
  return join(dataDir, 'remote-config', 'quota-fetchers.json')
}

function providersCachePath(): string {
  return join(dataDir, 'remote-config', 'builtin-providers.json')
}

/** fetch mock 按 URL 路由两域响应体；返回 spy 供断言「域 2 确实发了网络请求」。 */
function mockFetchByDomain() {
  const fn = vi.fn(async (url: unknown) => {
    const href = String(url)
    const body = href.endsWith('/quota-fetchers.json') ? QUOTA_BODY : PROVIDERS_BODY
    return {
      ok: true,
      status: 200,
      json: async () => body,
      body: null,
      headers: { get: () => null },
    }
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function makeService(): ConfigService {
  // refreshRemoteProviders 经 syncRemoteProviderModels（remoteSource 圈定，extrasStore 未注入
  // 即早退）与 syncBuiltinProviderModels（readModels 枚举 models.json 里的快照 builtin 实例）
  // 两处消费 configStore；这里只需 readModels 返回空 providers——无附加段实例 ⇒ 同步零动作。
  return new ConfigService('/tmp/project', {
    readModels: () => ({ providers: {} }),
    getProviderConfig: () => undefined,
  } as unknown as IConfigStore)
}

describe('ConfigService.refreshRemoteProviders — 域 2（quota-fetchers）拉取触发点', () => {
  it('t1: 一次调用同时触发两域拉取（域 2 请求 URL 命中 quota-fetchers.json）', async () => {
    const fetchSpy = mockFetchByDomain()
    await makeService().refreshRemoteProviders()

    const urls = fetchSpy.mock.calls.map((c) => String(c[0]))
    expect(urls.some((u) => u.endsWith('/configs/remote/quota-fetchers.json'))).toBe(true)
    expect(urls.some((u) => u.endsWith('/configs/remote/builtin-providers.json'))).toBe(true)
  })

  it('t2: 域 2 缓存文件被写入（persistCache 落盘，含 checkedAt 元数据）', async () => {
    mockFetchByDomain()
    expect(existsSync(quotaCachePath())).toBe(false)

    await makeService().refreshRemoteProviders()

    expect(existsSync(quotaCachePath())).toBe(true)
    const persisted = JSON.parse(readFileSync(quotaCachePath(), 'utf-8')) as {
      version: number
      checkedAt: number
      data: unknown
    }
    expect(persisted.version).toBe(1)
    expect(typeof persisted.checkedAt).toBe('number')
    expect(persisted.data).toEqual(QUOTA_BODY)
  })

  it('t3: 读侧 listQuotaPresets() 吃到远程 presets（整体替换基线，无需任何下游动作）', async () => {
    mockFetchByDomain()
    await makeService().refreshRemoteProviders()

    const presets = listQuotaPresets()
    expect(presets).toHaveLength(1)
    expect(presets[0]?.fetcher).toBe('zhipu-glm-coding')
    expect(presets[0]?.label).toBe('Zhipu Coding Plan（远程热更新）')
    expect(presets[0]?.match.baseUrlPattern).toBe('bigmodel.cn')
  })

  it('t4: 域 2 拉取失败（网络错误）→ 不抛错、不落盘、读侧回落基线（fail-safe 链内建）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    await expect(makeService().refreshRemoteProviders()).resolves.toEqual({ updatedProviders: [] })

    expect(existsSync(quotaCachePath())).toBe(false)
    // 无缓存 → 回落编译期基线 QUOTA_PRESETS（非空，非远程那条）
    const presets = listQuotaPresets()
    expect(presets.length).toBeGreaterThan(0)
    expect(presets.some((p) => p.fetcher === 'zhipu-glm-coding')).toBe(false)
  })

  it('t5: 域 2 guard 拒绝（坏 presets 形状）→ 整体拒用不落盘，读侧回落基线', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).endsWith('/quota-fetchers.json')
        ? { version: 1, presets: [{ fetcher: '', label: 'x', auth: ['api-key'], match: {} }] }
        : PROVIDERS_BODY),
      body: null,
      headers: { get: () => null },
    })))

    await expect(makeService().refreshRemoteProviders()).resolves.toEqual({ updatedProviders: [] })

    expect(existsSync(quotaCachePath())).toBe(false)
    expect(listQuotaPresets().some((p) => p.fetcher === 'zhipu-glm-coding')).toBe(false)
  })

  it('t6: 域 1 与域 2 落盘互不干扰（两缓存文件各自独立写入）', async () => {
    mockFetchByDomain()
    await makeService().refreshRemoteProviders()

    expect(existsSync(providersCachePath())).toBe(true)
    expect(existsSync(quotaCachePath())).toBe(true)
    expect(JSON.parse(readFileSync(providersCachePath(), 'utf-8')).data).toEqual(PROVIDERS_BODY)
    expect(JSON.parse(readFileSync(quotaCachePath(), 'utf-8')).data).toEqual(QUOTA_BODY)
  })
})

describe('ConfigService.refreshRemoteProviders — opendesign 模板发现缓存接线（MF-4/F4）', () => {
  it('refreshRemoteProviders 触发价格表拉取并落发现缓存；缓存变化纳入 updatedProviders，内容不变不再触发', async () => {
    const pricesUrl = 'https://amr-api.open-design.ai/api/v1/public/model-prices'
    const fetchFn = vi.fn(async (url: unknown) => {
      const href = String(url)
      const body = href.endsWith('/quota-fetchers.json')
        ? QUOTA_BODY
        : href === pricesUrl
          ? { data: [{ model: 'brand-new-template-model' }] }
          : PROVIDERS_BODY
      return { ok: true, status: 200, json: async () => body, body: null, headers: { get: () => null } }
    })
    vi.stubGlobal('fetch', fetchFn)

    const r1 = await makeService().refreshRemoteProviders()
    const urls1 = fetchFn.mock.calls.map(c => String(c[0]))
    expect(urls1).toContain(pricesUrl)
    expect(existsSync(join(dataDir, 'provider-catalog-discovery.json'))).toBe(true)
    expect(r1.updatedProviders).toContain('opendesign')

    // 越过 1h 模板节流窗，但价格表内容不变 → changed:false，不再把 opendesign 标为更新
    const statePath = join(dataDir, 'provider-catalog-discovery-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as { templateCheckedAt: number }
    writeFileSync(statePath, JSON.stringify({ ...state, templateCheckedAt: Date.now() - 4_000_000 }), 'utf-8')
    const r2 = await makeService().refreshRemoteProviders()
    expect(r2.updatedProviders).not.toContain('opendesign')
  })
})
})

describe('terminal-config', () => {
/**
 * TerminalConfig（Phase 6 settings）单元测试。
 *
 * 覆盖 ConfigService.getTerminalConfig / setTerminalConfig 的读写 + 校验语义，
 * 复刻 system-prompt config 的测试范式（真实 tmpdir + 最小 IConfigStore mock）。
 *
 * ConfigService 通过注入的 this.configStore.getConfigDir() 定位配置目录，
 * 故 mock 只需让 getConfigDir() 返回每个用例独立的 tmpdir（文件系统真实读写，
 * 不需 TAIJI_AGENT_DATA_DIR 环境变量，隔离更干净）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/terminal-config.test.ts
 */
/** 默认配置（与 defaultTerminalConfig 对齐，测试断言用）。 */
const DEFAULT_CONFIG: TerminalConfig = {
  version: 1,
  shell: '',
  shellArgs: [],
  fontSize: 14,
  fontFamily: '',
  scrollback: 5000,
  cursorStyle: 'block',
  bell: true,
}

/** 构造最小 IConfigStore mock——只让 getConfigDir() 指向给定目录。 */
function createMockConfigStore(dir: string): IConfigStore {
  // 其余方法用例不触达，cast as IConfigStore 省去全量桩（仅 ConfigService 终端相关方法被调）。
  return { getConfigDir: () => dir } as unknown as IConfigStore
}

describe('ConfigService terminal config (Phase 6)', () => {
  let dir: string
  let service: ConfigService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'terminal-cfg-'))
    service = new ConfigService(dir, createMockConfigStore(dir))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // ── getTerminalConfig ────────────────────────────────────────────

  it('TC-1: 文件不存在 → 返回默认配置 corrupted=false', () => {
    const { config, corrupted } = service.getTerminalConfig()
    expect(corrupted).toBe(false)
    expect(config).toEqual(DEFAULT_CONFIG)
  })

  it('TC-2: 文件损坏（非法 JSON）→ 返回默认配置 corrupted=true', () => {
    writeFileSync(join(dir, 'terminal.json'), '{ not valid json,,,', 'utf-8')
    const { config, corrupted } = service.getTerminalConfig()
    expect(corrupted).toBe(true)
    expect(config).toEqual(DEFAULT_CONFIG)
  })

  it('TC-3: 字段缺失 → merge 填默认值 corrupted=false', () => {
    // 空对象：所有字段都缺，merge 后应全等于默认（仅 version 被覆盖测试用）
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ version: 2 }), 'utf-8')
    const { config, corrupted } = service.getTerminalConfig()
    expect(corrupted).toBe(false)
    expect(config).toEqual({ ...DEFAULT_CONFIG, version: 2 })
  })

  it('TC-4: 完整合法文件 → 原样返回 corrupted=false', () => {
    const full: TerminalConfig = {
      version: 3,
      shell: '/bin/zsh',
      shellArgs: ['-l', '-e'],
      fontSize: 16,
      fontFamily: 'Fira Code',
      scrollback: 10000,
      cursorStyle: 'underline',
      bell: false,
    }
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify(full), 'utf-8')
    const { config, corrupted } = service.getTerminalConfig()
    expect(corrupted).toBe(false)
    expect(config).toEqual(full)
  })

  // ── setTerminalConfig 校验 ──────────────────────────────────────

  it('TC-5: fontSize 超范围 → ok:false + 不写盘', () => {
    const tooSmall: TerminalConfig = { ...DEFAULT_CONFIG, fontSize: 1 }
    const result = service.setTerminalConfig(tooSmall)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/fontSize out of range/)
    // 不写盘
    expect(existsSync(join(dir, 'terminal.json'))).toBe(false)
  })

  it('TC-6: 正常写入 → ok:true + 文件内容正确', () => {
    const valid: TerminalConfig = {
      ...DEFAULT_CONFIG,
      shell: '/bin/fish',
      shellArgs: ['--login'],
      fontSize: 18,
      scrollback: 8000,
      cursorStyle: 'bar',
    }
    const result = service.setTerminalConfig(valid)
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()

    // 文件内容 = 写入的 config（JSON 解析后逐字段比对）
    const written = JSON.parse(readFileSync(join(dir, 'terminal.json'), 'utf-8'))
    expect(written).toEqual(valid)

    // 回读一致（getTerminalConfig 不损坏）
    const { config, corrupted } = service.getTerminalConfig()
    expect(corrupted).toBe(false)
    expect(config).toEqual(valid)
  })

  it('TC-7: 无效 cursorStyle → ok:false', () => {
    const invalid = { ...DEFAULT_CONFIG, cursorStyle: 'invalid' as TerminalConfig['cursorStyle'] }
    const result = service.setTerminalConfig(invalid)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/invalid cursorStyle/)
  })
})
})

// ── 以下 4 节（12 例）由主会话从 HEAD 原文并回：A 组改写本产物时删除了既有的
// listBuiltinProviders / auth 清理 / checkEnvVars / getScopedModels describe 且未并入，
// 包级守恒对拍缺 12 例。不带 HEAD 版的 vi.mock('../provider-catalog')（本产物 M5-01 节
// 依赖真实 isCatalogProvider，文件级 mock 会打坏它；这 12 例自身不依赖该 mock）。

// listBuiltinProviders 不触 ConfigStore（纯函数 import JSON），传空对象即可实例化（构造只存引用）。
const service = new ConfigService('/tmp/project', {} as unknown as IConfigStore)

describe('ConfigService.listBuiltinProviders', () => {
  const providers: BuiltinProviderTemplate[] = service.listBuiltinProviders()

  // 派生视图层契约 = 「生成 JSON 完整透出 + 形状检查」。值契约（42/openai both/radius 在册/
  // google-vertex M-1）的归属边界在 gen 提取器（scripts/__tests__/gen-builtin-providers.test.ts），
  // 此处不再复制第二份手写基线数字（gen t10 注释登记过「手写基线第三份数据失守」教训）。
  it('t1: 派生视图与生成快照结构等价（完整透出，无丢失无改写）', () => {
    expect(providers.length).toBeGreaterThan(0)
    expect(providers).toEqual(snapshot.providers)
  })

  it('t5: provider 级派生视图形状契约（本层独有信号：models.length===modelCount 对账 + 损坏检查不误触发）', () => {
    for (const p of providers) {
      expect(typeof p.id).toBe('string')
      expect(typeof p.name).toBe('string')
      expect(['api_key', 'oauth', 'both', 'ambient']).toContain(p.authMode)
      expect(Array.isArray(p.envVars)).toBe(true)
      expect(typeof p.oauthSupported).toBe('boolean')
      expect(typeof p.modelCount).toBe('number')
      expect(Array.isArray(p.models)).toBe(true)
      // 条目数对账是派生视图层独有的完整性信号（快照等价已保证其余字段）
      expect(p.models.length).toBe(p.modelCount)
    }
  })
})

describe('ConfigService auth 清理（I9 清理① + I8，T6）', () => {
  function makeSvc(authStorage?: Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>) {
    const mockStore = {
      getProviderConfig: vi.fn(() => ({ name: 'anthropic' })),
      upsertProvider: vi.fn(() => ({})),
      removeProvider: vi.fn(() => ({ removed: true })),
      // M5-05：deleteProvider 现调 cleanEnabledModelsResidue（决策 4 不变式），mock 必须提供
      cleanEnabledModelsResidue: vi.fn(),
    } as unknown as IConfigStore
    const svc = new ConfigService('/tmp/project', mockStore, authStorage as unknown as Pick<AuthStorage, 'set' | 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'hasCredentialSync' | 'listCredentialIds'>)
    return { svc, mockStore, authStorage }
  }

  it('setProvider 保存 apiKey → 清 auth.json oauth（both provider 切凭据源，幂等）', async () => {
    const authStorage = { remove: vi.fn(async () => undefined), hasOAuth: vi.fn(async () => false) }
    const { svc } = makeSvc(authStorage as unknown as Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>)
    svc.setProvider('anthropic', { apiKey: 'sk-test' })
    expect(authStorage.remove).toHaveBeenCalledWith('anthropic')
  })

  it('setProvider 未传 apiKey（只改 baseUrl）→ 不清 auth.json', () => {
    const authStorage = { remove: vi.fn(async () => undefined), hasOAuth: vi.fn(async () => false) }
    const { svc } = makeSvc(authStorage as unknown as Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>)
    svc.setProvider('anthropic', { baseUrl: 'https://proxy.example.com' })
    expect(authStorage.remove).not.toHaveBeenCalled()
  })

  it('setProvider apiKey 为空串（env 空自定义变量）→ 不清 auth.json（MF-1：防误删 OAuth 凭据）', () => {
    const authStorage = { remove: vi.fn(async () => undefined), hasOAuth: vi.fn(async () => false) }
    const { svc } = makeSvc(authStorage as unknown as Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>)
    svc.setProvider('anthropic', { apiKey: '', authMethod: 'env_var' })
    expect(authStorage.remove).not.toHaveBeenCalled()
  })

  it('deleteProvider → 清 auth.json（I8：OAuth token 强绑定凭据，删除时同步清）', async () => {
    const authStorage = { remove: vi.fn(async () => undefined), hasOAuth: vi.fn(async () => false) }
    const { svc } = makeSvc(authStorage as unknown as Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>)
    await svc.deleteProvider('anthropic')
    expect(authStorage.remove).toHaveBeenCalledWith('anthropic')
  })

  it('deleteProvider → 清 enabledModels 残留（M5-05，决策 4 不变式，对齐 removeProviderByKind）', async () => {
    const authStorage = { remove: vi.fn(async () => undefined), hasOAuth: vi.fn(async () => false) }
    const { svc, mockStore } = makeSvc(authStorage as unknown as Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync'>)
    await svc.deleteProvider('anthropic')
    expect(mockStore.cleanEnabledModelsResidue).toHaveBeenCalledWith('anthropic')
  })

  it('未注入 authStorage（测试/无 OAuth 场景）→ 两处清理 no-op 不抛错', () => {
    const { svc } = makeSvc()
    expect(() => svc.setProvider('anthropic', { apiKey: 'sk-x' })).not.toThrow()
    expect(() => svc.deleteProvider('anthropic')).not.toThrow()
  })
})

describe('ConfigService.checkEnvVars（I3，wave-env-check TC2）', () => {
  const KEEP: Record<string, string | undefined> = {}
  for (const name of ['CHECK_ENV_A', 'CHECK_ENV_EMPTY', 'CHECK_ENV_B']) {
    KEEP[name] = process.env[name]
  }

  afterEach(() => {
    for (const [name, value] of Object.entries(KEEP)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('已设置（非空）→ true；未设置 / 空串 → false', () => {
    process.env.CHECK_ENV_A = 'sk-abc'
    process.env.CHECK_ENV_EMPTY = ''
    delete process.env.CHECK_ENV_B

    const result = service.checkEnvVars(['CHECK_ENV_A', 'CHECK_ENV_EMPTY', 'CHECK_ENV_B'])
    expect(result).toEqual({ CHECK_ENV_A: true, CHECK_ENV_EMPTY: false, CHECK_ENV_B: false })
  })

  it('names 去重（重复名字只查一次，结果一致）', () => {
    process.env.CHECK_ENV_A = 'x'
    const result = service.checkEnvVars(['CHECK_ENV_A', 'CHECK_ENV_A'])
    expect(Object.keys(result)).toEqual(['CHECK_ENV_A'])
    expect(result.CHECK_ENV_A).toBe(true)
  })

  it('空数组 → 空结果（不抛错）', () => {
    expect(service.checkEnvVars([])).toEqual({})
  })
})

// [2026-09 测试舰队审查 r2-24] 以下三节已删（与专文重复，专文覆盖更硬）：
// - 'authMethod 透传与推断' setProvider 写侧 → provider-write-side-switch.test.ts
//   'authMethod 写 providers.json，models.json 不落 authMethod'（真实落盘断言）
// - 'listProviders 回填 authMethod' 读侧 → provider-read-source-switch.test.ts
//   A1-3（providers.json 标注 + $/非空/空 推断）
// - 'status 派生与 models 合并' → config-service-listproviders.test.ts TC5/TC7
//   （connected/not_configured 双源 + custom models 兜底）

describe('ConfigService.getScopedModels（A8 恒注入检查）', () => {
  it('未注入 providerExtrasStore → 抛带恢复指引 Error（不静默返回 []，与 write 侧 modifyScopedModels 对称）', () => {
    // 构造参数缺省 providerExtrasStore（生产组合根恒注入，此形态只出现在测试/装配遗漏）
    const svc = new ConfigService('/tmp/project', {} as unknown as IConfigStore)
    expect(() => svc.getScopedModels()).toThrow(
      /providerExtrasStore 未注入.*恢复：在组合根构造 ConfigService 时注入 providerExtrasStore/,
    )
  })
})

// ── provider 实例 id 的写侧守卫（provider-instances 开关表 R8/R9）──────────────────
// 通用通道按 id 往 auth.json / models.json 写同 id 条目会遮蔽实例凭据（pi 侧 stored 凭据
// 优先于实例注册参数）：id 已被实例占用时在进入 setProvider 之前拒绝，零写入。

describe('ConfigService 实例 id 写侧守卫', () => {
  /** 实例 store 替身：listSync / getSync 读一张固定清单（首实例 id = base id）。 */
  function instancesStore(ids: string[]) {
    const instances = ids.map(id => ({ id, instanceOf: id }))
    return {
      listSync: () => instances,
      getSync: (id: string) => instances.find(instance => instance.id === id),
      // assertNotInstanceId 入口快检先问实例文件是否降级（store 契约的必需方法），缺了会在
      // 守卫处抛 TypeError 掩盖断言目标；本节只测占用裁决，替身恒为健康态
      isCorruptedSync: () => false,
    }
  }

  function makeService(instances?: ReturnType<typeof instancesStore>) {
    const mockStore = {
      getProviderConfig: vi.fn(() => undefined),
      upsertProvider: vi.fn(() => ({})),
      ensureProviderInWhitelist: vi.fn(),
      removeProvider: vi.fn(() => ({ removed: true })),
      cleanEnabledModelsResidue: vi.fn(),
    } as unknown as IConfigStore & { upsertProvider: ReturnType<typeof vi.fn> }
    const auth = {
      listCredentialIds: vi.fn(() => []),
      hasCredentialSync: vi.fn(() => false),
      remove: vi.fn().mockResolvedValue(undefined),
      hasOAuth: vi.fn(() => false),
      hasOAuthSync: vi.fn(() => false),
    } as unknown as Pick<AuthStorage, 'remove' | 'get' | 'hasOAuth' | 'hasOAuthSync' | 'hasCredentialSync' | 'listCredentialIds'>
    const writer: CredentialWriter & { saveCredential: ReturnType<typeof vi.fn> } = { saveCredential: vi.fn().mockResolvedValue(undefined) }
    const svc = new ConfigService(
      '/tmp/project', mockStore, auth, undefined, undefined, undefined, undefined, undefined,
      instances as unknown as ConstructorParameters<typeof ConfigService>[8],
    )
    svc.setCredentialWriter(writer)
    return { svc, mockStore, auth, writer }
  }

  it('setProvider 对已被实例占用的 id → 以 instance_id_occupied 拒绝（OAuth 分支与 API Key 分支共用守卫），auth.json / models.json 零写入', async () => {
    const { svc, mockStore, auth, writer } = makeService(instancesStore(['anthropic']))
    const rejections: unknown[] = []
    for (const data of [{ authMethod: 'oauth' }, { apiKey: 'sk-shadowing' }]) {
      rejections.push(svc.setProvider('anthropic', data as never).catch((error: unknown) => error))
    }
    for (const rejection of await Promise.all(rejections)) {
      expect(rejection).toMatchObject({ code: 'instance_id_occupied', message: expect.stringContaining('已被 provider 实例占用') })
    }
    expect(writer.saveCredential).not.toHaveBeenCalled()
    expect(auth.remove).not.toHaveBeenCalled()
    expect(mockStore.upsertProvider).not.toHaveBeenCalled()
  })

  it('未被实例占用的 id 照常保存；未注入实例 store 时不设防（与 listProviders「未注入 = 零实例」降级一致）', async () => {
    const occupied = makeService(instancesStore(['anthropic']))
    await occupied.svc.setProvider('openai', { apiKey: 'sk-openai' })
    expect(occupied.writer.saveCredential).toHaveBeenCalledWith('openai', { type: 'api_key', key: 'sk-openai' })

    const bare = makeService()
    await bare.svc.setProvider('anthropic', { apiKey: 'sk-anthropic' })
    expect(bare.writer.saveCredential).toHaveBeenCalledWith('anthropic', { type: 'api_key', key: 'sk-anthropic' })
  })
})
})

// ======================================================================
// ← src/services/__tests__/provider-catalog-refresh.test.ts
// ======================================================================
describe('provider-catalog-refresh', () => {
const GENERATED_AT = (builtinData as { catalogGeneratedAt?: number }).catalogGeneratedAt ?? 0

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pcr-test-'))
  mkdirSync(join(dataDir, 'agent'), { recursive: true })
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 每用例动态 import：resetModules 隔离模块级 overlaySnapshot 内存缓存。 */
async function loadFresh() {
  vi.resetModules()
  return await import('../provider-catalog-refresh.js')
}

function writeOwnCache(entries: unknown): void {
  writeFileSync(join(dataDir, 'provider-catalog-overlay.json'), JSON.stringify({ version: 1, entries }))
}

function writePiStore(entries: unknown): void {
  writeFileSync(join(dataDir, 'agent', 'models-store.json'), JSON.stringify(entries))
}

/** fetch mock：返回固定状态码/形状响应，返回 fn 供调用断言。 */
function mockFetch(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  }))
  vi.stubGlobal('fetch', fn)
  return fn
}

describe('getCatalogOverlayModels 读侧', () => {
  it('自刷缓存条目（lastModified 新于 catalogGeneratedAt）→ 返回模型', async () => {
    writeOwnCache({ zai: { models: [{ id: 'glm-9.9' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    const mod = await loadFresh()
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['glm-9.9'])
  })

  it('自刷缓存与 pi store 并存 → lastModified 新者胜', async () => {
    writeOwnCache({ zai: { models: [{ id: 'from-own' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    writePiStore({ zai: { models: [{ id: 'from-pi' }], checkedAt: 1, lastModified: GENERATED_AT + 2000 } })
    const mod = await loadFresh()
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['from-pi'])
  })

  it('lastModified <= catalogGeneratedAt → staleness 忽略（内置已覆盖）', async () => {
    writeOwnCache({ zai: { models: [{ id: 'stale' }], checkedAt: 1, lastModified: GENERATED_AT } })
    const mod = await loadFresh()
    expect(mod.getCatalogOverlayModels('zai')).toEqual([])
  })

  it('无 lastModified 字段（旧格式）→ 不过滤直接生效', async () => {
    writePiStore({ zai: { models: [{ id: 'no-lm' }], checkedAt: 1 } })
    const mod = await loadFresh()
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['no-lm'])
  })

  it('缓存文件损坏 / 未知 provider → fail-safe 空数组', async () => {
    writeFileSync(join(dataDir, 'provider-catalog-overlay.json'), '{broken json')
    const mod = await loadFresh()
    expect(mod.getCatalogOverlayModels('zai')).toEqual([])
    expect(mod.getCatalogOverlayModels('nonexistent-provider')).toEqual([])
  })
})

describe('getPiVisibleOverlayState 读侧（pi 执行侧可见源 = 只认 models-store.json）', () => {
  it('自刷缓存领先（own lastModified 更新）→ pi 可见源仍取 pi store 条目，不跟随 own', async () => {
    writeOwnCache({ zai: { models: [{ id: 'from-own' }], checkedAt: 1, lastModified: GENERATED_AT + 2000 } })
    writePiStore({ zai: { models: [{ id: 'from-pi' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    const mod = await loadFresh()
    const state = mod.getPiVisibleOverlayState('zai')
    expect(state.state).toBe('fresh')
    expect(state.state === 'fresh' ? state.models.map(m => m.id) : []).toEqual(['from-pi'])
  })

  it('own-only 条目（pi 从未落盘）→ unavailable/never-seen：不计入 pi 可执行集，合并视图（展示）仍可见', async () => {
    writeOwnCache({ zai: { models: [{ id: 'from-own' }], checkedAt: 1, lastModified: GENERATED_AT + 2000 } })
    const mod = await loadFresh()
    expect(mod.getPiVisibleOverlayState('zai')).toEqual({ state: 'unavailable', cause: 'never-seen' })
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['from-own'])
  })

  it('pi store 条目过期 → stale/older-than-snapshot（不并入可执行集）', async () => {
    writePiStore({ zai: { models: [{ id: 'stale' }], checkedAt: 1, lastModified: GENERATED_AT } })
    const mod = await loadFresh()
    expect(mod.getPiVisibleOverlayState('zai')).toEqual({ state: 'stale', reason: 'older-than-snapshot' })
  })

  it('pi store 条目缺 lastModified（旧版 pi 落盘）→ stale/missing-last-modified：pi 的 isNewer 对 undefined 恒 false，不并入', async () => {
    writePiStore({ zai: { models: [{ id: 'no-lm' }], checkedAt: 1 } })
    const mod = await loadFresh()
    expect(mod.getPiVisibleOverlayState('zai')).toEqual({ state: 'stale', reason: 'missing-last-modified' })
  })

  it('pi store 损坏（pi 就地写半写窗口）→ unavailable/corrupt：与「无条目」分型上报，两者均交调用方 pass-through', async () => {
    writeFileSync(join(dataDir, 'agent', 'models-store.json'), '{broken json')
    const mod = await loadFresh()
    expect(mod.getPiVisibleOverlayState('zai')).toEqual({ state: 'unavailable', cause: 'corrupt' })
  })
})

describe('refreshProviderCatalogs 刷侧', () => {
  it('taiji 附加段 provider（taijiExtra 标记）→ 不发远程请求、不落否定信号（G-extra 守卫）', async () => {
    writeOwnCache({ opendesign: { models: [{ id: 'deepseek-v4.1-flash' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    const mod = await loadFresh()
    const fn = mockFetch(404, {})
    const result = await mod.refreshProviderCatalogs(['opendesign', 'zai'])
    // 附加段被剔除：fetch 只收到 zai
    const calledUrls = fn.mock.calls.map(c => String((c as unknown[])[0]))
    expect(calledUrls.every(u => u.includes('zai'))).toBe(true)
    expect(result.refreshed).toEqual(['zai'])
    // 附加段既有缓存条目原样保留（不被 404 否定信号覆盖）
    expect(mod.getCatalogOverlayModels('opendesign').map(m => m.id)).toEqual(['deepseek-v4.1-flash'])
  })

  it('isTaijiExtraProvider / getTaijiExtraTemplateModels：附加段命中、pi catalog id 不命中', async () => {
    const mod = await loadFresh()
    expect(mod.isTaijiExtraProvider('opendesign')).toBe(true)
    expect(mod.isTaijiExtraProvider('zai')).toBe(false)
    expect(mod.isTaijiExtraProvider('not-a-provider')).toBe(false)
    const models = mod.getTaijiExtraTemplateModels('opendesign')
    expect(models.length).toBeGreaterThan(0)
    expect(models.every(m => typeof m.id === 'string' && m.id !== '')).toBe(true)
    expect(mod.getTaijiExtraTemplateModels('zai')).toEqual([])
  })

  it('200 id-keyed map → 落盘 + 读侧可见（provider/baseUrl 等字段透传）', async () => {
    const mod = await loadFresh()
    mockFetch(200, { 'glm-5.3': { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 200000 } }, {
      etag: 'W/"abc"',
      'last-modified': new Date(GENERATED_AT + 5000).toUTCString(),
    })
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.refreshed).toEqual(['zai'])
    expect(result.failed).toEqual([])
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('200 数组形态同样接受（parseCatalog 三形态容错）', async () => {
    const mod = await loadFresh()
    mockFetch(200, [{ id: 'glm-5.3' }], { 'last-modified': new Date(GENERATED_AT + 5000).toUTCString() })
    await mod.refreshProviderCatalogs(['zai'])
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('304 → 保留原缓存模型仅顺延 checkedAt', async () => {
    writeOwnCache({ zai: { models: [{ id: 'cached' }], checkedAt: 1, lastModified: GENERATED_AT + 1000, etag: 'W/"old"' } })
    const mod = await loadFresh()
    const fn = mockFetch(304)
    await mod.refreshProviderCatalogs(['zai'])
    expect(fn).toHaveBeenCalled()
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['cached'])
  })

  it('404 → overlay 永久失效（lastModified:0 被读侧 staleness 过滤）', async () => {
    writeOwnCache({ zai: { models: [{ id: 'cached' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    const mod = await loadFresh()
    mockFetch(404, {})
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.refreshed).toEqual(['zai'])
    expect(mod.getCatalogOverlayModels('zai')).toEqual([])
  })

  it('网络失败 → failed + 不落盘（保留原缓存语义）', async () => {
    writeOwnCache({ zai: { models: [{ id: 'cached' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 } })
    const mod = await loadFresh()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timeout') }))
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.failed).toEqual([{ providerId: 'zai', reason: 'timeout' }])
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['cached'])
  })

  it('多 provider 部分成功部分失败 → allSettled 语义互不影响', async () => {
    const mod = await loadFresh()
    const fn = vi.fn(async (url: string | URL) => {
      const id = String(url).split('/').pop()
      if (id === 'zai') {
        return { ok: true, status: 200, json: async () => ({ 'glm-5.3': { id: 'glm-5.3' } }), headers: { get: () => new Date(GENERATED_AT + 5000).toUTCString() } }
      }
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fn)
    const result = await mod.refreshProviderCatalogs(['zai', 'anthropic'])
    expect(result.refreshed).toEqual(['zai'])
    expect(result.failed).toEqual([{ providerId: 'anthropic', reason: 'network down' }])
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['glm-5.3'])
  })

  // ── RT-7#8：损坏缓存单独回传（不折叠进 never-seen）+ 落盘失败回传 persistFailed ──

  it('自刷缓存损坏 → result.corrupt 含 "own"，刷新继续 fail-safe（200 正常落盘）', async () => {
    writeFileSync(join(dataDir, 'provider-catalog-overlay.json'), '{broken json')
    const mod = await loadFresh()
    mockFetch(200, { 'glm-5.3': { id: 'glm-5.3' } }, { 'last-modified': new Date(GENERATED_AT + 5000).toUTCString() })
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.corrupt).toEqual(['own'])
    expect(result.refreshed).toEqual(['zai'])
    expect(result.persistFailed).toBeUndefined()
    // 刷新结果正常落盘（损坏旧缓存被覆写自愈）
    expect(mod.getCatalogOverlayModels('zai').map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('pi store 损坏 → result.corrupt 含 "pi"；两源均损坏 → ["own", "pi"]', async () => {
    writeFileSync(join(dataDir, 'agent', 'models-store.json'), 'not json at all')
    const mod = await loadFresh()
    mockFetch(304)
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.corrupt).toEqual(['pi'])
    expect(result.refreshed).toEqual([])

    writeFileSync(join(dataDir, 'provider-catalog-overlay.json'), '[[[')
    const mod2 = await loadFresh()
    mockFetch(304)
    const result2 = await mod2.refreshProviderCatalogs(['zai'])
    expect(result2.corrupt).toEqual(['own', 'pi'])
  })

  it('缓存完好损坏均无 → result.corrupt 为空数组（正常态不误报）', async () => {
    const mod = await loadFresh()
    mockFetch(304)
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.corrupt).toEqual([])
  })

  it('落盘失败（tmp 路径被目录占位）→ result.persistFailed=true，reply 不被阻断', async () => {
    const mod = await loadFresh()
    // 目录占位 tmp 文件名：writeFile(`${cache}.tmp`) 抛 EISDIR → persistOwnCache reject
    mkdirSync(join(dataDir, 'provider-catalog-overlay.json.tmp'))
    mockFetch(200, { 'glm-5.3': { id: 'glm-5.3' } })
    const result = await mod.refreshProviderCatalogs(['zai'])
    expect(result.refreshed).toEqual(['zai'])
    expect(result.persistFailed).toBe(true)
    expect(result.failed).toEqual([])
  })
})

})

// ======================================================================
// ← src/services/__tests__/merged-catalog-three-state.test.ts
// ======================================================================
describe('merged-catalog-three-state', () => {
const GENERATED_AT = getCatalogGeneratedAt()
// 快照内 provider（10 模型）与首模型 id 动态取自快照（不 hardcode，随 catalog 演进稳定）
const PROVIDER = 'zai-coding-cn'
const SNAPSHOT_IDS = ((builtinData.providers ?? []) as Array<{ id: string; models: Array<{ id: string }> }>)
  .find(p => p.id === PROVIDER)?.models.map(m => m.id) ?? []
const SNAPSHOT_FIRST = SNAPSHOT_IDS[0]
// 快照外 overlay-only 模型 id（失败模式 A 叙事中的 glm-5.4 同理物）
const OVERLAY_ONLY = 'glm-test-overlay'

let dir: string
let settingsPath: string
let originalDataDir: string | undefined

function agentDir(): string {
  return join(dir, 'agent')
}

function writeOwnCache(entries: unknown): void {
  writeFileSync(join(dir, 'provider-catalog-overlay.json'), JSON.stringify({ version: 1, entries }))
}

function writeModels(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir(), 'models.json'), JSON.stringify({ providers }, null, 2))
}

function writeSettings(opts: { defaultProvider?: string; defaultModel?: string } = {}): void {
  const s: Record<string, unknown> = {}
  if (opts.defaultProvider) s.defaultProvider = opts.defaultProvider
  if (opts.defaultModel) s.defaultModel = opts.defaultModel
  writeFileSync(join(agentDir(), 'settings.json'), JSON.stringify(s, null, 2))
}

function writeAuth(credentials: Record<string, unknown>): void {
  writeFileSync(join(agentDir(), 'auth.json'), JSON.stringify(credentials, null, 2))
}

function readSettingsRaw(): string {
  return readFileSync(settingsPath, 'utf-8')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'merged-catalog-three-state-'))
  mkdirSync(agentDir(), { recursive: true })
  originalDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir(), 'models.json'))
  settingsPath = join(agentDir(), 'settings.json')
  setSettingsPath(settingsPath)
  invalidateSettingsCache()
  writeAuth({ [PROVIDER]: { type: 'api_key', key: 'kz' } })
  // M2c 链 3：凭据判定只走注入的 resolver（原私有裸读已删除）——按生产组合根形态注入，
  // auth.json 经真实 AuthStorage（无缓存，后续 writeAuth 立即可读）。
  initProviderCredentialResolver(new ProviderCredentialResolver({
    authService: { getCredential: async () => undefined },
    authStorage: new AuthStorage(join(agentDir(), 'auth.json')),
    configStore: { readModels, getProviderConfig },
  }))
})

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ══════════════════════════════════════════════════════════════════
// D4：合并视图单点
// ══════════════════════════════════════════════════════════════════
describe('D4: getMergedCatalogModels 合并视图单点', () => {
  it('fresh overlay：overlay-only 模型并入 + 快照打底模型仍在，overlayState=fresh', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY, name: 'GLM Test Overlay' }], checkedAt: 1, lastModified: GENERATED_AT + 1000 },
    })
    const view = getMergedCatalogModels(PROVIDER)
    expect(view?.overlayState.state).toBe('fresh')
    const ids = view!.models.map(m => m.id)
    expect(ids).toContain(OVERLAY_ONLY)
    expect(ids).toEqual([...SNAPSHOT_IDS, OVERLAY_ONLY]) // 快照在前、overlay 追加在后
  })

  it('fresh overlay 同 id 覆盖快照字段（name/contextWindow 取 overlay 值）', () => {
    writeOwnCache({
      [PROVIDER]: {
        models: [{ id: SNAPSHOT_FIRST, name: 'SNAPSHOT-FIRST (remote)', contextWindow: 999999 }],
        checkedAt: 1,
        lastModified: GENERATED_AT + 1000,
      },
    })
    const view = getMergedCatalogModels(PROVIDER)
    const m = view!.models.find(x => x.id === SNAPSHOT_FIRST)
    expect(m?.name).toBe('SNAPSHOT-FIRST (remote)')
    expect(m?.contextWindow).toBe(999999)
  })

  it('expired（404/501 语义 lastModified:0）→ 退化为纯快照，overlayState=expired', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: 0 },
    })
    const view = getMergedCatalogModels(PROVIDER)
    expect(view?.overlayState.state).toBe('expired')
    expect(view!.models.map(m => m.id)).toEqual(SNAPSHOT_IDS)
  })

  it('expired（staleness：lastModified == catalogGeneratedAt）→ 退化为纯快照', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT },
    })
    const view = getMergedCatalogModels(PROVIDER)
    expect(view?.overlayState.state).toBe('expired')
    expect(view!.models.map(m => m.id)).toEqual(SNAPSHOT_IDS)
  })

  it('never-seen（无文件）→ 等于纯快照，overlayState=never-seen', () => {
    const view = getMergedCatalogModels(PROVIDER)
    expect(view?.overlayState.state).toBe('never-seen')
    expect(view!.models.map(m => m.id)).toEqual(SNAPSHOT_IDS)
  })

  it('never-seen（缓存文件损坏 fail-safe）→ 同 never-seen 语义', () => {
    writeFileSync(join(dir, 'provider-catalog-overlay.json'), '{broken json')
    const view = getMergedCatalogModels(PROVIDER)
    expect(view?.overlayState.state).toBe('never-seen')
    expect(view!.models.map(m => m.id)).toEqual(SNAPSHOT_IDS)
  })

  it('非快照内 provider → undefined（D6 快照门窗外不构成合并视图）', () => {
    expect(getMergedCatalogModels('my-custom-router')).toBeUndefined()
  })

  it('getCatalogOverlayState 三态直读：fresh 带 models / expired / never-seen', () => {
    expect(getCatalogOverlayState('nonexistent-provider')).toEqual({ state: 'never-seen' })
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT + 1000 },
      anthropic: { models: [{ id: 'stale' }], checkedAt: 1, lastModified: 0 },
    })
    expect(getCatalogOverlayState(PROVIDER)).toEqual({ state: 'fresh', models: [{ id: OVERLAY_ONLY }] })
    expect(getCatalogOverlayState('anthropic')).toEqual({ state: 'expired' })
  })
})

// ══════════════════════════════════════════════════════════════════
// D5 态 1：fresh → 合并视图判定，overlay-only 模型合法，不 auto-fix
// ══════════════════════════════════════════════════════════════════
describe('D5 态 1：overlay 新鲜 → 合并视图判定，overlay-only 模型合法', () => {
  it('auth-only 通路：default = overlay-only 模型 → 原样返回，wasFixed=false', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT + 1000 },
    })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const r = findValidDefaultModel()

    expect(r.result).toEqual({ provider: PROVIDER, modelId: OVERLAY_ONLY })
    expect(r.wasFixed).toBe(false)
  })

  it('auth-only 通路：getDefaultModel 不改写 settings.json（updateSettingsFields 未触达，内容不变）', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT + 1000 },
    })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })
    const before = readSettingsRaw()

    const dm = getDefaultModel()

    expect(dm).toEqual({ provider: PROVIDER, modelId: OVERLAY_ONLY })
    expect(readSettingsRaw()).toBe(before)
  })

  it('override 条目主路径：default = 快照模型、override 未命中 → 合并视图裁定合法（修复旧「override 未命中即改写」）', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT + 1000 },
    })
    writeModels({ [PROVIDER]: { models: [{ id: 'custom-x' }] } })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: SNAPSHOT_FIRST })
    const before = readSettingsRaw()

    const r = findValidDefaultModel()

    // 旧行为：override 未命中 → 改写为 override 首项 custom-x（失败模式 A 同族）
    expect(r.result).toEqual({ provider: PROVIDER, modelId: SNAPSHOT_FIRST })
    expect(r.wasFixed).toBe(false)
    expect(readSettingsRaw()).toBe(before)
  })
})

// ══════════════════════════════════════════════════════════════════
// D5 态 2：见过但过期 → 快照裁定，允许 auto-fix 落盘改写
// ══════════════════════════════════════════════════════════════════
describe('D5 态 2：见过但过期 → 快照裁定，允许 auto-fix', () => {
  it('auth-only 通路：404/501 语义（lastModified:0）+ default = 快照外模型 → auto-fix 到快照首模型', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: 0 },
    })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const r = findValidDefaultModel()

    // 快照裁定：overlay-only 模型不在快照 → 无效，快照首模型接替
    expect(r.result).toEqual({ provider: PROVIDER, modelId: SNAPSHOT_FIRST })
    expect(r.wasFixed).toBe(true)
  })

  it('auth-only 通路：getDefaultModel 落盘改写 settings.json 为快照首模型（auto-fix 发生且可见）', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: 0 },
    })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const dm = getDefaultModel()

    expect(dm).toEqual({ provider: PROVIDER, modelId: SNAPSHOT_FIRST })
    const persisted = JSON.parse(readSettingsRaw())
    expect(persisted.defaultProvider).toBe(PROVIDER)
    expect(persisted.defaultModel).toBe(SNAPSHOT_FIRST)
  })

  it('staleness 过滤态（lastModified == catalogGeneratedAt）同样按快照裁定允许 auto-fix', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: GENERATED_AT },
    })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const r = findValidDefaultModel()

    expect(r.result).toEqual({ provider: PROVIDER, modelId: SNAPSHOT_FIRST })
    expect(r.wasFixed).toBe(true)
  })

  it('override 条目主路径：过期 overlay 的快照外模型 → 快照裁定改写为 override 首项', () => {
    writeOwnCache({
      [PROVIDER]: { models: [{ id: OVERLAY_ONLY }], checkedAt: 1, lastModified: 0 },
    })
    writeModels({ [PROVIDER]: { models: [{ id: 'custom-x' }] } })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const r = findValidDefaultModel()

    expect(r.result).toEqual({ provider: PROVIDER, modelId: 'custom-x' })
    expect(r.wasFixed).toBe(true)
  })
})

// ══════════════════════════════════════════════════════════════════
// D5 态 3：从未见过 → pass-through，不判定不改写
// ══════════════════════════════════════════════════════════════════
describe('D5 态 3：从未见过 → pass-through 不改写 settings', () => {
  it('auth-only 通路：default = 快照外模型（无 overlay 记录）→ 原样返回，wasFixed=false', () => {
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })

    const r = findValidDefaultModel()

    expect(r.result).toEqual({ provider: PROVIDER, modelId: OVERLAY_ONLY })
    expect(r.wasFixed).toBe(false)
  })

  it('auth-only 通路：getDefaultModel 后 settings.json 逐字节不变（禁改写）', () => {
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })
    const before = readSettingsRaw()

    const dm = getDefaultModel()

    expect(dm).toEqual({ provider: PROVIDER, modelId: OVERLAY_ONLY })
    expect(readSettingsRaw()).toBe(before)
  })

  it('override 条目主路径：default = 快照外模型 → pass-through 不改写（不改写优先于 auto-fix）', () => {
    writeModels({ [PROVIDER]: { models: [{ id: 'custom-x' }] } })
    writeSettings({ defaultProvider: PROVIDER, defaultModel: OVERLAY_ONLY })
    const before = readSettingsRaw()

    const r = findValidDefaultModel()

    expect(r.result).toEqual({ provider: PROVIDER, modelId: OVERLAY_ONLY })
    expect(r.wasFixed).toBe(false)
    expect(readSettingsRaw()).toBe(before)
  })
})
})
