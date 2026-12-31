/** @real-impl src/infra/logger.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/rpc-client.ts, src/infra/pi/spawn-markers.ts, src/infra/subagent-model-gateway.ts, src/infra/system/trash.ts, src/services/ports/session.ts, src/transport/subagent-message-handler.ts */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import { SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES } from '@taiji/shared'
import {
  ACCOUNTED_SET_MODEL_ERROR_CODES,
  getSubagentModelSwitchResultsDir,
  getSubagentRecordsDir,
} from '@zhushanwen/subagent-core'
import {
  getSpawnMarkersPath,
  isStagedMarkerPath,
  readSpawnMarkerEntries,
  readSpawnMarkerList,
  recordSpawnMarkers,
  selectSpawnMarkerPaths,
  sweepStaleSpawnMarkerTmpFiles,
  writeSpawnMarkersFile,
  type SpawnMarkerFsDeps,
} from '../pi/spawn-markers.js'
import type { RpcClient } from '../pi/rpc-client.js'
import { createSubagentModelSwitchGateway } from '../subagent-model-gateway.js'
import type { SubagentModelGatewayDeps, SubagentModelPromptClient } from '../subagent-model-gateway.js'
import type { ScannedSessionMeta } from '../../services/ports/session.js'
import { SubagentMessageHandler } from '../../transport/subagent-message-handler.js'
import type { SubagentHandlerContext } from '../../transport/subagent-message-handler.js'
import { trashDirectory } from '../system/trash.js'

// ── 共享 mock 装配（node:child_process / node:os / @taiji/shared/paths / logger）────
// 三源合入后各源 mock 作用域统一为文件级：展开 actual 只覆写各自需要钉死的成员，
// 避免单源整模块替换把另一源依赖的导出打成 undefined。

const hoisted = vi.hoisted(() => {
  const state = {
    capturedSpawnArgs: [] as string[],
    procExitHandlers: [] as Array<(code: number | null) => void>,
    argvDataDir: '',
  }
  const fakeProc = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'exit') state.procExitHandlers.push(handler as (code: number | null) => void)
      return fakeProc
    }),
    off: vi.fn(),
    removeListener: vi.fn(),
    stdout: { on: vi.fn(), resume: vi.fn(), destroy: vi.fn() },
    stderr: { on: vi.fn() },
    stdin: { write: vi.fn(() => true), on: vi.fn(), once: vi.fn() },
    // kill 即同步 emit exit：免去每用例 2s KILL_TIMEOUT 等待（exit handler 语义不变）
    kill: vi.fn(() => {
      for (const handler of [...state.procExitHandlers]) handler(0)
      return true
    }),
    pid: 12345,
  }
  return { state, fakeProc }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (_cmd: string, args: string[]) => {
      hoisted.state.capturedSpawnArgs = args
      return hoisted.fakeProc
    },
    execFileSync: vi.fn(),
  }
})

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM'] }
})

// getDataDir 指 mkdtemp tmp 数据目录：recordSpawnMarkers 真实落盘（fs-guard 白名单内）
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return { ...actual, getDataDir: () => hoisted.state.argvDataDir }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  // homedir 隔离（spawn-markers 用户世界排除断言依赖）；platform 钉死 linux
  // （trashDirectory 降级 rmSync recursive 分支在任何宿主机上真实执行；tmpdir 保持真实）
  return { ...actual, homedir: () => '/mock/home', platform: () => 'linux' }
})

vi.mock('../pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi/pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => null }
})

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>()
  return { ...actual, createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }) }
})

function flagValues(args: string[], flag: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) values.push(args[i + 1] ?? '')
  }
  return values
}

/** 取清单条目（E10 新形态：对象 { path, sessionId? }；本测试 RpcClient.start 未携
 *  sessionId → 条目只含 path）。 */
function readSpawnMarkers(): Array<{ path: string; sessionId?: string }> {
  return JSON.parse(readFileSync(getSpawnMarkersPath(hoisted.state.argvDataDir), 'utf-8')) as Array<{ path: string; sessionId?: string }>
}

describe('A · RpcClient.start：argv 无 --session-dir + 清单落盘（集成测试侧）', () => {
  beforeAll(() => {
    hoisted.state.argvDataDir = mkdtempSync(join(tmpdir(), 'rpc-spawn-markers-'))
  })

  afterAll(() => {
    rmSync(hoisted.state.argvDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  async function startClient(options: Record<string, unknown> = {}): Promise<RpcClient> {
    const { RpcClient: Client } = await import('../pi/rpc-client.js')
    const client = new Client({ cwd: '/project', ...options })
    await client.start()
    return client
  }

  it('A1: 默认 options → argv 不含 --session-dir，基干 flags 原样；零 staged 值仍写空数组清单', async () => {
    const client = await startClient()
    try {
      expect(hoisted.state.capturedSpawnArgs).not.toContain('--session-dir')
      // B1 只删 --session-dir 一对，不伤整机 argv（首四 flag 原样）
      expect(hoisted.state.capturedSpawnArgs.slice(0, 4)).toEqual(['--mode', 'rpc', '--no-extensions', '--approve'])
      // §11.11：零 staged 值的 spawn 仍须写清单文件（空数组合法）
      expect(readSpawnMarkers()).toEqual([])
    } finally {
      await client.kill()
    }
  })

  it('A2: 混合路径 launch → --extension/--skill 透传原样；清单只收 staged 子集，用户三来源排除', async () => {
    const stagedDev = join(hoisted.state.argvDataDir, 'repo', 'apps', 'electron', 'resources', 'extensions', '@zhushanwen', 'pi-goal')
    const dataDirNpm = join(hoisted.state.argvDataDir, 'npm', 'node_modules', '@zhushanwen', 'pi-cache-probe')
    const stagedSkill = join(hoisted.state.argvDataDir, 'repo', 'apps', 'electron', 'resources', 'extensions', 'skill-pack', 'main')
    const userHomePi = join('/mock', 'home', '.pi', 'agent', 'extensions', 'user-ext')
    const userProjectPi = join('/project', '.pi', 'extensions', 'proj-ext')
    const userAgents = join('/mock', 'home', '.agents', 'skills', 'demo')

    const client = await startClient({
      extensionPaths: [stagedDev, dataDirNpm, userHomePi, userProjectPi, userAgents],
      skillPaths: [stagedSkill, userAgents],
    })
    try {
      expect(hoisted.state.capturedSpawnArgs).not.toContain('--session-dir')
      // B1 不动 argv 其他部分：两类 flag 全量透传原样（--extension 前三个值恒为基座
      // builtin:codemode——codemode 设计 D8、builtin:mcp——pi-mcp-management P11 配套、
      // builtin:tool-search——tool-declaration-slimming D4 配套，均仅主 agent 模板装载；
      // 白名单路径在其后）
      expect(flagValues(hoisted.state.capturedSpawnArgs, '--extension')).toEqual([
        'builtin:codemode', 'builtin:mcp', 'builtin:tool-search',
        stagedDev, dataDirNpm, userHomePi, userProjectPi, userAgents,
      ])
      expect(flagValues(hoisted.state.capturedSpawnArgs, '--skill')).toEqual([stagedSkill, userAgents])
      // 清单 = staged 子集（保序：skill 在前），用户三来源（~/.pi、项目 .pi、~/.agents）全排除
      // E10 新形态：条目为对象 { path }（sessionId 未携 → 键省略）
      expect(readSpawnMarkers()).toEqual([{ path: stagedSkill }, { path: stagedDev }, { path: dataDirNpm }])
    } finally {
      await client.kill()
    }
  })
})

// ── describe B：spawn-markers 纯函数（三根登记规则 + 写语义）─────────────────

/** fs 桩（记录调用序列或注入失败），窄化签名对齐 SpawnMarkerFsDeps */
function stubFs(overrides: Partial<SpawnMarkerFsDeps> = {}): SpawnMarkerFsDeps {
  return {
    mkdirSync: vi.fn(() => undefined),
    writeFileSync: vi.fn(() => undefined),
    renameSync: vi.fn(() => undefined),
    rmSync: vi.fn(() => undefined),
    ...overrides,
  } as unknown as SpawnMarkerFsDeps
}

describe('B · spawn-markers 三根登记规则', () => {
  let dataDir: string

  it('B1: 三根形态各一收录（打包 .app 形态 / dev resources 形态 / dataDir 下 extensions+npm）', () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-'))
    try {
      const values = [
        '/Applications/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-goal',
        '/Users/dev/work/taiji/apps/electron/resources/extensions/@zhushanwen/pi-system-prompt',
        join(dataDir, 'extensions', 'my-local-ext'),
        join(dataDir, 'npm', 'node_modules', '@scope', 'pi-user-ext'),
      ]
      expect(selectSpawnMarkerPaths(values, dataDir)).toEqual(values)
      // ① 打包段链中间命中（.app 不在首段也可）
      expect(isStagedMarkerPath('/Volumes/X/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-session', dataDir)).toBe(true)
      // ③ 根目录自身形态也命中（isPathUnder 允许 rel === ''）
      expect(isStagedMarkerPath(join(dataDir, 'npm'), dataDir)).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('B2: 用户三来源排除（~/.pi、项目 .pi、~/.agents 一律不登记）', () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-'))
    try {
      const values = [
        join('/mock/home', '.pi', 'agent', 'extensions', 'user-ext'),
        join('/project', '.pi', 'extensions', 'proj-ext'),
        join('/mock/home', '.agents', 'skills', 'demo'),
      ]
      expect(selectSpawnMarkerPaths(values, dataDir)).toEqual([])
      for (const value of values) {
        expect(isStagedMarkerPath(value, dataDir)).toBe(false)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('B3: dev 源码根收录（D-11 ②-b）——<repo>/extensions/<group>/<pkg> 收录，.pi/extensions 与裸两层不误吸', () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-'))
    try {
      const repo = '/Users/dev/work/taiji'
      // resolver dev 分支产出形态：分组层恒在（scanDirectory 只扫分组目录下的包）
      const values = [
        `${repo}/extensions/universal/session`,
        // [pi1-disposition-chat-flow D7①] 原 fixture 路径 extensions/taiji/plugin-bridge 随包退役删除，
        // 换现存 taiji 组包（dev 分支断言只认分组形态，包名无语义）
        `${repo}/extensions/taiji/host-bridge`,
      ]
      expect(selectSpawnMarkerPaths(values, dataDir)).toEqual(values)
      // discovery 深层形态（包目录下入口文件）同样收录
      expect(isStagedMarkerPath(`${repo}/extensions/universal/session/index.ts`, dataDir)).toBe(true)
      // 用户世界 .pi/extensions（extensions 段后无子层）不误吸
      expect(isStagedMarkerPath('/Users/dev/.pi/agent/extensions/user-ext', dataDir)).toBe(false)
      expect(isStagedMarkerPath('/proj/.pi/extensions/proj-ext', dataDir)).toBe(false)
      // 裸两层 <root>/extensions/<pkg>（taiji 不产出此形态）不收录——收紧误吸面
      expect(isStagedMarkerPath('/any/repo/extensions/bare-pkg', dataDir)).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('C · spawn-markers 写语义（全量覆盖 / 原子 / 自建 / 降级）', () => {
  let dataDir: string

  function freshDir(): void {
    dataDir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-'))
  }

  it('C1（全量重算覆盖写）: 旧条目不残留，空集覆盖也合法', () => {
    freshDir()
    try {
      writeSpawnMarkersFile(['/old/one', '/old/two'], dataDir)
      expect(JSON.parse(readFileSync(getSpawnMarkersPath(dataDir), 'utf-8'))).toEqual(['/old/one', '/old/two'])
      writeSpawnMarkersFile(['/new/only'], dataDir)
      expect(JSON.parse(readFileSync(getSpawnMarkersPath(dataDir), 'utf-8'))).toEqual(['/new/only'])
      // 该次 spawn 无 staged 值：文件仍须写入（§11.11），且覆盖为空数组
      writeSpawnMarkersFile([], dataDir)
      expect(JSON.parse(readFileSync(getSpawnMarkersPath(dataDir), 'utf-8'))).toEqual([])
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('C2（tmp+rename 原子性）: 写目标为同目录 tmp，rename 源 = tmp、目标 = 终态路径', () => {
    freshDir()
    try {
      const calls: string[] = []
      const finalPath = getSpawnMarkersPath(dataDir)
      const fsDeps = stubFs({
        mkdirSync: vi.fn((path: string) => { calls.push(`mkdir ${path}`) }),
        writeFileSync: vi.fn((path: string) => { calls.push(`write ${path}`) }),
        renameSync: vi.fn((from: string, to: string) => { calls.push(`rename ${from} -> ${to}`) }),
      })
      writeSpawnMarkersFile(['/a'], dataDir, fsDeps)
      // run/ 先自建
      expect(calls[0]).toBe(`mkdir ${join(dataDir, 'run')}`)
      // 调用序列 = write(tmp) → rename(tmp → final)：tmp 与终态同目录、rename 消费 tmp
      expect(calls).toHaveLength(3)
      const writeTarget = calls[1]!.slice('write '.length)
      const [renameSrc, renameDst] = calls[2]!.slice('rename '.length).split(' -> ')
      expect(writeTarget).toBe(renameSrc)
      expect(writeTarget.startsWith(`${finalPath}.tmp-`)).toBe(true)
      expect(renameDst).toBe(finalPath)
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('C3（run/ 自建）: <dataDir> 存在但 run/ 不存在时，写入后清单文件在位', () => {
    freshDir()
    try {
      expect(existsSync(join(dataDir, 'run'))).toBe(false)
      writeSpawnMarkersFile(['/x'], dataDir)
      expect(existsSync(getSpawnMarkersPath(dataDir))).toBe(true)
      expect(JSON.parse(readFileSync(getSpawnMarkersPath(dataDir), 'utf-8'))).toEqual(['/x'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('C4（写入失败不阻断 spawn）: recordSpawnMarkers 吞错 + console.error 出声 + tmp 残片清理被尝试', () => {
    freshDir()
    try {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fsDeps = stubFs({
          writeFileSync: vi.fn(() => { throw new Error('EACCES: disk on fire') }),
        })
        expect(() =>
          recordSpawnMarkers({ extensionPaths: ['/Applications/X.app/Contents/Resources/extensions/e'] }, dataDir, fsDeps),
        ).not.toThrow()
        expect(fsDeps.rmSync).toHaveBeenCalled()
        expect(errSpy).toHaveBeenCalled()
        // 宁漏不崩：终态文件未被半写产生
        expect(existsSync(getSpawnMarkersPath(dataDir))).toBe(false)
      } finally {
        errSpy.mockRestore()
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('C5（边界）: 非绝对路径排除 / 去重保序 / 段链须成界不误吸', () => {
    freshDir()
    try {
      const dup = join(dataDir, 'npm', 'node_modules', 'x')
      const ext = join(dataDir, 'extensions', 'y')
      // 去重保序 + 非绝对路径/空值/undefined 排除
      expect(selectSpawnMarkerPaths([dup, dup, 'relative/ext', '', undefined, ext], dataDir)).toEqual([dup, ext])
      // 'fake-apps/...' 无段边界（链常量以 '/' 起头）不误吸
      expect(isStagedMarkerPath('/repo/fake-apps/electron/resources/extensions/x', dataDir)).toBe(false)
      // 'extensionsExtra' 前缀延伸不误吸
      expect(isStagedMarkerPath('/Applications/X.app/Contents/Resources/extensionsExtra/x', dataDir)).toBe(false)
      // win32 形态不在此断言：path.isAbsolute 平台感知（win32 生产端同平台 join 产出与
      // 判定一致），darwin 上 C:\\ 开头串本就不是绝对路径，跨平台硬造无意义
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('D · readSpawnMarkerList 读侧（u17 reap 判据③数据源）', () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

  afterEach(() => {
    warnSpy.mockClear()
  })

  it('D1 合法清单（写侧落盘形态）→ 返回字符串数组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      const entries = [join(dir, 'extensions', 'a'), join(dir, 'npm', 'node_modules', 'b')]
      writeFileSync(getSpawnMarkersPath(dir), `${JSON.stringify(entries, null, 2)}\n`, 'utf-8')
      expect(readSpawnMarkerList(dir)).toEqual(entries)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('D5 混合形态条目（E10 新旧共存）→ entries 归一对象视图 + list 投影为 path 数组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      const bare = join(dir, 'extensions', 'bare-str')
      const withSid = join(dir, 'extensions', 'with-sid')
      const objNoSid = join(dir, 'npm', 'node_modules', 'obj-no-sid')
      const objEmptySid = join(dir, 'npm', 'node_modules', 'obj-empty-sid')
      // 三种条目混合：旧形态裸字符串 / 对象含 sessionId / 对象不含 sessionId / 对象 sessionId 空串
      writeFileSync(
        getSpawnMarkersPath(dir),
        JSON.stringify([bare, { path: withSid, sessionId: 'sess-9' }, { path: objNoSid }, { path: objEmptySid, sessionId: '' }]),
        'utf-8',
      )
      // 结构化视图：字符串归一为 { path }；sessionId 非空串才携带（空串 = 未知归属，键省略）
      expect(readSpawnMarkerEntries(dir)).toEqual([
        { path: bare },
        { path: withSid, sessionId: 'sess-9' },
        { path: objNoSid },
        { path: objEmptySid },
      ])
      // 字符串投影视图（u17 reap 判据③）：逐条目取 path，保序
      expect(readSpawnMarkerList(dir)).toEqual([bare, withSid, objNoSid, objEmptySid])
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('D6 条目既非字符串也非合法对象 → null + warn（malformed；对象形态闭集外的元素不静默吞）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      const p = getSpawnMarkersPath(dir)
      // 对象缺 path 字段 / path 非字符串 / null 元素 / 空串 path（typeof string 分支放行的旧形态边界值单列）
      writeFileSync(p, JSON.stringify([{ sessionId: 's1' }, { path: 42 }, null]), 'utf-8')
      expect(readSpawnMarkerEntries(dir)).toBeNull()
      expect(String(warnSpy.mock.calls.at(-1)?.[0])).toContain('malformed')
      // 空串 path 是字符串分支（旧形态）合法归一——不抛，条目保留 { path: '' }
      writeFileSync(p, JSON.stringify(['']), 'utf-8')
      expect(readSpawnMarkerEntries(dir)).toEqual([{ path: '' }])
      expect(readSpawnMarkerList(dir)).toEqual([''])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('D2 文件缺失 → null + warn（unreadable；首启前常态分支，消费方须跳过匹配）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      expect(readSpawnMarkerList(dir)).toBeNull()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('unreadable')
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain(getSpawnMarkersPath(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('D3 坏 JSON → null + warn（malformed）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      writeFileSync(getSpawnMarkersPath(dir), '{ not valid json', 'utf-8')
      expect(readSpawnMarkerList(dir)).toBeNull()
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('malformed')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('D4 非字符串数组（对象 / 混入非字符串元素）→ null + warn（格式检查）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-read-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      const p = getSpawnMarkersPath(dir)
      writeFileSync(p, JSON.stringify({ extensions: [] }), 'utf-8')
      expect(readSpawnMarkerList(dir)).toBeNull()
      writeFileSync(p, JSON.stringify([join(dir, 'extensions', 'a'), 42]), 'utf-8')
      expect(readSpawnMarkerList(dir)).toBeNull()
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('malformed')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('E · sweepStaleSpawnMarkerTmpFiles（启动期 tmp 残片清扫）', () => {
  it('超 24h 残片删除，新鲜残片与非 tmp 文件保留，run/ 不存在静默返回 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-spawn-markers-sweep-'))
    try {
      const runDir = join(dir, 'run')
      mkdirSync(runDir, { recursive: true })
      const stale = join(runDir, 'pi-spawn-markers.json.tmp-111-1000-0')
      const fresh = join(runDir, `pi-spawn-markers.json.tmp-111-${Date.now()}-1`)
      const keeper = join(runDir, 'pi-spawn-markers.json')
      writeFileSync(stale, '{}')
      writeFileSync(fresh, '{}')
      writeFileSync(keeper, '[]')
      const aged = new Date(Date.now() - 25 * 60 * 60 * 1000)
      utimesSync(stale, aged, aged)
      expect(sweepStaleSpawnMarkerTmpFiles(dir)).toBe(1)
      expect(existsSync(stale)).toBe(false)
      // 新鲜 tmp（并发 spawn 在途形态）与终态文件不误删
      expect(existsSync(fresh)).toBe(true)
      expect(existsSync(keeper)).toBe(true)
      // run/ 不存在（首启前形态）→ 静默 0 不抛
      expect(sweepStaleSpawnMarkerTmpFiles(join(dir, 'no-such-root'))).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

const execFileSyncMock = vi.mocked(execFileSync)

// 体量锚点：2 × 5 二级目录 × 2 文件 = 20 文件三层嵌套（递归删净逻辑的最小等价规模；
// 高负载下也恒快——大目录吞吐不属单测层关切）
const L1_DIRS = 2
const L2_DIRS_PER_L1 = 5
const FILES_PER_L2 = 2

let tempRoot = ''

/** 在 tempRoot 下建一颗 session 树形态的多层目录树，返回树根。 */
function buildSessionTree(): string {
  const root = join(tempRoot, 'ext-sessions', 'abc-123')
  let fileCount = 0
  for (let i = 0; i < L1_DIRS; i++) {
    const l1 = join(root, `domain-${i}`)
    for (let j = 0; j < L2_DIRS_PER_L1; j++) {
      const l2 = join(l1, `item-${j}`)
      mkdirSync(l2, { recursive: true })
      for (let k = 0; k < FILES_PER_L2; k++) {
        writeFileSync(join(l2, `f-${k}.bin`), `payload-${i}-${j}-${k}`)
        fileCount++
      }
    }
  }
  expect(fileCount).toBe(L1_DIRS * L2_DIRS_PER_L1 * FILES_PER_L2)
  return root
}

describe('trashDirectory 非 mac 降级递归删（真实 fs）', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'taiji-trash-dir-test-'))
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('多层嵌套树整树递归删：删净深处文件、零子进程', async () => {
    const treeRoot = buildSessionTree()
    const deepFile = join(treeRoot, 'domain-0', 'item-0', 'f-0.bin')
    // 前提自证：删前树与深处文件真实存在
    expect(existsSync(treeRoot)).toBe(true)
    expect(existsSync(deepFile)).toBe(true)

    await trashDirectory(treeRoot)

    // 整树删净：树根与深处文件均不存在
    expect(existsSync(treeRoot)).toBe(false)
    expect(existsSync(deepFile)).toBe(false)
    // 非 mac 降级分支零子进程（不触 mac 通道）
    expect(execFileSyncMock).not.toHaveBeenCalled()
  })

  it('路径不存在：原生 ENOENT 上抛不吞（与既有单文件 unlinkSync 失败语义一致）', async () => {
    const missing = join(tempRoot, 'ext-sessions', 'not-exist-sid')
    await expect(trashDirectory(missing)).rejects.toThrow(/ENOENT/)
    expect(execFileSyncMock).not.toHaveBeenCalled()
  })
})

let root: string
let sessionCwd: string

const SESSION_ID = 'main-session-1'

function scannedSession(): ScannedSessionMeta {
  return {
    id: SESSION_ID,
    filePath: join(root, 'agent', 'sessions', '--slug--', `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`),
    cwd: sessionCwd,
    timestamp: '2026-01-01T00:00:00.000Z',
    name: null,
    lastModified: 0,
    size: 0,
    outcome: null,
  } as ScannedSessionMeta
}

/** mock client：prompt 调用记录 + 可注入回执写入行为（照 extension handler 侧真实动作）。 */
interface PromptStub extends SubagentModelPromptClient { // oe-exempt:20261006:test:测试专用 prompt 桩装配单实现为常态
  calls: string[]
}

function promptStub(action: 'write-and-resolve' | 'hang' | 'resolve-only' | 'reject', reply?: unknown): PromptStub {
  const stub: PromptStub = {
    calls: [],
    prompt(content: string): Promise<unknown> {
      stub.calls.push(content)
      if (action === 'write-and-resolve') {
        writeResultFileFromPayload(content, reply)
        return Promise.resolve({})
      }
      if (action === 'hang') return new Promise(() => {})
      if (action === 'reject') return Promise.reject(new Error('rpc pipe closed'))
      return Promise.resolve({})
    },
  }
  return stub
}

function resultsDir(): string {
  return getSubagentModelSwitchResultsDir(SESSION_ID, root)
}

function writeResultFileFromPayload(promptContent: string, reply: unknown): void {
  const payload = JSON.parse(promptContent.slice('/subagent-model '.length)) as { requestId: string }
  mkdirSync(resultsDir(), { recursive: true })
  writeFileSync(join(resultsDir(), `${payload.requestId}.json`), JSON.stringify(reply))
}

function deps(overrides?: Partial<SubagentModelGatewayDeps>): SubagentModelGatewayDeps {
  return {
    getClient: () => promptStub('resolve-only'),
    scanSessions: () => [scannedSession()],
    dataDir: root,
    ...overrides,
  }
}

async function captureError(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (err) {
    if (err instanceof Error) return err as Error & { code?: string }
    throw err
  }
  throw new Error('expected promise to reject')
}

function setModelParams(subagentId: string): {
  subagentId: string
  provider: string
  modelId: string
  thinkingLevel?: string
} {
  return {
    subagentId,
    provider: 'zai-coding-cn',
    modelId: 'glm-5.3-flash',
  }
}

/** 事件文件预置（首行信封无 mainSessionId + 第二行 subagent-created 帧携带 mainSessionId）。 */
function seedSubagentEvent(subagentId: string, ownerSessionId: string = SESSION_ID): void {
  const recordsDir = getSubagentRecordsDir(ownerSessionId, root)
  mkdirSync(recordsDir, { recursive: true })
  const envelope = { type: 'subagent-events', id: subagentId }
  const created = { type: 'subagent-created', seq: 1, ts: 1, id: subagentId, mainSessionId: ownerSessionId }
  writeFileSync(
    join(recordsDir, `${subagentId}.events`),
    `${JSON.stringify(envelope)}\n${JSON.stringify(created)}\n`,
  )
}

function setupSubagentRoot(): void {
  root = mkdtempSync(join(tmpdir(), 'subagent-model-gw-'))
  sessionCwd = join(root, 'proj')
  mkdirSync(join(root, 'agent', 'sessions', '--slug--'), { recursive: true })
  mkdirSync(sessionCwd, { recursive: true })
  seedSubagentEvent('sa-1')
}

function cleanupSubagentRoot(): void {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

describe('createSubagentModelSwitchGateway — 成功路（写后读 + 映射 + 删除）', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  it('chat 域已生效型：应答映射 effective + 结果文件已删', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'effective', effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' }, effectiveThinkingLevel: 'high' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const reply = await gw.setModel(setModelParams('sa-1'))

    expect(reply).toEqual({
      kind: 'effective',
      effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' },
      effectiveThinkingLevel: 'high',
    })
    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatch(/^\/subagent-model \{/)
    const payload = JSON.parse(client.calls[0]!.slice('/subagent-model '.length)) as { requestId: string; subagentId?: string; runId?: string }
    expect(payload.subagentId).toBe('sa-1')
    expect(payload.runId).toBeUndefined()
    expect(payload.requestId).toMatch(/^[\w-]+$/)
    expect(existsSync(join(resultsDir(), `${payload.requestId}.json`))).toBe(false)
  })

  it('chat 域已记账型：core notice → wire note 唯一改名位', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'recorded', notice: '已记录，下次执行生效。' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const reply = await gw.setModel(setModelParams('sa-1'))

    expect(reply).toEqual({ kind: 'recorded', note: '已记录，下次执行生效。' })
  })
})

describe('createSubagentModelSwitchGateway — 通道失败（§7.5 通道行）', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  it('prompt 正常解析但结果文件缺失：reject 通道失败（不虚构未生效）', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => promptStub('resolve-only') }))

    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(
      /结果回执缺失.*重试切换/s,
    )
  })

  it('prompt 本身失败：通道失败 + 原始错误随行', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => promptStub('reject') }))

    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/rpc pipe closed.*重试切换/s)
  })

  it('结果文件 scope 未知（含旧 workflow-run 聚合 scope）：通道形状损坏（不猜）', async () => {
    for (const scope of ['mystery', 'workflow-run']) {
      const client = promptStub('write-and-resolve', { scope })
      const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))
      await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/形状损坏|scope 未知/)
    }
  })

  it('结果文件损坏 JSON（形状损坏通道）：JSON 解析失败 → corruptReplyError 拒绝（不猜）', async () => {
    // prompt 正常回但结果文件内容不是合法 JSON → JSON 解析失败腿（与 scope 未知同族 fail-visible）
    const stub: PromptStub = {
      calls: [],
      prompt(content: string): Promise<unknown> {
        stub.calls.push(content)
        const payload = JSON.parse(content.slice('/subagent-model '.length)) as { requestId: string }
        mkdirSync(resultsDir(), { recursive: true })
        writeFileSync(join(resultsDir(), `${payload.requestId}.json`), 'not-json{')
        return Promise.resolve({})
      },
    }
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => stub }))
    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/JSON 解析失败|形状损坏/)
  })

  it('chat 域 error 应答：分型 code 透传（handler 转 error envelope）', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'error', errorCode: 'engine_credential_missing', message: '模型 X 缺少 API key，切换未生效' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('engine_credential_missing')
    expect(err.message).toContain('API key')
  })

  it('scope error（校验型失败）：域内 code + message 透传', async () => {
    const client = promptStub('write-and-resolve', { scope: 'error', message: '子代理记录不存在' })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('subagent_model_switch_failed')
    expect(err.message).toContain('子代理记录不存在')
  })
})

describe('createSubagentModelSwitchGateway — 检查', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  it('目标解析不到（无 events 锚）：subagent_target_not_found', async () => {
    const gw = createSubagentModelSwitchGateway(deps())
    const err = await captureError(gw.setModel(setModelParams('sa-ghost')))
    expect(err.code).toBe('subagent_target_not_found')
    expect(err.message).toContain('未找到目标')
  })

  it('getClient 缺席（pi 进程不在场）：session_not_active + 恢复指引', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => undefined }))
    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/not active.*激活该会话后重试/s)
  })

  it('resolveSessionId：subagentId 按 events 存在性 + mainSessionId 归属命中；未知目标 undefined', () => {
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ subagentId: 'sa-1' })).toBe(SESSION_ID)
    expect(gw.resolveSessionId({ subagentId: 'sa-ghost' })).toBeUndefined()
    expect(gw.resolveSessionId({})).toBeUndefined()
    expect(gw.resolveSessionId({ subagentId: 'bad/id' })).toBeUndefined()
  })

  it('resolveSessionId：多会话扫描序下只命中 events 所在会话树（mainSessionId 精确归属）', () => {
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    seedSubagentEvent('sa-owned-by-other', OTHER_ID)
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ subagentId: 'sa-owned-by-other' })).toBe(OTHER_ID)
    seedSubagentEvent('sa-owned-by-first', SESSION_ID)
    expect(gw.resolveSessionId({ subagentId: 'sa-owned-by-first' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：大 task 的 subagent-created 帧（锚字段被切出 4KB 读窗）行尾补读后归属命中', () => {
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    const recordsDir = getSubagentRecordsDir(OTHER_ID, root)
    mkdirSync(recordsDir, { recursive: true })
    const bigTask = 'y'.repeat(64 * 1024)
    const envelope = { type: 'subagent-events', id: 'sa-big-task' }
    const created = {
      type: 'subagent-created',
      ts: 1,
      id: 'sa-big-task',
      agent: 'p',
      task: bigTask,
      slug: 's',
      origin: 'tool',
      mainSessionId: OTHER_ID,
      depth: 0,
      mode: 'chat',
      startedAt: 1,
    }
    writeFileSync(
      join(recordsDir, 'sa-big-task.events'),
      `${JSON.stringify(envelope)}\n${JSON.stringify(created)}\n`,
    )
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ subagentId: 'sa-big-task' })).toBe(OTHER_ID)
  })
})

describe('createSubagentModelSwitchGateway — bridge 直发（Host Bridge subagent.model_set）', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  it('bridge READY ok:true → 直发反向方法且不走 prompt/结果文件（wire 映射同一出口）', async () => {
    const client = promptStub('resolve-only')
    const callPiBridge = vi.fn(async (_sid: string, method: string, params: unknown) => {
      expect(method).toBe('subagent.model_set')
      // 桥接 params 直传解码后对象（同一 buildSwitchPayloadObject 组装，无单行 JSON 环节）
      expect(params).toMatchObject({ subagentId: 'sa-1', provider: 'zai-coding-cn', modelId: 'glm-5.3-flash' })
      expect((params as { requestId: string }).requestId).toMatch(/^[\w-]+$/)
      return {
        ok: true as const,
        value: {
          scope: 'chat',
          reply: {
            kind: 'effective',
            effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' },
            effectiveThinkingLevel: 'high',
          },
        },
      }
    })
    const gw = createSubagentModelSwitchGateway(
      deps({ getClient: () => client, callPiBridge: callPiBridge as NonNullable<SubagentModelGatewayDeps['callPiBridge']> }),
    )

    const reply = await gw.setModel(setModelParams('sa-1'))

    expect(reply).toEqual({
      kind: 'effective',
      effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' },
      effectiveThinkingLevel: 'high',
    })
    expect(callPiBridge).toHaveBeenCalledTimes(1)
    // 桥接路径跳过出站点 prompt 与结果文件读取（信箱目录零写入——目录未建即最强证明）
    expect(client.calls).toHaveLength(0)
    expect(existsSync(resultsDir()) ? readdirSync(resultsDir()) : []).toEqual([])
  })

  it('bridge value scope:error → 真实 code/message 透传（与结果文件路径同一映射）', async () => {
    const client = promptStub('resolve-only')
    const callPiBridge = vi.fn(async () => ({
      ok: true as const,
      value: { scope: 'error', error: { code: 'engine_credential_missing', message: '模型 X 缺少 API key，切换未生效', recovery: '配置凭据后重试' } },
    }))
    const gw = createSubagentModelSwitchGateway(
      deps({ getClient: () => client, callPiBridge: callPiBridge as NonNullable<SubagentModelGatewayDeps['callPiBridge']> }),
    )

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('engine_credential_missing')
    expect(err.message).toContain('API key')
    expect(client.calls).toHaveLength(0)
  })

  it('bridge 未 READY（{ok:false}）→ 回退旧 prompt 链（写后读 + 映射 + 删除逐字保留）', async () => {
    const reply = {
      scope: 'chat',
      reply: { kind: 'recorded', notice: '已记录，下次执行生效。' },
    }
    const client = promptStub('write-and-resolve', reply)
    const callPiBridge = vi.fn(async () => ({ ok: false as const }))
    const gw = createSubagentModelSwitchGateway(
      deps({ getClient: () => client, callPiBridge: callPiBridge as NonNullable<SubagentModelGatewayDeps['callPiBridge']> }),
    )

    const wire = await gw.setModel(setModelParams('sa-1'))

    expect(wire).toEqual({ kind: 'recorded', note: '已记录，下次执行生效。' })
    expect(callPiBridge).toHaveBeenCalledTimes(1)
    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatch(/^\/subagent-model \{/)
    // 读后即删：旧链生命周期收尾不变
    const payload = JSON.parse(client.calls[0]!.slice('/subagent-model '.length)) as { requestId: string }
    expect(existsSync(join(resultsDir(), `${payload.requestId}.json`))).toBe(false)
  })

  it('bridge 已发帧后的失败 → 通道失败分型上抛不回退（禁止双发，prompt 未调用）', async () => {
    const client = promptStub('resolve-only')
    const callPiBridge = vi.fn(async () => {
      throw Object.assign(new Error('pi method not registered: subagent.model_set'), { code: 'method_unavailable' })
    })
    const gw = createSubagentModelSwitchGateway(
      deps({ getClient: () => client, callPiBridge: callPiBridge as NonNullable<SubagentModelGatewayDeps['callPiBridge']> }),
    )

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('subagent_model_switch_channel_failed')
    expect(err.message).toContain('桥接调用失败')
    expect(err.message).toContain('重试切换')
    expect(client.calls).toHaveLength(0)
  })
})

describe('SubagentMessageHandler ← 生产网关注入（组合根形态）', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  function setModelMsg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
    return { type: 'subagent.setModel', payload, id } as unknown as ClientMessage
  }

  it('注入 createSubagentModelSwitchGateway 产物：reply 回执而非 subagent_model_switch_unwired', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'effective', effectiveModel: { provider: 'p', modelId: 'm' }, effectiveThinkingLevel: 'high' },
    })
    const gateway = createSubagentModelSwitchGateway(deps({ getClient: () => client }))
    const reply = vi.fn()
    const sendError = vi.fn()
    const ctx: SubagentHandlerContext = { send: vi.fn(), sendError, reply, modelSwitchGateway: gateway }
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }), {} as WsType)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('subagent.modelSet')
    expect(sendError).not.toHaveBeenCalled()
  })
})

describe('core ↔ shared setModel 记账错误码词表对账', () => {
  beforeEach(setupSubagentRoot)
  afterEach(cleanupSubagentRoot)

  it('core 处置表「写记账后回错误」分型 ≡ shared SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES（core 扩码 shared 漏跟即红）', () => {
    expect([...ACCOUNTED_SET_MODEL_ERROR_CODES]).toEqual([...SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES])
    expect(ACCOUNTED_SET_MODEL_ERROR_CODES).toHaveLength(SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES.length)
  })
})
