/**
 * process-manager 合并目标 part 1（fork-orphan-cleanup / reap-orphan-pi）。
 */
import type { IEventAdapter } from '../../../interfaces.js'
import type { IConfigStore } from '../../../services/ports/config.js'
import { IPiEngine, type IProcessManager } from '../../../services/ports/pi-engine.js'
import type { ISessionStore } from '../../../services/ports/session.js'
import { reapOrphanPiProcesses, type ReapOrphanOptions } from '../../../services/reap-orphan-pi.js'
import { ISessionRegisterDeps, type ILifecycleSessionOps } from '../../../services/session/session-internal.js'
import { SessionLifecycle } from '../../../services/session/session-lifecycle.js'
import type { IManagedSessionView } from '../../../services/session/types.js'
import type { WorkspaceService } from '../../../services/workspace/workspace-service.js'
import { SessionSummary } from '@taiji/shared'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// node:fs: existsSync 控制 create 路径检查（fork 用 source.cwd 判断）
const fsMock = vi.hoisted(() => ({ existsSync: vi.fn(() => true) }))


vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: fsMock.existsSync,
  readdirSync: vi.fn(),
  readFileSync: vi.fn(() => ''),
  // B7: session-lifecycle 直读/写 JSONL（stripSessionEnd 已删），需 mock 这些同步 fs 操作
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  mkdirSync: vi.fn(), }
})


// node:fs/promises: unlink 是本次修复的核心观察对象
const fsPromisesMock = vi.hoisted(() => ({
  unlink: vi.fn().mockResolvedValue(undefined),
}))


vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, unlink: fsPromisesMock.unlink, }
})


// createForkedSessionFile: spy，返回固定 forkedFilePath / forkedId
const forkMock = vi.hoisted(() => ({
  forkedFilePath: '/fake/sessions/forked.jsonl',
  forkedId: 'forked-session-id',
  createForkedSessionFile: vi.fn(async () => ({
    filePath: '/fake/sessions/forked.jsonl',
    sessionId: 'forked-session-id',
  })),
}))


vi.mock('../../../services/session/session-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/session/session-fork.js')>()
  return { ...actual, createForkedSessionFile: forkMock.createForkedSessionFile, }
})

function makeClient(overrides: Partial<IPiEngine> = {}): IPiEngine {
  // [W2 语义变更] mock getState 的 sessionFile 跟随最近一次 switchSession 实参——真实 pi
  // 行为（switch_session 后 get_state.sessionFile 即写目标，ADR-0063 I1）；未 switch 过时
  // 保持原固定值。session-lifecycle 的 attach 断言依赖该语义（原固定假路径会被判 I1 分裂）。
  let lastSwitchTarget: string | undefined
  return {
    getState: vi.fn(async () => ({ sessionId: 'pi-x', sessionFile: lastSwitchTarget ?? '/fake/x.jsonl' })),
    switchSession: vi.fn(async (p: string) => { lastSwitchTarget = p }),
    prompt: vi.fn(async () => ({})),
    setModel: vi.fn(async () => {}),
    getCommands: vi.fn(async () => []),
    getSessionStats: vi.fn(async () => ({})),
    ...overrides,
  } as unknown as IPiEngine
}


interface MakeOpts { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  /** switchSession 抛错（触发第一个 catch 块） */
  switchFails?: boolean
  /** registerSession 抛错（触发第二个 catch 块；S3 迁移后经 adapterFactory 抛错注入） */
  initFails?: boolean
}


function makeLifecycle(opts: MakeOpts = {}) {
  const client = makeClient(
    opts.switchFails
      ? { switchSession: vi.fn(async () => { throw new Error('switch_session failed') }) }
      : {},
  )

  const pm = {
    createSession: vi.fn(async () => client),
    destroySession: vi.fn(async () => {}),
    getClient: vi.fn(),
    hasClient: vi.fn(),
    rekey: vi.fn(),
  } as unknown as IProcessManager

  const session: IManagedSessionView = {
    id: forkMock.forkedId, cwd: '/repo', label: 'fork', modelId: 'p/m',
    createdAt: 1, lastActiveAt: 1, tokenCount: 0, inputTokens: 0,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false }, bashRunToken: undefined,
  }

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    // forkSession 调 getLaunchPresetOptions 解析 preset（session-lifecycle L373）。
    // 返回 undefined = 走 fallback（getExtensionPaths/getSkillPaths），不影响 fork 清理逻辑。
    getLaunchPresetOptions: vi.fn(async () => undefined),
    findScannedSession: vi.fn(() => ({
      id: 'src', filePath: '/fake/src.jsonl', cwd: tmpdir(), name: 'src',
      lastModified: 1, timestamp: '', size: 0, outcome: null,
      origin: { kind: 'direct' as const }, originSource: 'meta' as const,
    })),
    // FR-20: forkSession 读源 active session 的 sessionFilePath 判断 parentSession fallback。
    // 源未注册进 Map（未活跃 / 已落盘），走 source.filePath 主路径。
    toSummary: vi.fn((): SessionSummary => ({
      id: session.id, cwd: session.cwd, label: session.label, status: 'idle',
      lastActiveAt: 1,
    })),
    fetchAndBroadcastContext: vi.fn(async () => {}),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    removeSessionEntry: vi.fn(),
    notifySessionCreated: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = {
    refreshAll: vi.fn(),
    // W26（D9-1）：fork 成功/失败清理路径新增目录 TTL 缓存失效调用点（ISessionStore 接口新成员）
    invalidateScanCache: vi.fn(),
    // forkSession/create 调 persistPresetBinding 写 .preset.json sidecar（session-lifecycle L170/L411）。
    // fork 清理测试不验证 sidecar 内容，noop 即可。
    persistPresetBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory；initFails 语义 = adapterFactory 抛错（原 stub
  // initializeManagedSession reject 的等价注入点，触发 registerSession reject → 第二个 catch 块）。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => {
      if (opts.initFails) throw new Error('init failed')
      return { attach: vi.fn(), detach: vi.fn() } as unknown as IEventAdapter
    },
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, pm, svc }
}

// ======================================================================
// ← test/reap-orphan-pi.test.ts
// ======================================================================

const DATA_DIR = '/data/taiji'


/** spawn 清单 fixture 值（staged 形态即可，本文件只测状态机，形态覆盖在 src 版专测）。 */
const MARKER = '/data/taiji/extensions/pi-host-internals'


function orphanRow(pid: number): string {
  // ps -axo pid=,ppid=,command= 单行：ppid=1（reparent 证据）+ 判据 v2 同形 argv
  return `  ${pid}     1 /usr/bin/node /pi/cli.js --mode rpc --no-extensions --approve --extension ${MARKER}`
}


/** 清单注入替身（编排层正常路径恒有清单；缺失/坏 JSON 的 fail-safe 分支在 src 版专测）。 */
function markers(): string[] {
  return [MARKER]
}


/** signal 注入工厂：按脚本序列响应（esrch 模拟 throw ESRCH / eperm 模拟 throw EPERM）。 */
function scriptedSignal(script: Array<'ok' | 'esrch' | 'eperm'>) {
  let call = 0
  const calls: Array<{ pid: number; signal: 'SIGKILL' }> = []
  const fn = (pid: number, signal: 'SIGKILL') => {
    calls.push({ pid, signal })
    const step = script[call] ?? 'ok'
    call += 1
    if (step === 'esrch') {
      const e = new Error(`kill ESRCH ${pid}`) as NodeJS.ErrnoException
      e.code = 'ESRCH'
      throw e
    }
    if (step === 'eperm') {
      const e = new Error(`kill EPERM ${pid}`) as NodeJS.ErrnoException
      e.code = 'EPERM'
      throw e
    }
  }
  return { fn, calls }
}


function makeOptions(script: Array<'ok' | 'esrch' | 'eperm'>, stdout = orphanRow(4242)): {
  options: ReapOrphanOptions
  calls: Array<{ pid: number; signal: 'SIGKILL' }>
} {
  const signal = scriptedSignal(script)
  const options: ReapOrphanOptions = {
    dataDir: DATA_DIR,
    ownPid: 999,
    listProcesses: () => Promise.resolve(stdout),
    signal: signal.fn,
    readSpawnMarkers: markers,
    // SIGKILL 前 pid 复用复验的 ps 依赖注入：null = ps 不可用（防线缺席按现状继续）
    readProcessStartTime: () => Promise.resolve(null),
  }
  return { options, calls: signal.calls }
}

// ======================================================================
// ← test/fork-orphan-cleanup.test.ts
// ======================================================================

describe('process-bundle', () => {
describe('fork-orphan-cleanup', () => {
describe('W1/L5: forkSession 失败后清理孤儿 fork 文件', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 宿主链路可能泄漏 TAIJI_PI_HOLDER_SOCKET：带 sessionId 的 spawn 会被引到 holder
    // 形态（不经 childProcess mock 拦截面）——本文件断言 direct spawn 形态，钉回 direct。
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    fsMock.existsSync.mockReturnValue(true)
    forkMock.createForkedSessionFile.mockResolvedValue({
      filePath: forkMock.forkedFilePath,
      sessionId: forkMock.forkedId,
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('switchSession 失败 → unlink forkedFilePath（清孤儿文件）', async () => {
    const { lifecycle } = makeLifecycle({ switchFails: true })
    await expect(
      lifecycle.forkSession('src', 'entry1', true, 'fork'),
    ).rejects.toThrow('switch_session failed')

    expect(fsPromisesMock.unlink).toHaveBeenCalledWith(forkMock.forkedFilePath)
  })

  it('registerSession 失败 → unlink forkedFilePath（清孤儿文件）', async () => {
    const { lifecycle } = makeLifecycle({ initFails: true })
    await expect(
      lifecycle.forkSession('src', 'entry1', true, 'fork'),
    ).rejects.toThrow('init failed')

    expect(fsPromisesMock.unlink).toHaveBeenCalledWith(forkMock.forkedFilePath)
  })

  it('unlink 自身失败不掩盖原始错误（catch 块静默吞 unlink 错误）', async () => {
    // unlink reject → 应被 .catch(() => {}) 吞掉，原始 init failed 错误仍正确抛出
    fsPromisesMock.unlink.mockRejectedValueOnce(new Error('unlink boom'))
    const { lifecycle } = makeLifecycle({ initFails: true })

    await expect(
      lifecycle.forkSession('src', 'entry1', true, 'fork'),
    ).rejects.toThrow('init failed')
  })
})
});

// ======================================================================
// ← test/reap-orphan-pi.test.ts（killOrphan 处置序列）
// ======================================================================

describe('reap-orphan-pi', () => {
describe('killOrphan 处置序列（单孤儿全分支，SIGKILL 直杀）', () => {
  it('SIGKILL 成功 → reaped', async () => {
    const { options, calls } = makeOptions(['ok'])
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([4242])
    expect(result.failed).toEqual([])
    expect(calls).toEqual([{ pid: 4242, signal: 'SIGKILL' }])
  })

  it('SIGKILL 时目标已自行退出（ESRCH）→ 幂等按已回收计', async () => {
    const { options, calls } = makeOptions(['esrch'])
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([4242])
    expect(calls).toEqual([{ pid: 4242, signal: 'SIGKILL' }])
  })

  it('SIGKILL 失败（EPERM）→ failed（best-effort 不抛）', async () => {
    const { options, calls } = makeOptions(['eperm'])
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([])
    expect(result.failed).toEqual([4242])
    expect(calls).toEqual([{ pid: 4242, signal: 'SIGKILL' }])
  })

  it('SIGKILL 前 lstart 变化（pid 已复用）→ 跳过 SIGKILL 按已回收计 + warn（防线①补强）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { options, calls } = makeOptions([])
      // lstart 读取序列：处置起点 1000 → SIGKILL 前复读 2000（变化 = 原孤儿已死、pid 复用）
      const reads = [1000, 2000]
      options.readProcessStartTime = () => Promise.resolve(reads.shift() ?? 2000)
      const result = await reapOrphanPiProcesses(options)
      expect(result.reaped).toEqual([4242])
      expect(result.failed).toEqual([])
      expect(calls).toEqual([])
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('reused between scan and SIGKILL'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('SIGKILL 前 lstart 复读失败（ps 不可用返回 null）→ 不阻断，照常 SIGKILL（防线尽力而为）', async () => {
    const { options, calls } = makeOptions(['ok'])
    options.readProcessStartTime = () => Promise.resolve(null)
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([4242])
    expect(result.failed).toEqual([])
    expect(calls).toEqual([{ pid: 4242, signal: 'SIGKILL' }])
  })
})
});
});
