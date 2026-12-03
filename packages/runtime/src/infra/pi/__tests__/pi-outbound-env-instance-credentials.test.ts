/**
 * pi 出站 env 的实例凭据 `$ENV` 引用名放行（provider-instances 设计；修剪轮
 * provider-instances-r2 发现 08-1）。
 *
 * 断链形态：runtime 侧凭据 resolver 用 runtime 进程的全量环境判实例「已配置」并展开，
 * pi 子进程的 env 却经白名单过滤——模板引用的 provider 密钥变量（非白名单前缀）到不了
 * pi，pi 鉴权失败（设置页显示已配置、会话不可用）。修复链路：实例清单读通道
 * （ProviderInstancesStore，经 initProviderInstancesReader 注入）→ 引用名
 * （getProviderInstanceCredentialEnvNames）→ spawn 装配链注入 buildPiOutboundEnv 的
 * instanceEnvNames → 按引用名从 parentEnv 放行。
 *
 * 读侧单写者拓扑：读实例清单文件的只有 runtime（持有 store）与 pi 侧实例桥；pi-rpc
 * 不读文件、不持有文件路径，只按注入的名单放行。落盘路径用
 * @zhushanwen/extension-protocol 的路径公式模块计算（runtime 写侧同源）。
 *
 * 三段：A 读通道 → 引用名（真 store，mkdtemp 落盘）；B 引用名 → 出站 env（真
 * buildOutboundChildEnv）；C spawn 装配链接线（RpcClient.start 真跑，mock
 * node:child_process 捕获 spawn 实收 env）。
 *
 * 真文件系统协作（mkdtemp）：入真文件系统协作测试池（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getProviderInstancesPath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { buildPiOutboundEnv } from '@zhushanwen/pi-rpc'
import { getDataDir } from '@taiji/shared/paths'
import { ProviderInstancesStore } from '../../../services/provider-instances-store.js'
import { buildOutboundChildEnv } from '../../spawn-env.js'
import type { RpcClient } from '../rpc-client.js'
import { getProviderInstanceCredentialEnvNames, initProviderInstancesReader } from '../pi-provider-store.js'

let store: ProviderInstancesStore

// ── C 段 spawn 桩（骨架与 rpc-client-spawn-markers.test.ts 同构）─────────────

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

vi.mock('node:child_process', () => ({
  spawn: (_cmd: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    capturedSpawnEnv = options.env
    return fakeProc
  },
}))

// 数据目录指向本文件专属的临时根目录：rpc-client 启动链在模块初始化（pi-settings-store
// 取 settings 路径）与 spawn 时（agent 目录、spawn 清单落盘）都取数据目录，不能落真实数据
// 目录。目录在工厂内创建——工厂先于模块体执行，不能引用模块级变量。
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  const root = mkdtempSync(join(tmpdir(), 'pi-outbound-env-instances-'))
  return { ...actual, getDataDir: () => root }
})

// 读通道两个函数用真实现（本用例的断言对象）；默认模型读取与本用例无关，置空
vi.mock('../pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => null }
})

vi.mock('../../logger.js', () => ({
  createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }),
}))

/** 被模拟的数据目录：实例清单读通道与 spawn 装配链共用同一目录（与生产同形）。 */
const dataDir: string = getDataDir()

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
