/**
 * provider-config.test.ts — provider 配置读侧测试合并产物（同目录合并）。
 *
 * 成员节（外层 describe 逐字保留源文件）：
 * - provider 实例读侧判据回归（源 provider-instance-read-side.test.ts）
 * - provider-config-helper builtin 列表族（源 provider-config-helper-builtin-bundle.test.ts）
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/provider-config.test.ts
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { ProviderId, ProviderInstance } from '@taiji/shared'
import { buildProviderLabelIndex } from '@taiji/shared'
import { ProviderCredentialResolver, type ProviderCredentialResolverDeps } from '../auth/provider-credential-resolver.js'
import type { Credential } from '../auth/auth-storage.js'
import { ModelService } from '../model-service.js'
import type { IConfigStore } from '../ports/config.js'
import { listBuiltinProviders, listProviders } from '../provider-config-helper.js'
import {
  getBaseDefinitionModels,
  getInstanceVisibleModels,
  getMergedCatalogModels,
  getTaijiExtraTemplateModels,
  hasUsableInstanceApiKey,
  instanceCredentialEnvNames,
  isCommandCredentialValue,
  isTaijiExtraProvider,
  isUsableCredentialValue,
  readInstanceModelOverride,
} from '../provider-catalog.js'
import type { CatalogOverlayState, ExecutableOverlayState } from '../provider-catalog-refresh.js'
import type { ProviderModelMetadataConfig } from '../remote-config/remote-provider-metadata.js'

// 实例可见集口径（G8）的两个上游注入点：overlay 三态与远程元数据域缓存。vi.hoisted 供
// vi.mock 工厂引用，绕开真实数据目录 IO——overlay 注入用于证明「pi 内置 base 的实例集
// 不并入 overlay」，远程元数据注入用于验证附加段分支（model-quota-bundle 的 overlay 注入
// 同款形态）。缺省值 = 无 overlay / 无远程数据，其余用例的取数与不注入时一致。
// overlay 两条取数通道分开注入：overlayByProvider = 双缓存合并视图（展示），
// piOverlayByProvider = pi 自己落盘的 models-store（可执行集只认这份）——两份源各自刷新、
// 自刷缓存可以领先 pi store，同 id 实例的可执行集不得被领先条目放行。
const upstream = vi.hoisted(() => ({
  overlayByProvider: {} as Record<string, CatalogOverlayState>,
  piOverlayByProvider: {} as Record<string, ExecutableOverlayState>,
  metadata: undefined as ProviderModelMetadataConfig | undefined,
}))

vi.mock('../provider-catalog-refresh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-catalog-refresh.js')>()
  return {
    ...actual,
    getCatalogOverlayState: (providerId: string): CatalogOverlayState =>
      upstream.overlayByProvider[providerId] ?? { state: 'never-seen' },
    getPiVisibleOverlayState: (providerId: string): ExecutableOverlayState =>
      upstream.piOverlayByProvider[providerId] ?? { state: 'unavailable', cause: 'never-seen' },
  }
})

/** 展示侧三态 → pi 执行侧同义状态（两套判据已分开：展示态不再直接注入执行通道）。 */
function toPiOverlayState(state: CatalogOverlayState): ExecutableOverlayState {
  if (state.state === 'fresh') return state
  if (state.state === 'expired') return { state: 'stale', reason: 'older-than-snapshot' }
  return { state: 'unavailable', cause: 'never-seen' }
}

/** 两份源同态注入（overlay 对 pi 真的可见：pi 已刷新且自刷缓存不落后）。 */
function bothOverlays(providerId: string, state: CatalogOverlayState): void {
  upstream.overlayByProvider[providerId] = state
  upstream.piOverlayByProvider[providerId] = toPiOverlayState(state)
}

vi.mock('../remote-config/remote-provider-metadata.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-config/remote-provider-metadata.js')>()
  return { ...actual, loadProviderModelMetadata: () => upstream.metadata }
})

// builtin 列表族 mock（provider-config-helper 的 builtin 快照 / 远程模板双源）。
// override=false 时回退真实数据：本文件另有 read-side 测试依赖真实 builtin 快照；
// builtin 列表族两个外层 describe 的 hook 置 override=true 并持有可控 mock 值。
const builtinMock = vi.hoisted(() => ({
  providers: [] as unknown,
  override: false,
}))
vi.mock('../../generated/builtin-providers.json', async (importOriginal) => {
  const actual = await importOriginal<{ default: { providers: unknown } }>()
  return {
    default: {
      get providers() {
        return builtinMock.override ? builtinMock.providers : actual.default.providers
      },
    },
  }
})

const remoteMock = vi.hoisted(() => ({
  templates: [] as Array<{ id: string; name: string; remoteSource?: string }>,
  override: false,
}))
vi.mock('../remote-config/remote-provider-templates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-config/remote-provider-templates.js')>()
  return {
    ...actual,
    listRemoteProviderTemplates: () => (remoteMock.override ? remoteMock.templates : actual.listRemoteProviderTemplates()),
  }
})

const COMMAND_KEY = '!echo ATK_CMD_EXECUTED'

function instance(partial: { id: string; instanceOf: string } & Partial<Omit<ProviderInstance, 'id' | 'instanceOf'>>): ProviderInstance {
  return { ...partial, instanceOf: partial.instanceOf as ProviderId }
}

/** 期望值的独立投影（ProviderInfo.models 元素形状，与被测映射同字段集；断言用，不复用被测代码）。 */
function toProviderModelOf(m: { id: string; name?: string; api?: string; baseUrl?: string; reasoning?: boolean; input: string[]; contextWindow?: number; maxTokens?: number | null; thinkingLevelMap?: unknown; compat?: unknown }): Record<string, unknown> {
  return {
    id: m.id,
    name: m.name,
    api: m.api,
    baseUrl: m.baseUrl,
    reasoning: m.reasoning,
    input: m.input.filter((v): v is 'text' | 'image' => v === 'text' || v === 'image'),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens ?? undefined,
    thinkingLevelMap: m.thinkingLevelMap ?? undefined,
    compat: m.compat ?? undefined,
  }
}

function makeResolver(instances: ProviderInstance[]): ProviderCredentialResolver {
  const deps: ProviderCredentialResolverDeps = {
    authService: { getCredential: vi.fn(async () => undefined) },
    authStorage: { getAllSync: vi.fn(() => ({})) },
    configStore: {
      readModels: vi.fn(() => ({ providers: {} })),
      getProviderConfig: vi.fn(() => undefined),
    } as unknown as IConfigStore,
    instances: { listSync: () => instances },
  }
  return new ProviderCredentialResolver(deps)
}

describe('实例凭据形态判据（provider-catalog 单点）', () => {
  it('isCommandCredentialValue：仅字符串的 ! 前缀算 command 形态', () => {
    expect(isCommandCredentialValue(COMMAND_KEY)).toBe(true)
    expect(isCommandCredentialValue('!')).toBe(true)
    expect(isCommandCredentialValue('sk-plain')).toBe(false)
    expect(isCommandCredentialValue('$TEAM_KEY')).toBe(false)
    expect(isCommandCredentialValue('')).toBe(false)
    expect(isCommandCredentialValue(123)).toBe(false)
    expect(isCommandCredentialValue(undefined)).toBe(false)
  })

  it('hasUsableInstanceApiKey：非空字符串且非 command 形态；空白串与空串同判不算凭据（RX-01）', () => {
    expect(hasUsableInstanceApiKey('sk-plain')).toBe(true)
    expect(hasUsableInstanceApiKey('$TEAM_KEY')).toBe(true)
    expect(hasUsableInstanceApiKey('')).toBe(false)
    expect(hasUsableInstanceApiKey('   ')).toBe(false)
    expect(hasUsableInstanceApiKey(COMMAND_KEY)).toBe(false)
    expect(hasUsableInstanceApiKey(123)).toBe(false)
    expect(hasUsableInstanceApiKey(undefined)).toBe(false)
  })

  it('readInstanceModelOverride：非空数组生效；缺失 / 空数组 / 非数组 = 缺省', () => {
    const override = [{ id: 'only-model' }]
    expect(readInstanceModelOverride({ models: override })).toBe(override)
    expect(readInstanceModelOverride({ models: [] })).toBeUndefined()
    expect(readInstanceModelOverride({})).toBeUndefined()
    expect(readInstanceModelOverride({ models: 'garbage' as unknown as Array<Record<string, unknown>> })).toBeUndefined()
  })
})

describe('实例凭据引用名（pi 子进程出站 env 的按名放行名单）', () => {
  it('取启用实例的 apiKey 值的引用名并去重；停用实例、command 形态凭据、无凭据实例不取；headers 已移除出实例面（2026-12-04 设计修订）不产生引用名', () => {
    const names = instanceCredentialEnvNames([
      instance({ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }),
      instance({
        id: 'anthropic-2',
        instanceOf: 'anthropic',
        apiKey: 'sk-${ANTHROPIC_API_KEY}',
        // 存量 headers 键（读侧剥除后的残留形态）：不再是引用名来源（键已不在实例类型上，经
        // object 展开注入 = 文件里手改残留的同形态）
        ...({ headers: { 'X-Team': '$TEAM_ID', 'X-Static': 'v1' } } as object),
      }),
      instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: '$DISABLED_KEY', enabled: false }),
      instance({ id: 'anthropic-4', instanceOf: 'anthropic', apiKey: COMMAND_KEY }),
      instance({ id: 'anthropic-5', instanceOf: 'anthropic' }),
    ])
    expect(names).toEqual(new Set(['ANTHROPIC_API_KEY']))
    expect(instanceCredentialEnvNames([])).toEqual(new Set())
  })

  it('与凭据 resolver 同向：resolver 判已配置所用到的模板变量必在放行名单内', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-login-shell')
    try {
      const instances = [instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' })]
      const resolver = makeResolver(instances)
      await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({
        key: 'sk-ant-from-login-shell',
        source: 'instances',
        kind: 'api_key',
      })
      expect(instanceCredentialEnvNames(instances).has('ANTHROPIC_API_KEY')).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('凭据 resolver：command 形态与空白串读侧都不算凭据', () => {
  it('同步存在性与批量清单不含 command 形态实例；常规解析返 unsupported，回显返回原值', async () => {
    const resolver = makeResolver([
      instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY }),
      instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'sk-plain' }),
    ])

    expect(resolver.hasProviderCredential('anthropic-2')).toBe(false)
    expect(resolver.hasProviderCredential('anthropic-3')).toBe(true)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set(['anthropic-3']))

    await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ unsupported: 'command' })
    await expect(resolver.resolveProviderApiKeyRaw('anthropic-2')).resolves.toEqual({ apiKey: COMMAND_KEY, source: 'instances' })
  })

  it('command 形态命中即不降级低优先源（显式配置错误不被 models.json 残留静默接住）', async () => {
    const deps: ProviderCredentialResolverDeps = {
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: {
        readModels: vi.fn(() => ({ providers: { 'anthropic-2': { apiKey: 'models-json-key' } } })),
        getProviderConfig: vi.fn(() => ({ apiKey: 'models-json-key' })),
      } as unknown as IConfigStore,
      instances: { listSync: () => [instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY })] },
    }
    const resolver = new ProviderCredentialResolver(deps)
    await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ unsupported: 'command' })
  })

  it('空白串实例 apiKey → 同步存在性与批量清单都不算凭据（RX-01：空白串与空串同判，三源同口径）', () => {
    // 修复前 hasUsableInstanceApiKey 只拒 ''，'   ' 被判已配置（hasSync=true、进批量清单）
    // → K8 未配置门控被绕过。收窄为 trim 判定后与 models.json 源同口径。
    const resolver = makeResolver([
      instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: '   ' }),
      instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'sk-plain' }),
    ])
    expect(resolver.hasProviderCredential('anthropic-2')).toBe(false)
    expect(resolver.hasProviderCredential('anthropic-3')).toBe(true)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set(['anthropic-3']))
  })

  it('auth.json 空白串凭据（api_key key / oauth access）→ 同步存在性、批量清单、常规解析与回显都不算凭据（RX2-01：同步/异步同判据）', async () => {
    // 修复前同步形态走条目存在性（hasCredentialSync=true / listCredentialIds 含 id）——
    // 设置页判已配置/已连接、K8 门控放行，而解析返回 undefined（同步/异步口径分叉）。
    // 收口后同步判定读条目内容走 trim 门，四形态同结论：条目存在但 key 空白 = 无凭据。
    const deps: ProviderCredentialResolverDeps = {
      authService: { getCredential: vi.fn(async () => ({ type: 'api_key', key: '   ' }) as Credential) },
      authStorage: { getAllSync: vi.fn(() => ({ anthropic: { type: 'api_key', key: '   ' } }) as Record<string, Credential>) },
      configStore: {
        readModels: vi.fn(() => ({ providers: {} })),
        getProviderConfig: vi.fn(() => undefined),
      } as unknown as IConfigStore,
    }
    const resolver = new ProviderCredentialResolver(deps)
    expect(resolver.hasProviderCredential('anthropic')).toBe(false)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set())
    await expect(resolver.resolveProviderCredential('anthropic')).resolves.toBeUndefined()
    await expect(resolver.resolveProviderApiKeyRaw('anthropic')).resolves.toBeUndefined()

    // oauth access 同判：空白串 access 不当生效凭据（同步不算、readKey undefined；回显本就不出协议）
    const oauthResolver = new ProviderCredentialResolver({
      ...deps,
      authService: { getCredential: vi.fn(async () => ({ type: 'oauth', access: '  ', refresh: 'r', expires: 0 }) as Credential) },
      authStorage: { getAllSync: vi.fn(() => ({ anthropic: { type: 'oauth', access: '  ', refresh: 'r', expires: 0 } }) as Record<string, Credential>) },
    })
    expect(oauthResolver.hasProviderCredential('anthropic')).toBe(false)
    expect(oauthResolver.listCredentialBackedProviderIds()).toEqual(new Set())
    await expect(oauthResolver.resolveProviderCredential('anthropic')).resolves.toBeUndefined()
  })

  it('auth.json 条目 key 含前后空格但非全空白 → 仍算凭据（trim 只拒全空白，不误伤有效值）', () => {
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({ anthropic: { type: 'api_key', key: ' sk-abc ' } }) as Record<string, Credential>) },
      configStore: {
        readModels: vi.fn(() => ({ providers: {} })),
        getProviderConfig: vi.fn(() => undefined),
      } as unknown as IConfigStore,
    })
    expect(resolver.hasProviderCredential('anthropic')).toBe(true)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set(['anthropic']))
  })
})

describe('listProviders 实例行：凭据判定与模型集的读侧口径', () => {
  const configStore = {
    readModels: () => ({ providers: {} }),
    getEnabledModels: () => [],
    ensureProviderInWhitelist: () => {},
  } as unknown as IConfigStore

  function list(instances: ProviderInstance[]) {
    return listProviders(configStore, undefined, undefined, makeResolver([]), { listSync: () => instances })
  }

  /**
   * 按 id 取行（不用解构首行）：目录自 K8 起恒含附加段渠道定义行（opendesign），
   * 零实例场景下它就是第一行——首行解构会把定义行当实例行断言。
   */
  function rowOf(instances: ProviderInstance[], id: string) {
    return list(instances).find(row => row.id === id)!
  }

  /** anthropic 快照的两个真实模型：选择条目必须解析到 base 定义集。 */
  const ANTHROPIC_BASE = getBaseDefinitionModels('anthropic')
  const SELECTED = ANTHROPIC_BASE[0]!
  const UNSELECTED = ANTHROPIC_BASE[1]!

  it('显式 models override 存在即整表覆盖：实例模型集 = override 清单（不再是 base 快照的全部）；条目为模型选择，端点随 base 定义不随条目携带', () => {
    const row = rowOf([
      instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: SELECTED.id }] }),
    ], 'anthropic-2')
    expect(row.kind).toBe('instance')
    expect(row.models.map(m => m.id)).toEqual([SELECTED.id])
    // 2026-12-04 设计修订：override 条目不携带端点改写（store 读侧已剥除存量 baseUrl 键）
    expect(row.models[0].baseUrl).toBe(SELECTED.baseUrl)
  })

  it('选择条目以 base 完整定义为底折叠：只带 { id } 的选择也是完整模型（name / reasoning / input / context / maxTokens 等元数据不丢），同型字段条目值优先', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const row = rowOf([
        instance({
          id: 'anthropic-2',
          instanceOf: 'anthropic',
          apiKey: 'k',
          models: [{ id: SELECTED.id, name: 'Renamed by selection', contextWindow: 123456 }, { id: UNSELECTED.id, enabled: false }],
        }),
      ], 'anthropic-2')
      const [renamed, plain] = row.models
      // 条目覆盖的两个字段取条目值
      expect(renamed).toMatchObject({ id: SELECTED.id, name: 'Renamed by selection', contextWindow: 123456 })
      // 其余字段随 base 定义（TR-5：元数据不丢）
      expect(renamed).toMatchObject({ api: SELECTED.api, reasoning: SELECTED.reasoning, input: SELECTED.input, maxTokens: SELECTED.maxTokens ?? undefined })
      expect(renamed).not.toHaveProperty('enabled')
      // 只带 { id, enabled } 的选择 = base 完整定义 + 模型启停
      expect(plain).toEqual({ ...toProviderModelOf(UNSELECTED), enabled: false })
      // 类型错的选择值在 runtime 读侧忽略（字段保持 base 定义值；pi 侧由注册期结构校验裁决）
      const typed = rowOf([
        instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: SELECTED.id, input: 'text', contextWindow: 'huge' }] }),
      ], 'anthropic-2')
      expect(typed.models[0]).toMatchObject({ input: SELECTED.input, contextWindow: SELECTED.contextWindow })
    } finally {
      consoleWarn.mockRestore()
    }
  })

  it('选择条目 id 不在 base 定义集 → 丢弃该条 + 告警；全部丢弃视同缺省（继承 base 可执行集，与 pi 侧实例桥同一结论）', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ghostOnly = rowOf([
        instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: 'ghost-model' }] }),
      ], 'anthropic-2')
      expect(ghostOnly.models.map(m => m.id)).toEqual(ANTHROPIC_BASE.map(m => m.id))
      const partial = rowOf([
        instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: SELECTED.id }, { id: 'ghost-model' }] }),
      ], 'anthropic-2')
      expect(partial.models.map(m => m.id)).toEqual([SELECTED.id])
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('丢弃 1 of 2 个条目'))
    } finally {
      consoleWarn.mockRestore()
    }
  })

  it('override 含畸形条目（null / 缺 id / 非对象）→ 该实例单实例隔离：不出行，其余实例与 base 行照常（R5；pi 侧实例桥同样跳过注册）', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const healthy = instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'k3' })
      const base = instance({ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k0' })
      for (const malformed of [null, { api: 'anthropic-messages' }, 'garbage', []]) {
        const rows = list([
          instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [malformed] as unknown as ProviderInstance['models'] }),
          healthy,
          base,
        ])
        // 实例行按实例文件顺序追加（隔离行不出现在任何位置）：healthy 与同 id 首实例 base 行照常。
        // 首项 opendesign = K8 常驻的附加段定义行（零实例时不参与同 id 剔除）
        expect(rows.map(row => row.id)).toEqual(['opendesign', 'anthropic-3', 'anthropic'])
      }
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('含畸形条目'))
    } finally {
      consoleWarn.mockRestore()
    }
  })

  it('override 缺省 / 空数组：模型集 = base 模板快照', () => {
    const baseCount = rowOf([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' })], 'anthropic-2').models.length
    expect(baseCount).toBeGreaterThan(1)
    expect(rowOf([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [] })], 'anthropic-2').models.length).toBe(baseCount)
  })

  it('command 形态凭据的实例不显示已配置（与 pi 侧实例桥读侧拒绝不注册同一结论）', () => {
    const row = rowOf([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY })], 'anthropic-2')
    expect(row.apiKeySet).toBe(false)
    expect(row.authMethod).toBeUndefined()
    expect(row.status).toBe('not_configured')
  })

  it('custom 条目 apiKey 为空白串/非字符串 → 行不标已配置（RX2-02：!!config.apiKey 收窄为 trim 非空字符串判定，与 catalog 同判）', () => {
    // 修复前宽松 truthy（!!config.apiKey）把空白串与对象形态误判已配置（apiKeySet=true /
    // status=connected），而 resolver 判无凭据（显示 ≠ 生效：额度拉取 / 连接测试 / zcode
    // 镜像都按无凭据处理）。收窄后与 catalog 路径（F-G2-3）同一表达式。enabled 不在此门控
    // （custom 行 deriveEnabled 不看凭据），不断言。
    const store = {
      readModels: () => ({
        providers: {
          'my-blank': { apiKey: '   ', name: 'My Blank' },
          'my-obj': { apiKey: { stolen: 1 }, name: 'My Obj' },
          'my-valid': { apiKey: 'sk-real', name: 'My Valid' },
        },
      }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const rows = listProviders(store, undefined, undefined, makeResolver([]), { listSync: () => [] })
    const blank = rows.find(r => r.id === 'my-blank')!
    expect(blank.kind).toBe('custom')
    expect(blank.apiKeySet).toBe(false)
    expect(blank.status).toBe('not_configured')
    const obj = rows.find(r => r.id === 'my-obj')!
    expect(obj.apiKeySet).toBe(false)
    expect(obj.status).toBe('not_configured')
    // 对照：有效凭据仍判已配置（收窄不误伤）
    const valid = rows.find(r => r.id === 'my-valid')!
    expect(valid.apiKeySet).toBe(true)
    expect(valid.status).toBe('connected')
  })
})

describe('实例可见模型集（G8：runtime 读侧取数单点 getInstanceVisibleModels，口径 = pi 侧实例注册形态）', () => {
  const BASE = 'anthropic'
  const OVERLAY_MODEL = {
    id: 'g8-overlay-new-model',
    name: 'Claude Overlay New',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
  }
  /** base 行要出现在目录里需凭据源命中（auth.json keys ∪ models.json keys）——这里用 auth.json id 源。 */
  const configStore = {
    readModels: () => ({ providers: {} }),
    getEnabledModels: () => [],
    ensureProviderInWhitelist: () => {},
  } as unknown as IConfigStore
  const authStorage = { listCredentialIds: () => [BASE] } as unknown as Parameters<typeof listProviders>[1]

  function rows(instances: ProviderInstance[]) {
    return listProviders(configStore, authStorage, undefined, makeResolver(instances), { listSync: () => instances })
  }
  const rowOf = (instances: ProviderInstance[], id: string) => rows(instances).find(row => row.id === id)

  beforeEach(() => {
    upstream.overlayByProvider = {}
    upstream.piOverlayByProvider = {}
    upstream.metadata = undefined
  })

  it('取数单点按注册形态分型：同 id 实例 = pi 可见源合并（快照 ⊕ pi models-store overlay）；后缀实例 = 编译期定义集；非快照成员 = 空集', () => {
    const snapshotIds = getMergedCatalogModels(BASE)?.models.map(m => m.id) ?? []
    expect(getBaseDefinitionModels(BASE).map(m => m.id)).toEqual(snapshotIds)
    expect(getInstanceVisibleModels(instance({ id: BASE, instanceOf: BASE })).map(m => m.id)).toEqual(snapshotIds)
    expect(getInstanceVisibleModels(instance({ id: 'anthropic-2', instanceOf: BASE })).map(m => m.id)).toEqual(snapshotIds)
    expect(getInstanceVisibleModels(instance({ id: 'my-router', instanceOf: 'not-a-catalog-provider' }))).toEqual([])

    bothOverlays(BASE, { state: 'fresh', models: [OVERLAY_MODEL] })
    // 同 id：pi 侧省略 models = 真继承（内置目录 ⊕ pi.dev 目录 ⊕ models.json）→ overlay 模型进集
    expect(getInstanceVisibleModels(instance({ id: BASE, instanceOf: BASE })).map(m => m.id)).toContain(OVERLAY_MODEL.id)
    // 后缀：pi 侧显式携带内置快照 → overlay 不进集（基础取数点也不并入）
    expect(getInstanceVisibleModels(instance({ id: 'anthropic-2', instanceOf: BASE })).map(m => m.id)).toEqual(snapshotIds)
    expect(getBaseDefinitionModels(BASE).map(m => m.id)).toEqual(snapshotIds)
  })

  it('自刷缓存领先 pi store（own-only 领先条目）不计入同 id 实例的可执行集：pi 侧未落盘就不算能跑', () => {
    const LEADING = { ...OVERLAY_MODEL, id: 'g8-own-only-leading-model' }
    // 展示合并视图（快照 ⊕ 新者胜）：自刷缓存 fresh、pi store 从未见过 → 合并视图含该模型
    upstream.overlayByProvider[BASE] = { state: 'fresh', models: [LEADING] }
    upstream.piOverlayByProvider[BASE] = { state: 'unavailable', cause: 'never-seen' }
    const mergedIds = getMergedCatalogModels(BASE)?.models.map(m => m.id) ?? []
    expect(mergedIds).toContain(LEADING.id)

    const snapshotIds = mergedIds.filter(id => id !== LEADING.id)
    const first = instance({ id: BASE, instanceOf: BASE, apiKey: 'k' })
    // pi 执行侧的可执行集只认 pi 自己落盘的 models-store：领先条目不得放行（放行即 set_model
    // 报 Model not found，而 allowNetwork:false 的按需刷新救不回来）
    expect(getInstanceVisibleModels(first).map(m => m.id)).toEqual(snapshotIds)
    expect(getInstanceVisibleModels(first).map(m => m.id)).not.toContain(LEADING.id)
    // 实例行模型集 = 缺省继承 → 同一可执行集（合并视图那个含 LEADING 的集合只作 base 行展示数据，
    // 同 id 实例行一旦存在就取代 base 行，选择器上不会出现切不过去的模型）
    expect(rowOf([first], BASE)?.models.map(m => m.id)).toEqual(snapshotIds)

    // 对照：pi store 追上后同一模型即入可执行集（恢复路径 = pi 自己的目录刷新 / 重开会话）
    upstream.piOverlayByProvider[BASE] = { state: 'fresh', models: [LEADING] }
    expect(getInstanceVisibleModels(first).map(m => m.id)).toContain(LEADING.id)
  })

  it('pi.dev 目录 overlay 独有的模型：后缀实例行不含（pi 只注册内置快照）；同 id 实例行必含（pi 侧真继承，少报即显示 ≠ 生效）', () => {
    bothOverlays(BASE, { state: 'fresh', models: [OVERLAY_MODEL] })
    const mergedIds = getMergedCatalogModels(BASE)?.models.map(m => m.id) ?? []
    const snapshotIds = mergedIds.filter(id => id !== OVERLAY_MODEL.id)
    const suffix = instance({ id: 'anthropic-2', instanceOf: BASE, apiKey: 'k' })
    const first = instance({ id: BASE, instanceOf: BASE, apiKey: 'k' })

    const baseRow = rowOf([suffix], BASE)
    const suffixRow = rowOf([suffix], 'anthropic-2')
    expect(baseRow?.kind).toBe('catalog')
    // base provider 自身的 overlay 模型由 pi 自己的 withRemoteCatalog 合并，在 base 上真的可执行
    expect(baseRow?.models.map(m => m.id)).toContain(OVERLAY_MODEL.id)
    // 后缀实例侧：pi 只注册内置快照 → runtime 不得多报
    expect(suffixRow?.models.map(m => m.id)).toEqual(snapshotIds)
    expect(suffixRow?.models.map(m => m.id)).not.toContain(OVERLAY_MODEL.id)

    // 同 id 首实例接管 base 行（R3 同 id 撞名守卫）：pi 侧继承 base 组合定义 → overlay 模型同属实例可执行集
    const firstRow = rows([first]).find(row => row.id === BASE)!
    expect(firstRow.kind).toBe('instance')
    expect(firstRow.models.map(m => m.id)).toEqual(mergedIds)
    expect(firstRow.models.map(m => m.id)).toContain(OVERLAY_MODEL.id)
  })

  it('overlay expired / never-seen / pi store 损坏：后缀恒 = 内置快照；同 id 展示集按快照兜底', () => {
    const snapshotIds = getMergedCatalogModels(BASE)?.models.map(m => m.id) ?? []
    for (const state of [{ state: 'expired' as const }, { state: 'never-seen' as const }]) {
      bothOverlays(BASE, state)
      expect(rowOf([instance({ id: 'anthropic-2', instanceOf: BASE, apiKey: 'k' })], 'anthropic-2')?.models.map(m => m.id)).toEqual(snapshotIds)
      const firstRow = rows([instance({ id: BASE, instanceOf: BASE, apiKey: 'k' })]).find(row => row.id === BASE)!
      expect(firstRow.models.map(m => m.id)).toEqual(snapshotIds)
    }
    // pi store 损坏 = 与「无条目」同处置：无从判定 → 展示按快照兜底（裁决侧 pass-through，见
    // pi-provider-store adjudicateInstanceDefault 的默认模型裁定用例）
    upstream.overlayByProvider[BASE] = { state: 'never-seen' }
    upstream.piOverlayByProvider[BASE] = { state: 'unavailable', cause: 'corrupt' }
    expect(getInstanceVisibleModels(instance({ id: BASE, instanceOf: BASE })).map(m => m.id)).toEqual(snapshotIds)
  })

  it('显式 models override 整表覆盖：实例行只有 override 清单；可选 id = 内置快照集（pi.dev overlay 独有模型不在实例可选集内）', () => {
    bothOverlays(BASE, { state: 'fresh', models: [OVERLAY_MODEL] })
    const snapshotModelId = getMergedCatalogModels(BASE)!.models.find(m => m.id !== OVERLAY_MODEL.id)!.id
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // overlay 独有模型在实例上没有注册来源 → 折叠不到 → 丢弃 + warn（实例桥同一折叠策略）
      expect(rowOf(
        [instance({ id: 'anthropic-2', instanceOf: BASE, apiKey: 'k', models: [{ id: OVERLAY_MODEL.id }, { id: snapshotModelId }] })],
        'anthropic-2',
      )?.models.map(m => m.id)).toEqual([snapshotModelId])
    } finally {
      consoleWarn.mockRestore()
    }
    // 快照模型（= pi 侧注册的模型）照常可选
    const row = rowOf(
      [instance({ id: 'anthropic-2', instanceOf: BASE, apiKey: 'k', models: [{ id: snapshotModelId }] })],
      'anthropic-2',
    )
    expect(row?.models.map(m => m.id)).toEqual([snapshotModelId])
  })

  it('同 id 实例的 override 折叠集仍是 base 定义集（不含 overlay）：条目是模型选择、只能从定义折叠，taiji 两侧同丢；只有缺省才吃继承集', () => {
    bothOverlays(BASE, { state: 'fresh', models: [OVERLAY_MODEL] })
    const snapshotModelId = getMergedCatalogModels(BASE)!.models.find(m => m.id !== OVERLAY_MODEL.id)!.id
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const row = rowOf(
        [instance({ id: BASE, instanceOf: BASE, apiKey: 'k', models: [{ id: OVERLAY_MODEL.id }, { id: snapshotModelId }] })],
        BASE,
      )
      expect(row?.models.map(m => m.id)).toEqual([snapshotModelId])
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('丢弃 1 of 2 个条目'))
      // 文案指向「定义集」（折叠基准）而非「可见集」：同 id 实例的可见集恰含该 id，说「不在
      // 可见模型集内」会与设置页能选到它的事实相背（C-proc-21：错误信息指向恢复动作）
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('id 不在 base 定义集内'))
    } finally {
      consoleWarn.mockRestore()
    }
    // 全部丢弃 = 视同缺省 → 走同 id 继承集（pi 侧同样回落真继承，overlay 模型随即可执行）
    const fallbackRow = rowOf([instance({ id: BASE, instanceOf: BASE, apiKey: 'k', models: [{ id: 'ghost-model' }] })], BASE)
    expect(fallbackRow?.models.map(m => m.id)).toContain(OVERLAY_MODEL.id)
  })

  it('附加段实例（opendesign）：实例行 = 模板 ⊕ 远程元数据（远程追加模型入集、下线模型出集、缺省字段补齐）', () => {
    const templateIds = getTaijiExtraTemplateModels('opendesign').map(m => String(m.id))
    expect(templateIds.length).toBeGreaterThan(1)
    expect(getBaseDefinitionModels('opendesign').map(m => m.id)).toEqual(templateIds)

    const firstTemplateId = templateIds[0]
    upstream.metadata = {
      version: 1,
      providers: [{ id: 'opendesign', models: [{ id: 'remote-added-model', contextWindow: 123456 }], removeModels: [firstTemplateId] }],
    }
    const row = rowOf([instance({ id: 'opendesign-2', instanceOf: 'opendesign', apiKey: 'k' })], 'opendesign-2')
    expect(row?.models.map(m => m.id)).toEqual([...templateIds.slice(1), 'remote-added-model'])
    expect(row?.models.at(-1)).toMatchObject({
      id: 'remote-added-model',
      name: 'remote-added-model',
      reasoning: false,
      input: ['text'],
      contextWindow: 123456,
    })
  })
})

describe('实例展示名解析四态（K2 存量兼容读：别名视同缺省的条件）', () => {
  const configStore = {
    readModels: () => ({ providers: {} }),
    getEnabledModels: () => [],
    ensureProviderInWhitelist: () => {},
  } as unknown as IConfigStore

  function list(instances: ProviderInstance[]) {
    return listProviders(configStore, undefined, undefined, makeResolver([]), { listSync: () => instances })
  }

  /** 按 id 取行（K8 起目录恒含 opendesign 定义行，首行解构不再对应被测实例）。 */
  function rowOf(instances: ProviderInstance[], id: string) {
    return list(instances).find(row => row.id === id)!
  }

  it('别名 = base 快照模板名（旧版 bug 产物）→ 视同缺省走编号派生（判等对象是模板名不是 instanceOf id）', () => {
    const row = rowOf([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', name: 'Anthropic' })], 'anthropic-2')
    expect(row.name).toBe('Anthropic-2')
  })

  it('别名空白（空串 / 全空白）→ 视同缺省走编号派生（?? 对空串不回落的旧行为新修）', () => {
    expect(rowOf([instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'k', name: '' })], 'anthropic-3')?.name).toBe('Anthropic-3')
    expect(rowOf([instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'k', name: '   ' })], 'anthropic-3')?.name).toBe('Anthropic-3')
  })

  it('别名正常自定义（非空白且 ≠ 模板名）→ 用别名（展示名不派生）', () => {
    const row = rowOf([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', name: 'My Team Key' })], 'anthropic-2')
    expect(row.name).toBe('My Team Key')
  })

  it('首实例（id = instanceOf）无别名 → base 模板名（派生规则本体不变：首实例无后缀）', () => {
    const row = rowOf([instance({ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' })], 'anthropic')
    expect(row.kind).toBe('instance')
    expect(row.name).toBe('Anthropic')
  })

  it('别名前后空白（trim 后合法）→ 展示名 = trim 后别名，与真名行在标签层碰撞消歧（F-G2-2）', () => {
    // 读侧派生 trim（修复前返回未 trim 原值 ' Anthropic '，前导空白参与标签碰撞判定失效）。
    // 文件零改写：trim 只在返回值，instance.name 落盘不动。
    // base 用 opendesign（模板名 'OpenDesign' ≠ 别名 'Anthropic'）：避开 K2「别名 = 模板名
    // 视同缺省」分支——若用 anthropic，trim 后恰撞模板名会走编号派生，trim 语义被掩盖。
    const configStoreWithRealNameRow = {
      readModels: () => ({ providers: { 'my-key': { apiKey: 'k', name: 'Anthropic' } } }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const rows = listProviders(configStoreWithRealNameRow, undefined, undefined, makeResolver([]), {
      listSync: () => [instance({ id: 'opendesign-2', instanceOf: 'opendesign', apiKey: 'k', name: ' Anthropic ' })],
    })
    const instanceRow = rows.find(r => r.id === 'opendesign-2')!
    expect(instanceRow.name).toBe('Anthropic')
    // 标签层：trim 归一后两行同名（真名 custom 行 vs 空白变体实例行）→ 都带消歧后缀
    const labels = buildProviderLabelIndex(rows)
    expect(labels.get(instanceRow.id)).toBe('Anthropic (opendesign-2)')
    expect(labels.get('my-key' as ProviderId)).toBe('Anthropic (my-key)')
  })
})

describe('taijiExtra 附加段渠道定义行（K8/G7：内建常驻、首实例抑制、删除后回归）', () => {
  const BASE = 'opendesign'
  const configStore = {
    readModels: () => ({ providers: {} }),
    getEnabledModels: () => [],
    ensureProviderInWhitelist: () => {},
  } as unknown as IConfigStore

  /** 凭据 resolver 桩：listProviders 的 apiKeySet 只消费批量清单一个成员。 */
  function resolverWith(credentialIds: string[]) {
    return {
      hasProviderCredential: () => false,
      listCredentialBackedProviderIds: () => new Set(credentialIds),
      resolveProviderCredential: async () => undefined,
      resolveProviderApiKeyRaw: async () => undefined,
      resolveProviderBaseUrl: () => undefined,
    } as unknown as Parameters<typeof listProviders>[3]
  }

  function rows(instances: ProviderInstance[], credentialIds: string[] = []) {
    const authStorage = { listCredentialIds: () => credentialIds } as unknown as Parameters<typeof listProviders>[1]
    return listProviders(configStore, authStorage, undefined, resolverWith(credentialIds), { listSync: () => instances })
  }
  const rowOf = (instances: ProviderInstance[], id: string, credentialIds: string[] = []) =>
    rows(instances, credentialIds).find(row => row.id === id)

  it('零实例：定义行常驻（kind=catalog、apiKeySet=false、enabled=false），不依赖用户首实例', () => {
    const row = rowOf([], BASE)
    expect(row).toBeDefined()
    expect(row!.kind).toBe('catalog')
    expect(row!.name).toBe('OpenDesign')
    expect(row!.apiKeySet).toBe(false)
    expect(row!.status).toBe('not_configured')
    // 未配置门控：两条派生链（model-service 的 aggregateModels / 路由候选）都判
    // enabled !== false，故模型不进 model.list、渠道不进路由候选（实测断言在 T6 scenario）
    expect(row!.enabled).toBe(false)
    // F2 标记：常驻定义行占位（renderer 据此隐藏启停/移除两个无效动作）
    expect(row!.builtinDefinitionRow).toBe(true)
    // 模型集仍是模板集（行内可预览，只是不参与选择；已接入计数不认它——F1 判据走 enabled）
    expect(row!.models.length).toBe(getTaijiExtraTemplateModels(BASE).length)
  })

  it('配置凭据后同一 id 转为已配置启用（同一行无缝转换，不是另一行）', () => {
    const row = rowOf([], BASE, [BASE])
    expect(row!.kind).toBe('catalog')
    expect(row!.apiKeySet).toBe(true)
    expect(row!.status).toBe('connected')
    expect(row!.enabled).toBe(true)
    // F2：同一行无缝转正，占位标记消失
    expect(row!.builtinDefinitionRow).toBeUndefined()
  })

  it('首实例（id = base id）在位：定义行被既有同 id 守卫抑制，只剩实例行（零新守卫）', () => {
    const first = instance({ id: BASE, instanceOf: BASE, apiKey: 'k' })
    const all = rows([first])
    const baseRows = all.filter(row => row.id === BASE)
    expect(baseRows).toHaveLength(1)
    expect(baseRows[0]!.kind).toBe('instance')
    expect(baseRows[0]!.instanceOf).toBe(BASE)
  })

  it('首实例删除（后缀实例仍在）：定义行回归未配置禁用态，后缀实例行不受影响', () => {
    const suffix = instance({ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k2' })
    const before = rows([instance({ id: BASE, instanceOf: BASE, apiKey: 'k' }), suffix])
    expect(before.filter(row => row.id === BASE)[0]!.kind).toBe('instance')

    // 删除首实例 = 实例清单里不再有该条（runtime 读侧每次现读盘）
    const after = rows([suffix])
    const row = after.find(r => r.id === BASE)
    expect(row!.kind).toBe('catalog')
    expect(row!.apiKeySet).toBe(false)
    expect(row!.enabled).toBe(false)
    // 后缀实例行保留且 instanceOf 仍指向 base（徽章解析对象稳定）
    const suffixRow = after.find(r => r.id === `${BASE}-2`)
    expect(suffixRow!.kind).toBe('instance')
    expect(suffixRow!.instanceOf).toBe(BASE)
    expect(suffixRow!.name).toBe('OpenDesign-2')
  })

  it('快照 taijiExtra 判据单点消费：opendesign 经 isTaijiExtraProvider 认定为附加段，定义行随之常驻', () => {
    expect(isTaijiExtraProvider(BASE)).toBe(true)
    expect(rowOf([], BASE)?.kind).toBe('catalog')
  })

  it('taijiExtra 条目 apiKey 为非字符串（非空对象）→ 不算凭据，门控仍生效、模板模型不进 model.list（F-G2-3）', () => {
    // models.json 手工编辑产物：宽松 truthy 判定（!!override?.apiKey）会把对象误判已配置，
    // 未配置门控被绕过 → enabled=true、模板模型进 model.list、选中发请求必败。收窄为
    // 「非空字符串才算凭据」后门控不受畸形 apiKey 影响。
    const maliciousStore = {
      readModels: () => ({ providers: { [BASE]: { apiKey: { stolen: 'object' } } } }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const all = listProviders(maliciousStore, undefined, undefined, resolverWith([]), { listSync: () => [] })
    const row = all.find(r => r.id === BASE)!
    expect(row.kind).toBe('catalog')
    expect(row.apiKeySet).toBe(false)
    expect(row.status).toBe('not_configured')
    expect(row.enabled).toBe(false)
    // model.list 聚合链（两条派生链判 enabled !== false）：门控行的模板模型不进选择集
    const modelService = new ModelService({} as ConstructorParameters<typeof ModelService>[0])
    modelService.setServices(
      {} as Parameters<ModelService['setServices']>[0],
      { getScopedModels: (): string[] => [] } as Parameters<ModelService['setServices']>[1],
      {} as Parameters<ModelService['setServices']>[2],
    )
    const modelList = modelService.aggregateModelsWithScoped(all, [])
    expect(modelList.some(m => m.providerId === BASE)).toBe(false)
  })

  it('models.json override 的合法字符串 apiKey → 算凭据（正向对照，pin 住 hasUsableStoredApiKey 的放行半边）', () => {
    // F-G2-3/RX2-02 锁的是畸形形态的拒绝半边；本条锁正向：合法字符串 apiKey 仍算凭据
    // （apiKeySet=true/connected/enabled）——若收口误伤合法值（trim 后非空的字符串被拒），
    // 或删掉收口行（回归宽松 truthy）导致本用例反向波动，都应在此变红。
    const store = {
      readModels: () => ({ providers: { [BASE]: { apiKey: 'sk-normal-key' } } }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const all = listProviders(store, undefined, undefined, resolverWith([]), { listSync: () => [] })
    const row = all.find(r => r.id === BASE)!
    expect(row.kind).toBe('catalog')
    expect(row.apiKeySet).toBe(true)
    expect(row.status).toBe('connected')
    expect(row.enabled).toBe(true)
  })

  it('taijiExtra 条目 apiKey 为空白串（手改 models.json 产物）→ 生产 resolver 判不算凭据，门控仍生效（RX-01）', () => {
    // F-G2-3 用例锁的是对象形态且用空集桩 resolver；本条用真实 ProviderCredentialResolver
    // 锁生产路径：修复前 isUsableApiKey 只拒 ''，'   ' 进批量清单 → apiKeySet=true /
    // status=connected / enabled=true，K8 未配置门控被绕过。空白串收窄为 trim 判定后
    // 批量清单为空，门控与对象形态同结论。
    const whitespaceStore = {
      readModels: () => ({ providers: { [BASE]: { apiKey: '   ' } } }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: {
        readModels: () => ({ providers: { [BASE]: { apiKey: '   ' } } }),
        getProviderConfig: () => ({ apiKey: '   ' }),
      } as unknown as IConfigStore,
    })
    // 生产批量清单（apiKeySet 的数据源）：空白串不进有凭据集合
    expect(resolver.hasProviderCredential(BASE)).toBe(false)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set())
    const all = listProviders(whitespaceStore, undefined, undefined, resolver, { listSync: () => [] })
    const row = all.find(r => r.id === BASE)!
    expect(row.kind).toBe('catalog')
    expect(row.apiKeySet).toBe(false)
    expect(row.status).toBe('not_configured')
    expect(row.enabled).toBe(false)
  })

  it('auth.json 空白 key 条目经同步判定 → 不进批量清单，K8 门控不放行（RX2-01：同步/异步同判据）', () => {
    // 修复前同步形态走条目存在性：auth.json {opendesign:{type:'api_key',key:'   '}} →
    // 批量清单含 id → apiKeySet=true / enabled=true，K8 未配置门控被绕过，而同一
    // resolver 的解析返回 undefined。收口后同步判定读条目内容走 trim 门，与 RX-01
    // 的 models.json 空白串用例同结论。
    const blankAuthResolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({ [BASE]: { type: 'api_key', key: '   ' } }) as Record<string, Credential>) },
      configStore: {
        readModels: () => ({ providers: {} }),
        getProviderConfig: () => undefined,
      } as unknown as IConfigStore,
    })
    expect(blankAuthResolver.hasProviderCredential(BASE)).toBe(false)
    expect(blankAuthResolver.listCredentialBackedProviderIds()).toEqual(new Set())
    const row = listProviders(configStore, undefined, undefined, blankAuthResolver, { listSync: () => [] }).find(r => r.id === BASE)!
    expect(row.apiKeySet).toBe(false)
    expect(row.status).toBe('not_configured')
    expect(row.enabled).toBe(false)

    // oauth 空白 access 同判（oauth access 与 api key 都是 trim 非空才算凭据）
    const blankOauthResolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({ [BASE]: { type: 'oauth', access: '  ', refresh: 'r', expires: 0 } }) as Record<string, Credential>) },
      configStore: {
        readModels: () => ({ providers: {} }),
        getProviderConfig: () => undefined,
      } as unknown as IConfigStore,
    })
    const oauthRow = listProviders(configStore, undefined, undefined, blankOauthResolver, { listSync: () => [] }).find(r => r.id === BASE)!
    expect(oauthRow.apiKeySet).toBe(false)
    expect(oauthRow.enabled).toBe(false)
  })
})

describe('凭据可用性判据三源对拍（trim 门共享原语 isUsableCredentialValue）', () => {
  const BASE = 'opendesign'
  // 同一输入矩阵打三源公共面：resolver isUsableApiKey 与 helper hasUsableStoredApiKey 是
  // 私有函数，经各自公共投影观察（auth.json / 实例源桩清空，投影值只由 models.json trim
  // 门决定）；catalog hasUsableInstanceApiKey 导出直调。历史形态：trim 门曾三处各写一份、
  // 「三源同判据」注释互引，一处收紧另两处忘改无红灯——收编共享原语后本组对拍防回归
  // （对拍语义：resolver/helper 全矩阵同输出，catalog 唯 command 形态额外 false）。
  const MATRIX: ReadonlyArray<{ label: string; value: unknown; usable: boolean }> = [
    { label: '空串（schema 违规）', value: '', usable: false },
    { label: '空白串（手改产物）', value: '   ', usable: false },
    { label: '合法字符串 key', value: 'sk-normal-key', usable: true },
    { label: 'command 形态（! 前缀）', value: COMMAND_KEY, usable: true },
    { label: '数字（手改产物）', value: 42, usable: false },
    { label: 'null', value: null, usable: false },
    { label: 'undefined（缺失）', value: undefined, usable: false },
    { label: '非空对象（手改产物）', value: { stolen: 'object' }, usable: false },
  ]

  /** resolver isUsableApiKey 投影：hasProviderCredential = auth.json(空) ∪ 实例(空) ∪ models.json trim 门。 */
  function resolverModelsJsonUsable(value: unknown): boolean {
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: {
        readModels: () => ({ providers: { [BASE]: { apiKey: value } } }),
        getProviderConfig: () => ({ apiKey: value }),
      } as unknown as IConfigStore,
    })
    return resolver.hasProviderCredential(BASE)
  }

  /** helper hasUsableStoredApiKey 投影：catalog 行 apiKeySet = 凭据批量清单(空) ∪ 本判定。 */
  function helperStoredApiKeyUsable(value: unknown): boolean {
    const store = {
      readModels: () => ({ providers: { [BASE]: { apiKey: value } } }),
      getEnabledModels: () => [],
      ensureProviderInWhitelist: () => {},
    } as unknown as IConfigStore
    const stubResolver = {
      hasProviderCredential: () => false,
      listCredentialBackedProviderIds: () => new Set<string>(),
      resolveProviderCredential: async () => undefined,
      resolveProviderApiKeyRaw: async () => undefined,
      resolveProviderBaseUrl: () => undefined,
    } as unknown as Parameters<typeof listProviders>[3]
    const row = listProviders(store, undefined, undefined, stubResolver, { listSync: () => [] }).find(r => r.id === BASE)!
    return row.apiKeySet
  }

  it('共享原语：纯 trim 门，全矩阵与 resolver / helper 投影同输出', () => {
    for (const { value, usable } of MATRIX) {
      expect(isUsableCredentialValue(value)).toBe(usable)
      expect(resolverModelsJsonUsable(value)).toBe(usable)
      expect(helperStoredApiKeyUsable(value)).toBe(usable)
    }
  })

  it('catalog 版 = 原语 ∧ 非 command：全矩阵同输出，唯 command 形态额外 false（实例注册面语义，不并入原语）', () => {
    for (const { value, usable } of MATRIX) {
      const isCommand = typeof value === 'string' && value.startsWith('!')
      expect(hasUsableInstanceApiKey(value)).toBe(isCommand ? false : usable)
    }
    // command 维度只属实例注册面（实例桥读侧拒绝不注册）；models.json / auth.json /
    // catalog 源不存在该维度——本条把三源间唯一语义分歧点钉在 command 形态上。
    expect(hasUsableInstanceApiKey(COMMAND_KEY)).toBe(false)
    expect(resolverModelsJsonUsable(COMMAND_KEY)).toBe(true)
    expect(helperStoredApiKeyUsable(COMMAND_KEY)).toBe(true)
  })
})

// ======================================================================
// ← provider-config-helper-builtin-bundle.test.ts（builtin 列表族）
// ======================================================================

describe('provider-config-helper-builtin-malformed', () => {
  beforeEach(() => {
    builtinMock.providers = []
    builtinMock.override = true
    remoteMock.templates = []
    remoteMock.override = true
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    builtinMock.override = false
    remoteMock.override = false
    vi.restoreAllMocks()
  })
  /**
   * listBuiltinProviders 畸形快照降级分支测试（S-15 补口）。
   *
   * builtin-providers.json 是生成物（gen-builtin-providers.mjs），畸形（非数组 / 条目缺
   * id/name）= 全部内置 provider 静默消失的降级面——guard 必须返回空列表而非 throw
   * （内置模板是增强能力，坏了不能拖垮 Settings），且降级必须带 console.warn（静默消失
   * 不可排查）。
   */

  describe('listBuiltinProviders 畸形快照降级（浅校验 guard）', () => {
    it('providers 非数组 → 返回空列表不抛 + warn 指明形态', () => {
      builtinMock.providers = { length: 3 } // 形似数组的对象（生成物损坏形态）
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (providers is not an array), falling back to empty list',
      )
    })

    it('条目缺 id/name → 返回空列表不抛 + warn 指明缺字段', () => {
      builtinMock.providers = [
        { id: 'ok-provider', name: 'OK' },
        { id: 'broken' }, // 缺 name
      ]
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (provider missing id/name), falling back to empty list',
      )
    })

    it('条目为 null（JSON 显式 null 元素）→ 同样降级空列表', () => {
      builtinMock.providers = [null]
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (provider missing id/name), falling back to empty list',
      )
    })

    it('正常数组 → 原样返回（对照：guard 不误伤合法快照）', () => {
      const valid = [
        { id: 'opencode-go', name: 'OpenCode Go', api: 'opencode' },
      ]
      builtinMock.providers = valid
      expect(listBuiltinProviders()).toEqual(valid)
      expect(console.warn).not.toHaveBeenCalled()
    })
  })
})

// ======================================================================
// ← provider-config-helper-remote-dedupe.test.ts
// ======================================================================

describe('provider-config-helper-remote-dedupe', () => {
  beforeEach(() => {
    builtinMock.providers = []
    builtinMock.override = true
    remoteMock.templates = []
    remoteMock.override = true
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    builtinMock.override = false
    remoteMock.override = false
    vi.restoreAllMocks()
  })
  /**
   * listBuiltinProviders 双源拼接的 id 去重判据测试（dmg-r3-4）。
   *
   * 返回列表 = pi catalog 快照段 ∪ taiji 远程清单段，判据 = id 唯一。远程条目带
   * remoteSource 标记（「参与远程模型热更新」的唯一判据），复用 pi catalog id 会让该
   * catalog provider 被误标 remoteSource、模型被远程清单覆盖，且模板选择器渲染出同 id
   * 两张卡片（data-testid 撞名）——属配置错误，必须跳过并 warn 留痕而非静默重复。
   */

  describe('listBuiltinProviders 远程段拼接 id 去重', () => {
    it('远程条目复用 pi catalog id → 该 id 只出现一次（保留 catalog 段条目）+ warn 留痕', () => {
      builtinMock.providers = [
        { id: 'opencode-go', name: 'OpenCode Go', api: 'opencode' },
        { id: 'zhipu', name: 'Zhipu' },
      ]
      remoteMock.templates = [
        { id: 'opencode-go', name: 'Remote Hijack', remoteSource: 'opencode-go' },
        { id: 'taiji-relay', name: 'Relay', remoteSource: 'taiji-relay' },
      ]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['opencode-go', 'zhipu', 'taiji-relay'])
      // 保留的是 catalog 段条目：不带 remoteSource 标记，不参与热更新
      expect(list.find((p) => p.id === 'opencode-go')).toMatchObject({ name: 'OpenCode Go' })
      expect(list.find((p) => p.id === 'opencode-go')).not.toHaveProperty('remoteSource')
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] remote provider template id "opencode-go" collides with an already-listed builtin provider id, skipping the remote entry',
      )
    })

    it('远程清单内部自重复 id → 只保留首条 + warn 留痕', () => {
      builtinMock.providers = [{ id: 'zhipu', name: 'Zhipu' }]
      remoteMock.templates = [
        { id: 'taiji-relay', name: 'Relay A', remoteSource: 'taiji-relay' },
        { id: 'taiji-relay', name: 'Relay B', remoteSource: 'taiji-relay' },
      ]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['zhipu', 'taiji-relay'])
      expect(list.find((p) => p.id === 'taiji-relay')).toMatchObject({ name: 'Relay A' })
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] remote provider template id "taiji-relay" collides with an already-listed builtin provider id, skipping the remote entry',
      )
    })

    it('远程条目 id 全部不冲突 → 原样追加且不 warn（对照：判据不误伤合法远程清单）', () => {
      const valid = [{ id: 'zhipu', name: 'Zhipu' }]
      builtinMock.providers = valid
      remoteMock.templates = [{ id: 'taiji-relay', name: 'Relay', remoteSource: 'taiji-relay' }]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['zhipu', 'taiji-relay'])
      expect(list[1]).toMatchObject({ id: 'taiji-relay', remoteSource: 'taiji-relay' })
      expect(console.warn).not.toHaveBeenCalled()
    })

    it('远程清单为空 → 原样返回 catalog 段（对照：空段不改变既有行为）', () => {
      const valid = [{ id: 'zhipu', name: 'Zhipu' }]
      builtinMock.providers = valid
      remoteMock.templates = []

      expect(listBuiltinProviders()).toEqual(valid)
      expect(console.warn).not.toHaveBeenCalled()
    })
  })
})

