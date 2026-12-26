/** @real-impl src/generated/builtin-providers.json, src/infra/logger.ts, src/infra/pi/discovery-store.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/infra/pi/rpc-client.ts, src/infra/spawn-env.ts, src/services/ports/provider-credential-resolver.ts, src/services/provider-instances-store.ts */
/**
 * pi-rpc.part3.real.test.ts（gated）— P5 落盘产物（机械合入）。
 *
 * 来源 units（四文件同目录合并，import 相对路径不变）：
 * - src/infra/pi/__tests__/pi-outbound-env-instance-credentials.test.ts
 * - src/infra/pi/__tests__/discovery-store-agent-dirs.test.ts
 * - src/infra/pi/__tests__/default-model-aggregation.test.ts
 * - src/infra/pi/__tests__/default-model-instance-override.test.ts
 *
 * mock 作用域：outbound-env 段的假数据目录（getDataDir → mkdtemp root）与 getDefaultModel → null
 * 只服务该段；aggregation / instance-override / discovery 段要真 @taiji/shared/paths 与真
 * getDefaultModel（数据目录经 TAIJI_AGENT_DATA_DIR / 显式 set*Path 重定向）。统一 mock 工厂按
 * p3Mode 分流：缺省 'outbound'，其余各段外层 describe 的 beforeEach 切到 'default'。
 * 各源文件顶层 hook 经各自外层 describe 包装收进作用域（防止 hook / 变量外溢到同文件其他来源）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getProviderInstancesPath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { buildPiOutboundEnv } from '@zhushanwen/pi-rpc'
import { DISCOVERY_AGENT_DIRS_ENV, type ProviderInstance } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { ProviderInstancesStore } from '../../../services/provider-instances-store.js'
import type { IProviderCredentialResolver } from '../../../services/ports/provider-credential-resolver.js'
import builtinData from '../../../generated/builtin-providers.json'
import { buildOutboundChildEnv } from '../../spawn-env.js'
import {
  findValidDefaultModel,
  getDefaultModel,
  getProviderInstanceCredentialEnvNames,
  initAggregationRouteAvailabilityCheck,
  initProviderCredentialResolver,
  initProviderInstancesReader,
  setModelsPath,
} from '../pi-provider-store.js'
import { invalidateSettingsCache, readSettings, setSettingsPath } from '../pi-settings-store.js'
import {
  getDiscoveryAgentDirsSpawnEnv,
  resolveAgentDirsWithScope,
  writeDiscovery,
  type ScopedPaths,
} from '../discovery-store.js'
import type { RpcClient } from '../rpc-client.js'

// ── 统一 mock 状态（hoisted）────────────────────────────────────────
const p3Mode = vi.hoisted(() => ({ value: 'outbound' as 'outbound' | 'default' }))

// vi.hoisted：vi.mock 工厂被提升到顶层声明之前执行（discovery-store import 链在模块
// 加载期即调 homedir）——mockHomeDir 必须同域提升（pi-host.test.ts 同款手法）。
const mockHomeDir = vi.hoisted(() => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adb-discovery-store-home-'))
})

let store: ProviderInstancesStore

// ── outbound-env 段 spawn 桩（C 段真 RpcClient.start 捕获 spawn 实收 env）──

let capturedSpawnEnv: NodeJS.ProcessEnv | undefined
let procExitHandlers: Array<(code: number | null) => void> = []

const fakeProc = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: { on: vi.fn(), resume: vi.fn(), destroy: vi.fn() },
  stderr: { on: vi.fn() },
  stdin: { write: vi.fn(() => true), on: vi.fn(), once: vi.fn() },
  // kill 即同步 emit exit：免去 kill 的 grace 等待（exit handler 语义不变）
  kill: vi.fn(() => {
    for (const handler of [...procExitHandlers]) handler(0)
    return true
  }),
  pid: 12345,
}

/** 被模拟的数据目录：实例清单读通道与 spawn 装配链共用同一目录（与生产同形）。 */
const dataDir: string = getDataDir()

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (_cmd: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      capturedSpawnEnv = options.env
      return fakeProc
    },
  }
})

// 数据目录指向本文件专属的临时根目录：rpc-client 启动链在模块初始化（pi-settings-store
// 取 settings 路径）与 spawn 时（agent 目录、spawn 清单落盘）都取数据目录，不能落真实数据
// 目录。目录在工厂内创建——工厂先于模块体执行，不能引用模块级变量。
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  const root = mkdtempSync(join(tmpdir(), 'pi-outbound-env-instances-'))
  return { ...actual, getDataDir: () => (p3Mode.value === 'outbound' ? root : actual.getDataDir()) }
})

// 读通道两个函数用真实现（本用例的断言对象）；默认模型读取在 outbound-env 段置空
// （aggregation / instance-override 段要真 getDefaultModel）
vi.mock('../pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-provider-store.js')>()
  return {
    ...actual,
    getDefaultModel: () =>
      p3Mode.value === 'outbound' ? null : actual.getDefaultModel(),
  }
})

vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>()
  return {
    ...actual,
    createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }),
  }
})

// homedir mock（pi-host.test.ts 同款手法）：discovery-store 的 preset 路径含 ~/ 前缀，
// 需可控 home 才能断言展开形态；mock 保留 node:os 其余导出（tmpdir 仍真实）。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mockHomeDir }
})

// ======================================================================
// ← src/infra/pi/__tests__/pi-outbound-env-instance-credentials.test.ts
// ======================================================================
describe('pi-outbound-env-instance-credentials', () => {
beforeEach(() => {
  p3Mode.value = 'outbound'
})
beforeEach(() => {
  store = new ProviderInstancesStore(getProviderInstancesPath(dataDir))
  initProviderInstancesReader(store)
  capturedSpawnEnv = undefined
  procExitHandlers = []
})

afterEach(() => {
  initProviderInstancesReader(undefined)
  vi.unstubAllEnvs()
  rmSync(getProviderInstancesPath(dataDir), { force: true, maxRetries: 5, retryDelay: 20 })
})

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeInstances(instances: unknown[]): void {
  writeFileSync(getProviderInstancesPath(dataDir), JSON.stringify({ version: 1, instances }), 'utf8')
}

function outbound(
  parentEnv: NodeJS.ProcessEnv,
  extras: Record<string, string | undefined>,
): Record<string, string> {
  return buildPiOutboundEnv({
    parentEnv,
    extras,
    instanceEnvNames: getProviderInstanceCredentialEnvNames(),
    buildChildEnv: buildOutboundChildEnv,
    piAgentDir: join(dataDir, 'agent'),
  }) as Record<string, string>
}

async function startClient(): Promise<RpcClient> {
  const { RpcClient: Client } = await import('../rpc-client.js')
  const client = new Client({ cwd: tmpdir(), sessionId: 'sid-instance-credential-env' })
  await client.start()
  return client
}

const PARENT_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin',
  ANTHROPIC_API_KEY: 'sk-ant-from-login-shell',
  MINIMAX_CN_API_KEY: 'mm-not-whitelisted',
  TAIJI_G3_KEY: 'taiji-whitelisted-prefix',
  UNREFERENCED_SECRET: 'never-referenced',
  TAIJI_RUNTIME_TOKEN: 'deny-listed',
}

describe('A · 实例清单读通道 → 引用名（ProviderInstancesStore 真读）', () => {
  it('公式路径落盘 → 启用实例 apiKey 引用的变量名', () => {
    writeInstances([
      { id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' },
      { id: 'minimax-cn-2', instanceOf: 'minimax-cn', apiKey: 'sk-${MINIMAX_CN_API_KEY}' },
    ])
    expect(getProviderInstanceCredentialEnvNames()).toEqual(new Set(['ANTHROPIC_API_KEY', 'MINIMAX_CN_API_KEY']))
  })

  it('headers 已移除出实例面（2026-12-04 设计修订）：存量 headers 键读侧剥除，不再产生引用名；停用实例与 command 形态凭据不产生引用', () => {
    writeInstances([
      { id: 'a-2', instanceOf: 'anthropic', apiKey: 'k', headers: { 'X-Team': '$TEAM_ID', 'X-Static': 'v1' } },
      { id: 'a-3', instanceOf: 'anthropic', apiKey: '$DISABLED_KEY', enabled: false },
      { id: 'a-4', instanceOf: 'anthropic', apiKey: '!cat $HOME/.secret' },
    ])
    expect(getProviderInstanceCredentialEnvNames()).toEqual(new Set())
  })

  it('实例文件缺失 / 损坏：空集、不抛（损坏的可见告警归 store 读路径）', () => {
    expect(getProviderInstanceCredentialEnvNames()).toEqual(new Set())
    writeFileSync(getProviderInstancesPath(dataDir), '{ not json', 'utf8')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(getProviderInstanceCredentialEnvNames()).toEqual(new Set())
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('读通道未注入 → 空集', () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }])
    initProviderInstancesReader(undefined)
    expect(getProviderInstanceCredentialEnvNames()).toEqual(new Set())
  })
})

describe('B · 引用名 → 出站 env（buildPiOutboundEnv + 真 buildOutboundChildEnv）', () => {
  it('被引用的非白名单变量进 pi 子进程 env；未被引用的不进；白名单前缀成员照常；deny 键剥除', () => {
    writeInstances([
      { id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' },
      { id: 'minimax-cn-2', instanceOf: 'minimax-cn', apiKey: 'sk-${MINIMAX_CN_API_KEY}' },
    ])
    const env = outbound(PARENT_ENV, { TAIJI_AGENT_DATA_DIR: dataDir })
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-from-login-shell')
    expect(env.MINIMAX_CN_API_KEY).toBe('mm-not-whitelisted')
    expect(env.TAIJI_G3_KEY).toBe('taiji-whitelisted-prefix')
    expect(env).not.toHaveProperty('UNREFERENCED_SECRET')
    // deny 清单键在 extras 合入之后仍被剥除：实例引用了也拿不到
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$TAIJI_RUNTIME_TOKEN' }])
    expect(outbound(PARENT_ENV, {})).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
  })

  it('引用的变量在 runtime 进程里未设置 → 不注入（pi 侧同样展开失败，与 runtime 侧判据同向）', () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ABSENT_PROVIDER_KEY' }])
    expect(outbound(PARENT_ENV, { TAIJI_AGENT_DATA_DIR: dataDir })).not.toHaveProperty('ABSENT_PROVIDER_KEY')
  })

  it('未注入名单 → 零放行：extras 带 TAIJI_AGENT_DATA_DIR 也不再触发任何文件读取', () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }])
    const env = buildPiOutboundEnv({
      parentEnv: PARENT_ENV,
      extras: { TAIJI_AGENT_DATA_DIR: dataDir },
      buildChildEnv: buildOutboundChildEnv,
      piAgentDir: join(dataDir, 'agent'),
    }) as Record<string, string>
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
  })
})

describe('C · spawn 装配链接线（RpcClient.start 实收 env）', () => {
  it('实例引用的变量进 spawn 实收 env；未被引用的与 deny 键不进', async () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }])
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-login-shell')
    vi.stubEnv('UNREFERENCED_SECRET', 'never-referenced')
    vi.stubEnv('TAIJI_RUNTIME_TOKEN', 'deny-listed')
    const client = await startClient()
    try {
      expect(capturedSpawnEnv?.ANTHROPIC_API_KEY).toBe('sk-ant-from-login-shell')
      expect(capturedSpawnEnv).not.toHaveProperty('UNREFERENCED_SECRET')
      expect(capturedSpawnEnv).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
    } finally {
      await client.kill()
    }
  })

  it('读通道未注入 → 放行名单为空，runtime 进程里有的变量也不进 spawn env', async () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }])
    initProviderInstancesReader(undefined)
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-login-shell')
    const client = await startClient()
    try {
      expect(capturedSpawnEnv).not.toHaveProperty('ANTHROPIC_API_KEY')
    } finally {
      await client.kill()
    }
  })
})

})

// ======================================================================
// ← src/infra/pi/__tests__/discovery-store-agent-dirs.test.ts
// ======================================================================
describe('discovery-store-agent-dirs', () => {
beforeEach(() => {
  p3Mode.value = 'default'
})
const EMPTY_DISCOVERY = {
  version: 2 as const,
  skill: { projectPaths: [], globalPaths: [] },
  agent: { projectPaths: [], globalPaths: [] },
  extension: { projectPaths: [], globalPaths: [] },
}

function scopesWith(projectPaths: string[], globalPaths: string[]): ScopedPaths {
  return { projectPaths, globalPaths }
}

describe('resolveAgentDirsWithScope（agent-dir-bridge runtime 侧）', () => {
  let workDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'adb-discovery-store-cwd-'))
  })

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('scope 序反转：global 段整体在前（低优先级）、project 段在后（高优先级），段内数组序反转', () => {
    const g1 = join(workDir, 'g1')
    const g2 = join(workDir, 'g2')
    const p1 = join(workDir, 'p1')
    const p2 = join(workDir, 'p2')
    for (const d of [g1, g2, p1, p2]) mkdirSync(d)

    const dirs = resolveAgentDirsWithScope(scopesWith([p1, p2], [g1, g2]), workDir)

    expect(dirs).toEqual([
      { path: g2, scope: 'global' },
      { path: g1, scope: 'global' },
      { path: p2, scope: 'project' },
      { path: p1, scope: 'project' },
    ])
  })

  it('~/ 前缀 expandHome 展开；相对路径按 session cwd resolve 为绝对路径', () => {
    const homeAgents = join(mockHomeDir, 'adb-home-agents')
    const relAgents = join(workDir, 'adb-rel-agents')
    mkdirSync(homeAgents)
    mkdirSync(relAgents)

    const dirs = resolveAgentDirsWithScope(
      scopesWith(['adb-rel-agents'], [`~${homeAgents.slice(mockHomeDir.length)}`]),
      workDir,
    )

    expect(dirs).toEqual([
      { path: homeAgents, scope: 'global' },
      { path: relAgents, scope: 'project' },
    ])
  })

  it('不存在路径被过滤（对齐 resolveSkillPaths 存在性过滤先例）', () => {
    const existing = join(workDir, 'exists')
    mkdirSync(existing)

    const dirs = resolveAgentDirsWithScope(scopesWith([join(workDir, 'missing')], [existing]), workDir)

    expect(dirs).toEqual([{ path: existing, scope: 'global' }])
  })

  it('preset 成员剔除（与 core 硬编码槽同目录，防重复扫描）：~/ 形态与 cwd 相对形态均剔', () => {
    const presetPi = join(mockHomeDir, '.pi', 'agent', 'agents')
    const presetUserAgents = join(mockHomeDir, '.agents', 'agents')
    const presetProjectAgents = join(workDir, '.agents', 'agents')
    for (const d of [presetPi, presetUserAgents, presetProjectAgents]) mkdirSync(d, { recursive: true })
    const custom = join(workDir, 'custom-agents')
    mkdirSync(custom)

    const dirs = resolveAgentDirsWithScope(
      scopesWith([presetProjectAgents, custom], ['~/.pi/agent/agents', '~/.agents/agents']),
      workDir,
    )

    expect(dirs).toEqual([{ path: custom, scope: 'project' }])
  })

  it('跨 scope 重复路径保 project（高优先级胜出），同 scope 内重复去重', () => {
    const both = join(workDir, 'both-scope')
    const pOnly = join(workDir, 'p-only')
    mkdirSync(both)
    mkdirSync(pOnly)

    const dirs = resolveAgentDirsWithScope(scopesWith([both, pOnly], [both]), workDir)

    expect(dirs).toEqual([
      { path: pOnly, scope: 'project' },
      { path: both, scope: 'project' },
    ])
  })

  it('空配置返回空数组', () => {
    expect(resolveAgentDirsWithScope(scopesWith([], []), workDir)).toEqual([])
  })
})

describe('getDiscoveryAgentDirsSpawnEnv（agent-dir-bridge env 组装，discovery.json SSOT 读）', () => {
  let workDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'adb-spawn-env-'))
    // 重置进程内缓存态（JsonStore 模块级单例，防跨用例/跨文件污染）
    writeDiscovery(EMPTY_DISCOVERY)
  })

  afterEach(() => {
    writeDiscovery(EMPTY_DISCOVERY)
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('无目录返回空对象（缺省不注入——pi 壳读 env 缺失回落既有发现链）', () => {
    expect(getDiscoveryAgentDirsSpawnEnv(workDir)).toEqual({})
  })

  it('env 键名 = shared SSOT 常量；值为 JSON 数组，解析回后 path/scope 保留', () => {
    const dir = join(workDir, 'd')
    mkdirSync(dir)
    writeDiscovery({ ...EMPTY_DISCOVERY, agent: { projectPaths: [dir], globalPaths: [] } })

    const env = getDiscoveryAgentDirsSpawnEnv(workDir)

    expect(Object.keys(env)).toEqual([DISCOVERY_AGENT_DIRS_ENV])
    expect(JSON.parse(env[DISCOVERY_AGENT_DIRS_ENV])).toEqual([{ path: dir, scope: 'project' }])
  })

  it('JSON 形态容忍含空格路径（R-2：分隔符拼接的歧义由 JSON 消解）', () => {
    const spaced = join(workDir, 'my agents dir')
    mkdirSync(spaced)
    writeDiscovery({ ...EMPTY_DISCOVERY, agent: { projectPaths: [], globalPaths: [spaced] } })

    const env = getDiscoveryAgentDirsSpawnEnv(workDir)

    expect(JSON.parse(env[DISCOVERY_AGENT_DIRS_ENV])).toEqual([{ path: spaced, scope: 'global' }])
  })
})

})

// ======================================================================
// ← src/infra/pi/__tests__/default-model-aggregation.test.ts
// ======================================================================
describe('default-model-aggregation-file', () => {
beforeEach(() => {
  p3Mode.value = 'default'
})
let dir: string
let agentDir: string

function writeModels(providers: Record<string, unknown>): void {
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
}

function writeSettings(defaultProvider?: string, defaultModel?: string): void {
  const s: Record<string, unknown> = {}
  if (defaultProvider) s.defaultProvider = defaultProvider
  if (defaultModel) s.defaultModel = defaultModel
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(s, null, 2))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'default-model-aggregation-'))
  agentDir = join(dir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
})

afterEach(() => {
  // 注入清理恢复 pass-through 缺省（跨文件不残留——模块级注入点的测试卫生）
  initAggregationRouteAvailabilityCheck(undefined)
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('default-model-aggregation（A7/RL7 默认模型裁定源）', () => {
  it('路由默认 + 注入判定可用 → pass-through 存活（wasFixed:false，settings 不被 auto-fix 改写）', () => {
    writeModels({ 'my-phys': { name: 'phys', apiKey: 'k', models: [{ id: 'm1' }] } })
    writeSettings('aggregation', 'glm-route')
    initAggregationRouteAvailabilityCheck((routeId) => routeId === 'glm-route')
    const r = findValidDefaultModel()
    expect(r.result).toEqual({ provider: 'aggregation', modelId: 'glm-route' })
    expect(r.wasFixed).toBe(false)
    // 初始广播触发点（getDefaultModel）：路由默认原样存活、不写回 settings.json
    expect(getDefaultModel()).toEqual({ provider: 'aggregation', modelId: 'glm-route' })
    expect(readSettings().defaultModel).toBe('glm-route')
  })

  it('路由默认 + 注入判定不可用（路由已删/停用）→ auto-fix 落首个可用物理模型', () => {
    writeModels({ 'my-phys': { name: 'phys', apiKey: 'k', models: [{ id: 'm1' }, { id: 'm2' }] } })
    writeSettings('aggregation', 'deleted-route')
    initAggregationRouteAvailabilityCheck(() => false)
    const r = findValidDefaultModel()
    expect(r.result).toEqual({ provider: 'my-phys', modelId: 'm1' })
    expect(r.wasFixed).toBe(true)
    // getDefaultModel 触发点：auto-fix 写回物理模型（默认不悬空指向路由条目，D9 ③）
    expect(getDefaultModel()).toEqual({ provider: 'my-phys', modelId: 'm1' })
    expect(readSettings().defaultProvider).toBe('my-phys')
  })

  it('路由默认 + 注入判定不可用（路由扩展禁用，D9 ③）→ 同样 auto-fix 落物理模型', () => {
    writeModels({ 'my-phys': { name: 'phys', apiKey: 'k', models: [{ id: 'm1' }] } })
    writeSettings('aggregation', 'glm-route')
    // 组合根装配形态：路由条目在但扩展被禁用 → 判定 false
    initAggregationRouteAvailabilityCheck(() => false)
    expect(findValidDefaultModel().result).toEqual({ provider: 'my-phys', modelId: 'm1' })
  })

  it('判定未注入（早期装配/测试）→ pass-through（fail-open，不误改写用户默认配置）', () => {
    writeModels({ 'my-phys': { name: 'phys', apiKey: 'k', models: [{ id: 'm1' }] } })
    writeSettings('aggregation', 'glm-route')
    // afterEach 已恢复 undefined 缺省；本用例显式不注入
    initAggregationRouteAvailabilityCheck(undefined)
    const r = findValidDefaultModel()
    expect(r.result).toEqual({ provider: 'aggregation', modelId: 'glm-route' })
    expect(r.wasFixed).toBe(false)
  })

  it('非 pass-through 回归：物理模型默认照常走既有主路径（有效直返 / 无效 auto-fix）', () => {
    writeModels({ 'my-phys': { name: 'phys', apiKey: 'k', models: [{ id: 'm1' }] } })
    writeSettings('my-phys', 'm1')
    initAggregationRouteAvailabilityCheck(() => true)
    // 有效物理默认直接返回（既有行为，注入器不改变非聚合分支）
    expect(findValidDefaultModel()).toEqual({
      result: { provider: 'my-phys', modelId: 'm1' },
      wasFixed: false,
    })
    // 无效物理默认（模型不在 provider 集内）照常 auto-fix 到该 provider 首个模型
    writeSettings('my-phys', 'ghost-model')
    const fixed = findValidDefaultModel()
    expect(fixed.result).toEqual({ provider: 'my-phys', modelId: 'm1' })
    expect(fixed.wasFixed).toBe(true)
  })
})

})

// ======================================================================
// ← src/infra/pi/__tests__/default-model-instance-override.test.ts
// ======================================================================
describe('default-model-instance-override-file', () => {
beforeEach(() => {
  p3Mode.value = 'default'
})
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
  // 合并产物内 spike 需在用例期建立（别的源文件用例的 mockRestore 会复原 console.warn，
  // 集合期安装的 spy 会被抹掉）
  let consoleWarn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleWarn.mockRestore()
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
  // 合并产物内 spy 需在用例期建立（集合期安装会被别的源文件用例的 mockRestore 抹掉）
  let consoleWarn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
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

})
