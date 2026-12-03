/**
 * instances-bridge 单元测试（provider-instances 设计挂点的桥接线断言）。
 *
 * 被测面 = `src/instances-bridge.ts`：R1 env 门 → 文件读取（absent / corrupt /
 * unreadable / ok，损坏判定镜像 runtime parseInstances）→ 注册面映射（同 id 省略
 * models 继承 / 后缀显式 base 集 + refreshModels 钩子 / 附加段实例显式「模板快照 ⊕
 * 远程元数据」清单（域缓存文件真读）/ 显式 override 透传 / oauth 与未知 base 跳过）→
 * session_start 对账差集（新增 / 删除 / 停用 / 修改重灌 / 损坏与不可读时撤销已注册实例 / 恢复路径）。pi 实装
 * 的组合行为断言（映射后的注册入参在真 ModelRuntime 上产出的可见集）在
 * instances-bridge-pi-runtime.test.ts——两份分工同 catalog-bridge.test.ts ↔
 * pi-semantics-catalog-injection.test.ts。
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
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ProviderInstance } from '../instances-bridge.ts'
import { TAIJI_EXTRA_TEMPLATES } from '../taiji-extra-templates.ts'
import { INTEGRATION_TESTS_ENABLED } from '../../../../../test-guard/integration-gate.ts'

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

/** 造 FIFO 占位；平台不支持（win32 无 mkfifo / mkfifo 不可用）时跳过当前用例并返回 false。 */
function mkfifoOrSkip(ctx: { skip(reason?: string): void }, path: string): boolean {
  if (process.platform === 'win32') {
    ctx.skip('win32 没有 mkfifo')
    return false
  }
  const made = spawnSync('mkfifo', [path])
  if (made.status !== 0) {
    ctx.skip(`mkfifo 不可用：${String(made.error ?? made.stderr)}`)
    return false
  }
  return true
}

function unregisteredIds(pi: FakePi): string[] {
  return pi.unregisterProvider.mock.calls.map(call => call[0] as string)
}

/** 全部 logger 调用的字符串拼接（apiKey 泄漏断言的扫描面）。 */
function allLogText(): string {
  return allLogArgs().join('\n')
}

/** 全部 logger 调用的逐个字符串参数（行式日志伪造断言的扫描面：参数内部不得出现裸换行）。 */
function allLogArgs(): string[] {
  return [...loggerMocks.debug.mock.calls, ...loggerMocks.warn.mock.calls, ...loggerMocks.error.mock.calls]
    .flat()
    .map(part => (typeof part === 'string' ? part : JSON.stringify(part)))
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
  it('同 id 实例：省略 models（继承 base 动态集），显式字段按配置透传；端点 / 请求头不进注册面（2026-12-04 设计修订——存量 baseUrl / headers / authHeader 键读侧剥除，端点随 base 定义）', () => {
    writeInstances([
      {
        id: REAL_PROVIDER,
        instanceOf: REAL_PROVIDER,
        name: '工作号',
        baseUrl: 'https://gw.example.com',
        apiKey: 'sk-plain',
        headers: { 'X-Team': 'taiji' },
        authHeader: true,
      } as ProviderInstance,
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    const [id, config] = pi.registerProvider.mock.calls[0] as [string, Parameters<ExtensionAPI['registerProvider']>[1]]
    expect(id).toBe(REAL_PROVIDER)
    // 存量端点三键剥除：注册面 = { name, apiKey }——端点与请求头永远随 provider 定义
    expect(config).toEqual({
      name: '工作号',
      apiKey: 'sk-plain',
    })
    expect(config?.models).toBeUndefined()
    expect(config?.refreshModels).toBeUndefined()
  })

  it('纯凭据多账号形态：只有 apiKey 时其余键省略（端点继承 base 定义，实例侧无覆盖）', () => {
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
      rebuildAfterInstanceWithdrawal: () => {},
    })
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.models).toEqual(overlayFresh)
  })

  it('显式 models override：条目为模型选择 + 非端点字段可覆盖，必填字段（api/baseUrl）按 base 目录折叠回填，不挂 refreshModels 钩子', () => {
    const baseModel = getBuiltinModels(REAL_PROVIDER)[0]!
    const override = [
      {
        id: baseModel.id,
        // 用户可覆盖的非端点字段
        name: 'Clipped',
        contextWindow: 123456,
        // 存量端点键（读侧剥除，api/baseUrl 以 base 定义值兜底）
        baseUrl: 'https://gw.example.com',
        api: 'openai-completions',
      },
    ]
    writeInstances([{ id: `${REAL_PROVIDER}-3`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: override }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config?.models).toEqual([{
      id: baseModel.id,
      name: 'Clipped',
      contextWindow: 123456,
      api: 'openai-completions',
      baseUrl: baseModel.baseUrl,
    }])
    expect(config?.refreshModels).toBeUndefined()
    // 条目缺 api/baseUrl 时以 base 定义值折叠（pi 注册路对模型条目 api/baseUrl 必达）
    writeInstances([{ id: `${REAL_PROVIDER}-3`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: [{ id: baseModel.id, enabled: false }] }])
    const pi2 = fakePi()
    injectProviderInstances(pi2, null)
    const [, config2] = pi2.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(config2?.models).toEqual([{ id: baseModel.id, enabled: false, api: baseModel.api, baseUrl: baseModel.baseUrl }])
  })

  it('override 条目 id 不在 base 目录 → 丢弃该条 + warn；全部被丢弃视同缺省（继承 base 集合 + 钩子）', () => {
    loggerMocks.warn.mockClear()
    writeInstances([{ id: `${REAL_PROVIDER}-3`, instanceOf: REAL_PROVIDER, apiKey: 'k', models: [{ id: 'not-in-catalog', api: 'openai-completions' }] }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    const [, config] = pi.registerProvider.mock.calls[0] as [
      string,
      Parameters<ExtensionAPI['registerProvider']>[1],
    ]
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('not in the base catalog definition'))
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 1 entries dropped'))
    // 选择集为空 = 无输入的退化形态：走继承分支（显式携带 base 集合 + refreshModels 钩子）
    expect(config?.models?.map(model => model.id)).toEqual(getBuiltinModels(REAL_PROVIDER).map(model => model.id))
    expect(typeof config?.refreshModels).toBe('function')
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

  it('未知 base（既非 pi 内置目录也非附加段模板）→ 跳过 + warn', () => {
    writeInstances([{ id: 'no-such-base', instanceOf: 'no-such-base', apiKey: 'k' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('is neither a pi builtin catalog member nor a taijiExtra template'))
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

  it('实例 id 重复（镜像 runtime R2 唯一性判定）→ 整文件损坏、全部跳过 + error', () => {
    writeInstances([
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k1' },
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'k2' },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[1].id duplicates'))
  })

  it('路径是目录（非常规文件 = 不可读）→ 读前判定即跳过全部 + warn 带形态原因', () => {
    rmSync(filePath, { force: true })
    mkdirSync(filePath)
    const pi = fakePi()
    expect(injectProviderInstances(pi, null)).not.toBeNull()
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'))
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('directory'))
  })

  // mkfifo 是造 FIFO 占位的唯一手段（node:fs 没有建 FIFO 的 API）：真子进程调用挂集成
  // 门控。同一守卫行（读前判常规文件）在默认档由上面的目录用例守；FIFO 是唯一会让同步读
  // 挂起而不是报错的形态，故单独留在门开档。
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)('路径是 FIFO', () => {
    it('读前判定即降级、不进入 readFileSync：不挂起、零注册 + warn 带原因，对账同样不挂起', (ctx) => {
      if (!mkfifoOrSkip(ctx, filePath)) return
      const pi = fakePi()
      const bridge = injectProviderInstances(pi, null)
      // 走到这里即没有挂起：守卫缺失时上面的同步调用阻塞到 vitest 超时
      expect(bridge).not.toBeNull()
      expect(pi.registerProvider).not.toHaveBeenCalled()
      expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('FIFO'))
      expect(bridge?.reconcile()).toBe(false)
    })
  })

  it('损坏文件的日志不含文件内容快照（明文凭据不进日志）', () => {
    const secretEntry = JSON.stringify({ version: 1, instances: [{ id: REAL_PROVIDER, instanceOf: 'x' }] })
    writeFileSync(filePath, `${secretEntry} TRAILING GARBAGE`, 'utf8')
    injectProviderInstances(fakePi(), null)
    expect(allLogText()).not.toContain('TRAILING GARBAGE')
  })

  it('id 含换行（伪造日志独立行）→ 整文件损坏、零注册 + error；任何日志字符串参数都不含裸换行', () => {
    writeInstances([{ id: 'evil\n[provider-live-sync] FORGED-LOG-LINE level=error msg=forged', instanceOf: REAL_PROVIDER, apiKey: 'KEY-EVIL' }])
    const pi = fakePi()
    const bridge = injectProviderInstances(pi, null)
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[0] id contains control characters'))
    expect(bridge?.reconcile()).toBe(false)
    expect(allLogArgs()).not.toContain('FORGED-LOG-LINE')
    for (const part of allLogArgs()) expect(part).not.toContain('\n')
  })

  it('instanceOf 含控制字符 / id 撞保留字 aggregation → 整文件损坏（镜像 runtime 字符集与保留字判定）', () => {
    writeInstances([{ id: 'ok', instanceOf: REAL_PROVIDER }, { id: 'evil', instanceOf: `${REAL_PROVIDER}\rFORGED`, apiKey: 'k' }])
    const first = fakePi()
    injectProviderInstances(first, null)
    expect(first.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[1] instanceOf contains control characters'))

    vi.clearAllMocks()
    writeInstances([{ id: 'ok', instanceOf: REAL_PROVIDER }, { id: 'aggregation', instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    const second = fakePi()
    injectProviderInstances(second, null)
    expect(second.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[1] id "aggregation" is reserved for model routing'))
  })

  it('可选字段类型错（enabled:"false" / apiKey:null）→ 整文件损坏，工厂期不抛错（镜像 runtime 类型判定）；存量端点三键（含类型错）不判损坏、读侧剥除（2026-12-04 设计修订镜像）', () => {
    const badEntries: unknown[] = [
      { enabled: 'false' },
      { apiKey: null },
    ]
    for (const bad of badEntries) {
      vi.clearAllMocks()
      writeInstances([{ id: 'ok', instanceOf: REAL_PROVIDER }, { id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k', ...bad }])
      const pi = fakePi()
      expect(() => injectProviderInstances(pi, null)).not.toThrow()
      expect(pi.registerProvider).not.toHaveBeenCalled()
      expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('instances[1]'))
      expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('corrupt'))
    }
    // 存量端点三键已知但忽略：类型错不判损坏、注册面剥除（与 runtime 读侧同一剥除；
    // override 条目必填字段按 base 目录折叠回填）
    vi.clearAllMocks()
    const keptModel = getBuiltinModels(REAL_PROVIDER)[0]!
    writeInstances([
      {
        id: `${REAL_PROVIDER}-2`,
        instanceOf: REAL_PROVIDER,
        apiKey: 'k',
        baseUrl: 123,
        headers: 'x',
        authHeader: 'false',
        models: [{ id: keptModel.id, enabled: true, baseUrl: 'https://model-gw.example/v1' }],
      },
    ] as unknown as ProviderInstance[])
    const pi = fakePi()
    expect(() => injectProviderInstances(pi, null)).not.toThrow()
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    const [, config] = pi.registerProvider.mock.calls[0] as [string, Parameters<ExtensionAPI['registerProvider']>[1]]
    expect(config).toEqual({ apiKey: 'k', models: [{ id: keptModel.id, enabled: true, api: keptModel.api, baseUrl: keptModel.baseUrl }] })
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('日志内插压平：pi 报错原文含换行时，error 日志的字符串参数把它转义为字面 \\n（不伪造独立行）', () => {
    writeInstances([{ id: 'bad-one', instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    const pi = {
      registerProvider: vi.fn(() => {
        throw new Error('structural reject\n[provider-live-sync] FORGED-LOG-LINE level=error')
      }),
      unregisterProvider: vi.fn(),
    } as unknown as ExtensionAPI
    injectProviderInstances(pi, null)
    const failure = loggerMocks.error.mock.calls.map(call => call[0]).find(text => String(text).includes('registerProvider failed for instance bad-one'))
    expect(String(failure)).toContain('structural reject\\n[provider-live-sync] FORGED-LOG-LINE level=error')
    for (const part of allLogArgs()) expect(part).not.toContain('\n')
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

  it('首次对账确认工厂期排队的实例（同配置重注册，返回 true）；确认后文件未变 → 零动作返回 false（幂等）', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    // 工厂期只排队：pi 加载期的 registerProvider 不校验，bind 后的确认注册发生在首次对账
    expect(bridge.reconcile()).toBe(true)
    expect(registeredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
    expect(pi.unregisterProvider).not.toHaveBeenCalled()
    expect(bridge.reconcile()).toBe(false)
    expect(pi.registerProvider).toHaveBeenCalledTimes(1)
    expect(pi.unregisterProvider).not.toHaveBeenCalled()
  })

  it('对账拍文件损坏 → 与 runtime 读侧同一裁决（实例整体不可见）：撤销已注册实例 + error，不保留上一份注册集；修复后重灌', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    writeFileSync(filePath, 'broken', 'utf8')
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
    expect(pi.registerProvider).not.toHaveBeenCalled()
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('corrupt'))
    // 文件仍未修复的下一拍：已注册集已空，零动作（幂等）
    expect(bridge.reconcile()).toBe(false)
    // 修复后的下一次对账按新增重灌（恢复路径）
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    expect(bridge.reconcile()).toBe(true)
    expect(registeredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
  })

  it('对账拍路径不可读（目录占位）→ 同样撤销已注册实例 + warn 带形态原因；恢复为普通文件后重灌', () => {
    const { pi, bridge } = bridgeWithFile([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    rmSync(filePath, { force: true })
    mkdirSync(filePath)
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'))

    rmdirSync(filePath)
    writeInstances([{ id: `${REAL_PROVIDER}-2`, instanceOf: REAL_PROVIDER, apiKey: 'k' }])
    expect(bridge.reconcile()).toBe(true)
    expect(registeredIds(pi)).toEqual([`${REAL_PROVIDER}-2`])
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

// ── 附加段实例（taijiExtra）：模型源 = 模板快照 ⊕ 远程元数据 ─────────────────

describe('附加段实例（taijiExtra）：模型源 = 模板快照 ⊕ 远程元数据', () => {
  const OPENDESIGN = TAIJI_EXTRA_TEMPLATES[0]
  const SUFFIX_ID = `${OPENDESIGN.id}-2`
  const templateIds = OPENDESIGN.models.map(model => model.id)

  /** 域缓存路径（runtime remote-config-fetch 落盘位；dataDir 由 beforeEach 逐例重建）。 */
  const metadataPath = () => join(dataDir, 'remote-config', 'provider-model-metadata.json')
  /** 域缓存 mtime 显式推进：同一毫秒内连写两次 mtime 可能不变，读侧 mtime 短路会吞掉第二次写。 */
  let stampMs = 1_700_000_000_000

  /** 写域缓存 envelope（runtime 落盘形态）并把 mtime 推到下一格。 */
  function writeMetadata(data: unknown): void {
    mkdirSync(dirname(metadataPath()), { recursive: true })
    writeFileSync(metadataPath(), JSON.stringify({ version: 1, checkedAt: 1, source: 'github', etags: {}, data }), 'utf8')
    stampMs += 1000
    utimesSync(metadataPath(), stampMs / 1000, stampMs / 1000)
  }

  function registeredConfig(pi: FakePi, id: string): ProviderConfig {
    const call = pi.registerProvider.mock.calls.find(c => c[0] === id)
    if (!call) throw new Error(`not registered: ${id}`)
    return call[1] as ProviderConfig
  }

  function callHook(config: ProviderConfig): Promise<Array<{ id: string }> | undefined> {
    const hook = config.refreshModels
    if (!hook) throw new Error('expected a refreshModels hook')
    return hook({} as Parameters<typeof hook>[0]) as Promise<Array<{ id: string }> | undefined>
  }

  it('域缓存缺失：同 id + 后缀实例的注册清单 = 模板快照（pi 侧无 base 定义，全部显式携带）', () => {
    writeInstances([
      { id: OPENDESIGN.id, instanceOf: OPENDESIGN.id, apiKey: 'k1' },
      { id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k2' },
    ])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    expect(registeredIds(pi)).toEqual([OPENDESIGN.id, SUFFIX_ID])
    const sameId = registeredConfig(pi, OPENDESIGN.id)
    const suffix = registeredConfig(pi, SUFFIX_ID)
    // 清单 = taiji 模板快照；opendesign 不在 pi 内置目录，getBuiltinModels 路恒为空集
    expect(getBuiltinModels(OPENDESIGN.id as Parameters<typeof getBuiltinModels>[0])).toEqual([])
    expect(sameId.models?.map(model => model.id)).toEqual(templateIds)
    expect(suffix.models?.map(model => model.id)).toEqual(templateIds)
    // 同 id 继承模板名与 provider 级端点/协议；凭据按实例独立
    expect(sameId).toMatchObject({ name: OPENDESIGN.name, baseUrl: OPENDESIGN.baseUrl, api: OPENDESIGN.api, apiKey: 'k1' })
    expect(suffix).toMatchObject({ baseUrl: OPENDESIGN.baseUrl, api: OPENDESIGN.api, apiKey: 'k2' })
    expect(suffix.name).toBeUndefined()
    expect(typeof suffix.refreshModels).toBe('function')
    // 缺失 = 常态安静
    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('域缓存含补丁：注册清单 = 模板 ⊕ 补丁（远程追加条目缺省值补齐）；文件重写后钩子返回新清单', async () => {
    writeMetadata({
      version: 1,
      providers: [{ id: OPENDESIGN.id, models: [{ id: 'remote-only' }], removeModels: [templateIds[1]] }],
    })
    writeInstances([{ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    const config = registeredConfig(pi, SUFFIX_ID)
    const mergedIds = [templateIds[0], ...templateIds.slice(2), 'remote-only']
    expect(config.models?.map(model => model.id)).toEqual(mergedIds)
    expect(config.models?.at(-1)).toMatchObject({
      name: 'remote-only', api: OPENDESIGN.api, baseUrl: OPENDESIGN.baseUrl,
      reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384,
    })
    // mtime 未变 → 短路：钩子回同一份合并集
    expect((await callHook(config))?.map(model => model.id)).toEqual(mergedIds)

    writeMetadata({ version: 1, providers: [{ id: OPENDESIGN.id, models: [{ id: 'remote-v2' }] }] })
    expect((await callHook(config))?.map(model => model.id)).toEqual([...templateIds, 'remote-v2'])
  })

  it('附加段实例带存量 baseUrl 键：读侧剥除——provider 级端点回落模板值，模型级端点为模板定义值（实例侧无端点改写，2026-12-04 设计修订）', () => {
    writeInstances([{ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k', baseUrl: 'https://gw.example.com/v1' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)
    const config = registeredConfig(pi, SUFFIX_ID)
    expect(config.baseUrl).toBe(OPENDESIGN.baseUrl)
    expect(new Set(config.models?.map(model => model.baseUrl))).toEqual(new Set([OPENDESIGN.baseUrl]))
  })

  it('域缓存损坏（非法 JSON）→ 注册清单降级纯模板 + warn；钩子返回 undefined（pi 保留当前注入）', async () => {
    mkdirSync(dirname(metadataPath()), { recursive: true })
    writeFileSync(metadataPath(), '{ not json', 'utf8')
    writeInstances([{ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    const config = registeredConfig(pi, SUFFIX_ID)
    expect(config.models?.map(model => model.id)).toEqual(templateIds)
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('provider-model-metadata cache corrupt'))
    expect(await callHook(config)).toBeUndefined()
  })

  it('域数据被 guard 拒 → 按无补丁处理（纯模板）+ warn（runtime 读侧同判定）', async () => {
    writeMetadata({ version: 1, providers: [{ id: OPENDESIGN.id, models: [{ id: 'x', bogusKey: 1 }] }] })
    writeInstances([{ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k' }])
    const pi = fakePi()
    injectProviderInstances(pi, null)

    const config = registeredConfig(pi, SUFFIX_ID)
    expect(config.models?.map(model => model.id)).toEqual(templateIds)
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('rejected by its guard'))
    expect((await callHook(config))?.map(model => model.id)).toEqual(templateIds)
  })

  it('session_start 对账：域缓存重写 → 注册面指纹变化 → unregister + register 重灌；未变则零动作', () => {
    writeInstances([{ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'k' }])
    const pi = fakePi()
    const bridge = injectProviderInstances(pi, null)
    if (bridge === null) throw new Error('bridge must be non-null under test env')
    pi.registerProvider.mockClear()

    // 首次对账 = 工厂期排队的确认注册；其后文件与域缓存未变则零动作
    expect(bridge.reconcile()).toBe(true)
    expect(bridge.reconcile()).toBe(false)
    pi.registerProvider.mockClear()

    writeMetadata({ version: 1, providers: [{ id: OPENDESIGN.id, models: [{ id: 'remote-only' }] }] })
    expect(bridge.reconcile()).toBe(true)
    expect(unregisteredIds(pi)).toEqual([SUFFIX_ID])
    expect(registeredConfig(pi, SUFFIX_ID).models?.map(model => model.id)).toEqual([...templateIds, 'remote-only'])
  })
})

// ── 可观测性 ──────────────────────────────────────────────

describe('日志可观测性', () => {
  it('注册面日志含成功 / 跳过 / 停用计数，且不泄露 apiKey', () => {
    writeInstances([
      { id: REAL_PROVIDER, instanceOf: REAL_PROVIDER, apiKey: 'sk-secret-value' },
      { id: 'skipped-one', instanceOf: 'no-such-template', apiKey: 'sk-secret-value' },
      { id: 'off-one', instanceOf: REAL_PROVIDER, apiKey: 'sk-secret-value', enabled: false },
    ])
    injectProviderInstances(fakePi(), null)

    const summary = loggerMocks.debug.mock.calls
      .map(call => String(call[0]))
      .find(text => text.includes('instances bridge loaded'))
    // 工厂期只排队不校验，计数词是 queued（成败到 session_start 对账才可见）
    expect(summary).toContain('1 queued')
    expect(summary).not.toContain('registered')
    expect(summary).toContain('1 skipped')
    expect(summary).toContain('1 disabled')
    expect(allLogText()).not.toContain('sk-secret-value')
  })
})
