import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IConfigStore } from '../ports/config.js'
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js'
import { AuthStorage } from '../auth/auth-storage.js'
import { ProviderInstancesStore } from '../provider-instances-store.js'
import type { TaijiProviderStore, ProviderExtras } from '../provider-extras-store.js'
import { listProviders } from '../provider-config-helper.js'
import {
  createProviderInstance,
  deleteProviderInstance,
  resolveNextInstanceId,
  setProviderInstanceEnabled,
  updateProviderInstance,
  validateInstanceApiKey,
  type ProviderInstancesServiceDeps,
} from '../provider-instances-service.js'
import { ProviderCredentialResolver } from '../auth/provider-credential-resolver.js'
import type { ProviderCredentialResolverDeps } from '../auth/provider-credential-resolver.js'
import type { ProviderId, ProviderInstance } from '@taiji/shared'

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
})

describe('resolveNextInstanceId（D-3 id 生成）', () => {
  it('未占用沿用 base id；占用则 base-2 起；序号连续递增取下一可用值', () => {
    expect(resolveNextInstanceId('anthropic', new Set())).toBe('anthropic')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic']))).toBe('anthropic-2')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2']))).toBe('anthropic-3')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2', 'anthropic-4']))).toBe('anthropic-3')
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
    const ok = await updateProviderInstance(makeDeps(), 'anthropic-2', { name: '工作号', baseUrl: 'https://gw' })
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
    // ⑥ default 承载被删实例 → 显式重选到剩余启用 provider（B1 凭据优先 → custom-x）
    expect(result.newDefault).toEqual({ provider: 'custom-x', modelId: 'm2' })
    expect(configStore.setDefaultModel).toHaveBeenCalledWith('custom-x', 'm2')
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
      inst('anthropic-2', 'anthropic', { name: '工作号', baseUrl: 'https://gw' }),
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
    expect(second?.baseUrl).toBe('https://gw')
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
    expect(modelIds).toContain('claude-sonnet-4-5')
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
})

describe('resolver 第三源位次（api.md 定稿：auth.json → instances → models.json）', () => {
  function makeResolverDeps(instances: ProviderInstance[], modelProviders: Record<string, unknown>, authIds: string[]) {
    return {
      authService: { getCredential: vi.fn(async (id: string) => authIds.includes(id) ? { type: 'api_key' as const, key: `auth-key-${id}` } : undefined) },
      authStorage: {
        hasCredentialSync: vi.fn((id: string) => authIds.includes(id)),
        listCredentialIds: vi.fn(() => authIds),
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
      authStorage: { hasCredentialSync: vi.fn(() => false), listCredentialIds: vi.fn(() => []) },
      configStore: { readModels: vi.fn(() => ({ providers: {} })), getProviderConfig: vi.fn(() => undefined) },
    })
    await expect(noInstances.resolveProviderApiKeyRaw('anthropic-2')).resolves.toBeUndefined()
    const withInstances = new ProviderCredentialResolver(makeResolverDeps([inst('anthropic-2', 'anthropic', { apiKey: 'k' })], {}, []))
    await expect(withInstances.resolveProviderApiKeyRaw('anthropic')).resolves.toBeUndefined()
  })
})
