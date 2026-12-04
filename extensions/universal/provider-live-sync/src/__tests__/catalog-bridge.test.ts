/**
 * catalog-bridge 单元测试（设计 §4.2「单元（extension）」的投喂分支断言）。
 *
 * 被测面 = `src/catalog-bridge.ts` 的投喂分支：env 检测（R1）→ 两份缓存新者胜合并 →
 * 三态判定与并集（D2）→ `registerProvider` + `refreshModels` 钩子（D1/D5）→ 运行中注册
 * 对账（`reconcile`：工厂期非 fresh 的 provider 在缓存变 fresh 后补注册）→ mtime 短路
 * → R2/R3/R4/R5/R6/R7 的 fail-safe 降级。判据本体（解析/合并/三态/并集）的单测在
 * llm-shared 包，本文件只测「IO + 日志 + 注册」这一层的接线与降级。
 *
 * 与 model-sync.test.ts 的分工：那份测 session_start 加载时同步的刷新/护栏语义；
 * 本文件测目录投喂，直接调 `injectCatalogOverlay`（文末「session_start 接线」组除外
 * ——它证的是 index.ts 的接线）。
 *
 * 隔离方式：
 * - env：`TAIJI_AGENT_DATA_DIR` / `PI_CODING_AGENT_DIR` 各指一个 mkdtemp 真实目录
 *   （vitest 防线的 global-setup 恒把前者钉到 tmp，故每个用例显式覆盖并还原）；
 * - logger：mock `@zhushanwen/pi-extension-logger` 的 `getLogger` 返回 spy 三元组——
 *   debug/warn/error 的分级正是 R2/R3/R5/R7 的断言对象，而真实 logger 的 debug 只落
 *   文件日志（无 appendEntry 出口），不 mock 就断言不了级别；
 * - pi：fake `{ registerProvider, on, appendEntry }`，`registerProvider` 是 spy——
 *   R4 的「抛错不扩散」靠它按 provider 选择性抛错来驱动。
 *
 * mtime 控制用真实临时文件 + `utimesSync` 钉死时刻戳（不用 fake timers——被测的是
 * 文件系统的 mtime 比较，fake 时钟碰不到它）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getBuiltinModelDataGeneratedAt, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from '@earendil-works/pi-coding-agent'
import providerLiveSync from '../index.ts'

import {
  injectCatalogOverlay,
  type CatalogOverlayBridge,
} from '../catalog-bridge.ts'
import { startWithRegistryCtx } from './session-sync-harness.ts'

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

/** mock pi 宿主的 getAgentDir 指向真实 tmp fixture（与 model-sync.test.ts 同手法）。
 *  全部用例都需要它：catalog-bridge 的 pi store 路径经 llm-shared 的 getPiStorePath
 *  委托 pi getAgentDir 推导（不读 env），mock 不指向 tmp 会落到相对路径。 */
const piMocks = vi.hoisted(() => ({ agentDir: '' }))

vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMocks,
  setPiHandle: () => {},
  createLogger: () => loggerMocks,
}))

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => piMocks.agentDir,
}))

// ── 夹具常量 ──────────────────────────────────────────────

/** staleness 基准时刻（pi-ai 官方导出）；fresh 条目必须严格晚于它。 */
const GENERATED_AT = getBuiltinModelDataGeneratedAt() ?? 0
const FRESH_AT = GENERATED_AT + 60_000
/** 远端 404/501 落盘的否定信号（lastModified:0 恒判 expired）。 */
const NEGATIVE_SIGNAL_AT = 0

/** 有内置基线的真实 catalog provider（3 个 chat 模型）——并集断言要用真基线。 */
const REAL_PROVIDER = 'minimax-cn'
/** 无内置基线的合成 provider id——R3 的「同 id 无可继承定义」分支要靠空基线构造。 */
const SYNTHETIC_PROVIDER = 'overlay-test-provider'

/** mtime 钉死用的三个固定时刻（相差足够大，避免文件系统时间粒度吞掉差异）。 */
const MTIME_T0 = new Date('2024-01-02T03:04:05.000Z')
const MTIME_T1 = new Date('2024-06-07T08:09:10.000Z')
const MTIME_T2 = new Date('2025-01-02T03:04:05.000Z')

type RefreshModelsFn = NonNullable<ProviderConfig['refreshModels']>
type RefreshModelsContext = Parameters<RefreshModelsFn>[0]

/** 钩子的 context 入参（被测钩子不读它，只按签名形状造一个可传值）。 */
function fakeRefreshContext(): RefreshModelsContext {
  return {
    allowNetwork: false,
    signal: new AbortController().signal,
    publish: async () => true,
  } as unknown as RefreshModelsContext
}

type FakePi = {
  registerProvider: ReturnType<typeof vi.fn<(provider: string, config: ProviderConfig) => void>>
  on: ReturnType<typeof vi.fn>
  appendEntry: ReturnType<typeof vi.fn>
}

function makePi(): FakePi {
  return {
    registerProvider: vi.fn<(provider: string, config: ProviderConfig) => void>(),
    on: vi.fn(),
    appendEntry: vi.fn(),
  }
}

function asApi(pi: FakePi): ExtensionAPI {
  return pi as unknown as ExtensionAPI
}

/** 取某 provider 的注册入参（找不到即抛——注册缺失是缺陷形态，不是可断言的降级）。 */
function registeredConfig(pi: FakePi, providerId: string): ProviderConfig {
  const call = pi.registerProvider.mock.calls.find((c) => c[0] === providerId)
  if (call === undefined) throw new Error(`provider ${providerId} 未被 registerProvider 注册`)
  return call[1]
}

function modelIds(config: ProviderConfig): string[] {
  return (config.models ?? []).map((m) => m.id)
}

/** 调某 provider 的 refreshModels 钩子（R6/R7 的 undefined 分支原样返回，不做转换）。 */
async function callHook(pi: FakePi, providerId: string): Promise<ProviderModelConfig[] | undefined> {
  const hook = registeredConfig(pi, providerId).refreshModels
  if (hook === undefined) throw new Error(`provider ${providerId} 的注册未携带 refreshModels 钩子`)
  return hook(fakeRefreshContext())
}

// ── 生命周期（env + 临时目录）──────────────────────────────

let dataDir: string
let agentDir: string
let savedDataDir: string | undefined
let savedAgentDirEnv: string | undefined

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'catalog-bridge-data-'))
  agentDir = mkdtempSync(join(tmpdir(), 'catalog-bridge-agent-'))
  savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  process.env.PI_CODING_AGENT_DIR = agentDir
  piMocks.agentDir = agentDir
  loggerMocks.debug.mockClear()
  loggerMocks.warn.mockClear()
  loggerMocks.error.mockClear()
})

afterEach(() => {
  restoreEnv('TAIJI_AGENT_DATA_DIR', savedDataDir)
  restoreEnv('PI_CODING_AGENT_DIR', savedAgentDirEnv)
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── 缓存文件写入助手 ──────────────────────────────────────

const TAiji_CACHE_PATH = (): string => join(dataDir, 'provider-catalog-overlay.json')
const PI_STORE_PATH = (): string => join(agentDir, 'models-store.json')

/** 写 taiji 自刷缓存（`{ version, entries }` 包装形态）。 */
function writeTaijiCache(entries: Record<string, unknown>): void {
  writeFileSync(TAiji_CACHE_PATH(), JSON.stringify({ version: 1, entries }))
}

/** 写 pi store（顶层 providerId 分桶形态）。 */
function writePiStore(entries: Record<string, unknown>): void {
  writeFileSync(PI_STORE_PATH(), JSON.stringify(entries))
}

/** 缓存条目（pi.dev 返回形状的宽松子集）。 */
function entry(models: Array<Record<string, unknown>>, lastModified: number) {
  return { models, checkedAt: FRESH_AT, lastModified }
}

/** 自带端点的模型定义（过 R3 过滤的最小完整形状）。 */
function endpointModel(id: string, name = id) {
  return { id, name, api: 'openai-completions', baseUrl: `https://example.invalid/${id}` }
}

/** 写 taiji 缓存条目后注入（单条目注册用例的共同路径：写缓存 → makePi → inject）。 */
function injectWithEntries(entries: Record<string, unknown>): FakePi {
  writeTaijiCache(entries)
  const pi = makePi()
  injectCatalogOverlay(asApi(pi))
  return pi
}

/** 播种单模型（Model-A）缓存并钉 mtime —— hook / mtime 短路 / watcher 用例的共同开场。 */
function seedCatalogPinned(at: Date): void {
  writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A')], FRESH_AT) })
  utimesSync(TAiji_CACHE_PATH(), at, at)
}

/** 播种 **expired** 单模型缓存并钉 mtime（工厂期 R5 不注入 → 运行中变 fresh 的跃迁开场）。 */
function seedExpiredPinned(at: Date): void {
  writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A')], GENERATED_AT) })
  utimesSync(TAiji_CACHE_PATH(), at, at)
}

/** 改写缓存为 A+B 两模型并钉新 mtime（模拟上游目录更新 / 钩子返回新并集）。 */
function rewriteCatalogPinned(at: Date): void {
  writeTaijiCache({
    [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A'), endpointModel('Model-B')], FRESH_AT),
  })
  utimesSync(TAiji_CACHE_PATH(), at, at)
}

/** 注册一个 fresh 注入并断言 Model-A 落表（缓存已写、mtime 钉 T0）。 */
function injectFresh(): FakePi {
  seedCatalogPinned(MTIME_T0)
  const pi = makePi()
  injectCatalogOverlay(asApi(pi))
  expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Model-A'])
  return pi
}

/** 注入并同时返回 pi 与桥（对账用例要同时持有 registerProvider spy 与 reconcile 入口）。 */
function injectBridge(): { pi: FakePi; bridge: CatalogOverlayBridge } {
  const pi = makePi()
  const bridge = injectCatalogOverlay(asApi(pi))
  if (bridge === null) throw new Error('injectCatalogOverlay 返回 null：env 未在位（R1），对账用例前置不成立')
  return { pi, bridge }
}

// ─────────────────────────────────────────────────────────
describe('注入全链路（D1 注册时机 + D2 注入集并集）', () => {
  it('env 在位 + fresh → registerProvider 被调，models = 内置基线 ⊕ 缓存条目（同 id 整对象覆盖）', () => {
    const baseline = getBuiltinModels(REAL_PROVIDER)
    expect(baseline.length).toBeGreaterThan(0)
    // 同 id 覆盖：缓存版本整对象替换基线版本（对齐 pi mergeModels 语义）
    const overridden = { ...baseline[0], name: 'Overlay-Version-Of-Builtin' }
    writeTaijiCache({
      [REAL_PROVIDER]: entry([overridden, endpointModel('Overlay-Only-New')], FRESH_AT),
    })

    const pi = makePi()
    const bridge = injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    const config = registeredConfig(pi, REAL_PROVIDER)
    // 并集 = 基线全部 id + overlay-only 新 id（只注 diff 会把基线挤出视图，D2 明令禁止）
    expect(modelIds(config)).toEqual([...baseline.map((m) => m.id), 'Overlay-Only-New'])
    // 同 id 那条是缓存版本，不是基线版本
    expect(config.models?.[0]).toMatchObject({ id: baseline[0].id, name: 'Overlay-Version-Of-Builtin' })
    // D5：注册必须携带 refreshModels 钩子（运行中窗口的更新通道）
    expect(config.refreshModels).toBeTypeOf('function')
    // 注入成功记 debug（V2 验收要能在 TAIJI_AGENT_DEBUG 日志里看到）
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(`catalog overlay injected for ${REAL_PROVIDER}`),
    )
    // 注册对账入口照挂（session_start 同步挂载用）
    expect(bridge).not.toBeNull()
    expect(bridge?.reconcile).toBeTypeOf('function')
  })

  it('两份缓存都读：只在 taiji 里的 provider 与只在 store 里的 provider 都被注册', () => {
    // 新者胜合并的粒度是**条目（per provider）**，不是模型——同 provider 的两份条目
    // 二选一，不会把两侧的 models 数组并起来。故「两份都读」用两个互斥 provider 证。
    writePiStore({ 'store-only-provider': entry([endpointModel('Store-Model')], FRESH_AT) })
    const pi = injectWithEntries({ 'taiji-only-provider': entry([endpointModel('Taiji-Model')], FRESH_AT) })

    expect(pi.registerProvider.mock.calls.map((c) => c[0]).sort()).toEqual([
      'store-only-provider',
      'taiji-only-provider',
    ])
  })

  it('条目级新者胜：store 的那份更新 → 用 store 版本；taiji 的那份更晚 → 用 taiji 版本', () => {
    const older = entry([endpointModel('Shared-Model', 'From-Older-Source')], FRESH_AT)
    const newer = entry([endpointModel('Shared-Model', 'From-Newer-Source')], FRESH_AT + 1_000)

    writeTaijiCache({ [SYNTHETIC_PROVIDER]: older })
    writePiStore({ [SYNTHETIC_PROVIDER]: newer })
    let pi = makePi()
    injectCatalogOverlay(asApi(pi))
    expect(registeredConfig(pi, SYNTHETIC_PROVIDER).models?.[0]).toMatchObject({ name: 'From-Newer-Source' })

    // 反向：taiji 的那份更晚（同 id 平局取前者，故 +2_000 才翻得动）
    writeTaijiCache({
      [SYNTHETIC_PROVIDER]: entry([endpointModel('Shared-Model', 'From-Newer-Taiji')], FRESH_AT + 2_000),
    })
    pi = makePi()
    injectCatalogOverlay(asApi(pi))
    expect(registeredConfig(pi, SYNTHETIC_PROVIDER).models?.[0]).toMatchObject({ name: 'From-Newer-Taiji' })
  })
})

// ─────────────────────────────────────────────────────────
describe('R1 —— 非 taiji 环境（env 无数据目录）零注册', () => {
  it('TAIJI_AGENT_DATA_DIR 缺失 → 返回 null、零 registerProvider、零 warn/error', () => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    // 缓存文件在位也读不到——env 是唯一的路径来源，缺失即无从定位
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Never-Reached')], FRESH_AT) })

    const pi = makePi()
    const bridge = injectCatalogOverlay(asApi(pi))

    expect(bridge).toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('env 设成空串等同未设（空串 = 缺失，不是「当前目录」）', () => {
    process.env.TAIJI_AGENT_DATA_DIR = ''
    const pi = makePi()
    expect(injectCatalogOverlay(asApi(pi))).toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────
describe('R2 / R5 —— 缓存缺失、损坏与三态非 fresh 都不注入', () => {
  it('缓存文件缺失（首装未开过设置页的正常形态）→ 零注册 + debug 记 absent', () => {
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('catalog cache absent'))
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })

  it('缓存损坏（JSON 非法）→ 零注册 + warn 记 corrupt（缺失记 debug、损坏记 warn，级别区分常态与异常）；桥照样返回供下一拍对账恢复', () => {
    writeFileSync(TAiji_CACHE_PATH(), '{ not json')
    const pi = makePi()
    const bridge = injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('catalog cache corrupt'))
    // R2 不注入但不断链：监视条目与对账入口照样返回，文件修复后下一拍 reconcile 重建注入
    expect(bridge).not.toBeNull()
  })

  it('R5 expired（lastModified 不晚于基准时刻）→ 不注入 + debug 记 state=expired', () => {
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Stale-Model')], GENERATED_AT) })
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(`catalog overlay not injected for ${SYNTHETIC_PROVIDER}: state=expired`),
    )
  })

  it('R5 否定信号（lastModified:0，远端 404/501 落盘）→ 不注入', () => {
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Negated-Model')], NEGATIVE_SIGNAL_AT) })
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).not.toHaveBeenCalled()
  })

  it('R5 lastModified 字段缺失 → 判 expired（对齐 pi remoteModels 的缺失语义，不注入）', () => {
    writeTaijiCache({
      [SYNTHETIC_PROVIDER]: { models: [endpointModel('No-Stamp-Model')], checkedAt: FRESH_AT },
    })
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(pi.registerProvider).not.toHaveBeenCalled()
  })

  it('R5 never-seen（两份缓存都没有该 provider）→ 不进计算集，无注册动作也无日志', () => {
    const pi = injectWithEntries({ 'other-provider': entry([endpointModel('Other')], FRESH_AT) })

    // 计算集 = 缓存里出现过的 provider；未出现的连判定都不做（不是异常，不该有日志）
    expect(pi.registerProvider.mock.calls.map((c) => c[0])).toEqual(['other-provider'])
    expect(loggerMocks.debug).not.toHaveBeenCalledWith(expect.stringContaining('not injected'))
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────
describe('R3 —— fresh 条目缺 api/baseUrl 且同 id 无内置定义可继承 → 跳过该模型 + warn', () => {
  it('缺端点的模型被滤掉并 warn 指明 provider/model id；同条目里完整的模型照常注入', () => {
    // 合成 provider 无内置基线 → 四级兜底全空，正是 R3 保守档要拦的形态
    writeTaijiCache({
      [SYNTHETIC_PROVIDER]: entry(
        [{ id: 'No-Endpoint-Model', name: 'No-Endpoint-Model' }, endpointModel('Complete-Model')],
        FRESH_AT,
      ),
    })

    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Complete-Model'])
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${SYNTHETIC_PROVIDER}/No-Endpoint-Model`),
    )
  })

  it('同 id 有内置定义可继承 → 不跳过（R3 只认同 id 继承这一条路径）', () => {
    const baseline = getBuiltinModels(REAL_PROVIDER)
    // 缺 api/baseUrl，但同 id 在内置基线里 → 判据允许继承，注入集保留它
    writeTaijiCache({
      [REAL_PROVIDER]: entry([{ id: baseline[0].id, name: 'Inherits-Endpoint' }], FRESH_AT),
    })

    const pi = makePi()
    injectCatalogOverlay(asApi(pi))

    expect(modelIds(registeredConfig(pi, REAL_PROVIDER))).toContain(baseline[0].id)
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────
describe('R4 —— registerProvider 抛错不扩散', () => {
  it('第一个 provider 抛错 → error 日志含 pi 原文与恢复动作，后续 provider 仍注入', () => {
    writeTaijiCache({
      'broken-provider': entry([endpointModel('Broken-Model')], FRESH_AT),
      [SYNTHETIC_PROVIDER]: entry([endpointModel('Healthy-Model')], FRESH_AT),
    })

    const pi = makePi()
    pi.registerProvider.mockImplementation((provider: string) => {
      if (provider === 'broken-provider') {
        throw new Error('Provider broken-provider: "baseUrl" is required when defining custom models.')
      }
    })
    injectCatalogOverlay(asApi(pi))

    // 两个都尝试过（抛错不是「跳过后续」的理由）
    expect(pi.registerProvider).toHaveBeenCalledTimes(2)
    // 健康的那个落进了注册表
    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Healthy-Model'])
    // error 日志含 pi 原文 + 恢复动作
    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.stringContaining('registerProvider failed for broken-provider'),
    )
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('"baseUrl" is required'))
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('restart the session to retry'))
  })
})

// ─────────────────────────────────────────────────────────
describe('refreshModels 钩子三分支（D5 运行中窗口）', () => {
  it('fresh → 钩子返回新并集（新模型无需重开会话即可见）', async () => {
    const pi = injectFresh()
    rewriteCatalogPinned(MTIME_T1)

    const refreshed = await callHook(pi, SYNTHETIC_PROVIDER)
    expect(refreshed?.map((m) => m.id)).toEqual(['Model-A', 'Model-B'])
  })

  it('R6 expired（fresh → 否定信号）→ 钩子返回纯内置基线，等价撤销注入', async () => {
    const pi = injectFresh()
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A')], NEGATIVE_SIGNAL_AT) })
    utimesSync(TAiji_CACHE_PATH(), MTIME_T1, MTIME_T1)

    const refreshed = await callHook(pi, SYNTHETIC_PROVIDER)
    // 合成 provider 的内置基线是空数组 → 撤销后可见集合为空
    expect(refreshed).toEqual([])
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(`catalog overlay revoked for ${SYNTHETIC_PROVIDER}: state=expired`),
    )
  })

  it('R6 撤销后仍有内置基线可保（真实 provider：返回的是基线而非空集）', async () => {
    const baseline = getBuiltinModels(REAL_PROVIDER)
    writeTaijiCache({ [REAL_PROVIDER]: entry([endpointModel('Overlay-Only')], FRESH_AT) })
    utimesSync(TAiji_CACHE_PATH(), MTIME_T0, MTIME_T0)
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))
    expect(modelIds(registeredConfig(pi, REAL_PROVIDER))).toContain('Overlay-Only')

    writeTaijiCache({ [REAL_PROVIDER]: entry([endpointModel('Overlay-Only')], NEGATIVE_SIGNAL_AT) })
    utimesSync(TAiji_CACHE_PATH(), MTIME_T1, MTIME_T1)

    const refreshed = await callHook(pi, REAL_PROVIDER)
    expect(refreshed?.map((m) => m.id)).toEqual(baseline.map((m) => m.id))
  })

  it('R7 钩子运行期缓存损坏 → warn + 返回 undefined（pi 语义 = 保留当前注入）', async () => {
    const pi = injectFresh()
    writeFileSync(TAiji_CACHE_PATH(), '{ truncated')
    utimesSync(TAiji_CACHE_PATH(), MTIME_T1, MTIME_T1)

    expect(await callHook(pi, SYNTHETIC_PROVIDER)).toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('catalog cache unreadable during refresh'),
    )
  })

  it('R7 钩子运行期读失败（非 ENOENT：缓存路径被目录占位 = EISDIR）→ 同样返回 undefined', async () => {
    const pi = injectFresh()
    // 目录位让 readFileSync 抛 EISDIR（非 ENOENT）——与 model-sync.test.ts 的同款手法
    rmSync(TAiji_CACHE_PATH())
    mkdirSync(TAiji_CACHE_PATH())

    expect(await callHook(pi, SYNTHETIC_PROVIDER)).toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'))
  })
})

// ─────────────────────────────────────────────────────────
/**
 * 注册对账（D5 运行中窗口的另一半）：`refreshModels` 钩子只挂在**已注册**的 provider 上，
 * pi-ai 的刷新只碰带钩子的 provider——工厂期 expired / never-seen / 损坏的 provider 单靠
 * 刷新永远重建不了注入。`reconcile()` 对本拍 fresh 且尚未注册的 provider 补注册（挂同一
 * 钩子），下面逐条锁三种跃迁 + 幂等 + read-failed + R4 重试。
 */
describe('注册对账 reconcile（工厂期非 fresh → 运行中变 fresh 的跃迁）', () => {
  it('工厂期 expired → 缓存变 fresh → reconcile 返回 true、registerProvider 携带钩子被调，钩子立即可用', async () => {
    seedExpiredPinned(MTIME_T0)
    const { pi, bridge } = injectBridge()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(`catalog overlay not injected for ${SYNTHETIC_PROVIDER}: state=expired`),
    )

    rewriteCatalogPinned(MTIME_T1)
    expect(bridge.reconcile()).toBe(true)

    const config = registeredConfig(pi, SYNTHETIC_PROVIDER)
    expect(modelIds(config)).toEqual(['Model-A', 'Model-B'])
    expect(config.refreshModels).toBeTypeOf('function')
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(`catalog overlay injected for ${SYNTHETIC_PROVIDER}`),
    )
    // 对账注册携带的是同一只钩子：mtime 短路命中（同拍已算过）直接返回新并集
    expect((await callHook(pi, SYNTHETIC_PROVIDER))?.map((m) => m.id)).toEqual(['Model-A', 'Model-B'])
  })

  it('工厂期 never-seen（缓存缺失）→ 缓存出现且 fresh → reconcile 注册', () => {
    const { pi, bridge } = injectBridge()
    expect(pi.registerProvider).not.toHaveBeenCalled()

    seedCatalogPinned(MTIME_T1)
    expect(bridge.reconcile()).toBe(true)
    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Model-A'])
  })

  it('工厂期损坏（R2）→ 文件修复为 fresh → reconcile 重建注入（恢复路径不依赖重开会话）', () => {
    writeFileSync(TAiji_CACHE_PATH(), '{ not json')
    utimesSync(TAiji_CACHE_PATH(), MTIME_T0, MTIME_T0)
    const { pi, bridge } = injectBridge()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('catalog cache corrupt'))

    seedCatalogPinned(MTIME_T1)
    expect(bridge.reconcile()).toBe(true)
    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Model-A'])
  })

  it('幂等：已注册的 provider 不重复注册（缓存无变化与有变化都返回 false，更新由钩子承担）', () => {
    seedCatalogPinned(MTIME_T0)
    const { pi, bridge } = injectBridge()
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)

    expect(bridge.reconcile()).toBe(false)
    rewriteCatalogPinned(MTIME_T1)
    expect(bridge.reconcile()).toBe(false)
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
  })

  it('对账拍缓存损坏 → 返回 false 不注册（R2 同款：未注册的 provider 没有注入可建）；修复后下一次对账注册', () => {
    seedExpiredPinned(MTIME_T0)
    const { pi, bridge } = injectBridge()
    loggerMocks.warn.mockClear()

    writeFileSync(TAiji_CACHE_PATH(), '{ truncated')
    utimesSync(TAiji_CACHE_PATH(), MTIME_T1, MTIME_T1)
    expect(bridge.reconcile()).toBe(false)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('catalog cache corrupt'))

    seedCatalogPinned(MTIME_T2)
    expect(bridge.reconcile()).toBe(true)
    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Model-A'])
  })

  it('R4 在对账期：registerProvider 抛错 → error 日志（含自动重试提示）+ 返回 false；缓存再次重写后重试成功', () => {
    seedExpiredPinned(MTIME_T0)
    const { pi, bridge } = injectBridge()
    pi.registerProvider.mockImplementationOnce(() => {
      throw new Error(`Provider ${SYNTHETIC_PROVIDER}: "baseUrl" is required when defining custom models.`)
    })

    rewriteCatalogPinned(MTIME_T1)
    expect(bridge.reconcile()).toBe(false)
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.stringContaining(`registerProvider failed for ${SYNTHETIC_PROVIDER}`),
    )
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('the next session-start reconcile retries'))

    // 失败的 provider 不入已注册集：下一次缓存重写后的对账重试（这次 spy 不再抛）
    rewriteCatalogPinned(MTIME_T2)
    expect(bridge.reconcile()).toBe(true)
    expect(pi.registerProvider).toHaveBeenCalledTimes(2)
  })
})

// ─────────────────────────────────────────────────────────
describe('mtime 短路（D5：文件未变直接返回上次结果，不重算）', () => {
  it('内容变了但 mtime 不变 → 钩子返回旧结果（证明没重读）；mtime 一变 → 立刻重算', async () => {
    const pi = injectFresh()

    // 内容换成 Model-B，但把 mtime 钉回原值——短路成立则钩子看不到这次改写
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-B')], FRESH_AT) })
    utimesSync(TAiji_CACHE_PATH(), MTIME_T0, MTIME_T0)
    expect((await callHook(pi, SYNTHETIC_PROVIDER))?.map((m) => m.id)).toEqual(['Model-A'])

    // mtime 真的变了 → 重算，新内容生效
    utimesSync(TAiji_CACHE_PATH(), MTIME_T1, MTIME_T1)
    expect((await callHook(pi, SYNTHETIC_PROVIDER))?.map((m) => m.id)).toEqual(['Model-B'])
  })

  it('两份缓存分别控 mtime：只改 store 的那一份也能突破短路', async () => {
    // store 的条目更晚 → 新者胜取它（同 provider 的两份条目二选一，不是模型级并集）
    writeTaijiCache({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A')], FRESH_AT) })
    writePiStore({ [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A')], FRESH_AT + 1_000) })
    utimesSync(TAiji_CACHE_PATH(), MTIME_T0, MTIME_T0)
    utimesSync(PI_STORE_PATH(), MTIME_T0, MTIME_T0)
    const pi = makePi()
    injectCatalogOverlay(asApi(pi))
    expect(modelIds(registeredConfig(pi, SYNTHETIC_PROVIDER))).toEqual(['Model-A'])

    // 只改 store 内容 + mtime；taiji 那份原样不动——短路必须被 store 的 mtime 突破
    writePiStore({
      [SYNTHETIC_PROVIDER]: entry([endpointModel('Model-A'), endpointModel('Model-From-Store')], FRESH_AT + 2_000),
    })
    utimesSync(PI_STORE_PATH(), MTIME_T1, MTIME_T1)

    expect((await callHook(pi, SYNTHETIC_PROVIDER))?.map((m) => m.id)).toEqual([
      'Model-A',
      'Model-From-Store',
    ])
  })
})

// ─────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────
/**
 * session_start 接线层：加载时同步「对账 → 刷新」这条链真的通。
 *
 * 上面那些用例分别证明了注册 / 钩子 / 对账各自正确，但**与 session_start 的接线**
 * （index.ts 的 handler 先 reconcile 再 refresh）只有这一层能覆盖。
 *
 * 驱动件与 model-sync.test.ts 共用 `./session-sync-harness.ts`（session_start handler
 * await 落地后断言）。models.json **必须在场**——加载时同步有「配置源缺失跳过刷新」
 * 护栏（见 index.ts），在场才走刷新路径。
 */
describe('session_start 接线 —— 加载时对账 + 一次零网络本地刷新', () => {
  /** 经 harness 启动扩展（pi 宿主面 = appendEntry + registerProvider spy）。 */
  async function startWithFakeCtx(): Promise<{
    refresh: ReturnType<typeof vi.fn>
    registerProvider: ReturnType<typeof vi.fn<(provider: string, config: ProviderConfig) => void>>
  }> {
    const registerProvider = vi.fn<(provider: string, config: ProviderConfig) => void>()
    const { refresh } = await startWithRegistryCtx({ appendEntry: vi.fn(), registerProvider })
    return { refresh, registerProvider }
  }

  it('models.json 在场 → session_start 触发 refresh({ allowNetwork: false }) 恰一次（工厂期注册不重复）', async () => {
    seedCatalogPinned(MTIME_T0)
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    const { refresh, registerProvider } = await startWithFakeCtx()
    // 工厂期已注入（D1）——session_start 只是触发方，不是注册方
    expect(registerProvider).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
  })

  it('models.json 缺失（catalog-only 常态）→ 不刷新；对账照常（fresh 条目仍被注册）', async () => {
    // 缓存缺失（never-seen）工厂期不注册；session_start 时缓存已在且 fresh → 对账注册，
    // 但 models.json 缺失 → 刷新被护栏跳过（护栏不拦对账：注册直连注册表，不经刷新）
    seedCatalogPinned(MTIME_T1)
    const registerProvider = vi.fn<(provider: string, config: ProviderConfig) => void>()
    const { refresh } = await startWithRegistryCtx({ appendEntry: vi.fn(), registerProvider })
    expect(refresh).not.toHaveBeenCalled()
    expect(registerProvider).toHaveBeenCalledTimes(1)
    expect(modelIds(registerProvider.mock.calls[0]![1])).toEqual(['Model-A'])
  })

  it('跃迁：工厂期 expired → 缓存变 fresh → session_start 对账补注册（携钩子）且先于刷新', async () => {
    // 工厂期 expired（R5 不注入）→ 缓存变 fresh（上游目录更新）→ session_start。
    // 对账必须发生在「缓存变 fresh 之后」的加载点，故不经 harness 的一体化启动：
    // 手动捕获 session_start handler，在两态之间改写缓存。
    seedExpiredPinned(MTIME_T0)
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    const registerProvider = vi.fn<(provider: string, config: ProviderConfig) => void>()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    const on = vi.fn()
    providerLiveSync({ on, appendEntry: vi.fn(), registerProvider, registerCommand: vi.fn() } as unknown as ExtensionAPI)
    expect(registerProvider).not.toHaveBeenCalled() // 工厂期 R5：expired 不注入
    rewriteCatalogPinned(MTIME_T1)

    const handler = on.mock.calls.find((call) => call[0] === 'session_start')?.[1] as
      | ((event: unknown, sessionCtx: unknown) => Promise<void> | void)
      | undefined
    await handler?.({ type: 'session_start' }, { modelRegistry: { refresh, getError: () => null } })

    // 对账注册的接线断言：session_start 内 registerProvider 携带钩子落表、且先于刷新
    expect(registerProvider).toHaveBeenCalledTimes(1)
    const [providerId, config] = registerProvider.mock.calls[0]!
    expect(providerId).toBe(SYNTHETIC_PROVIDER)
    expect(modelIds(config)).toEqual(['Model-A', 'Model-B'])
    expect(config.refreshModels).toBeTypeOf('function')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
    // 顺序契约：先补注册（挂上钩子）再刷新——反过来刷新碰不到这个 provider
    expect(registerProvider.mock.invocationCallOrder[0]).toBeLessThan(refresh.mock.invocationCallOrder[0]!)
  })

  it('R1：env 无数据目录 → 工厂期零注册（models.json 同步不受影响，照常刷新）', async () => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    const { refresh, registerProvider } = await startWithFakeCtx()
    // R1 只关断目录投喂：无 provider 可注册；models.json 加载时同步照常执行
    expect(registerProvider).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
  })
})
