/**
 * provider-importer 测试族（机械合并产物）：config-worktree / provider-importer 凭据写入与白名单 /
 * preview-cache / provider-importer 主路径 / coding-plan 额度自动开启 / run-extras-migration /
 * source-detector。来源见各节横幅。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { matchQuotaPreset, QUOTA_PRESETS, type QuotaPreset } from '@taiji/shared'
import * as fsUtils from '../../../utils/fs-utils.js'
import { ensureProviderInWhitelist, getProviderNames, upsertProvider } from '../../../infra/pi/pi-provider-store.js'
import type { CredentialWriter } from '../../auth/auth-storage.js'
import { ConfigService } from '../../config-service.js'
import { isCatalogProvider } from '../../provider-catalog.js'
import type { IConfigStore } from '../../ports/config.js'
import type { ProviderExtras, TaijiProviderStore } from '../../provider-extras-store.js'
import { matchAutoEnablePreset } from '../../quota-auto-enable.js'
import { _resetCacheForTest, consumePreview, createPreview, deletePreview } from '../preview-cache.js'
import { migrateProviderExtras, type ProviderExtrasMigrationReport } from '../provider-extras-migration.js'
import { applyImport, previewImport } from '../provider-importer.js'
import { parseProviders, type ParseResult, type ParsedOrphanCredential, type ParsedProvider } from '../provider-parser.js'
import { runProviderExtrasMigration } from '../run-extras-migration.js'
import { detectSources } from '../source-detector.js'

// ── 共享 vi.mock 注册（原 provider-importer-test-mocks.ts 内联 + 本合并族补齐）──
vi.mock('../provider-parser.js', () => ({
  parseProviders: vi.fn(() => null),
}))

vi.mock('../../../infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-provider-store.js')>()
  return {
    ...actual,
    getProviderNames: vi.fn(() => []),
    upsertProvider: vi.fn(() => ({})),
    ensureProviderInWhitelist: vi.fn(),
  }
})

vi.mock('../../provider-catalog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../provider-catalog.js')>()
  return { ...actual, isCatalogProvider: vi.fn(actual.isCatalogProvider) }
})

// mock atomicWrite 避免真实磁盘写入
vi.mock('../../../utils/fs-utils.js', async () => {
  const fs = await import('node:fs')
  return {
    atomicWrite: vi.fn(),
    ensureDir: (dir: string, opts?: { mode?: number }) => {
      fs.mkdirSync(dir, { recursive: true, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) })
    },
  }
})

// mock fs 模块，控制 existsSync / readFileSync / mkdirSync / readdirSync / statSync
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => '{}'),
    mkdirSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(() => ({ isDirectory: () => false })),
  }
})

// mock @taiji/shared：仅把 matchQuotaPreset 包成 spy（委托真实实现，其余导出原样透传，默认
// 行为不变）。用途：auto-enable describe 的 requiresWorkspace 第四条件单测注入合成 preset——
// 真实 preset 表中该分支不可达（唯一 requiresWorkspace 声明者 opencode-go 是 cookie 类，
// 在 auth 条件先行返回），见下文对应用例注释。
vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, matchQuotaPreset: vi.fn(actual.matchQuotaPreset) }
})

// mock migrateProviderExtras：迁移主体已有真实文件系统测试
// （provider-extras-migration.test.ts），此处聚焦薄包装的成败/日志/透传语义
vi.mock('../provider-extras-migration.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-extras-migration.js')>()
  return { ...actual, migrateProviderExtras: vi.fn(), }
})

// 模板 fixture 开关：默认走真实 builtin-providers.json；仅「模板全缺」describe 临时切到只有 id 的模板
const builtinProvidersGhostOnly = vi.hoisted(() => ({ value: false }))

// 模板 fixture：只有 id（无 name/api/baseUrl/models）——applyProviderWritePolicy 八字段
// 全缺 → skipUpsert →「不写入空壳也不谎报 imported」分支（provider-importer.ts nothing to import）
vi.mock('../../../generated/builtin-providers.json', async (importOriginal) => {
  const actual = await importOriginal<{ default: { providers: Array<{ id: string; models: unknown[] }> } }>()
  return {
    ...actual,
    default: {
      ...actual.default,
      get providers() {
        return builtinProvidersGhostOnly.value
          ? [{ id: 'ghost-provider', models: [] }]
          : actual.default.providers
      },
    },
  }
})


// ======================================================================
// ← src/services/__tests__/provider-importer-bundle.test.ts
// ======================================================================

// ======================================================================
// ← config-worktree.test.ts
// ======================================================================



function createMockConfigStore(overrides: Partial<IConfigStore> = {}): IConfigStore {
  return {
    getDefaultModel: vi.fn(() => null),
    setDefaultModel: vi.fn(),
    readModels: vi.fn(() => ({ providers: {} })),
    getProviderConfig: vi.fn(() => undefined),
    upsertProvider: vi.fn(() => ({})),
    removeProvider: vi.fn(() => ({ removed: false })),
    applyTypeTranslation: vi.fn((t: string) => t),
    addSkillPath: vi.fn(),
    removeSkillPath: vi.fn(),
    setSkillPaths: vi.fn(),
    getSkillPaths: vi.fn(() => []),
    getSkillPathScopes: vi.fn(() => ({ projectPaths: [], globalPaths: [] })),
    getAgentDirs: vi.fn(() => []),
    getAgentPathScopes: vi.fn(() => ({ projectPaths: [], globalPaths: [] })),
    setAgentDirs: vi.fn(),
    getExtensionDirs: vi.fn(() => []),
    getExtensionPathScopes: vi.fn(() => ({ projectPaths: [], globalPaths: [] })),
    setExtensionDirs: vi.fn(),
    listAgentFiles: vi.fn(() => []),
    writeAgentFile: vi.fn(),
    deleteAgentFile: vi.fn(),
    migrateSettingsSkillsToDiscovery: vi.fn(),
    getPiAgentDir: vi.fn(() => '/tmp/pi-agent'),
    getConfigDir: vi.fn(() => '/tmp/test-config'),
    ...overrides,
  } as IConfigStore
}



describe('config-worktree', () => {
describe('ConfigService worktree config', () => {
  let configService: ConfigService
  let mockStore: IConfigStore
  let fs: typeof import('node:fs')
  let writtenConfig: Record<string, unknown> | undefined

  beforeEach(async () => {
    vi.clearAllMocks()
    fs = await import('node:fs')
    writtenConfig = undefined
    // atomicWrite 捕获写入内容
    vi.mocked(fsUtils.atomicWrite).mockImplementation((_path, data) => {
      writtenConfig = JSON.parse(data as string)
    })
    // existsSync 默认返回 true（config.json 存在）
    vi.mocked(fs.existsSync).mockReturnValue(true)
    // readFileSync 默认返回空对象
    vi.mocked(fs.readFileSync).mockReturnValue('{}')
    mockStore = createMockConfigStore()
    configService = new ConfigService('/tmp/project', mockStore)
  })

  describe('getWorktreeRootDir', () => {
    it('返回默认值 ~/worktrees（config.json 无该字段）', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{}')
      expect(configService.getWorktreeRootDir()).toBe('~/worktrees')
    })

    it('返回 config.json 中的 worktreeRootDir 值', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ worktreeRootDir: '/custom/path' }))
      expect(configService.getWorktreeRootDir()).toBe('/custom/path')
    })

    it('worktreeRootDir 非 string 时返回默认值', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ worktreeRootDir: 123 }))
      expect(configService.getWorktreeRootDir()).toBe('~/worktrees')
    })
  })

  describe('setWorktreeRootDir', () => {
    it('写入 worktreeRootDir 到 config.json', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ toolPermissions: { bash: 'allow' } }))
      configService.setWorktreeRootDir('/new/worktree/dir')
      expect(writtenConfig).toEqual({
        toolPermissions: { bash: 'allow' },
        worktreeRootDir: '/new/worktree/dir',
      })
    })

    it('不覆盖已有的其他字段', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ worktreeRootDir: '/old', setupScript: 'my-script.sh' }))
      configService.setWorktreeRootDir('/updated')
      expect(writtenConfig).toEqual({
        worktreeRootDir: '/updated',
        setupScript: 'my-script.sh',
      })
    })
  })

  describe('getSetupScript', () => {
    it('返回默认值 custom-hooks/setup-worktree.sh（config.json 无该字段）', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{}')
      expect(configService.getSetupScript()).toBe('custom-hooks/setup-worktree.sh')
    })

    it('返回 config.json 中的 setupScript 值', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ setupScript: 'my-setup.sh' }))
      expect(configService.getSetupScript()).toBe('my-setup.sh')
    })

    it('setupScript 非 string 时返回默认值', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ setupScript: null }))
      expect(configService.getSetupScript()).toBe('custom-hooks/setup-worktree.sh')
    })
  })

  describe('setSetupScript', () => {
    it('写入 setupScript 到 config.json', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{}')
      configService.setSetupScript('custom-setup.sh')
      expect(writtenConfig).toEqual({ setupScript: 'custom-setup.sh' })
    })

    it('不覆盖已有的其他字段', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ worktreeRootDir: '/dir', toolPermissions: { bash: 'allow' } }))
      configService.setSetupScript('new-script.sh')
      expect(writtenConfig).toEqual({
        worktreeRootDir: '/dir',
        toolPermissions: { bash: 'allow' },
        setupScript: 'new-script.sh',
      })
    })
  })

  describe('setBareSetupScript', () => {
    it('写入 bareSetupScript 到 config.json（合法路径不受校验拦截）', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{}')
      configService.setBareSetupScript('custom-hooks/setup-bare.sh')
      expect(writtenConfig).toEqual({ bareSetupScript: 'custom-hooks/setup-bare.sh' })
    })

    it('含 .. 的路径拒绝写入（与 setSetupScript 同款校验，A9），且不落盘', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{}')
      expect(() => configService.setBareSetupScript('../evil/setup.sh')).toThrow('bareSetupScript path cannot contain ..')
      expect(writtenConfig).toBeUndefined()
    })
  })
})
});



// ======================================================================
// ← src/services/__tests__/provider-importer-credential-writer.test.ts
// ======================================================================

const mockedGetProviderNames = vi.mocked(getProviderNames)


const mockedUpsertProvider = vi.mocked(upsertProvider)


/** 构造 catalog provider 的 ParsedProvider（带可选 apiKey 明文——apply 时经 credentialWriter 落 auth.json）。 */
function makeCatalogParsed(sourceName: string, apiKey?: string): ParsedProvider {
  return {
    _sourceName: sourceName,
    _apiKeyExtracted: apiKey !== undefined && apiKey !== '',
    _credentialType: apiKey !== undefined && apiKey !== '' ? 'plaintext' : 'missing',
    _envVarName: undefined,
    _warnings: [],
    name: sourceName,
    ...(apiKey !== undefined ? { apiKey } : {}),
    models: [{ id: 'm1', name: 'M1' }],
  } as unknown as ParsedProvider
}


/** 构造孤儿凭据（auth.json 有、models.json 无定义，apply 时组 2 处理）。 */
function makeOrphan(providerId: string, apiKey: string): ParsedOrphanCredential {
  return {
    providerId,
    credentialType: 'plaintext',
    apiKey,
    warnings: [],
  }
}


/** credentialWriter stub：形态对齐 auth-storage.ts 的 CredentialWriter 接口。 */
function makeCredentialWriter(): CredentialWriter & { saveCredential: ReturnType<typeof vi.fn> } {
  return { saveCredential: vi.fn(async () => undefined) }
}



// ======================================================================
// ← src/services/__tests__/provider-importer-whitelist.test.ts
// ======================================================================


const mockedGetProviderNames_m2 = vi.mocked(getProviderNames)


const mockedUpsertProvider_m2 = vi.mocked(upsertProvider)


const mockedEnsure = vi.mocked(ensureProviderInWhitelist)


/** 构造最小 ParsedProvider（custom，非 catalog，无 authStorage 时走 models.json upsert 路径）。 */
function makeParsed(sourceName: string): ParsedProvider {
  return {
    _sourceName: sourceName,
    _apiKeyExtracted: false,
    _credentialType: 'missing',
    _envVarName: undefined,
    _warnings: undefined,
    name: sourceName,
    models: [{ id: 'm1', name: 'M1' }],
  } as unknown as ParsedProvider
}



describe('provider-importer-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-importer-credential-writer', () => {
beforeEach(() => {
  vi.clearAllMocks()
  _resetCacheForTest()
  mockedGetProviderNames.mockReturnValue([])
  mockedUpsertProvider.mockReturnValue({})
})
afterEach(() => {
  _resetCacheForTest()
})
describe('组 1：catalog provider 的秘钥经 credentialWriter 落 auth.json（不写 models.json）', () => {
  it('catalog provider 带 apiKey → saveCredential(_sourceName, { type:"api_key", key }) + imported + 不写 models.json', async () => {
    const writer = makeCredentialWriter()
    // 'openai' 是 builtin-providers.json 真实 catalog id（isCatalogProvider 走真实判定）
    const importId = createPreview('pi', [makeCatalogParsed('openai', 'sk-openai-foo')])
    const out = await applyImport(importId, ['openai'], writer)
    if (!('result' in out)) throw new Error('apply should succeed')

    // 写凭据经窄接口，参数序 = (providerId, credential)，凭据形状 = { type:'api_key', key }
    expect(writer.saveCredential).toHaveBeenCalledTimes(1)
    expect(writer.saveCredential).toHaveBeenCalledWith('openai', { type: 'api_key', key: 'sk-openai-foo' })
    // catalog 分路不建 models.json 条目（定义归 catalog，秘钥归 auth.json）
    expect(mockedUpsertProvider).not.toHaveBeenCalled()
    expect(out.result.imported).toEqual([
      { id: 'openai', name: 'openai', status: 'imported' },
    ])
    expect(out.result.failedCount).toBe(0)
  })

  it('catalog provider 无 apiKey → 不调 saveCredential，仍 imported（catalog 定义即可用）', async () => {
    const writer = makeCredentialWriter()
    const importId = createPreview('pi', [makeCatalogParsed('anthropic', undefined)])
    const out = await applyImport(importId, ['anthropic'], writer)
    if (!('result' in out)) throw new Error('apply should succeed')

    expect(writer.saveCredential).not.toHaveBeenCalled()
    expect(mockedUpsertProvider).not.toHaveBeenCalled()
    expect(out.result.imported).toEqual([
      { id: 'anthropic', name: 'anthropic', status: 'imported' },
    ])
  })

  it('saveCredential reject → 条目 failed 透传错误消息 + failedCount=1', async () => {
    const writer = makeCredentialWriter()
    writer.saveCredential.mockRejectedValue(new Error('auth.json locked'))
    const importId = createPreview('pi', [makeCatalogParsed('openai', 'sk-openai-foo')])
    const out = await applyImport(importId, ['openai'], writer)
    if (!('result' in out)) throw new Error('apply should succeed')

    expect(out.result.imported).toEqual([
      { id: 'openai', name: 'openai', status: 'failed', reason: 'auth.json locked' },
    ])
    expect(out.result.failedCount).toBe(1)
  })
})
describe('组 2：孤儿凭据（catalog providerId）经 credentialWriter 落 auth.json', () => {
  it('孤儿凭据带 apiKey → saveCredential(providerId, { type:"api_key", key }) + imported + 不写 models.json 模板', async () => {
    const writer = makeCredentialWriter()
    const importId = createPreview('pi', [], [makeOrphan('anthropic', 'sk-ant-orphan-key')])
    const out = await applyImport(importId, ['anthropic'], writer)
    if (!('result' in out)) throw new Error('apply should succeed')

    expect(writer.saveCredential).toHaveBeenCalledTimes(1)
    expect(writer.saveCredential).toHaveBeenCalledWith('anthropic', { type: 'api_key', key: 'sk-ant-orphan-key' })
    // catalog 孤儿凭据不落 models.json 模板（B4：定义归 catalog）
    expect(mockedUpsertProvider).not.toHaveBeenCalled()
    expect(out.result.imported).toEqual([
      { id: 'anthropic', name: 'anthropic', status: 'imported' },
    ])
    expect(out.result.failedCount).toBe(0)
  })

  it('组 1 catalog provider 未注入 credentialWriter → 源端 provider 级 api/baseUrl/apiKey 不落 models.json（D1④）', async () => {
    // 设计 D1④：catalog 定义来自 pi 内置 catalog、凭据只允许落 auth.json——无写入通道时
    // 不再有「写模板进 models.json」的降级。防线载体以 source='import' + kind='catalog'
    // 剥除源端 provider 级 api/baseUrl（不产生隐形网关），apiKey 亦不写（宁丢不写错位）。
    const importId = createPreview('pi', [{
      _sourceName: 'openai',
      _apiKeyExtracted: true,
      _credentialType: 'plaintext',
      _warnings: [],
      name: 'OpenAI',
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-foo',
      models: [{ id: 'm1' }],
    } as unknown as ParsedProvider])
    const out = await applyImport(importId, ['openai'])
    if (!('result' in out)) throw new Error('apply should succeed')

    expect(mockedUpsertProvider).toHaveBeenCalledTimes(1)
    const [, config] = mockedUpsertProvider.mock.calls[0]
    expect(config).not.toHaveProperty('api')
    expect(config).not.toHaveProperty('baseUrl')
    expect(config).not.toHaveProperty('apiKey')
    // override models 仍原样落盘（用户侧模型覆盖是合法内容）
    expect(config.models).toEqual([{ id: 'm1' }])
    expect(out.result.imported[0]).toMatchObject({ id: 'openai', status: 'imported' })
  })

  it('catalog 孤儿凭据未注入 credentialWriter → 条目 failed，不写 models.json 模板/apiKey（D1④）', async () => {
    const importId = createPreview('pi', [], [makeOrphan('anthropic', 'sk-ant-orphan-key')])
    const out = await applyImport(importId, ['anthropic'])
    if (!('result' in out)) throw new Error('apply should succeed')

    // 不再有「写模板进 models.json」的降级：tpl.api/tpl.baseUrl（快照 artifact）与
    // config.apiKey（M5-01 同族错位写）都不落盘；imported 语义只对真实落盘成立，故报 failed
    // 并引导用户经 UI 配置凭据。
    expect(mockedUpsertProvider).not.toHaveBeenCalled()
    const item = out.result.imported[0]
    expect(item).toMatchObject({ id: 'anthropic', status: 'failed' })
    expect(item.reason).toContain('credential writer')
    expect(out.result.failedCount).toBe(1)
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-importer-whitelist', () => {
beforeEach(() => {
  vi.clearAllMocks()
  _resetCacheForTest()
  mockedGetProviderNames_m2.mockReturnValue([])
  mockedUpsertProvider_m2.mockReturnValue({})
})
afterEach(() => {
  _resetCacheForTest()
})
describe('TC5: importer applyImport 新建 provider 白名单检查（边界1 / C2）', () => {
  it('导入新 provider 后 → ensureProviderInWhitelist 对每个 imported 调用', async () => {
    const importId = createPreview('pi', [makeParsed('my-custom'), makeParsed('another')])
    const out = await applyImport(importId, ['my-custom', 'another'])
    expect('result' in out).toBe(true)
    if (!('result' in out)) throw new Error('apply should succeed')
    // 两个新 provider 都 imported
    expect(out.result.imported.filter((i) => i.status === 'imported')).toHaveLength(2)
    // ensureProviderInWhitelist 对每个 imported id 调用
    expect(mockedEnsure).toHaveBeenCalledWith('my-custom')
    expect(mockedEnsure).toHaveBeenCalledWith('another')
    expect(mockedEnsure).toHaveBeenCalledTimes(2)
  })

  it('skipped（duplicate-id）的 provider 不调 ensureProviderInWhitelist', async () => {
    // models.json 已有 'existing-one' → conflict skipped
    mockedGetProviderNames_m2.mockReturnValue(['existing-one'])
    const importId = createPreview('pi', [makeParsed('existing-one'), makeParsed('new-one')])
    const out = await applyImport(importId, ['existing-one', 'new-one'])
    if (!('result' in out)) throw new Error('apply should succeed')
    // existing-one skipped，new-one imported
    expect(mockedEnsure).toHaveBeenCalledTimes(1)
    expect(mockedEnsure).toHaveBeenCalledWith('new-one')
    expect(mockedEnsure).not.toHaveBeenCalledWith('existing-one')
  })

  it('未勾选（selectedIds 不含）的 provider 不导入也不检查', async () => {
    const importId = createPreview('pi', [makeParsed('a'), makeParsed('b'), makeParsed('c')])
    const out = await applyImport(importId, ['a', 'c'])
    if (!('result' in out)) throw new Error('apply should succeed')
    expect(mockedEnsure).toHaveBeenCalledWith('a')
    expect(mockedEnsure).toHaveBeenCalledWith('c')
    expect(mockedEnsure).not.toHaveBeenCalledWith('b')
    expect(mockedEnsure).toHaveBeenCalledTimes(2)
  })

  it('ensureProviderInWhitelist 在 upsertProvider 之后调用（先建 provider 再检查）', async () => {
    const order: string[] = []
    mockedUpsertProvider_m2.mockImplementation(() => { order.push('upsert'); return {} })
    mockedEnsure.mockImplementation(() => { order.push('ensure') })
    const importId = createPreview('pi', [makeParsed('x')])
    await applyImport(importId, ['x'])
    // upsert 先（建 provider），ensure 后（加白名单）——检查依赖 provider 已建立
    expect(order).toEqual(['upsert', 'ensure'])
  })
})
/**
 * RT-5#2（code-harden 审计批次 2 ⑤ / M15）：导入路径复用 settings 侧 B-4b 模型字段白名单。
 *
 * 修复前：applyModelsWritePolicy 只做空串转译（translateModelSchemaFields），外部 models
 * 的畸形 cost 裸透传直写 models.json——pi 0.84.4 ModelConfig.load 对 schema 违规**整表拒载**
 * （node_modules dist core/model-config.js：validateModelsConfig.Check 失败 → 空 providers Map），
 * 一条畸形模型毒死全部自定义 provider。
 * 修复后：导入路径经 applyValidatedModelFields/sanitizeModelCost 同一套校验，非法值由
 * applyProviderEntry 的 per-entry catch 折叠为该条 status:'failed' + reason，不落盘。
 */
describe('RT-5#2: 导入路径模型字段白名单（非法 cost → 该条 failed，不落盘）', () => {
  /** 带模型 cost 的 ParsedProvider fixture（覆盖 makeParsed 的 models）。 */
  function parsedWithCost(sourceName: string, cost: unknown): ParsedProvider {
    return {
      ...makeParsed(sourceName),
      models: [{ id: 'm1', name: 'M1', cost }],
    } as unknown as ParsedProvider
  }

  it.each([
    ['负数分量', { input: -1, output: 2, cacheRead: 0, cacheWrite: 0 }],
    ['非数字分量', { input: '1', output: 2, cacheRead: 0, cacheWrite: 0 }],
    ['缺 cost 分量', { input: 1, output: 2 }],
    ['cost 非对象', 'not-an-object'],
  ])('非法 cost（%s）→ status:failed + reason 含 cost，upsertProvider 不落盘', async (_label, badCost) => {
    const importId = createPreview('pi', [parsedWithCost('bad-cost', badCost), makeParsed('good-entry')])
    const out = await applyImport(importId, ['bad-cost', 'good-entry'])
    expect('result' in out).toBe(true)
    if (!('result' in out)) throw new Error('apply should succeed')
    const bad = out.result.imported.find((i) => i.id === 'bad-cost')
    expect(bad?.status).toBe('failed')
    expect(bad?.reason).toContain('cost')
    // 坏条目不写盘
    expect(mockedUpsertProvider_m2).not.toHaveBeenCalledWith('bad-cost', expect.anything())
    // 同批合法条目照常导入
    const good = out.result.imported.find((i) => i.id === 'good-entry')
    expect(good?.status).toBe('imported')
    expect(mockedUpsertProvider_m2).toHaveBeenCalledWith('good-entry', expect.anything())
  })

  it('非法 reasoning（非布尔）→ status:failed + reason 含 reasoning', async () => {
    const provider = {
      ...makeParsed('bad-reasoning'),
      models: [{ id: 'm1', name: 'M1', reasoning: 'yes' }],
    } as unknown as ParsedProvider
    const importId = createPreview('pi', [provider])
    const out = await applyImport(importId, ['bad-reasoning'])
    if (!('result' in out)) throw new Error('apply should succeed')
    const item = out.result.imported.find((i) => i.id === 'bad-reasoning')
    expect(item?.status).toBe('failed')
    expect(item?.reason).toContain('reasoning')
    expect(mockedUpsertProvider_m2).not.toHaveBeenCalled()
  })

  it('合法 cost 四分量 → imported，写盘 cost 为白名单重建的四字段形态', async () => {
    const importId = createPreview('pi', [parsedWithCost('valid-cost', { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 })])
    const out = await applyImport(importId, ['valid-cost'])
    if (!('result' in out)) throw new Error('apply should succeed')
    expect(out.result.imported.find((i) => i.id === 'valid-cost')?.status).toBe('imported')
    expect(mockedUpsertProvider_m2).toHaveBeenCalledTimes(1)
    const [id, config] = mockedUpsertProvider_m2.mock.calls[0] as [string, { models: Array<{ cost: Record<string, unknown> }> }]
    expect(id).toBe('valid-cost')
    expect(config.models[0].cost).toEqual({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 })
  })

  it('缺 id 的模型条目 → 整条丢弃 + warn，不阻断同 provider 其余合法模型', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const provider = {
        ...makeParsed('mixed-models'),
        models: [{ name: 'no-id-model' }, { id: 'm2', name: 'M2' }],
      } as unknown as ParsedProvider
      const importId = createPreview('pi', [provider])
      const out = await applyImport(importId, ['mixed-models'])
      if (!('result' in out)) throw new Error('apply should succeed')
      expect(out.result.imported.find((i) => i.id === 'mixed-models')?.status).toBe('imported')
      const [, config] = mockedUpsertProvider_m2.mock.calls[0] as [string, { models: Array<{ id: string }> }]
      expect(config.models.map((m) => m.id)).toEqual(['m2'])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dropped model without id'))
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ======================================================================
// D4 ③（provider-aggregation）：导入撞聚合保留 id 拒绝（U4 一致性修复——组 1/组 2 两路径同规则）
// ======================================================================
describe('D4 ③：导入撞聚合保留 id → failed 条目（不落盘）', () => {
  it('组 1 自定义 provider id="aggregation" → failed + reason 指引，upsertProvider 不调用', async () => {
    mockedUpsertProvider_m2.mockClear()
    const importId = createPreview('pi', [makeParsed('aggregation'), makeParsed('good-entry')])
    const out = await applyImport(importId, ['aggregation', 'good-entry'])
    if (!('result' in out)) throw new Error('apply should succeed')
    const item = out.result.imported.find((i) => i.id === 'aggregation')
    expect(item?.status).toBe('failed')
    expect(item?.reason).toContain('保留 id')
    expect(out.result.imported.find((i) => i.id === 'good-entry')?.status).toBe('imported')
    expect(mockedUpsertProvider_m2).toHaveBeenCalledTimes(1)
    expect(mockedUpsertProvider_m2.mock.calls[0]?.[0]).toBe('good-entry')
  })

  it('组 2 孤儿凭据 providerId="aggregation" → failed + reason 指引，不落盘', async () => {
    mockedUpsertProvider_m2.mockClear()
    const importId = createPreview('pi', [], [makeOrphan('aggregation', 'sk-reserved')])
    const out = await applyImport(importId, ['aggregation'])
    if (!('result' in out)) throw new Error('apply should succeed')
    const item = out.result.imported.find((i) => i.id === 'aggregation')
    expect(item?.status).toBe('failed')
    expect(item?.reason).toContain('保留 id')
    expect(mockedUpsertProvider_m2).not.toHaveBeenCalled()
  })
})
});
});


// ======================================================================
// ← src/services/migration/__tests__/preview-cache.test.ts
// ======================================================================

// ── fixture ──────────────────────────────────────────────────

/** 最小 ParsedProvider fixture（含 apiKey 明文，测试 TTL 语义不关心字段细节）。 */
function fixtureProvider(overrides: Partial<ParsedProvider> = {}): ParsedProvider {
  return {
    _sourceName: 'test-provider',
    _apiKeyExtracted: true,
    _credentialType: 'plaintext',
    _warnings: [],
    api: 'anthropic-messages',
    models: [{ id: 'm1', name: 'M1' }],
    apiKey: 'sk-test',
    ...overrides,
  }
}

// ── tests ────────────────────────────────────────────────────

describe('preview-cache (TTL + consume/delete 语义)', () => {
  beforeEach(() => {
    _resetCacheForTest()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('T1: 5min TTL 内 consumePreview 返回条目，超时后返回 null', () => {
    const importId = createPreview('pi', [fixtureProvider()])

    // 299999ms（< 5min）仍有效
    vi.advanceTimersByTime(299_999)
    expect(consumePreview(importId)).not.toBeNull()

    // 再前进 300001ms（累计超过 5min TTL）→ pruneExpired 清理 → null
    vi.advanceTimersByTime(300_001)
    expect(consumePreview(importId)).toBeNull()
  })

  it('T1b: 恰好 300000ms（边界）后仍有效（now - createdAt > TTL_MS 才过期）', () => {
    const importId = createPreview('zcode', [fixtureProvider({ _sourceName: 'b' })])

    // advanceTimersByTime 推进的是 Date.now()。createPreview 时记录 createdAt = 当前 fake now。
    // 推进 300000ms 后 now - createdAt === TTL_MS，不满足 > TTL_MS，故未过期。
    vi.advanceTimersByTime(300_000)
    expect(consumePreview(importId)).not.toBeNull()
  })

  it('T2: consumePreview 不删——多次 consume 都返回同一非 null 条目；deletePreview 后才 null', () => {
    const providers = [fixtureProvider({ _sourceName: 'a' }), fixtureProvider({ _sourceName: 'b' })]
    const importId = createPreview('codex', providers)

    // 第一次 consume（apply 流程取数据）——不删
    const first = consumePreview(importId)
    expect(first).not.toBeNull()
    expect(first?.providers).toHaveLength(2)
    expect(first?.source).toBe('codex')

    // 第二次 consume 仍非 null（apply 失败可重试，缓存不丢）
    const second = consumePreview(importId)
    expect(second).not.toBeNull()
    expect(second?.providers).toBe(first?.providers)

    // deletePreview 后（apply 成功）才 null
    deletePreview(importId)
    expect(consumePreview(importId)).toBeNull()
  })

  it('consumePreview 对不存在的 importId 返回 null', () => {
    expect(consumePreview('nonexistent-id')).toBeNull()
  })

  it('deletePreview 对不存在的 importId 不抛异常（幂等）', () => {
    expect(() => deletePreview('nonexistent-id')).not.toThrow()
  })
})



// ── applyImport 孤儿凭据模板全缺（原 provider-importer.template-empty.test.ts 并入）──

describe('applyImport 孤儿凭据模板全缺（nothing to import failed 分支）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetCacheForTest()
    vi.mocked(parseProviders).mockReturnValue(null)
    vi.mocked(getProviderNames).mockReturnValue([])
    vi.mocked(isCatalogProvider).mockReturnValue(false)
    builtinProvidersGhostOnly.value = true
  })

  afterEach(() => {
    builtinProvidersGhostOnly.value = false
  })

  it('模板只有 id + env-bundle 态无可写 apiKey → failed reason=nothing to import，不写入空壳不调 upsertProvider', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [
        { providerId: 'ghost-provider', credentialType: 'env-bundle', apiKey: undefined, warnings: [] },
      ],
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const out = await applyImport(prev.importId, ['ghost-provider'])

    expect('result' in out).toBe(true)
    if (!('result' in out)) return
    // 模板匹配到了（不进 no built-in template match 分支），但无实质字段可落盘
    expect(out.result.imported).toHaveLength(1)
    expect(out.result.imported[0]).toMatchObject({
      id: 'ghost-provider',
      status: 'failed',
      reason: 'nothing to import',
    })
    expect(out.result.failedCount).toBe(1)
    expect(upsertProvider).not.toHaveBeenCalled()
  })
})


// ======================================================================
// ← src/services/migration/__tests__/src-services-migration-__tests__-extra1.test.ts
// ======================================================================

// ======================================================================
// ← src/services/migration/__tests__/provider-importer.test.ts
// ======================================================================




/** 构造 ParsedProvider fixture。注意 apiKey 含明文（用于脱敏断言）。 */
function fp(overrides: Partial<ParsedProvider> = {}): ParsedProvider {
  return {
    _sourceName: 'p1',
    _apiKeyExtracted: true,
    _credentialType: 'plaintext',
    _warnings: [],
    api: 'anthropic-messages',
    baseUrl: 'https://example.com',
    apiKey: 'sk-real-key-123',
    models: [{ id: 'm1', name: 'M1' }],
    ...overrides,
  }
}


/** 把 ParseResult 字面量包成 mock 返回值（parseProviders mockReturnValue 需 ParseResult | null）。 */
function result(providers: ParsedProvider[]): ParseResult {
  return { providers }
}


// ══ coding-plan 额度显示自动开启（导入即默认同意）════════════════════
// 覆盖 matchAutoEnablePreset 四条件（plaintext / preset 命中 / auth 含 api-key /
// 非 requiresWorkspace）× 组1（custom 定义）组2（孤儿凭据模板）× skipped 不动 ×
// 未注入跳过 × merge 语义 × best-effort（写失败不阻断导入）。

/** 构造 extras 写通道 fake：modify 记录 (providerId, fn)，fn 默认作用于给定 current 并返回产出。 */
function fakeExtrasStore(current: ProviderExtras | undefined = undefined) {
  const modify = vi.fn(async (
    _providerId: string,
    fn: (c: ProviderExtras | undefined) => ProviderExtras,
  ) => fn(current))
  return { modify }
}


/** quota 组用例共用路径：preview（须成功）→ 对单 id apply（extras store 可选，须成功）→ 返回 result。 */
async function previewAndApply(selectedId: string, store?: ReturnType<typeof fakeExtrasStore>) {
  const prev = previewImport('pi')
  if (!('importId' in prev)) throw new Error('preview should succeed')
  const applyOut = await applyImport(prev.importId, [selectedId], undefined, store)
  if (!('result' in applyOut)) throw new Error('apply should succeed')
  return applyOut.result
}



describe('provider-importer', () => {
// ── tests ────────────────────────────────────────────────────

describe('provider-importer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetCacheForTest()
    // 重置默认 mock 行为
    vi.mocked(parseProviders).mockReturnValue(null)
    vi.mocked(getProviderNames).mockReturnValue([])
    vi.mocked(upsertProvider).mockImplementation(() => ({}))
    // isCatalogProvider 默认 false（自定义 provider 行为）；显式重置避免上个用例的
    // mockReturnValue(true) 泄漏（clearAllMocks 只清调用记录，不清实现）
    vi.mocked(isCatalogProvider).mockReturnValue(false)
  })

  // ── T3：脱敏红线 —— preview 不含 apiKey 明文 ──────────────────
  it('T3: previewImport 返回的 JSON 不含 fixture 的 apiKey 值（脱敏）', async () => {
    const fixture = [fp({ _sourceName: 'leaky' })]
    vi.mocked(parseProviders).mockReturnValue(result(fixture))

    const out = previewImport('pi')

    // 必须成功（有 importId）
    expect('importId' in out).toBe(true)
    const serialized = JSON.stringify(out)
    // 红线：apiKey 明文绝不进 preview 序列化结果
    expect(serialized).not.toContain('sk-real-key-123')
    // 但 apiKeyExtracted 布尔要保留（提示前端 key 已提取）
    if ('preview' in out) {
      expect(out.preview.providers[0].apiKeyExtracted).toBe(true)
    }
  })

  // ── T4：apply 剥离 _ 前缀元数据 ──────────────────────────────
  it('T4: applyImport 调 upsertProvider 时 config 不含 _ 开头字段', async () => {
    const fixture = [
      fp({ _sourceName: 'A' }),
      fp({ _sourceName: 'B', apiKey: 'sk-B-key' }),
    ]
    vi.mocked(parseProviders).mockReturnValue(result(fixture))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['A', 'B'])

    expect('result' in applyOut).toBe(true)
    expect(upsertProvider).toHaveBeenCalledTimes(2)

    // 捕获每次 upsertProvider 调用的 config 参数，断言无 _ 前缀字段
    for (const call of vi.mocked(upsertProvider).mock.calls) {
      const [, config] = call
      const keys = Object.keys(config)
      const underscoreKeys = keys.filter((k) => k.startsWith('_'))
      expect(underscoreKeys).toEqual([])
    }
  })

  // ── U6②：写侧丢弃的非法模型项 → 结果 warnings 可见（不静默丢数据）─────
  it('U6②: 含 id 缺失模型项 → status=imported 但结果 warnings 列出被跳过项，且落盘 models 不含该项', async () => {
    const fixture = [
      fp({
        _sourceName: 'with-bad-model',
        models: [{ id: 'good' }, { name: 'no-id' }] as unknown as ParsedProvider['models'],
      }),
    ]
    vi.mocked(parseProviders).mockReturnValue(result(fixture))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['with-bad-model'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    const item = applyOut.result.imported.find((i) => i.id === 'with-bad-model')
    expect(item?.status).toBe('imported')
    expect(item?.warnings?.[0]).toContain('invalid id')
    // 落盘 config 的 models 只含合法项（pi 不会被整文件拒载）
    const [, config] = vi.mocked(upsertProvider).mock.calls[0] as [string, { models?: Array<{ id: string }> }]
    expect(config.models?.map((m) => m.id)).toEqual(['good'])
  })

  // ── T5：冲突检测（duplicate-id → skipped）────────────────────
  it('T5: existingIds 含 foo → preview conflict=duplicate-id, apply status=skipped', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([fp({ _sourceName: 'foo' })]))
    vi.mocked(getProviderNames).mockReturnValue(['foo'])

    const prev = previewImport('pi')
    if (!('preview' in prev)) throw new Error('preview should succeed')
    expect(prev.preview.providers[0].conflict).toBe('duplicate-id')

    const applyOut = await applyImport(prev.importId, ['foo'])
    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported).toHaveLength(1)
    expect(applyOut.result.imported[0]).toMatchObject({ id: 'foo', status: 'skipped' })
    // skipped 的 provider 不应调 upsertProvider
    expect(upsertProvider).not.toHaveBeenCalled()
  })

  // ── T6：upsertProvider 部分失败（A failed, B/C imported, failedCount=1）──
  it('T6: upsertProvider 对 A 抛错 → A failed, B/C imported, failedCount=1', async () => {
    vi.mocked(parseProviders).mockReturnValue(
      result([
        fp({ _sourceName: 'A' }),
        fp({ _sourceName: 'B' }),
        fp({ _sourceName: 'C' }),
      ]),
    )
    // upsertProvider 对 id='A' 抛错，其余成功
    vi.mocked(upsertProvider).mockImplementation((id: string) => {
      if (id === 'A') throw new Error('write failed for A')
      return {}
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['A', 'B', 'C'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    const byId = Object.fromEntries(applyOut.result.imported.map((i) => [i.id, i]))
    expect(byId.A.status).toBe('failed')
    expect(byId.A.reason).toContain('write failed for A')
    expect(byId.B.status).toBe('imported')
    expect(byId.C.status).toBe('imported')
    expect(applyOut.result.failedCount).toBe(1)
  })

  // ── T7：源未安装 → SOURCE_NOT_INSTALLED ──────────────────────
  it('T7: parseProviders 返回 null → previewImport 返回 SOURCE_NOT_INSTALLED', async () => {
    vi.mocked(parseProviders).mockReturnValue(null)

    const out = previewImport('claude')

    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('SOURCE_NOT_INSTALLED')
      expect(out.error.message).toContain('claude')
    }
  })

  // ── T7b：applyImport 缓存过期 → PREVIEW_EXPIRED ───────────────
  it('T7b: importId 不存在（缓存过期）→ applyImport 返回 PREVIEW_EXPIRED', async () => {
    const out = await applyImport('nonexistent-import-id', ['A'])

    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('PREVIEW_EXPIRED')
    }
    expect(upsertProvider).not.toHaveBeenCalled()
  })

  // ── T8：apply 后缓存删除（一次性，防 importId 复用）──────────
  it('applyImport 成功后删缓存——再次 apply 同 importId 返回 PREVIEW_EXPIRED', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([fp({ _sourceName: 'A' })]))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const first = await applyImport(prev.importId, ['A'])
    expect('result' in first).toBe(true)

    // 第二次 apply 同 importId → 缓存已被删 → PREVIEW_EXPIRED
    const second = await applyImport(prev.importId, ['A'])
    expect('error' in second).toBe(true)
    if ('error' in second) {
      expect(second.error.code).toBe('PREVIEW_EXPIRED')
    }
  })

  // ── T9：selectedIds 过滤——未勾选的 provider 不写 ─────────────
  it('applyImport 仅处理 selectedIds 勾选的 provider（未勾选不调 upsertProvider）', async () => {
    vi.mocked(parseProviders).mockReturnValue(
      result([fp({ _sourceName: 'A' }), fp({ _sourceName: 'B' })]),
    )

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const out = await applyImport(prev.importId, ['A']) // 只勾选 A

    if (!('result' in out)) throw new Error('apply should succeed')
    expect(upsertProvider).toHaveBeenCalledTimes(1)
    expect(vi.mocked(upsertProvider).mock.calls[0][0]).toBe('A')
    expect(out.result.imported).toHaveLength(1)
    expect(out.result.imported[0].id).toBe('A')
  })

  // ── B2：parseError 透出到 preview.parseError ───────────────────
  it('B2: parsed 含 parseError → previewImport 返回的 preview 含 parseError', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      parseError: 'cannot parse models.json: unexpected token',
    })

    const out = previewImport('pi')

    expect('importId' in out).toBe(true)
    if ('preview' in out) {
      expect(out.preview.parseError).toContain('cannot parse models.json')
    }
  })

  // ── B2b：parsed 含顶层 warnings → preview.warnings 透出 ─────────
  it('B2b: parsed 含顶层 warnings → previewImport 返回的 preview.warnings 透出', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [fp({ _sourceName: 'A' })],
      warnings: ['provider X: protocol google-generative-ai not supported, skipped'],
    })

    const out = previewImport('pi')

    expect('importId' in out).toBe(true)
    if ('preview' in out) {
      expect(out.preview.warnings).toBeDefined()
      expect(out.preview.warnings!.some((w) => w.includes('google-generative-ai'))).toBe(true)
    }
  })

  // ── W4/W5：部分失败时缓存不被删除（failedCount > 0 仍可重试）─────
  it('W4/W5: applyImport 部分失败 → 缓存保留，再次 apply 同 importId 仍可取到', async () => {
    vi.mocked(parseProviders).mockReturnValue(
      result([fp({ _sourceName: 'A' }), fp({ _sourceName: 'B' })]),
    )
    // A 失败，B 成功
    vi.mocked(upsertProvider).mockImplementation((id: string) => {
      if (id === 'A') throw new Error('write failed for A')
      return {}
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')

    // 第一次 apply：A 失败 → failedCount=1 → 缓存不删
    const first = await applyImport(prev.importId, ['A', 'B'])
    expect('result' in first).toBe(true)
    if ('result' in first) {
      expect(first.result.failedCount).toBe(1)
    }

    // 第二次 apply 同 importId：仍可取到（缓存未被删）→ 不应返回 PREVIEW_EXPIRED
    // 让 upsertProvider 在第二次都对 A 仍失败（保持 mock），B 现在冲突？不——
    // existingIds 此时含 B（已导入）。设为含 B，第二次 B 应 skipped，A 仍 failed。
    vi.mocked(getProviderNames).mockReturnValue(['B'])
    const second = await applyImport(prev.importId, ['A', 'B'])
    expect('result' in second).toBe(true) // 关键：不是 PREVIEW_EXPIRED，缓存仍在
  })

  // ── S6：selectedIds 含不存在 id → 返回 failed 条目 + failedCount 计数 ──
  it('S6: selectedIds 含 preview 中不存在的 id → 返回 failed 条目 reason=not found in preview', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([fp({ _sourceName: 'A' })]))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')

    const out = await applyImport(prev.importId, ['A', 'ghost'])
    if (!('result' in out)) throw new Error('apply should succeed')

    const byId = Object.fromEntries(out.result.imported.map((i) => [i.id, i]))
    expect(byId.A.status).toBe('imported')
    expect(byId.ghost.status).toBe('failed')
    expect(byId.ghost.reason).toContain('not found in preview')
    expect(out.result.failedCount).toBe(1)
  })

  // ── W1：applyImport 入参非法 → INVALID_REQUEST ─────────────────
  it('W1: applyImport importId 为空字符串 → INVALID_REQUEST', async () => {
    const out = await applyImport('', ['A'])
    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('INVALID_REQUEST')
      expect(out.error.message).toContain('importId')
    }
  })

  it('W1: applyImport importId 非字符串 → INVALID_REQUEST', async () => {
    const out = await applyImport(123 as unknown as string, ['A'])
    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('INVALID_REQUEST')
    }
  })

  it('W1: applyImport selectedIds 非数组 → INVALID_REQUEST', async () => {
    const out = await applyImport('some-id', 'not-an-array' as unknown as string[])
    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('INVALID_REQUEST')
      expect(out.error.message).toContain('selectedIds')
    }
  })

  it('W1: applyImport selectedIds 含非字符串元素 → INVALID_REQUEST', async () => {
    const out = await applyImport('some-id', ['A', 123] as unknown as string[])
    expect('error' in out).toBe(true)
    if ('error' in out) {
      expect(out.error.code).toBe('INVALID_REQUEST')
    }
  })

  // ── wave 4 import-credential-types：_credentialType/_envVarName → ProviderPreviewItem 映射（t6）──
  it('wave4-t6: previewImport 映射 _credentialType/_envVarName → ProviderPreviewItem + apiKeyExtracted computed', () => {
    vi.mocked(parseProviders).mockReturnValue(
      result([
        fp({ _sourceName: 'plain', _credentialType: 'plaintext' }),
        fp({ _sourceName: 'envp', _credentialType: 'env', _envVarName: 'MY_VAR', apiKey: '$MY_VAR' }),
        fp({ _sourceName: 'envb', _credentialType: 'env-bundle', _apiKeyExtracted: false, apiKey: undefined }),
        fp({ _sourceName: 'miss', _credentialType: 'missing', _apiKeyExtracted: false, apiKey: undefined }),
        fp({ _sourceName: 'oau', _credentialType: 'oauth', _apiKeyExtracted: false, apiKey: undefined }),
        fp({ _sourceName: 'cmd', _credentialType: 'command', apiKey: '!op read xxx' }),
      ]),
    )

    const out = previewImport('pi')
    if (!('preview' in out)) throw new Error('preview should succeed')
    const byId = Object.fromEntries(out.preview.providers.map((p) => [p.id, p]))

    // credentialType 逐态映射
    expect(byId.plain.credentialType).toBe('plaintext')
    expect(byId.envp.credentialType).toBe('env')
    expect(byId.envb.credentialType).toBe('env-bundle')
    expect(byId.miss.credentialType).toBe('missing')
    expect(byId.oau.credentialType).toBe('oauth')
    expect(byId.cmd.credentialType).toBe('command')

    // envVarName 仅 env 态有值
    expect(byId.envp.envVarName).toBe('MY_VAR')
    expect(byId.plain.envVarName).toBeUndefined()
    expect(byId.cmd.envVarName).toBeUndefined()

    // apiKeyExtracted computed（parser 已算好，importer 透传）：plaintext/env/command=true，missing/oauth/env-bundle=false
    expect(byId.plain.apiKeyExtracted).toBe(true)
    expect(byId.envp.apiKeyExtracted).toBe(true)
    expect(byId.cmd.apiKeyExtracted).toBe(true)
    expect(byId.miss.apiKeyExtracted).toBe(false)
    expect(byId.oau.apiKeyExtracted).toBe(false)
    expect(byId.envb.apiKeyExtracted).toBe(false) // 有凭据但 Phase 1 不支持落盘 → 跳过

    // 脱敏红线：apiKey 明文 / !command / $ENV 占位串都不进 preview 序列化
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain('sk-real-key-123')
    expect(serialized).not.toContain('!op read xxx')
    expect(serialized).not.toContain('$MY_VAR')
  })

  // ══ sa3 F1：孤儿凭据 → 内置模板匹配（B.3/B.4/B.6）══

  /** 构造孤儿凭据 fixture。apiKey 含明文（验证脱敏红线）。 */
  function fo(overrides: Partial<import('../provider-parser.js').ParsedOrphanCredential> = {}) {
    return {
      providerId: 'openai',
      credentialType: 'plaintext' as const,
      apiKey: 'sk-orphan-plain-456',
      warnings: [],
      ...overrides,
    }
  }

  it('sa3-i1: 孤儿凭据匹配内置模板 → preview 组 2 项（builtinTemplateMatched + modelCount + modelNames + 脱敏）', () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo()],
    })

    const out = previewImport('pi')
    if (!('preview' in out)) throw new Error('preview should succeed')

    // 组 2 存在且字段完整
    expect(out.preview.orphanCredentials).toHaveLength(1)
    const item = out.preview.orphanCredentials![0]
    expect(item.providerId).toBe('openai')
    expect(item.name).toBe('OpenAI') // 内置模板 name
    expect(item.credentialType).toBe('plaintext')
    expect(item.builtinTemplateMatched).toBe(true)
    expect(item.modelCount).toBeGreaterThan(0) // 真实 builtin JSON：openai 38 个模型
    expect(item.modelNames!.length).toBeGreaterThan(0)
    // 不钉具体首项模型名：内置模板的模型目录跟随 pi-ai catalog 升级而变
    //（1.0.0 首项 gpt-4 → 1.8.0 首项 chat-latest）。本用例锁的是「modelNames 由
    // 内置模板填充且与 modelCount 一致」，钉死模型名只会把升级变成一次手工改测试。
    expect(item.modelNames).toHaveLength(item.modelCount)
    expect(item.apiKeyExtracted).toBe(true)

    // 脱敏红线（B.5）：孤儿凭据的明文 key 不进 preview 序列化
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain('sk-orphan-plain-456')
  })

  it('sa3-i2: 孤儿凭据匹配不到内置模板 → 不进组 2 + preview.warnings 含跳过提示', () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ providerId: 'unknown-provider-foo' })],
    })

    const out = previewImport('pi')
    if (!('preview' in out)) throw new Error('preview should succeed')

    expect(out.preview.orphanCredentials).toBeUndefined() // 不进组 2
    expect(out.preview.warnings!.some((w) => w.includes('unknown-provider-foo') && w.includes('no built-in template match'))).toBe(true)
  })

  it('sa3-i3: 孤儿凭据 env 态 → 组 2 envVarName 透传 + apiKeyExtracted=true', () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ credentialType: 'env', envVarName: 'OPENAI_API_KEY', apiKey: '$OPENAI_API_KEY' })],
    })

    const out = previewImport('pi')
    if (!('preview' in out)) throw new Error('preview should succeed')
    const item = out.preview.orphanCredentials![0]
    expect(item.credentialType).toBe('env')
    expect(item.envVarName).toBe('OPENAI_API_KEY')
    expect(item.apiKeyExtracted).toBe(true)
    // 脱敏：占位串 $OPENAI_API_KEY 不进序列化（envVarName 是去前缀的变量名）
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain('$OPENAI_API_KEY')
  })

  it('sa3-i4: 孤儿凭据 env-bundle/oauth 态 → apiKeyExtracted=false（有凭据但 Phase 1 不落盘）', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [
        fo({ providerId: 'deepseek', credentialType: 'env-bundle', apiKey: undefined }),
        fo({ providerId: 'github-copilot', credentialType: 'oauth', apiKey: undefined }),
      ],
    })

    const out = previewImport('pi')
    if (!('preview' in out)) throw new Error('preview should succeed')
    const byId = Object.fromEntries(out.preview.orphanCredentials!.map((o) => [o.providerId, o]))
    expect(byId.deepseek.apiKeyExtracted).toBe(false)
    expect(byId['github-copilot'].apiKeyExtracted).toBe(false)
    expect(byId.deepseek.name).toBe('DeepSeek')
    expect(byId['github-copilot'].name).toBeDefined()
  })

  it('sa3-i5: applyImport 勾选孤儿凭据 → 用内置模板补全定义写 models.json（B4 铁律：含 name/api/baseUrl/apiKey，models 数组 undefined）', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ providerId: 'openai', credentialType: 'plaintext', apiKey: 'sk-orphan-apply-789' })],
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['openai'])

    expect('result' in applyOut).toBe(true)
    if (!('result' in applyOut)) return
    expect(applyOut.result.imported).toHaveLength(1)
    expect(applyOut.result.imported[0]).toMatchObject({ id: 'openai', status: 'imported' })

    // B4 铁律：只写 {name, api, baseUrl, apiKey}，不写 models 数组
    expect(upsertProvider).toHaveBeenCalledTimes(1)
    const [, config] = vi.mocked(upsertProvider).mock.calls[0]
    expect(config.name).toBe('OpenAI')
    expect(config.api).toBe('openai-responses')
    expect(config.baseUrl).toBe('https://api.openai.com/v1')
    expect(config.apiKey).toBe('sk-orphan-apply-789')
    expect(config.models).toBeUndefined() // B4：不复制 models，内置 model 由 pi catalog 自动加载
  })

  it('sa3-i6: applyImport 孤儿 env-bundle/oauth 态 → provider 定义照常导入但 apiKey 不写（与组 1 一致）', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [
        fo({ providerId: 'deepseek', credentialType: 'env-bundle', apiKey: undefined }),
        fo({ providerId: 'github-copilot', credentialType: 'oauth', apiKey: undefined }),
      ],
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['deepseek', 'github-copilot'])

    expect('result' in applyOut).toBe(true)
    const calls = vi.mocked(upsertProvider).mock.calls
    expect(calls).toHaveLength(2)
    const deepseekCfg = calls.find(([id]) => id === 'deepseek')![1]
    expect(deepseekCfg.name).toBe('DeepSeek')
    expect(deepseekCfg.apiKey).toBeUndefined() // env-bundle：Phase 1 不落盘 apiKey
    expect(deepseekCfg.models).toBeUndefined() // B4
    const copilotCfg = calls.find(([id]) => id === 'github-copilot')![1]
    expect(copilotCfg.apiKey).toBeUndefined() // oauth：不取 token 作 apiKey
    expect(copilotCfg.models).toBeUndefined()
  })

  it('sa3-i7: applyImport 未勾选的孤儿凭据不导入', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ providerId: 'openai' }), fo({ providerId: 'anthropic' })],
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['openai'])

    expect('result' in applyOut).toBe(true)
    expect(upsertProvider).toHaveBeenCalledTimes(1)
    expect(vi.mocked(upsertProvider).mock.calls[0][0]).toBe('openai')
  })

  it('sa3-i8: applyImport 孤儿凭据与 models.json 冲突（preview 后已存在）→ skipped + 不调 upsertProvider', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ providerId: 'openai' })],
    })
    vi.mocked(getProviderNames).mockReturnValue(['openai'])

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['openai'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported[0]).toMatchObject({ id: 'openai', status: 'skipped' })
    expect(upsertProvider).not.toHaveBeenCalled()
  })

  // ══ D1④ 防线载体接线：importer 主路径（applyProviderEntry 直调 upsertProvider）══
  //
  // 背景：importer 不经过 setProvider（直调 infra upsertProvider），防线必须落在写入点
  // ——两条 upsert 路径都在 upsert 前调 applyProviderWritePolicy(kind, source='import')。
  // 覆盖：catalog 源端 provider 级 api/baseUrl 剥除（不产生隐形网关）+ apiKey 不写 +
  // 空串转译生效 + 剥除后无实质字段不写入空壳。

  it('D1④-catalog: 主路径对 catalog 源端 provider 级 api/baseUrl 不落盘（source=import 剥除）+ apiKey 不写 models.json', async () => {
    vi.mocked(isCatalogProvider).mockReturnValue(true)
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({
        _sourceName: 'opencode-go',
        name: 'OpenCode Go',
        api: 'anthropic-messages',
        baseUrl: 'https://frozen-artifact.example',
        apiKey: 'sk-cat-key',
        models: [{ id: 'm1', name: 'M1' }],
      }),
    ]))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    // 不传 credentialWriter（catalog 无 auth.json 写入通道）→ 走主路径 upsert
    const applyOut = await applyImport(prev.importId, ['opencode-go'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(upsertProvider).toHaveBeenCalledTimes(1)
    const [, config] = vi.mocked(upsertProvider).mock.calls[0]
    // 源端 provider 级 api/baseUrl 是快照 artifact / 外部配置值，不是用户在 UI 设的网关
    expect(config).not.toHaveProperty('api')
    expect(config).not.toHaveProperty('baseUrl')
    // catalog 的 apiKey 只归 auth.json（无 credentialWriter 时宁丢不写错位）
    expect(config).not.toHaveProperty('apiKey')
    // 非托管字段与 override models 原样保留
    expect(config.name).toBe('OpenCode Go')
    expect(config.models).toEqual([{ id: 'm1', name: 'M1' }])
  })

  it('D1②: 主路径空串转译生效（provider 级 name/baseUrl/api + 模型级 name/api/baseUrl 不落盘）', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({
        _sourceName: 'A',
        name: '',
        api: '   ',
        baseUrl: '',
        apiKey: 'sk-A',
        models: [{ id: 'm1', name: '', api: '', baseUrl: '  ' }],
      }),
    ]))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['A'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    const [, config] = vi.mocked(upsertProvider).mock.calls[0]
    expect(config).not.toHaveProperty('name')
    expect(config).not.toHaveProperty('api')
    expect(config).not.toHaveProperty('baseUrl')
    // 空串（含纯空白）在落盘前被剥除——不写空串键即不会毒化整个 models.json
    expect(config.models).toEqual([{ id: 'm1' }])
    expect(JSON.stringify(config)).not.toMatch(/:\s*""/)
  })

  it('D1③: 主路径 catalog 条目剥除后无实质字段 → 不写入空壳（upsert 不被调用 + 条目 failed）', async () => {
    vi.mocked(isCatalogProvider).mockReturnValue(true)
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({
        _sourceName: 'opencode-go',
        api: 'anthropic-messages',
        baseUrl: 'https://frozen-artifact.example',
        apiKey: 'sk-cat-key',
        models: undefined, // 无 override models → 剥除 provider 级字段后八字段全缺
      }),
    ]))

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['opencode-go'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(upsertProvider).not.toHaveBeenCalled()
    expect(applyOut.result.imported[0]).toMatchObject({ id: 'opencode-go', status: 'failed' })
    expect(applyOut.result.imported[0].reason).toContain('credential writer')
    expect(applyOut.result.failedCount).toBe(1)
  })

  // ══ W4 补充：分支覆盖缺口锚定 ══

  // 锚定 apply 阶段孤儿凭据 `if (!tpl)` 分支（sa3-i2 只覆盖了 preview 阶段的模板匹配失败）：
  // 匹配不到内置模板 → failed 条目 reason='no built-in template match' + failedCount 计数
  // + 不调 upsertProvider + 部分失败缓存保留（可重试）。
  it('W4-a: applyImport 勾选匹配不到内置模板的孤儿凭据 → failed reason=no built-in template match, failedCount=1', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [fo({ providerId: 'unknown-provider-foo' })],
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['unknown-provider-foo'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported).toHaveLength(1)
    expect(applyOut.result.imported[0]).toMatchObject({
      id: 'unknown-provider-foo',
      status: 'failed',
      reason: 'no built-in template match',
    })
    expect(applyOut.result.failedCount).toBe(1)
    expect(upsertProvider).not.toHaveBeenCalled()

    // W4/W5：failedCount>0 → 缓存不删，同 importId 再次 apply 仍可取到（非 PREVIEW_EXPIRED）
    const second = await applyImport(prev.importId, ['unknown-provider-foo'])
    expect('result' in second).toBe(true)
  })

  // 锚定 reason 三元表达式的另一侧：upsertProvider 抛非 Error 值（如字符串）→ reason 用 String(e) 原文。
  it('W4-b: upsertProvider 抛非 Error 值 → reason 为 String(e) 原文', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([fp({ _sourceName: 'A' })]))
    vi.mocked(upsertProvider).mockImplementation(() => {
      throw 'raw string failure'
    })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['A'])

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported).toHaveLength(1)
    expect(applyOut.result.imported[0]).toMatchObject({
      id: 'A',
      status: 'failed',
      reason: 'raw string failure',
    })
    expect(applyOut.result.failedCount).toBe(1)
  })
})
describe('provider-importer · coding-plan 额度显示自动开启（导入即默认同意）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetCacheForTest()
    vi.mocked(parseProviders).mockReturnValue(null)
    vi.mocked(getProviderNames).mockReturnValue([])
    vi.mocked(upsertProvider).mockImplementation(() => ({}))
    vi.mocked(isCatalogProvider).mockReturnValue(false)
  })

  it('组1 custom：baseUrl 命中 kimi preset（api-key 类）+ 明文 key → 写 quota { enabled:true, fetcher }', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-kimi-plain' }),
    ]))
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['kimi-main'], undefined, store)

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported[0]).toMatchObject({ id: 'kimi-main', status: 'imported', quotaAutoEnabled: true })
    expect(store.modify).toHaveBeenCalledTimes(1)
    expect(store.modify.mock.calls[0][0]).toBe('kimi-main')
    // fetcher 必须显式落盘：catalog provider 无 models.json 条目时 fetch 侧
    // baseUrl/name 自动匹配读不到定义（与手动配置路径行为一致）
    const written = store.modify.mock.calls[0][1](undefined)
    expect(written.quota).toEqual({ enabled: true, fetcher: 'kimi-coding' })
  })

  it('组1 custom：仅 name 命中（baseUrl 非标准网关）也自动开启', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'glm-main', name: 'my glm service', baseUrl: 'https://gateway.example.com', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    await applyImport(prev.importId, ['glm-main'], undefined, store)

    expect(store.modify).toHaveBeenCalledTimes(1)
    const written = store.modify.mock.calls[0][1](undefined)
    expect(written.quota!.fetcher).toBe('zhipu')
  })

  it('组1 custom：cookie 类 preset（mimo）不自动开启——导入不提取 cookie，开了也是 no-credential', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'mimo-main', baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore()

    const out = await previewAndApply('mimo-main', store)
    expect(store.modify).not.toHaveBeenCalled()
    expect(out.imported[0].quotaAutoEnabled).toBeUndefined()
  })

  it('组1 custom：preset 未命中（无 baseUrl/name 关联）不写 extras', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([fp()])) // baseUrl example.com，name p1
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    await applyImport(prev.importId, ['p1'], undefined, store)

    expect(store.modify).not.toHaveBeenCalled()
  })

  it('组1 custom：requiresWorkspace preset（opencode-go）+ 明文 key 不自动开启——资源维度 fetcher 需 workspace 配置，导入侧不越权代开', async () => {
    // 命中链：name 'opencode' 词边界命中 opencode-go preset（requiresWorkspace 唯一声明者）。
    // 该用例锁导入链路端到端行为；注意 opencode-go 是 cookie 类，判定在 auth 条件先行返回，
    // requiresWorkspace 分支本身由下一条 matchAutoEnablePreset 单测锁定。
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'my-opencode', name: 'my opencode relay', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore()

    const out = await previewAndApply('my-opencode', store)
    expect(store.modify).not.toHaveBeenCalled()
    expect(out.imported[0].quotaAutoEnabled).toBeUndefined()
  })

  it('matchAutoEnablePreset 第四条件单测：api-key 类 preset 带 requiresWorkspace → undefined（对照组：去掉标记返回 preset）', () => {
    // 真实 preset 表中 requiresWorkspace 唯一声明者 opencode-go 是 cookie 类，走 auth 条件
    // 先行返回——第四条件对现网 preset 不可达，须注入合成 preset（api-key 类 + requiresWorkspace）
    // 才能触达 quota-auto-enable.ts 的 `if (preset.requiresWorkspace) return undefined` 分支。
    // 对照组证明 mock 生效且阻断仅来自 requiresWorkspace：删掉该分支时对照返回值翻转、用例变红。
    // presets 形参（契约必填，生产传 listQuotaPresets() 合并视图）此处传基线表占位——
    // matchQuotaPreset 已 mock，命中结果由 mockReturnValue 注入。
    const base = { fetcher: 'synthetic', label: 'Synthetic', auth: ['api-key'] as const, match: {} }
    vi.mocked(matchQuotaPreset)
      .mockReturnValueOnce({ ...base, params: [{ key: 'workspaceUrl', normalize: 'opencode-workspace' }] } satisfies QuotaPreset)
      .mockReturnValueOnce({ ...base } satisfies QuotaPreset)

    expect(matchAutoEnablePreset({ baseUrl: 'https://synthetic.example' }, 'plaintext', QUOTA_PRESETS)).toBeUndefined()
    expect(matchAutoEnablePreset({ baseUrl: 'https://synthetic.example' }, 'plaintext', QUOTA_PRESETS)).toEqual({ ...base })
  })

  it.each(['env', 'command'] as const)('组1 custom：%s 占位凭证不自动开启（quota 凭证链不解占位，开了只会查询失败）', async (credentialType) => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({
        _sourceName: 'kimi-ph',
        baseUrl: 'https://api.kimi.com/coding',
        _credentialType: credentialType,
        _apiKeyExtracted: true,
        apiKey: credentialType === 'env' ? '$KIMI_KEY' : '!op read key',
      }),
    ]))
    const store = fakeExtrasStore()

    // provider 本身照常导入（现状不变），只是不写 quota extras
    const out = await previewAndApply('kimi-ph', store)
    expect(out.imported[0]).toMatchObject({ status: 'imported' })
    expect(out.imported[0].quotaAutoEnabled).toBeUndefined()
    expect(store.modify).not.toHaveBeenCalled()
  })

  it('skipped（duplicate）不自动开启——不覆盖用户对既存 provider 的配置', async () => {
    vi.mocked(getProviderNames).mockReturnValue(['kimi-main'])
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['kimi-main'], undefined, store)

    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported[0]).toMatchObject({ status: 'skipped' })
    expect(applyOut.result.imported[0].quotaAutoEnabled).toBeUndefined()
    expect(store.modify).not.toHaveBeenCalled()
  })

  it('组2 孤儿凭据：kimi-coding / zai-coding-cn 模板命中 api-key 类 preset → 自动开启；xiaomi（cookie 类）不开启', async () => {
    vi.mocked(parseProviders).mockReturnValue({
      providers: [],
      orphanCredentials: [
        { providerId: 'kimi-coding', credentialType: 'plaintext', apiKey: 'sk-o1', warnings: [] },
        { providerId: 'zai-coding-cn', credentialType: 'plaintext', apiKey: 'sk-o2', warnings: [] },
        { providerId: 'xiaomi', credentialType: 'plaintext', apiKey: 'sk-o3', warnings: [] },
      ],
    })
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['kimi-coding', 'zai-coding-cn', 'xiaomi'], undefined, store)

    const calls = store.modify.mock.calls
    expect(calls).toHaveLength(2)
    const byId = new Map(calls.map(([pid, fn]) => [pid, (fn as (c: unknown) => unknown)(undefined)]))
    // kimi-coding：模板 baseUrl 'api.kimi.com' 命中 kimi preset
    expect(byId.get('kimi-coding')).toEqual({ quota: { enabled: true, fetcher: 'kimi-coding' } })
    // zai-coding-cn：模板 baseUrl 'open.bigmodel.cn' 命中 zhipu preset
    expect(byId.get('zai-coding-cn')).toEqual({ quota: { enabled: true, fetcher: 'zhipu' } })
    expect(byId.has('xiaomi')).toBe(false)
    // 结果条目标记：写成功的两条置 quotaAutoEnabled（前端 toast 依据），xiaomi 不置位
    if (!('result' in applyOut)) throw new Error('apply should succeed')
    const flagById = new Map(applyOut.result.imported.map((i) => [i.id, i.quotaAutoEnabled]))
    expect(flagById.get('kimi-coding')).toBe(true)
    expect(flagById.get('zai-coding-cn')).toBe(true)
    expect(flagById.get('xiaomi')).toBeUndefined()
  })

  it('merge 语义：既有 quota.enabled（手动关闭 false）→ 不覆盖不复活，extras 与 quota 原样保留', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore({ authMethod: 'api_key', quota: { enabled: false, credentialSource: 'provider' } })

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    const applyOut = await applyImport(prev.importId, ['kimi-main'], undefined, store)

    expect(store.modify).toHaveBeenCalledTimes(1)
    // 检查（quota-auto-enable.ts）：quota.enabled 已有值（含手动关闭 false）→ 原样返回，
    // 不覆盖不复活（对齐 provider-config-helper「用户已有 enabled 决定 → 不覆盖不复活」用例）
    const current: ProviderExtras = { authMethod: 'api_key', quota: { enabled: false, credentialSource: 'provider' } }
    const written = store.modify.mock.calls[0][1](current)
    expect(written).toBe(current)
    expect(written.quota).toEqual({ enabled: false, credentialSource: 'provider' })
    // 检查拦截 = 未发生真实写入 → 结果条目不置 quotaAutoEnabled（前端不 toast 不实报告）
    if (!('result' in applyOut)) throw new Error('apply should succeed')
    expect(applyOut.result.imported[0].quotaAutoEnabled).toBeUndefined()
  })

  it('merge 语义：quota 仅有 credentialSource（无 enabled 键）→ 写 enabled+fetcher 且保留 credentialSource 与 extras 字段域', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-plain' }),
    ]))
    const store = fakeExtrasStore()

    const prev = previewImport('pi')
    if (!('importId' in prev)) throw new Error('preview should succeed')
    await applyImport(prev.importId, ['kimi-main'], undefined, store)

    expect(store.modify).toHaveBeenCalledTimes(1)
    // 锁 merge 保留字段域：无 enabled 键（检查放行）→ spread 保留 quota 其余字段
    // （credentialSource）与 extras 字段域（authMethod），只写 enabled+fetcher。
    // enabled 在类型上必填，运行时缺键形态（磁盘 JSON）按本文件既有 unknown 断言构造
    const current = { authMethod: 'api_key', quota: { credentialSource: 'provider' } } as unknown as ProviderExtras
    const written = store.modify.mock.calls[0][1](current)
    expect(written.quota).toEqual({ enabled: true, fetcher: 'kimi-coding', credentialSource: 'provider' })
    expect(written.authMethod).toBe('api_key')
  })

  it('未注入 store（第 4 参缺省）→ 跳过写入，导入主语义不受影响', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-plain' }),
    ]))

    const out = await previewAndApply('kimi-main')
    expect(out.imported[0]).toMatchObject({ status: 'imported' })
    expect(out.imported[0].quotaAutoEnabled).toBeUndefined()
  })

  it('best-effort：extras 写失败不阻断导入（provider 已落盘，额度可手动配置）', async () => {
    vi.mocked(parseProviders).mockReturnValue(result([
      fp({ _sourceName: 'kimi-main', baseUrl: 'https://api.kimi.com/coding', apiKey: 'sk-plain' }),
    ]))
    const store = { modify: vi.fn(async () => { throw new Error('disk full') }) }

    // 写失败不置位：前端不得对未生效的自动开启 toast 实报
    const out = await previewAndApply('kimi-main', store)
    expect(out.imported[0]).toMatchObject({ status: 'imported' })
    expect(out.imported[0].quotaAutoEnabled).toBeUndefined()
    expect(out.failedCount).toBe(0)
  })
})
});


// ======================================================================
// ← src/services/migration/__tests__/run-extras-migration.test.ts
// ======================================================================

// ======================================================================
// ← src/services/migration/__tests__/run-extras-migration.test.ts
// ======================================================================



const configStore = { sentinel: 'config-store' } as unknown as IConfigStore

const extrasStore = { sentinel: 'extras-store' } as unknown as TaijiProviderStore


let logSpy: ReturnType<typeof vi.spyOn>

let warnSpy: ReturnType<typeof vi.spyOn>


describe('run-extras-migration', () => {
beforeEach(() => {
  vi.mocked(migrateProviderExtras).mockReset()
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  logSpy.mockRestore()
  warnSpy.mockRestore()
})
describe('runProviderExtrasMigration（sanitize 门控返回值契约）', () => {
  it('迁移成功（非 no-op）→ { ok: true, report 透传 } + console.log 摘要，store 参数原样转发', async () => {
    const report: ProviderExtrasMigrationReport = {
      migrated: ['zai-coding-cn', 'ghost-shell'],
      removedShells: ['ghost-shell'],
      noOp: false,
      skippedExisting: ['p2'],
    }
    vi.mocked(migrateProviderExtras).mockResolvedValue(report)

    const outcome = await runProviderExtrasMigration(configStore, extrasStore)

    expect(outcome.ok).toBe(true)
    expect(outcome.report).toBe(report) // 同引用透传（调用方观测迁移详情）
    expect(migrateProviderExtras).toHaveBeenCalledTimes(1)
    expect(migrateProviderExtras).toHaveBeenCalledWith(configStore, extrasStore)
    expect(logSpy).toHaveBeenCalledTimes(1)
    expect(logSpy.mock.calls[0][0]).toBe('[runtime] provider extras migration:')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('迁移成功且 no-op → { ok: true, report } 不打任何日志（幂等启动不刷屏）', async () => {
    const report: ProviderExtrasMigrationReport = { migrated: [], removedShells: [], noOp: true, skippedExisting: [] }
    vi.mocked(migrateProviderExtras).mockResolvedValue(report)

    const outcome = await runProviderExtrasMigration(configStore, extrasStore)

    expect(outcome).toEqual({ ok: true, report })
    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('迁移 reject → 不上抛 + { ok: false }（门控依据：寄生数据仍在 models.json）+ console.warn', async () => {
    vi.mocked(migrateProviderExtras).mockRejectedValue(new Error('disk full'))

    const outcome = await runProviderExtrasMigration(configStore, extrasStore)

    expect(outcome).toEqual({ ok: false })
    expect(outcome.report).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toBe('[runtime] provider extras migration failed (will retry on next startup):')
    expect(logSpy).not.toHaveBeenCalled()
  })
})
});


// ======================================================================
// ← src/services/migration/__tests__/source-detector.test.ts
// ======================================================================

// ======================================================================
// ← src/services/migration/__tests__/source-detector.test.ts
// ======================================================================



// statSync 通过查表判断是目录还是文件。

type FsEntry =
  | { type: 'dir'; children: string[] }   // 目录及其直接子名
  | { type: 'file' }
                       // 文件

function buildFs(filesystem: Record<string, FsEntry>): void {
  // existsSync：任何登记的 path（dir 或 file）都视为存在
  vi.mocked(fs.existsSync).mockImplementation((p) => {
    const norm = String(p)
    return Object.prototype.hasOwnProperty.call(filesystem, norm)
  })
  // readdirSync：返回目录的 children（非目录抛错）；withFileTypes 时按登记表给出 dirent 形态
  vi.mocked(fs.readdirSync).mockImplementation((((p: unknown, opts?: { withFileTypes?: boolean }) => {
    const norm = String(p)
    const entry = filesystem[norm]
    if (entry?.type !== 'dir') throw new Error(`readdirSync: not a directory: ${norm}`)
    if (opts?.withFileTypes === true) {
      return entry.children.map((name) => {
        const child = filesystem[`${norm}/${name}`]
        return {
          name,
          isDirectory: () => child?.type === 'dir',
          isFile: () => child?.type === 'file',
          isSymbolicLink: () => false,
        }
      })
    }
    return entry.children
  }) as unknown as typeof fs.readdirSync))
  // statSync：返回带 isDirectory() 的对象。文件标记为 file，目录标记为 dir。
  // 未登记 path 视为文件（不应在测试中发生）。
  vi.mocked(fs.statSync).mockImplementation((((p: unknown) => {
    const norm = String(p)
    const entry = filesystem[norm]
    return {
      isDirectory: () => entry?.type === 'dir',
      isFile: () => entry?.type === 'file',
    }
  }) as unknown as typeof fs.statSync))
}


// path join 行为：source-detector 内部用 node:path join，此处不 mock，用真实 join。
// 测试用的 homeDir = '/home/test'，各源目录路径由 detectSources 内部 join 生成。

const HOME = '/home/test'

const CLAUDE_SKILLS = `${HOME}/.claude/skills`

const CLAUDE_AGENTS = `${HOME}/.claude/agents`

const CODEX_SKILLS = `${HOME}/.codex/skills`

const PI_SKILLS = `${HOME}/.pi/agent/skills`

const ZCODE_SKILLS = `${HOME}/.zcode/skills`


// 持有 mock 后的 node:fs 引用，便于每个 case 重新 setup


let fs: typeof import('node:fs')



describe('source-detector', () => {
beforeEach(async () => {
  fs = await import('node:fs')
  vi.clearAllMocks()
})
describe('detectSources 纯函数', () => {
  it('4 源全安装：各源返回正确 skillCount，claude 额外有 agentCount', () => {
    // 构造虚拟文件系统：
    // - claude: skills 含 2 个 SKILL.md（1 个直接、1 个在子目录）；agents 含 2 个 *.md
    // - codex:  skills 含 3 个 SKILL.md（全在子目录，递归计数）
    // - pi:     skills 含 1 个 SKILL.md（直接）
    // - zcode:  skills 含 0 个 SKILL.md（空目录但存在）
    buildFs({
      // claude skills 树
      [CLAUDE_SKILLS]: { type: 'dir', children: ['skill-a', 'skill-b', 'README.md'] },
      [`${CLAUDE_SKILLS}/skill-a`]: { type: 'dir', children: ['SKILL.md'] },
      [`${CLAUDE_SKILLS}/skill-a/SKILL.md`]: { type: 'file' },
      [`${CLAUDE_SKILLS}/skill-b`]: { type: 'dir', children: ['SKILL.md'] },
      [`${CLAUDE_SKILLS}/skill-b/SKILL.md`]: { type: 'file' },
      [`${CLAUDE_SKILLS}/README.md`]: { type: 'file' },
      // claude agents 树（顶层 *.md）
      [CLAUDE_AGENTS]: { type: 'dir', children: ['coder.md', 'reviewer.md', 'subdir'] },
      [`${CLAUDE_AGENTS}/coder.md`]: { type: 'file' },
      [`${CLAUDE_AGENTS}/reviewer.md`]: { type: 'file' },
      [`${CLAUDE_AGENTS}/subdir`]: { type: 'dir', children: ['nested.md'] },
      [`${CLAUDE_AGENTS}/subdir/nested.md`]: { type: 'file' },
      // codex skills 树（3 个 SKILL.md 全在子目录）
      [CODEX_SKILLS]: { type: 'dir', children: ['s1', 's2', 's3'] },
      [`${CODEX_SKILLS}/s1`]: { type: 'dir', children: ['SKILL.md'] },
      [`${CODEX_SKILLS}/s1/SKILL.md`]: { type: 'file' },
      [`${CODEX_SKILLS}/s2`]: { type: 'dir', children: ['SKILL.md'] },
      [`${CODEX_SKILLS}/s2/SKILL.md`]: { type: 'file' },
      [`${CODEX_SKILLS}/s3`]: { type: 'dir', children: ['SKILL.md'] },
      [`${CODEX_SKILLS}/s3/SKILL.md`]: { type: 'file' },
      // pi skills（1 个直接 SKILL.md）
      [PI_SKILLS]: { type: 'dir', children: ['SKILL.md'] },
      [`${PI_SKILLS}/SKILL.md`]: { type: 'file' },
      // zcode skills（空目录，存在但无 SKILL.md）
      [ZCODE_SKILLS]: { type: 'dir', children: [] },
    })

    const results = detectSources(HOME)
    // 4 项
    expect(results).toHaveLength(4)
    // 按源断言
    const bySource = new Map(results.map(r => [r.source, r]))
    // claude: installed + skillCount=2 + agentCount=2（顶层 .md，不递归）
    const claude = bySource.get('claude')!
    expect(claude.installed).toBe(true)
    expect(claude.dir).toBe(CLAUDE_SKILLS)
    expect(claude.skillCount).toBe(2)
    expect(claude.agentCount).toBe(2)
    expect(claude.providerCount).toBeUndefined()
    // codex: installed + skillCount=3（递归）
    const codex = bySource.get('codex')!
    expect(codex.installed).toBe(true)
    expect(codex.skillCount).toBe(3)
    expect(codex.agentCount).toBeUndefined()
    // pi: installed + skillCount=1
    const pi = bySource.get('pi')!
    expect(pi.installed).toBe(true)
    expect(pi.skillCount).toBe(1)
    expect(pi.agentCount).toBeUndefined()
    // zcode: installed（空目录存在）+ skillCount=0
    const zcode = bySource.get('zcode')!
    expect(zcode.installed).toBe(true)
    expect(zcode.skillCount).toBe(0)
    expect(zcode.agentCount).toBeUndefined()
  })

  it('某源未安装（目录不存在）：installed=false，无 count 字段', () => {
    // 只登记 claude，其余 3 源目录不存在
    buildFs({
      [CLAUDE_SKILLS]: { type: 'dir', children: ['SKILL.md'] },
      [`${CLAUDE_SKILLS}/SKILL.md`]: { type: 'file' },
      [CLAUDE_AGENTS]: { type: 'dir', children: ['a.md'] },
      [`${CLAUDE_AGENTS}/a.md`]: { type: 'file' },
    })

    const results = detectSources(HOME)
    const bySource = new Map(results.map(r => [r.source, r]))

    // claude 仍 installed
    expect(bySource.get('claude')!.installed).toBe(true)
    // codex/pi/zcode 都未安装
    for (const src of ['codex', 'pi', 'zcode'] as const) {
      const r = bySource.get(src)!
      expect(r.installed).toBe(false)
      expect(r.skillCount).toBeUndefined()
      expect(r.agentCount).toBeUndefined()
      expect(r.providerCount).toBeUndefined()
      // dir 仍返回（路径已知，只是不存在）
      expect(r.dir).toBe(src === 'codex' ? CODEX_SKILLS : src === 'pi' ? PI_SKILLS : ZCODE_SKILLS)
    }
  })

  it('SKILL.md 文件名不分大小写（Skill.md / skill.md 都计数）', () => {
    buildFs({
      [CLAUDE_SKILLS]: { type: 'dir', children: ['a', 'b'] },
      [`${CLAUDE_SKILLS}/a`]: { type: 'dir', children: ['Skill.md'] },
      [`${CLAUDE_SKILLS}/a/Skill.md`]: { type: 'file' },
      [`${CLAUDE_SKILLS}/b`]: { type: 'dir', children: ['skill.md'] },
      [`${CLAUDE_SKILLS}/b/skill.md`]: { type: 'file' },
      [CLAUDE_AGENTS]: { type: 'dir', children: [] },
    })
    const results = detectSources(HOME)
    const claude = results.find(r => r.source === 'claude')!
    expect(claude.installed).toBe(true)
    expect(claude.skillCount).toBe(2)
  })

  it('claude 仅 skill 目录存在（agent 目录缺失）：installed=true，agentCount=0', () => {
    buildFs({
      [CLAUDE_SKILLS]: { type: 'dir', children: ['SKILL.md'] },
      [`${CLAUDE_SKILLS}/SKILL.md`]: { type: 'file' },
      // claude agents 不存在
    })
    const results = detectSources(HOME)
    const claude = results.find(r => r.source === 'claude')!
    expect(claude.installed).toBe(true)
    expect(claude.skillCount).toBe(1)
    expect(claude.agentCount).toBe(0)
  })

  it('claude 仅 agent 目录存在（skill 目录缺失）：installed=true，skillCount=0，agentCount=计数', () => {
    buildFs({
      // claude skills 不存在
      [CLAUDE_AGENTS]: { type: 'dir', children: ['x.md', 'y.md'] },
      [`${CLAUDE_AGENTS}/x.md`]: { type: 'file' },
      [`${CLAUDE_AGENTS}/y.md`]: { type: 'file' },
    })
    const results = detectSources(HOME)
    const claude = results.find(r => r.source === 'claude')!
    expect(claude.installed).toBe(true)
    expect(claude.skillCount).toBe(0)
    expect(claude.agentCount).toBe(2)
  })

  it('纯函数不抛异常：传入不存在的 homeDir，所有源 installed=false', () => {
    // 全空文件系统（existsSync 全 false）
    buildFs({})
    expect(() => detectSources('/nonexistent/home')).not.toThrow()
    const results = detectSources('/nonexistent/home')
    expect(results).toHaveLength(4)
    expect(results.every(r => r.installed === false)).toBe(true)
    expect(results.every(r => r.skillCount === undefined)).toBe(true)
  })

  it('readdirSync 抛异常时降级：installed=true + error=unreadable + 计数缺省（RT-5#5，不填 0）', () => {
    // claude skill 目录「存在」但 readdir 抛错（权限/IO 异常）→「不可读」显形：
    // 保留 installed=true（目录存在），计数字段缺省（0 是「已安装且为空」的实测语义），
    // 与「未安装」「0 个」三态区分
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === CLAUDE_SKILLS || String(p) === CLAUDE_AGENTS)
    vi.mocked(fs.readdirSync).mockImplementation((() => {
      throw new Error('EACCES')
    }) as unknown as typeof fs.readdirSync)
    vi.mocked(fs.statSync).mockImplementation((() => ({
      isDirectory: () => true,
    })) as unknown as typeof fs.statSync)

    expect(() => detectSources(HOME)).not.toThrow()
    const results = detectSources(HOME)
    const claude = results.find(r => r.source === 'claude')!
    // 两个目录都 existsSync=true 但顶层 readdir 抛错 → countSkillFiles/countAgentFiles 上抛
    // 被 detect 层捕获 → error='unreadable'，计数缺省（非 0 假数据）
    expect(claude.installed).toBe(true)
    expect(claude.skillCount).toBeUndefined()
    expect(claude.agentCount).toBeUndefined()
    expect(claude.error).toBe('unreadable')
    // 其余源目录不存在 → 维持「未安装」三态（无 error 字段）
    const codex = results.find(r => r.source === 'codex')!
    expect(codex.installed).toBe(false)
    expect(codex.error).toBeUndefined()
  })

  it('返回数组顺序为 claude / codex / pi / zcode', () => {
    buildFs({})
    const results = detectSources(HOME)
    expect(results.map(r => r.source)).toEqual(['claude', 'codex', 'pi', 'zcode'])
  })
})
});

