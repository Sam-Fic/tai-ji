/**
 * instances-bridge 注册面不变量（provider-instances 设计；修剪轮 provider-instances-r2 wave 2 回归）。
 *
 * 被测 = `src/instances-bridge.ts` 的映射与对账接线；pi 实装组合行为在
 * instances-bridge-pi-runtime.test.ts：
 * - **R5 工厂期注册是暂定的**：pi 加载期的 registerProvider 只把注册排进 pending 队列。
 *   fake pi 按 pi loader.js 的队列语义装配（bind 前入队不校验、装配链 flush 逐条
 *   try/catch、bind 后同步校验抛错）——flush 期失败的实例不在已注册集，首次对账重试；
 *   排队后变化 / 消失的实例先撤销再处置；
 * - **R12 command 形态凭据读侧拒绝**：不注册 + error 日志（含恢复动作、不含凭据值）；
 *   判定与 pi 实装 isCommandConfigValue 逐输入对拍（本桥是它的字面量镜像）；
 * - **实例网关的模型级注入**：后缀实例清单与钩子发布逐条改写 baseUrl；同 id 首实例的
 *   网关经 syncInstanceGateways 交给目录投喂桥（撤销 / 重建 / 确认失败三种同步形态）；
 * - **后缀实例显式携带 base 的操作能力**：classifiers / images 按 api 委托，图像 /
 *   分类器模型进清单。
 *
 * 隔离方式同 instances-bridge.test.ts（mkdtemp 真实目录 + logger spy + fake pi）。真文件
 * 系统协作（mkdtemp）：入真文件系统协作测试池（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent'
import {
  getBuiltinClassifierModels,
  getBuiltinImageModels,
  getBuiltinModels,
} from '@earendil-works/pi-ai/providers/all'
import type { CatalogOverlayBridge } from '../catalog-bridge.ts'
import type { ProviderInstance } from '../instances-bridge.ts'
import { injectProviderInstances, toRegistrationPlan } from '../instances-bridge.ts'
// runtime ProviderInstancesStore（本桥损坏判定的 SSOT 侧）：跨包源码消费先例 =
// packages/runtime/src/services/remote-config/__tests__/remote-provider-metadata.test.ts
// （同款相对路径 import 对侧模块，仅为测试 import 不加依赖声明）。
import { ProviderInstancesStore } from '../../../../../packages/runtime/src/services/provider-instances-store.ts'

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMocks,
  setPiHandle: () => {},
  createLogger: () => loggerMocks,
}))

// ── 夹具 ──────────────────────────────────────────────

/** 有内置基线、无图像 / 分类器模型的 catalog provider（清单形态断言用）。 */
const BASE = 'minimax-cn'
/** 唯一同时带 classify 与 generateImages 的内置 provider（操作能力携带断言用）。 */
const OPENROUTER = 'openrouter'
const GATEWAY = 'https://gw.example.invalid/v1'

let dataDir = ''
let filePath = ''
let savedDataDir: string | undefined

beforeAll(() => {
  savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
})

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedDataDir
})

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'instances-bridge-invariants-'))
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  filePath = join(dataDir, 'provider-instances.json')
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.clearAllMocks()
})

function writeInstances(instances: ProviderInstance[]): void {
  writeFileSync(filePath, JSON.stringify({ version: 1, instances }), 'utf8')
}

type SpyPi = ExtensionAPI & {
  registerProvider: ReturnType<typeof vi.fn>
  unregisterProvider: ReturnType<typeof vi.fn>
}

function spyPi(): SpyPi {
  return {
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
  } as unknown as SpyPi
}

function registeredConfig(pi: SpyPi, id: string): ProviderConfig {
  const call = pi.registerProvider.mock.calls.find(c => c[0] === id)
  if (!call) throw new Error(`not registered: ${id}`)
  return call[1] as ProviderConfig
}

function bridgeOf(pi: ExtensionAPI, overlayBridge: CatalogOverlayBridge | null = null) {
  const bridge = injectProviderInstances(pi, overlayBridge)
  if (bridge === null) throw new Error('bridge must be non-null under test env')
  return bridge
}

function logText(level: 'debug' | 'warn' | 'error'): string {
  return loggerMocks[level].mock.calls.map(call => String(call[0])).join('\n')
}

type Call = { op: 'register' | 'unregister'; id: string; config?: ProviderConfig }

/**
 * 按 pi loader.js 的 pending 队列语义装配的 fake pi：bind 前 registerProvider 只入队
 * （不校验、不抛错）；装配链 flush 逐条 try/catch（失败进 diagnostics）；bind 后注册
 * 直连「注册表」——结构校验同步抛错（reject 集合驱动），成功才进 registry。
 */
function pendingQueuePi() {
  const pending: Array<{ id: string; config: ProviderConfig }> = []
  const calls: Call[] = []
  const registry = new Set<string>()
  const reject = new Set<string>()
  let bound = false
  const api = {
    registerProvider: (id: string, config: ProviderConfig): void => {
      if (!bound) {
        pending.push({ id, config })
        return
      }
      if (reject.has(id)) throw new Error(`structural reject: ${id}`)
      calls.push({ op: 'register', id, config })
      registry.add(id)
    },
    unregisterProvider: (id: string): void => {
      if (!bound) {
        const index = pending.findIndex(entry => entry.id === id)
        if (index >= 0) pending.splice(index, 1)
        return
      }
      calls.push({ op: 'unregister', id })
      registry.delete(id)
    },
    appendEntry: () => {},
    on: () => {},
  }
  return {
    pi: api as unknown as ExtensionAPI,
    calls,
    registry,
    reject,
    /**
     * 装配链 flush（agent-session-services.js：逐条 try/catch，失败进 diagnostics）；此后注册
     * 直连注册表。calls 只记 bind 之后桥发起的调用——flush 期的注册不计入。
     */
    flush: (): string[] => {
      bound = true
      const diagnostics: string[] = []
      for (const { id, config } of pending.splice(0)) {
        try {
          api.registerProvider(id, config)
        } catch {
          diagnostics.push(id)
        }
      }
      calls.length = 0
      return diagnostics
    },
  }
}

type OverlaySpy = CatalogOverlayBridge & { syncInstanceGateways: ReturnType<typeof vi.fn> }

function spyOverlay(): OverlaySpy {
  return {
    reconcile: () => false,
    baseModels: () => null,
    syncInstanceGateways: vi.fn(),
  } as unknown as OverlaySpy
}

/** 最近一次 syncInstanceGateways 的入参（网关集 + 被撤销的同 id）。 */
function lastSync(overlay: OverlaySpy): { gateways: Array<[string, string]>; touched: string[] } {
  const call = overlay.syncInstanceGateways.mock.calls.at(-1)
  if (call === undefined) throw new Error('syncInstanceGateways was not called')
  const [gateways, touched] = call as unknown as [Map<string, string>, Iterable<string>]
  return { gateways: [...gateways], touched: [...touched] }
}

async function callHook(config: ProviderConfig): Promise<Array<{ baseUrl?: string }> | undefined> {
  const hook = config.refreshModels
  if (!hook) throw new Error('expected a refreshModels hook')
  return hook({} as Parameters<typeof hook>[0]) as Promise<Array<{ baseUrl?: string }> | undefined>
}

// ── R5：工厂期注册是暂定的 ──────────────────────────────────────────────

describe('R5：工厂期注册是暂定的（pi pending 队列 flush 期才校验）', () => {
  it('flush 期结构校验失败的实例不在已注册集，首次对账重试；外部条件修复后的下一次对账注册成功', () => {
    writeInstances([
      { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k-good' },
      { id: `${BASE}-3`, instanceOf: BASE, apiKey: 'k-bad', models: [{ id: 'custom-1', name: 'custom' }] },
    ])
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi)

    // 工厂期：两条都只是排队（pi 加载期不校验），日志不打「已注册」
    expect(logText('debug')).toContain('2 queued')
    expect(logText('debug')).not.toContain('instance registered')
    expect(h.registry.size).toBe(0)

    // 装配链 flush：-3 结构错被 pi 拒绝（进 diagnostics），-2 入表
    h.reject.add(`${BASE}-3`)
    expect(h.flush()).toEqual([`${BASE}-3`])
    expect([...h.registry]).toEqual([`${BASE}-2`])

    // 对账 #1：-2 确认；-3 仍被拒 → error（含 pi 原文与恢复动作），连同 flush 残留一并撤销
    expect(bridge.reconcile()).toBe(true)
    expect(h.calls.map(c => `${c.op}:${c.id}`)).toEqual([`register:${BASE}-2`, `unregister:${BASE}-3`])
    expect([...h.registry]).toEqual([`${BASE}-2`])
    const failure = logText('error')
    expect(failure).toContain(`registerProvider failed for instance ${BASE}-3: structural reject: ${BASE}-3`)
    expect(failure).toContain('the session-start reconcile retries it')

    // 外部条件修复（实例文件未动）→ 对账 #2：-3 重试成功；#3：零动作
    h.reject.clear()
    expect(bridge.reconcile()).toBe(true)
    expect([...h.registry]).toEqual([`${BASE}-2`, `${BASE}-3`])
    h.calls.length = 0
    expect(bridge.reconcile()).toBe(false)
    expect(h.calls).toEqual([])
  })

  it('排队后注册面变化：首次对账先 unregister 再按新配置注册（flush 可能已把旧字段 merge 进注册表）', () => {
    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'old', baseUrl: 'https://old.example' }])
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi)
    expect(h.flush()).toEqual([])

    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'new' }])
    expect(bridge.reconcile()).toBe(true)
    expect(h.calls.map(c => `${c.op}:${c.id}`)).toEqual([`unregister:${BASE}-2`, `register:${BASE}-2`])
    expect(h.calls[1].config).toEqual({ apiKey: 'new', models: expect.any(Array), refreshModels: expect.any(Function) })
  })

  it('排队后在首次对账前被移除：照常 unregister（flush 可能已注册进表）', () => {
    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k' }])
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi)
    expect(h.flush()).toEqual([])
    expect([...h.registry]).toEqual([`${BASE}-2`])

    writeInstances([])
    expect(bridge.reconcile()).toBe(true)
    expect(h.calls.map(c => `${c.op}:${c.id}`)).toEqual([`unregister:${BASE}-2`])
    expect(h.registry.size).toBe(0)
  })

  it('工厂期排队到对账之间 pi 侧条件变化（flush 成功、确认被拒）：确认失败即撤销，注册表与已注册集一致', () => {
    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k' }])
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi)
    expect(h.flush()).toEqual([])

    h.reject.add(`${BASE}-2`)
    expect(bridge.reconcile()).toBe(true)
    expect(h.calls.map(c => `${c.op}:${c.id}`)).toEqual([`unregister:${BASE}-2`])
    expect(h.registry.size).toBe(0)
  })
})

// ── R12：command 形态凭据读侧拒绝 ──────────────────────────────────────────────

describe('R12：command 形态凭据读侧拒绝', () => {
  it('`!` 前缀 apiKey 的实例不注册 + error（含恢复动作、不含凭据值）；明文与 $ENV 模板实例照常注册', () => {
    writeInstances([
      { id: BASE, instanceOf: BASE, apiKey: 'KEY-A' },
      { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'KEY-B' },
      { id: `${BASE}-3`, instanceOf: BASE, apiKey: '!echo ATK_CMD_EXECUTED' },
      { id: `${BASE}-4`, instanceOf: BASE, apiKey: '$TEAM_KEY' },
    ])
    const pi = spyPi()
    bridgeOf(pi)

    expect(pi.registerProvider.mock.calls.map(call => call[0])).toEqual([BASE, `${BASE}-2`, `${BASE}-4`])
    const error = logText('error')
    expect(error).toContain(`instance skipped: ${BASE}-3`)
    expect(error).toContain('command form')
    expect(error).toContain("replace the entry's apiKey")
    expect(error).not.toContain('ATK_CMD_EXECUTED')
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })

  it('凭据修复后对账补注册（恢复路径不依赖重装扩展）', () => {
    writeInstances([{ id: `${BASE}-3`, instanceOf: BASE, apiKey: '!echo x' }])
    const pi = spyPi()
    const bridge = bridgeOf(pi)
    expect(pi.registerProvider).not.toHaveBeenCalled()

    writeInstances([{ id: `${BASE}-3`, instanceOf: BASE, apiKey: 'sk-fixed' }])
    expect(bridge.reconcile()).toBe(true)
    expect(registeredConfig(pi, `${BASE}-3`).apiKey).toBe('sk-fixed')
  })

  it('判定对拍 pi 实装 isCommandConfigValue（本桥是它的字面量镜像）', async () => {
    const piDist = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))
    const pi = (await import(pathToFileURL(join(piDist, 'core', 'resolve-config-value.js')).href)) as {
      isCommandConfigValue(config: string): boolean
    }
    const corpus = ['!echo x', '!', '!!x', '! $NOT_A_REFERENCE', 'sk-plain', '$TEAM_KEY', '${TEAM_KEY}', 'sk-!x', ' $SPACE_PREFIX', '$!escaped', '']
    for (const apiKey of corpus) {
      const result = toRegistrationPlan({ id: `${BASE}-2`, instanceOf: BASE, apiKey }, null)
      expect(result.status === 'skipped', JSON.stringify(apiKey)).toBe(pi.isCommandConfigValue(apiKey))
    }
  })
})

// ── 实例网关：模型级注入 ──────────────────────────────────────────────

describe('实例网关：模型级注入（显式携带力学）', () => {
  it('后缀实例配网关：provider 级与每条模型级 baseUrl 一致，钩子发布同样改写', async () => {
    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k', baseUrl: GATEWAY }])
    const pi = spyPi()
    bridgeOf(pi)
    const config = registeredConfig(pi, `${BASE}-2`)

    expect(config.baseUrl).toBe(GATEWAY)
    expect(config.models?.map(model => model.id)).toEqual(getBuiltinModels(BASE).map(model => model.id))
    expect(new Set(config.models?.map(model => model.baseUrl))).toEqual(new Set([GATEWAY]))
    const refreshed = await callHook(config)
    expect(new Set(refreshed?.map(model => model.baseUrl))).toEqual(new Set([GATEWAY]))
  })

  it('后缀实例未配网关 / baseUrl 全空白：端点继承 base（模型 baseUrl 不改写，provider 级不传）', async () => {
    const baseEndpoints = getBuiltinModels(BASE).map(model => model.baseUrl)
    for (const baseUrl of [undefined, '   ']) {
      vi.clearAllMocks()
      writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k', ...(baseUrl === undefined ? {} : { baseUrl }) }])
      const pi = spyPi()
      bridgeOf(pi)
      const config = registeredConfig(pi, `${BASE}-2`)
      expect(config.baseUrl).toBeUndefined()
      expect(config.models?.map(model => model.baseUrl)).toEqual(baseEndpoints)
      expect((await callHook(config))?.map(model => model.baseUrl)).toEqual(baseEndpoints)
    }
  })

  it('同 id 首实例配网关：自身省略 models（结构继承），网关经 syncInstanceGateways 交给目录投喂桥', () => {
    writeInstances([{ id: BASE, instanceOf: BASE, apiKey: 'k', baseUrl: GATEWAY }])
    const overlay = spyOverlay()
    const pi = spyPi()
    bridgeOf(pi, overlay)

    const config = registeredConfig(pi, BASE)
    expect(config.models).toBeUndefined()
    expect(config.baseUrl).toBe(GATEWAY)
    expect(lastSync(overlay)).toEqual({ gateways: [[BASE, GATEWAY]], touched: [] })
  })

  it('后缀实例的网关与同 id 无网关实例不进网关集（目录投喂桥只管共享注册项）', () => {
    writeInstances([
      { id: BASE, instanceOf: BASE, apiKey: 'k' },
      { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k2', baseUrl: GATEWAY },
    ])
    const overlay = spyOverlay()
    bridgeOf(spyPi(), overlay)
    expect(lastSync(overlay)).toEqual({ gateways: [], touched: [] })
  })

  it('对账确认不触发网关同步形态变化；同 id 实例重建 / 移除时 touched 带上它（共享注册项被清）', () => {
    writeInstances([
      { id: BASE, instanceOf: BASE, apiKey: 'k', baseUrl: GATEWAY },
      { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k2', baseUrl: GATEWAY },
    ])
    const overlay = spyOverlay()
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi, overlay)
    h.flush()

    // 确认注册：网关未变、无撤销
    bridge.reconcile()
    expect(lastSync(overlay)).toEqual({ gateways: [[BASE, GATEWAY]], touched: [] })

    // 两条都改 key → 重建；只有同 id 那条进 touched
    writeInstances([
      { id: BASE, instanceOf: BASE, apiKey: 'k-new', baseUrl: GATEWAY },
      { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k2-new', baseUrl: GATEWAY },
    ])
    bridge.reconcile()
    expect(lastSync(overlay)).toEqual({ gateways: [[BASE, GATEWAY]], touched: [BASE] })

    // 同 id 实例移除：网关集清空，目录投喂清单回到 base 端点
    writeInstances([{ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k2-new', baseUrl: GATEWAY }])
    bridge.reconcile()
    expect(lastSync(overlay)).toEqual({ gateways: [], touched: [BASE] })
  })

  it('同 id 实例确认注册失败：它的网关撤出网关集（目录投喂清单回到 base 端点）', () => {
    writeInstances([{ id: BASE, instanceOf: BASE, apiKey: 'k', baseUrl: GATEWAY }])
    const overlay = spyOverlay()
    const h = pendingQueuePi()
    const bridge = bridgeOf(h.pi, overlay)
    // 工厂期：排队者按成功处理（flush 前无从知成败）
    expect(lastSync(overlay)).toEqual({ gateways: [[BASE, GATEWAY]], touched: [] })
    h.flush()

    h.reject.add(BASE)
    bridge.reconcile()
    expect(lastSync(overlay)).toEqual({ gateways: [], touched: [BASE] })
  })
})

// ── 后缀实例显式携带 base 的操作能力 ──────────────────────────────────────────────

describe('后缀实例显式携带 base 的操作能力', () => {
  it('classify / generateImages 按模型 api 委托内置 provider，图像 / 分类器模型进清单', () => {
    const result = toRegistrationPlan({ id: `${OPENROUTER}-2`, instanceOf: OPENROUTER, apiKey: 'k' }, null)
    if (result.status !== 'ok') throw new Error(result.reason)
    const { config } = result.plan

    expect(Object.keys(config.classifiers ?? {})).toEqual([...new Set(getBuiltinClassifierModels(OPENROUTER).map(m => m.api))])
    expect(Object.keys(config.images ?? {})).toEqual([...new Set(getBuiltinImageModels(OPENROUTER).map(m => m.api))])
    expect(typeof Object.values(config.classifiers ?? {})[0]?.classify).toBe('function')
    expect(typeof Object.values(config.images ?? {})[0]?.generateImages).toBe('function')
    // 清单 = base 对话模型 ⊕ 内置图像 / 分类器模型（显式清单整体替换该 provider 的模型）
    expect(config.models?.map(model => model.id)).toEqual([
      ...getBuiltinModels(OPENROUTER).map(m => m.id),
      ...getBuiltinImageModels(OPENROUTER).map(m => m.id),
      ...getBuiltinClassifierModels(OPENROUTER).map(m => m.id),
    ])
    expect(new Set(config.models?.map(model => (model as { type?: string }).type))).toEqual(new Set(['chat', 'image', 'classifier']))
  })

  it('base 无操作能力 / 同 id 结构继承 / 显式 models override：不携带 classifiers 与 images', () => {
    const suffixNoOps = toRegistrationPlan({ id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k' }, null)
    const sameId = toRegistrationPlan({ id: OPENROUTER, instanceOf: OPENROUTER, apiKey: 'k' }, null)
    const override = toRegistrationPlan(
      { id: `${OPENROUTER}-3`, instanceOf: OPENROUTER, apiKey: 'k', models: [{ id: 'only', api: 'openai-completions', baseUrl: GATEWAY }] },
      null,
    )
    for (const result of [suffixNoOps, sameId, override]) {
      if (result.status !== 'ok') throw new Error(result.reason)
      expect(result.plan.config.classifiers).toBeUndefined()
      expect(result.plan.config.images).toBeUndefined()
    }
    expect(sameId.plan.config.models).toBeUndefined()
  })
})

// ── 损坏判定对拍：runtime ProviderInstancesStore ↔ 本桥（字面量镜像）──────────
//
// 两份损坏判定是镜像而非共享（pi 子树不能 import runtime）：runtime 判损坏 = 设置页提示
// 「修复前实例不可见」并隐藏实例，本桥判损坏 = 零注册 / 对账撤销。判定分叉 = 一侧隐藏、
// 另一侧照常注册（设置页说不可见、pi 仍可用的视图分裂，根因即此）。这里把同一批 fixture 分别喂给两侧，
// 断言 corrupted 位同判、schema 类原因文本逐字相同、合法文件的实例 id 集相同。

describe('损坏判定对拍：runtime ProviderInstancesStore ↔ 本桥逐 fixture 同判', () => {
  type Fixture = {
    name: string
    /** 文件内容；null = 路径上是目录（不可读态）。 */
    raw: string | null
    /** 两侧共同的裁定：损坏（含不可读）或合法。 */
    corrupt: boolean
    /** 不可读态（非常规文件）：本桥走 unreadable（warn），不走 corrupt（error）。 */
    unreadable?: boolean
    /** 两侧原因文本的共同片段（schema 类判据逐字镜像）。 */
    reason?: string
    /** 合法文件的实例 id 集（两侧读出的集合必须相同）。 */
    ids?: string[]
  }

  const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, instanceOf: BASE, apiKey: 'k', ...extra })
  const file = (instances: unknown[]) => JSON.stringify({ version: 1, instances })
  const fixtures: Fixture[] = [
    { name: '合法文件', raw: file([entry(`${BASE}-2`), entry(`${BASE}-3`)]), corrupt: false, ids: [`${BASE}-2`, `${BASE}-3`] },
    { name: '空文件', raw: '', corrupt: false, ids: [] },
    { name: 'BOM + 合法 JSON', raw: `\uFEFF${file([entry(`${BASE}-2`)])}`, corrupt: false, ids: [`${BASE}-2`] },
    { name: 'BOM + 非法 JSON', raw: '\uFEFF{ not json', corrupt: true },
    { name: '非法 JSON', raw: '{ not json', corrupt: true },
    { name: '顶层非对象', raw: '[]', corrupt: true, reason: 'top-level shape (expect { version, instances: [] })' },
    { name: 'instances 非数组', raw: '{"version":1,"instances":{}}', corrupt: true, reason: 'instances must be an array' },
    { name: '条目缺 instanceOf', raw: file([entry(`${BASE}-2`), { id: `${BASE}-3`, apiKey: 'k' }]), corrupt: true, reason: 'instances[1] shape (expect { id, instanceOf }): instanceOf must be a non-empty string' },
    { name: 'id 含控制字符', raw: file([{ ...entry(`${BASE}-2`), id: `${BASE}-\n2` }]), corrupt: true, reason: 'instances[0] id contains control characters' },
    { name: 'id 撞保留字 aggregation', raw: file([entry('aggregation')]), corrupt: true, reason: 'id "aggregation" is reserved for model routing' },
    { name: '可选字段类型错', raw: file([entry(`${BASE}-2`, { enabled: 'false' })]), corrupt: true, reason: 'instances[0] enabled must be a boolean' },
    { name: 'headers 非字符串键值对象', raw: file([entry(`${BASE}-2`, { headers: 'x' })]), corrupt: true, reason: 'instances[0] headers must be an object of strings' },
    { name: '实例 id 重复', raw: file([entry(`${BASE}-2`), entry(`${BASE}-2`)]), corrupt: true, reason: 'instances[1].id duplicates' },
    { name: '路径是目录（不可读）', raw: null, corrupt: true, unreadable: true },
  ]

  /** runtime 读侧的损坏事实：corrupted 位 + 实例 id 集 + 告警行（原因文本在内）。 */
  function runtimeVerdict(): { corrupted: boolean; ids: string[]; text: string } {
    const store = new ProviderInstancesStore(filePath)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const corrupted = store.isCorruptedSync()
      return {
        corrupted,
        ids: store.listSync().map(instance => instance.id),
        text: warn.mock.calls.map(call => call.map(String).join(' ')).join('\n'),
      }
    } finally {
      warn.mockRestore()
    }
  }

  /** 本桥的损坏事实：工厂期读盘后的注册调用与日志（corrupt = error，unreadable = warn）。 */
  function bridgeVerdict(): { corrupt: boolean; unreadable: boolean; ids: string[]; text: string } {
    const pi = spyPi()
    bridgeOf(pi)
    const error = logText('error')
    const warn = logText('warn')
    return {
      corrupt: error.includes('file corrupt'),
      unreadable: warn.includes('file unreadable'),
      ids: pi.registerProvider.mock.calls.map(call => String(call[0])),
      text: `${error}\n${warn}`,
    }
  }

  it.each(fixtures)('$name：两侧同判', (fixture) => {
    if (fixture.raw === null) {
      mkdirSync(filePath)
    } else {
      writeFileSync(filePath, fixture.raw, { encoding: 'utf8', mode: 0o600 })
      chmodSync(filePath, 0o600)
    }
    const runtime = runtimeVerdict()
    const bridge = bridgeVerdict()

    expect(runtime.corrupted).toBe(fixture.corrupt)
    expect(bridge.corrupt || bridge.unreadable).toBe(fixture.corrupt)
    expect(bridge.unreadable).toBe(fixture.unreadable ?? false)
    if (fixture.reason !== undefined) {
      expect(runtime.text).toContain(fixture.reason)
      expect(bridge.text).toContain(fixture.reason)
    }
    if (fixture.ids !== undefined) {
      expect(runtime.ids).toEqual(fixture.ids)
      expect(bridge.ids).toEqual(fixture.ids)
    }
  })
})
