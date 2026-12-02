/**
 * instances-bridge 单元测试（provider-instances 设计挂点的桥接线断言）。
 *
 * 被测面 = `src/instances-bridge.ts`：R1 env 门 → 文件读取（absent / corrupt /
 * unreadable / ok，损坏判定镜像 runtime parseInstances）→ 注册面映射（同 id 省略
 * models 继承 / 后缀显式 base 集 + refreshModels 钩子 / 显式 override 透传 / oauth
 * 与非内置 base 跳过）→ session_start 对账差集（新增 / 删除 / 停用 / 修改重灌 /
 * 损坏保持 / 恢复路径）。pi 实装的组合行为断言（映射后的注册入参在真 ModelRuntime
 * 上产出的可见集）在 instances-bridge-pi-runtime.test.ts——两份分工同
 * catalog-bridge.test.ts ↔ pi-semantics-catalog-injection.test.ts。
 *
 * 隔离方式（catalog-bridge.test.ts 同款）：
 * - env：`TAIJI_AGENT_DATA_DIR` 各用例指一个 mkdtemp 真实目录（vitest 防线的
 *   global-setup 恒把它钉到 tmp，故显式覆盖并在 afterAll 还原）；
 * - logger：mock `@zhushanwen/pi-extension-logger` 的 `getLogger` 返回 spy 三元组——
 *   debug/warn/error 的分级正是 R2/R4 的断言对象；
 * - pi：fake `{ registerProvider, unregisterProvider }` spy——R4 的「抛错不扩散」靠它
 *   按实例选择性抛错来驱动。
 *
 * 本文件不 mock pi-coding-agent 模块（instances-bridge 对它只有 type import，运行时
 * 不加载）；真 runtime 用例因此可以与本文件共享映射单源而不互斥。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ProviderInstance } from '../instances-bridge.ts'

import { injectProviderInstances } from '../instances-bridge.ts'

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

const INSTANCES_FILENAME = 'provider-instances.json'
/** 有内置基线的真实 catalog provider（映射断言用真 id，后缀实例模型数用真基线）。 */
const REAL_PROVIDER = 'minimax-cn'

let dataDir = ''
let filePath = ''
let savedEnv: string | undefined

type FakePi = ExtensionAPI & {
  registerProvider: ReturnType<typeof vi.fn>
  unregisterProvider: ReturnType<typeof vi.fn>
}

function fakePi(registerThrowsFor: (id: string) => boolean = () => false): FakePi {
  const succeeded: string[] = []
  const pi = {
    registerProvider: vi.fn((id: string) => {
      if (registerThrowsFor(id)) throw new Error(`structural reject: ${id}`)
      succeeded.push(id)
    }),
    unregisterProvider: vi.fn(),
  }
  const fake = pi as unknown as FakePi
  // 成功注册投影（调用 ≠ 成功——R4 抛错用例的断言面）
  ;(fake as unknown as { succeededIds: string[] }).succeededIds = succeeded
  return fake
}

/** 成功注册实例 id 集合（fake pi 侧记录；register 调用 ≠ 成功）。 */
function succeededIds(pi: FakePi): string[] {
  return (pi as unknown as { succeededIds: string[] }).succeededIds
}

function writeInstances(instances: ProviderInstance[]): void {
  writeFileSync(filePath, JSON.stringify({ version: 1, instances }), 'utf8')
}

/** 已注册实例 id 集合（fake pi 的 register 调用首参投影）。 */
function registeredIds(pi: FakePi): string[] {
  return pi.registerProvider.mock.calls.map(call => call[0] as string)
}

function unregisteredIds(pi: FakePi): string[] {
  return pi.unregisterProvider.mock.calls.map(call => call[0] as string)
}

/** 全部 logger 调用的字符串拼接（apiKey 泄漏断言的扫描面）。 */
function allLogText(): string {
  return [...loggerMocks.debug.mock.calls, ...loggerMocks.warn.mock.calls, ...loggerMocks.error.mock.calls]
    .flat()
    .map(part => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join('\n')
}

beforeAll(() => {
  savedEnv = process.env.TAIJI_AGENT_DATA_DIR
})

afterAll(() => {
  if (savedEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedEnv
})

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'instances-bridge-'))
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  filePath = join(dataDir, INSTANCES_FILENAME)
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.clearAllMocks()
})

// ── R1：env 门 ──────────────────────────────────────────────

describe('R1 env 门', () => {
  it('TAIJI_AGENT_DATA_DIR 缺失 → 返回 null，零文件访问零注册', () => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    const pi = fakePi()
    expect(injectProviderInstances(pi, null)).toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
  })

  it('TAIJI_AGENT_DATA_DIR 空串等同缺失（不回退到家目录猜测）', () => {
    process.env.TAIJI_AGENT_DATA_DIR = ''
    expect(injectProviderInstances(fakePi(), null)).toBeNull()
  })
})

// ── 工厂期：注册面映射 ──────────────────────────────────────────────

describe('工厂期注册面映射', () => {
  it('同 id 实例：省略 models（继承 base 动态集），显式字段按配置透传', () => {
    writeInstances([
      {
        id: REAL_PROVIDER,
        instanceOf: REAL_PROVIDER,
        name: '工作号',
        baseUrl: 'https://gw.example.com',
        apiKey: 'sk-plain',
        headers: { 'X-Team': 'taiji' },
        authHeader: true,
      },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    const [id, config] = pi.registerProvider.mock.calls[0] as [string, Parameters<ExtensionAPI['registerProvider']>[1]]
    expect(id).toBe(REAL_PROVIDER)
    expect(config).toEqual({
      name: '工作号',
      baseUrl: 'https://gw.example.com',
      apiKey: 'sk-plain',
      headers: { 'X-Team': 'taiji' },
      authHeader: true,
    })
    expect(config?.models).toBeUndefined()
    expect(config?.refreshModels).toBeUndefined()
  })

  it('纯凭据多账号形态：只有 apiKey 时其余键省略（baseUrl 省略 = 端点继承）', () => {
    writeInstances([{ id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'sk-only' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider.mock.calls[0]).toEqual([REAL_PROVIDER, { apiKey: 'sk-only' }])
  })

  it('$ENV 模板 apiKey 原样透传（pi 原生解析，本桥不展开）', () => {
    writeInstances([{ id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: '$MY_TEAM_KEY' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider.mock.calls[0]).toEqual([REAL_PROVIDER, { apiKey: '$MY_TEAM_KEY' }])
  })

  it('后缀实例：显式携带 base 当前模型集 + refreshModels 钩子（省略 = 空集的探针修正）', () => {
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'sk-second' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.apiKey).toBe('sk-second')
    const suffixIds = (config?.models ?? []).map(model => model.id)
    expect(suffixIds).toEqual(getBuiltinModels(REAL_PROVIDER).map(model => model.id))
    expect(typeof config?.refreshModels).toBe('function')
  })

  it('后缀实例的模型集优先取目录投喂当拍并集（overlay 桥非空时）', () => {
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'sk-second' }])
    const overlayFresh = [{ id: 'overlay-added-model', api: 'openai-completions', baseUrl: 'https://x' }]
    const pi = fakePi()
    injectProviderInstances(pi, {
      reconcile: () => false,
      baseModels: () => overlayFresh,
    })
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.models).toEqual(overlayFresh)
  })

  it('显式 models override：整表覆盖原样透传，不挂 refreshModels 钩子', () => {
    const override = [{ id: 'clipped', api: 'openai-completions', baseUrl: 'https://gw.example.com' }]
    writeInstances([{ id: `${REAL_PROVIDER}-3`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: override }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.models).toEqual(override)
    expect(config?.refreshModels).toBeUndefined()
  })

  it('enabled:false = 注册层过滤不注册（定义保留在文件）', () => {
    writeInstances([
      { id: `${REAL_PROVIDER}-off`, instanceOf: REAL_PROVIDER, apiKey: 'k', enabled: false },
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k2' },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(registeredIds(pi)).toEqual([REAL_PROVIDER])
  })
})

// ── 工厂期：字段级跳过（R4 形态）─────────────────────────────────

describe('字段级跳过（跳过该条不影响其余）', () => {
  it('oauth 字段条目防御性跳过 + warn，其余实例照常注册', () => {
    writeInstances([
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k' },
      { id: 'ghost', instanceOf: REAL_PROVIDER, apiKey: 'k', oauth: { name: 'x' } } as ProviderInstance,
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(registeredIds(pi)).toEqual([REAL_PROVIDER])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('oauth'))
  })

  it('base 不在 pi 内置目录（opendesign / 未知 id）→ 跳过 + warn', () => {
    writeInstances([
      { id: 'opendesign-2', instanceOf: 'opendesign', apiKey: 'k' },
      { id: 'no-such-base', instanceOf: 'no-such-base', apiKey: 'k' },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('not a pi builtin catalog member'))
  })

  it('显式 override 含 id 缺失条目 → 该实例跳过 + warn（最小形态守卫）', () => {
    writeInstances([
      { id: `${REAL_PROVIDER}-bad`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: [{ api: 'openai-completions' }] },
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k2' },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(registeredIds(pi)).toEqual([REAL_PROVIDER])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('models override contains an entry'))
  })

  it('models 字段为非数组（手工编辑残贸）→ 宽容读为缺省走继承', () => {
    writeInstances([
      { id: `${REAL_PROVIDER}-weird`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: 'garbage' } as unknown as ProviderInstance,
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(registeredIds(pi)).toEqual([`${REAL_PROVIDER}-weird`])
  })

  it('registerProvider 抛错 → 该实例跳过 + error，其余不阻断（R4）', () => {
    writeInstances([
      { id: 'bad-one', instanceOf: REAL_PROVIDER, apiKey: 'k' },
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k2' },
    ])
    const pi = fakePi(id => id === 'bad-one')
    injectProviderInstances(pi, null)
    expect(succeededIds(pi)).toEqual([REAL_PROVIDER])
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('registerProvider failed for instance bad-one'))
  })
})

// ── 工厂期：文件读取 fail-safe（R2 变体）─────────────────────────

describe('文件读取 fail-safe', () => {
  it('文件不存在 = 零实例常态：安静（零日志、零注册），对账入口照常返回', () => {
    const pi = fakePi()
    const bridge = injectProviderInstances(pi, null)
    expect(bridge).not.toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.debug).not.toHaveBeenCalled()
    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('非法 JSON → 全部跳过 + error 日志（不抛错不阻断），修复后 reconcile 重建', () => {
    writeFileSync(filePath, '{ not json', 'utf8')
    const pi = fakePi()
    const bridge = injectProviderInstances(pi, null)
    expect(bridge).not.toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('corrupt'))

    writeInstances([{ id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    expect(bridge?.reconcile()).toBe(true)
    expect(registeredIds(pi)).toEqual([REAL_PROVIDER])
  })

  it('条目缺核心字段（镜像 runtime 判定：任一条目缺 id/instanceOf = 整文件损坏）', () => {
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, instances: [{ id: REAL_PROVIDER, apiKey: 'k' }, { instanceOf: REAL_PROVIDER, id: 'ok-shape' }] }),
      'utf8',
    )
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[0] shape'))
  })

  it('路径是目录（EISDIR = 不可读）→ 跳过全部 + warn', () => {
    rmSync(filePath, { force: true })
    mkdirSync(filePath)
    const pi = fakePi()
    expect(injectProviderInstances(pi, null)).not.toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'))
  })

  it('损坏文件的日志不含文件内容快照（明文凭据不进日志）', () => {
    const secretEntry = JSON.stringify({ version: 1, instances: [{ id: REAL_PROVIDER, instanceOf: 'x' }] })
    writeFileSync(filePath, `${secretEntry} TRAILING GARBAGE`, 'utf8')
    injectProviderInstances(fakePi(), null)
    expect(allLogText()).not.toContain('TRAILING GARBAGE')
  })
})

// ── session_start 对账差集 ──────────────────────────────────────────────

describe('session_start 对账差集', () => {
  function bridgeWithFile(instances: ProviderInstance[]): { pi: FakePi; bridge: NonNullable<ReturnType<typeof injectProviderInstances>> } {
    writeInstances(instances)
    const pi = fakePi()
    const bridge = injectProviderInstances(pi, null)
    if (bridge === null) throw new Error('bridge must be non-null under test env')
    pi.registerProvider.mockClear()
    return { pi, bridge }
  }

  it('新增实例 → registerProvider；返回 true', () => {
    const { pi, bridge } = bridgeWithFile([])
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    expect(bridge.reconcile()).toBe(true)
    expect(registeredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
  })

  it('删除实例 → unregisterProvider', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    writeInstances([])
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
    expect(pi.registerProvider).not.toHaveBeenCalled()
  })

  it('停用（enabled:false）→ unregisterProvider（注册层过滤语义）', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k', enabled: false }])
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
  })

  it('修改注册面字段 → 先 unregister 后 register 重灌（merge 撤不掉旧字段）', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'old', baseUrl: 'https://old' }])
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'new' }])
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.apiKey).toBe('new')
    // 旧 baseUrl 撤销生效（重灌是唯一能表达字段删除的注册动作）
    expect(config?.baseUrl).toBeUndefined()
    const unregisterOrder = pi.unregisterProvider.mock.invocationCallOrder[0]
    const registerOrder = pi.registerProvider.mock.invocationCallOrder[0]
    expect(unregisterOrder).toBeLessThan(registerOrder)
  })

  it('文件未变 → 零动作返回 false（幂等）', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    expect(bridge.reconcile()).toBe(false)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(pi.unregisterProvider).not.toHaveBeenCalled()
  })

  it('对账拍文件损坏 → 不动作保持已注册集（已注册实例继续可用）', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    writeFileSync(filePath, 'broken', 'utf8')
    expect(bridge.reconcile()).toBe(false)
    expect(pi.unregisterProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('corrupt'))
  })

  it('对账拍文件被删除 = 全部实例被移除 → 全量 unregister', () => {
    const { pi, bridge } = bridgeWithFile([
      { id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' },
      { id: `${REAL_PROVIDER}-3`, instanceOf: REAL_PROVIDER, apiKey: 'k' },
    ])
    rmSync(filePath)
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`, `${REAL_PROVIDER}-3`])
  })
})

// ── 可观测性 ──────────────────────────────────────────────

describe('日志可观测性', () => {
  it('注册面日志含成功 / 跳过 / 停用计数，且不泄露 apiKey', () => {
    writeInstances([
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'sk-secret-value' },
      { id: 'skipped-one', instanceOf: 'opendesign', apiKey: 'sk-secret-value' },
      { id: 'off-one', instanceOf: REAL_PROVIDER, apiKey: 'sk-secret-value', enabled: false },
    ])
    injectProviderInstances(fakePi(), null)

    const summary = loggerMocks.debug.mock.calls
      .map(call => String(call[0]))
      .find(text => text.includes('instances bridge loaded'))
    expect(summary).toContain('1 registered')
    expect(summary).toContain('1 skipped')
    expect(summary).toContain('1 disabled')
    expect(allLogText()).not.toContain('sk-secret-value')
  })
})
