/**
 * default-model-instance-override.test（provider-instances 设计；修剪轮 provider-instances-r2）。
 *
 * 断言面：默认模型有效性裁定对实例的「有效模型集」与「可用凭据」两条读侧判据——
 * - 显式 models override 存在即整表覆盖：default 指向 override 条目时原样存活（不 auto-fix
 *   改写 settings.json），指向 override 之外的 base 模型时按 override 首项 auto-fix；条目 id
 *   不在 base 定义集（内置快照 / 模板 ⊕ 远程元数据，不含 pi.dev overlay 与 models.json）的
 *   丢弃（与 pi 侧实例桥同一判定链），畸形条目 = 该实例不作默认候选；
 * - command 形态（`!` 前缀）凭据的实例按无凭据处置（与 listProviders、pi 侧实例桥读侧拒绝
 *   同一结论）：不裁定，走 fallback；
 * - 有效模型集 = 实例在 pi 执行侧的可执行集（G8，按 pi 侧实例桥注册形态分型）：
 *   **后缀实例**在 pi 里没有 base 定义可继承，实例桥显式携带内置快照（instances-bridge
 *   currentBaseModels = getBuiltinModels）——pi.dev 目录 overlay 独有模型设为默认时判失效并
 *   auto-fix（否则用户会在实例上选到 pi 未注册的模型，切模型 Model not found）；
 *   **同 id 实例**省略 models = 真继承 base 组合定义（内置目录 ⊕ pi.dev 目录 ⊕ models.json），
 *   overlay 独有模型同样可执行 —— 判失效改写 settings.json 会把合法配置静默改掉（因此必须
 *   原样存活）；但「可执行」的判据是 **pi 自己落盘的 `<piAgentDir>/models-store.json`**，
 *   不是 taiji 自刷缓存 `<dataDir>/provider-catalog-overlay.json`（pi 进程不读后者、两份源
 *   各自刷新，自刷缓存可领先；按领先条目放行 → pi 侧 set_model 报 Model not found）；
 *   两者的 base provider 自身 overlay 模型（展示合并视图）均合法。pi store **缺失 / 损坏 /
 *   无该 base 条目** = 无从判定 → pass-through（不判失效、不改写 settings，交 pi 执行侧
 *   显式报错）；pi store 条目**缺 lastModified** → pi 自己的 isNewer 恒不并入 → 按快照裁定。
 *
 * 环境：models/settings 路径重定向到 mkdtemp（fs-guard 白名单内）；实例清单经
 * initProviderInstancesReader 注入（生产组合根同款装配形态）。
 *
 * 真文件系统协作（mkdtemp）：入真文件系统协作测试池（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderInstance } from '@taiji/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import builtinData from '../../../generated/builtin-providers.json'
import type { IProviderCredentialResolver } from '../../../services/ports/provider-credential-resolver.js'
import {
  findValidDefaultModel,
  getDefaultModel,
  initProviderCredentialResolver,
  initProviderInstancesReader,
  setModelsPath,
} from '../pi-provider-store.js'
import { invalidateSettingsCache, readSettings, setSettingsPath } from '../pi-settings-store.js'

let dir: string
let agentDir: string

const anthropicBaseModelIds: string[] = (builtinData.providers as Array<{ id: string; models: Array<{ id: string }> }>)
  .find(p => p.id === 'anthropic')?.models.map(m => m.id) ?? []

function writeSettings(defaultProvider?: string, defaultModel?: string): void {
  const s: Record<string, unknown> = {}
  if (defaultProvider) s.defaultProvider = defaultProvider
  if (defaultModel) s.defaultModel = defaultModel
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(s, null, 2))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'default-model-instance-'))
  agentDir = join(dir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
})

afterEach(() => {
  initProviderInstancesReader(undefined)
  initProviderCredentialResolver(undefined)
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function injectInstances(instances: Array<{ id: string; instanceOf: string } & Partial<Omit<ProviderInstance, 'id' | 'instanceOf'>>>): void {
  initProviderInstancesReader({ listSync: () => instances as ProviderInstance[] })
}

/** pi.dev 目录 overlay 独有模型（内置快照里没有的 id）。 */
const OVERLAY_ONLY = 'g8-overlay-new-model'

/** overlay 条目模型体（own 缓存与 pi store 两份落盘物同形，只有外层包装不同）。 */
const OVERLAY_MODEL_PAYLOAD = {
  id: OVERLAY_ONLY, name: 'Claude Overlay New', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com',
  reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000, maxTokens: 8192,
}

/** taiji 自刷缓存落盘（runtime provider-catalog-overlay.json）；lastModified 晚于快照构建时刻 = fresh。
 * pi 进程从不读这份（展示合并视图专用）——判「pi 能跑」不能取数于此。 */
function writeOverlay(lastModified: number): void {
  writeFileSync(join(dir, 'provider-catalog-overlay.json'), JSON.stringify({
    version: 1,
    checkedAt: Date.now(),
    entries: {
      anthropic: { lastModified, models: [OVERLAY_MODEL_PAYLOAD] },
    },
  }))
}

/** pi 自己落盘的目录缓存（FileModelsStore，顶层 providerId 分桶）——pi 执行侧唯一可见源，
 * 同 id 实例的继承/有效性集只认这份。 */
function writePiStore(lastModified: number, models: unknown[] = [OVERLAY_MODEL_PAYLOAD]): void {
  writeFileSync(join(agentDir, 'models-store.json'), JSON.stringify({
    anthropic: { lastModified, models },
  }))
}

/** pi store 条目缺 lastModified（旧版 pi 落盘 / 首次请求失败后落盘）——pi 自己的恢复相位把
 * 这类条目恒当作不新（isNewer 对 undefined 恒 false），remoteModels 据此把整条 overlay 过滤掉。 */
function writePiStoreWithoutLastModified(models: unknown[] = [OVERLAY_MODEL_PAYLOAD]): void {
  writeFileSync(join(agentDir, 'models-store.json'), JSON.stringify({
    anthropic: { checkedAt: Date.now(), models },
  }))
}

describe('实例默认模型裁定：models override 读侧整表覆盖', () => {
  /** override 选中 / 未选中的两个真实 base 模型（选择条目必须解析到 base 当前定义）。 */
  const SELECTED = anthropicBaseModelIds[0]!
  const UNSELECTED = anthropicBaseModelIds.find(id => id !== SELECTED)!
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})

  beforeEach(() => {
    consoleWarn.mockClear()
  })

  it('default 指向 override 条目 → 原样存活（wasFixed:false，settings 不被改写）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: SELECTED }] }])
    writeSettings('anthropic-2', SELECTED)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic-2', modelId: SELECTED }, wasFixed: false })
    expect(getDefaultModel()).toEqual({ provider: 'anthropic-2', modelId: SELECTED })
    expect(readSettings().defaultModel).toBe(SELECTED)
  })

  it('default 指向 override 之外的 base 模型 → 按有效集（override）首项 auto-fix', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: SELECTED }] }])
    writeSettings('anthropic-2', UNSELECTED)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic-2', modelId: SELECTED })
    expect(outcome.wasFixed).toBe(true)
  })

  it('override 条目 id 不在 base 定义集（pi 侧实例桥同样丢弃该条）→ 全部丢弃视同缺省继承：default 指向它判失效并 auto-fix', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: 'ghost-model' }] }])
    writeSettings('anthropic-2', 'ghost-model')
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic-2', modelId: SELECTED })
    expect(outcome.wasFixed).toBe(true)
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('丢弃 1 of 1 个条目'))
  })

  it('override 含畸形条目 → 该实例不作默认候选（pi 侧实例桥同样跳过注册）：返回 null、settings 不被改写', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [null] as unknown as ProviderInstance['models'] }])
    writeSettings('anthropic-2', SELECTED)
    expect(findValidDefaultModel()).toEqual({ result: null, wasFixed: false })
    expect(readSettings().defaultModel).toBe(SELECTED)
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('含畸形条目'))
  })

  it('override 缺省：default 指向 base 模型原样存活（行为回归不变）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic-2', SELECTED)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic-2', modelId: SELECTED }, wasFixed: false })
  })
})

describe('实例默认模型裁定：command 形态凭据 = 无凭据', () => {
  it('! 前缀凭据的实例不裁定（pi 侧不注册，默认指向它时不冒充有效）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: '!echo should-not-run' }])
    writeSettings('anthropic-2', anthropicBaseModelIds[0])
    const outcome = findValidDefaultModel()
    expect(outcome.result).toBeNull()
    expect(outcome.wasFixed).toBe(false)
    expect(readSettings().defaultModel).toBe(anthropicBaseModelIds[0])
  })
})

describe('实例默认模型裁定：后缀实例的 pi.dev 目录 overlay 独有模型不属有效集（pi 里无 base 可继承，桥只注册内置快照）', () => {
  it('overlay fresh 的独有模型设为后缀实例默认 → 判失效并按内置快照首项 auto-fix（显示 = pi 侧注册集，settings 被改写）', () => {
    writeOverlay(Date.now() + 86_400_000)
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic-2', OVERLAY_ONLY)
    // getDefaultModel = findValidDefaultModel + wasFixed 时写回 settings（auto-fix 生效路径）
    expect(getDefaultModel()).toEqual({ provider: 'anthropic-2', modelId: anthropicBaseModelIds[0] })
    expect(readSettings().defaultModel).toBe(anthropicBaseModelIds[0])
  })

  it('overlay expired：同一裁决（后缀口径与 overlay 三态无关）→ 判失效并 auto-fix', () => {
    writeOverlay(1)
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic-2', OVERLAY_ONLY)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic-2', modelId: anthropicBaseModelIds[0] })
    expect(outcome.wasFixed).toBe(true)
  })
})

describe('实例默认模型裁定：同 id 实例（省略 models = 真继承 base 组合定义，pi 可见源含 pi.dev 目录 overlay）', () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})

  beforeEach(() => {
    consoleWarn.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('pi 已落盘的 overlay 独有模型设为同 id 实例默认 → 原样存活（pi 侧继承集含它，settings 不被改写、无 auto-fix warn）', () => {
    writeOverlay(Date.now() + 86_400_000)
    writePiStore(Date.now() + 86_400_000)
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic', modelId: OVERLAY_ONLY }, wasFixed: false })
    expect(getDefaultModel()).toEqual({ provider: 'anthropic', modelId: OVERLAY_ONLY })
    expect(readSettings().defaultModel).toBe(OVERLAY_ONLY)
    expect(consoleWarn).not.toHaveBeenCalled()
  })

  it('pi store 缺失（pi 还没刷新过目录 / 文件被删）→ pass-through：默认原样存活、settings 不被改写（无从判定 ≠ 模型不存在）', () => {
    // 合并视图 fresh（无同 id 实例时 base 行的数据源），但 pi 侧完全无落盘物：无从判定可执行集。
    // 此时判失效改写 settings 会把用户合法配置静默改掉（与 base 路径 never-seen 门相反）。
    writeOverlay(Date.now() + 86_400_000)
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic', modelId: OVERLAY_ONLY }, wasFixed: false })
    expect(getDefaultModel()).toEqual({ provider: 'anthropic', modelId: OVERLAY_ONLY })
    expect(readSettings().defaultModel).toBe(OVERLAY_ONLY)

    // 恢复路径 = pi 自己的目录刷新把条目写进 store：同一默认重新进入可判定面（此时确实可执行）
    writePiStore(Date.now() + 86_400_000)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic', modelId: OVERLAY_ONLY }, wasFixed: false })
  })

  it('pi store 损坏（就地写半写窗口）→ pass-through：不判失效、settings 逐字节不变', () => {
    writeFileSync(join(agentDir, 'models-store.json'), '{broken json')
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic', modelId: OVERLAY_ONLY }, wasFixed: false })
    expect(readSettings().defaultModel).toBe(OVERLAY_ONLY)
  })

  it('pi store 已刷新但未含自刷缓存领先条目 → 领先条目不属可执行集：默认按快照首项 auto-fix', () => {
    // 自刷缓存 fresh（展示合并视图可见），pi store 也是 fresh 但条目只有 pi 自己那份：
    // 领先条目在 pi 侧未落盘，放行即 set_model 报 Model not found
    writeOverlay(Date.now() + 86_400_000)
    writePiStore(Date.now() + 86_400_000, [{ ...OVERLAY_MODEL_PAYLOAD, id: 'g8-pi-store-only-model' }])
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic', modelId: anthropicBaseModelIds[0] })
    expect(outcome.wasFixed).toBe(true)
  })

  it('pi store 条目缺 lastModified（旧版 pi 落盘）→ pi 侧恒不并入可执行集 → 判失效并按快照首项 auto-fix', () => {
    writePiStoreWithoutLastModified()
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic', modelId: anthropicBaseModelIds[0] })
    expect(outcome.wasFixed).toBe(true)
  })

  it('pi store 里的条目过期（pi 本地恢复相位不并入 remote）→ 继承集退化为内置快照 → 判失效并按快照首项 auto-fix', () => {
    writePiStore(1)
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic', OVERLAY_ONLY)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic', modelId: anthropicBaseModelIds[0] })
    expect(outcome.wasFixed).toBe(true)
  })

  it('override 选择集折叠到 base 定义集：overlay 独有 id 被丢（余项非空 = selection），默认指向它 → auto-fix', () => {
    writeOverlay(Date.now() + 86_400_000)
    injectInstances([{
      id: 'anthropic',
      instanceOf: 'anthropic',
      apiKey: 'k',
      models: [{ id: OVERLAY_ONLY }, { id: anthropicBaseModelIds[1] }],
    }])
    writeSettings('anthropic', OVERLAY_ONLY)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic', modelId: anthropicBaseModelIds[1] })
    expect(outcome.wasFixed).toBe(true)
  })
})

describe('默认模型惰性兜底：停用实例不作候选，启用且带凭据的兄弟实例作候选', () => {
  /** 凭据 resolver 替身：给定 id 一律判「凭据可解析」（停用实例的 key 仍留在文件里，同一形态）。 */
  function injectResolver(credentialedIds: string[]): void {
    initProviderCredentialResolver({
      hasProviderCredential: (id: string) => credentialedIds.includes(id),
      listCredentialBackedProviderIds: () => new Set(credentialedIds),
      resolveProviderCredential: async () => undefined,
      resolveProviderApiKeyRaw: async () => undefined,
      resolveProviderBaseUrl: () => undefined,
    } as unknown as IProviderCredentialResolver)
  }

  it('同 id 首实例被停用 → 凭据仍可解析也不被惰性兜底重选为默认（返回 null，settings 不被改写）', () => {
    injectInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'k', enabled: false }])
    injectResolver(['anthropic'])
    writeSettings('anthropic', anthropicBaseModelIds[0])
    expect(findValidDefaultModel()).toEqual({ result: null, wasFixed: false })
    expect(readSettings().defaultProvider).toBe('anthropic')
  })

  it('default 指向已停用的后缀实例 → 惰性兜底取启用且带凭据的兄弟实例（临时展示，不写回 settings）', () => {
    injectInstances([
      { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k2', enabled: false },
      { id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'k3' },
    ])
    injectResolver(['anthropic-2', 'anthropic-3'])
    writeSettings('anthropic-2', anthropicBaseModelIds[0])
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic-3', modelId: anthropicBaseModelIds[0] }, wasFixed: false })
    expect(readSettings().defaultProvider).toBe('anthropic-2')
  })

  it('instanceOf 不在编译期快照（手改 / 旧版实例文件 / pi 升级删 provider）→ 无可裁定材料，不作候选（不产空 modelId）', () => {
    // 快照里查不到 base 首模型 = 该实例没有可传的「有效集里的一个模型」。旧行为把空串当
    // modelId pass-through 返回，消费端（session-lifecycle 拼 `${provider}/${modelId}`）
    // 落成 `<instanceId>/`；兜底候选必须有可用模型，无从裁定时跳过。
    injectInstances([{ id: 'ghost-base', instanceOf: 'ghost-base', apiKey: 'k' }])
    writeSettings()
    expect(findValidDefaultModel()).toEqual({ result: null, wasFixed: false })
    expect(getDefaultModel()).toBeNull()
  })

  it('兄弟实例无可用凭据（command 形态）或同样被停用 → 不作候选', () => {
    injectInstances([
      { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k2', enabled: false },
      { id: 'anthropic-3', instanceOf: 'anthropic', apiKey: '!echo should-not-run' },
      { id: 'anthropic-4', instanceOf: 'anthropic', apiKey: 'k4', enabled: false },
    ])
    injectResolver(['anthropic-2', 'anthropic-3', 'anthropic-4'])
    writeSettings('anthropic-2', anthropicBaseModelIds[0])
    expect(findValidDefaultModel()).toEqual({ result: null, wasFixed: false })
  })
})
