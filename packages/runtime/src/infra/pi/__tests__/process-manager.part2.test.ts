/**
 * process-manager 合并目标 part 2（reap-orphan-pi 编排层 / pi-respawn / getPiVersion 缓存语义）。
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { reapOrphanPiProcesses, type ReapOrphanOptions } from '../../../services/reap-orphan-pi.js'
import { RespawnFate, RespawnFateEvent, RespawnOrchestrator, onRespawnFate, type RespawnDeps } from '../../../services/session/pi-respawn.js'
import { ServerMessage } from '@taiji/shared'

const execSyncMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execSync: execSyncMock }
})
vi.mock('../find-pi-executable.js', () => ({ findPiExecutable: vi.fn(() => '/fake-tools/pi') }))

import { parsePiVersion, ProcessManager } from '../process-manager.js'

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
// ← test/pi-respawn.test.ts
// ======================================================================

type RespawnTestDeps = RespawnDeps & {
  restore: ReturnType<typeof vi.fn>
  publish: ReturnType<typeof vi.fn>
  setActive: (id: string, on: boolean) => void
}


function createDeps(overrides: Partial<RespawnDeps> = {}): RespawnTestDeps {
  const active = new Set<string>()
  const restore = vi.fn<(id: string) => Promise<unknown>>().mockResolvedValue(undefined)
  const publish = vi.fn<(id: string, msg: ServerMessage) => void>()
  return {
    isActive: (id: string) => active.has(id),
    restore,
    publish,
    setActive: (id: string, on: boolean) => { if (on) active.add(id); else active.delete(id) },
    ...overrides,
  } as never
}


/**
 * [D3] 把 restore 替身升级为「真实 facade 契约」形态：内核成功 = spawn+attach 完成
 * （pm 有活 client）+ facade 尾部出口回调。生产装配 deps.restore = facade 本尊，
 * 不做此接线的替身（如纯 reject / 早期 join 用例）发布链断流属预期。
 */
function wireFacadeContract(deps: RespawnTestDeps, orchestrator: RespawnOrchestrator): void {
  deps.restore.mockImplementation(async (id: string) => {
    deps.setActive(id, true)
    orchestrator.onRestoreSuccess(id)
    return undefined
  })
}

// ======================================================================
// ← test/reap-orphan-pi.test.ts（reapOrphanPiProcesses 编排层）
// ======================================================================

describe('process-bundle', () => {
describe('reap-orphan-pi', () => {
describe('reapOrphanPiProcesses 编排层', () => {
  it('无孤儿（进程表无匹配行）→ 零处置早退', async () => {
    const { options, calls } = makeOptions([], '  1     0 /sbin/launchd\n 999 1 zsh --mode rpc\n')
    const result = await reapOrphanPiProcesses(options)
    expect(result).toEqual({ scanned: 2, reaped: [], failed: [], unsupported: false, reapedSessionIds: [] })
    expect(calls).toEqual([])
  })

  it('多孤儿逐个处置（各自独立成败汇总）', async () => {
    // 两个孤儿：4242 直杀成功；4243 SIGKILL 时已自行退出（幂等按已回收计）
    const stdout = `${orphanRow(4242)}\n${orphanRow(4243)}`
    const script = scriptedSignal(['ok', 'esrch'])
    const options: ReapOrphanOptions = {
      dataDir: DATA_DIR,
      ownPid: 999,
      listProcesses: () => Promise.resolve(stdout),
      signal: script.fn,
      readSpawnMarkers: markers,
      readProcessStartTime: () => Promise.resolve(null),
    }
    const result = await reapOrphanPiProcesses(options)
    expect(result.scanned).toBe(2)
    expect([...result.reaped].sort()).toEqual([4242, 4243])
    expect(result.failed).toEqual([])
  })

  it('ps 枚举失败（无 ps / 不可执行）→ unsupported 降级返回，不抛', async () => {
    const result = await reapOrphanPiProcesses({
      dataDir: DATA_DIR,
      ownPid: 999,
      listProcesses: () => Promise.reject(new Error('spawn ps ENOENT')),
      signal: () => { throw new Error('should not be called') },
      readSpawnMarkers: markers,
    })
    expect(result.unsupported).toBe(true)
    expect(result.reaped).toEqual([])
    expect(result.failed).toEqual([])
  })

  it('活跃子进程（ppid=ownPid）与 argv 不同形 pi 不误杀（防线② + 判据 v2）', async () => {
    const stdout = [
      ` 4242 999 /usr/bin/node /pi/cli.js --mode rpc --no-extensions --extension ${MARKER}`, // 本实例活跃子进程
      ` 4243   1 /usr/bin/node /pi/cli.js --mode rpc --no-extensions --extension /other/data/extensions/user-ext`, // 值不在清单（他人/用户路径）
      ` 4244   1 /usr/bin/node /pi/cli.js --mode rpc --extension ${MARKER}`, // 无 --no-extensions（AGENTS.md 实测模板形态）
      orphanRow(4245), // 唯一真孤儿
    ].join('\n')
    const { options, calls } = makeOptions(['ok', 'esrch'], stdout)
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([4245])
    expect(calls.every((c) => c.pid === 4245)).toBe(true)
  })

  it('Windows 平台降级 unsupported（不枚举不处置）', async () => {
    // platform 是 getter，vi.spyOn + defineProperty 双保险（vitest 4 下 spyOn get 可用）
    const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      const listProcesses = vi.fn(() => Promise.resolve('should not be called'))
      const result = await reapOrphanPiProcesses({ dataDir: DATA_DIR, ownPid: 1, listProcesses, readSpawnMarkers: markers })
      expect(result.unsupported).toBe(true)
      expect(listProcesses).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
});

// ======================================================================
// ← test/pi-respawn.test.ts（RespawnOrchestrator）
// ======================================================================

describe('pi-respawn', () => {
describe('RespawnOrchestrator（崩溃上报 + 惰性恢复 join）', () => {
  // respawn 终态命运收集（notify-once D5 信号源断言范围）：onRespawnFate 是模块级订阅
  //（组合根单消费方），beforeEach 挂 afterEach 退订——订阅残留会跨用例串扰。
  let fates: RespawnFateEvent[] = []
  let unsubFate: (() => void) | undefined
  beforeEach(() => {
    fates = []
    unsubFate = onRespawnFate((e) => { fates.push(e) })
  })
  afterEach(() => {
    unsubFate?.()
    unsubFate = undefined
  })
  /** 该 session 的 fate 事件序列（按序，含重复） */
  const fatesOf = (sessionId: string): RespawnFate[] =>
    fates.filter((e) => e.sessionId === sessionId).map((e) => e.fate)

  it('crashExit：崩溃显式上报（terminal 发声）+ 登记 crashed；恢复成功经 facade 尾部出口推 session.restored + 记录化 notice', async () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    wireFacadeContract(deps, orchestrator)
    orchestrator.crashExit('s1')
    // ADR-0122：不再自动恢复——restore 不被调用
    expect(deps.restore).not.toHaveBeenCalled()
    // 崩溃发声（显式上报）
    expect(fatesOf('s1')).toEqual(['terminal'])

    // 用户手动恢复（restore 内核 = facade 契约）：成功出口发布 session.restored（ring /
    // 重订阅）+ 记录化 pi-respawn notice（chat-log T-b2 对话流投影载体）两条
    await orchestrator.ensureRestored('s1')
    expect(deps.publish).toHaveBeenCalledTimes(2)
    const [sid, msg] = deps.publish.mock.calls[0] as [string, ServerMessage]
    expect(sid).toBe('s1')
    expect(msg.type).toBe('session.restored')
    expect(msg.payload).toMatchObject({ sessionId: 's1', attempts: 1 })
    const [noticeSid, notice] = deps.publish.mock.calls[1] as [string, ServerMessage]
    expect(noticeSid).toBe('s1')
    expect(notice.type).toBe('message.notice')
    expect(notice.payload).toMatchObject({ sessionId: 's1', kind: 'pi-respawn', variant: 'restored' })
  })

  it('crashExit 时 in-flight 恢复在跑 → 静默（recovered，session 将复活）', async () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    // 惰性恢复在途（不 resolve）
    let resolveRestore!: () => void
    deps.restore.mockImplementation(() => new Promise<void>((r) => { resolveRestore = r }))
    const restoring = orchestrator.ensureRestored('s1')
    orchestrator.crashExit('s1')
    expect(fatesOf('s1')).toEqual(['recovered'])
    resolveRestore()
    await restoring
  })

  it('crashExit 对活跃 session no-op（防御位：exit 链正常已清 processes）', () => {
    const deps = createDeps()
    deps.setActive('s1', true)
    const orchestrator = new RespawnOrchestrator(deps)
    orchestrator.crashExit('s1')
    expect(fatesOf('s1')).toEqual(['recovered'])
    // 未登记 crashed：恢复成功不发布
    orchestrator.onRestoreSuccess('s1')
    expect(deps.publish).not.toHaveBeenCalled()
  })

  it('join（ensureRestored）：并发调用等待同一 in-flight Promise，restore 内核只跑一次', async () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    let resolveRestore!: () => void
    deps.restore.mockImplementation(() => new Promise<void>((r) => { resolveRestore = r }))

    const p1 = orchestrator.ensureRestored('s1')
    const p2 = orchestrator.ensureRestored('s1')
    expect(deps.restore).toHaveBeenCalledTimes(1)
    resolveRestore()
    await Promise.all([p1, p2])
    expect(deps.restore).toHaveBeenCalledTimes(1)
  })

  it('join 失败传导：原恢复失败时 join 方得到同一失败，注册表清空后可重试', async () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    let rejectRestore!: (e: Error) => void
    deps.restore.mockImplementation(() => new Promise<void>((_, rej) => { rejectRestore = rej }))

    const p1 = orchestrator.ensureRestored('s1')
    const p2 = orchestrator.ensureRestored('s1')
    rejectRestore(new Error('restore boom'))
    await expect(p1).rejects.toThrow('restore boom')
    await expect(p2).rejects.toThrow('restore boom')

    // 注册表已清空：再次调用重新执行 restore
    deps.restore.mockResolvedValue(undefined)
    await orchestrator.ensureRestored('s1')
    expect(deps.restore).toHaveBeenCalledTimes(2)
  })

  it('无崩溃上下文的恢复：静默不发布（普通懒 spawn / startup-reattach 形态）', async () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    wireFacadeContract(deps, orchestrator)
    await orchestrator.ensureRestored('s1')
    expect(deps.publish).not.toHaveBeenCalled()
  })

  it('cancel / cancelAll：核销崩溃登记，后续恢复成功不发布', () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    orchestrator.crashExit('s1')
    orchestrator.crashExit('s2')
    orchestrator.cancel('s1')
    orchestrator.cancelAll()
    orchestrator.onRestoreSuccess('s1')
    orchestrator.onRestoreSuccess('s2')
    expect(deps.publish).not.toHaveBeenCalled()
  })

  it('crashExit 重复调用：重复登记幂等（Set 语义），恢复成功仍只发一组（session.restored + notice）', () => {
    const deps = createDeps()
    const orchestrator = new RespawnOrchestrator(deps)
    orchestrator.crashExit('s1')
    orchestrator.crashExit('s1')
    expect(fatesOf('s1')).toEqual(['terminal', 'terminal'])
    orchestrator.onRestoreSuccess('s1')
    expect(deps.publish).toHaveBeenCalledTimes(2)
    expect(deps.publish.mock.calls.map(([, m]) => (m as ServerMessage).type)).toEqual([
      'session.restored',
      'message.notice',
    ])
  })
})
});
});

// ======================================================================
// ← src/__tests__/process-manager-pi-version.test.ts
// ======================================================================


describe('parsePiVersion（pi --version 双格式解析）', () => {
  it('官方输出：裸 semver 直接返回', () => {
    expect(parsePiVersion('1.12.0')).toBe('1.12.0')
  })

  it('官方输出：前后空白/多行包裹仍取到 semver', () => {
    expect(parsePiVersion('\n  1.12.0  \n\n')).toBe('1.12.0')
  })

  it('Pi-Bolt 分发行：取上游 Pi 版本而非首个 semver（bolt 版本）', () => {
    expect(parsePiVersion('Pi-Bolt 1.7.4, Pi 1.12.0, darwin-arm64, JIT off')).toBe('1.12.0')
  })

  it('Pi-Bolt 分发行：带尾部换行/空白同样取上游 Pi 版本', () => {
    expect(parsePiVersion('  Pi-Bolt 1.7.4, Pi 1.12.0, darwin-arm64, JIT off\n')).toBe('1.12.0')
  })

  it('非空但无 semver：返回 trim 后原文（不静默吞未知格式）', () => {
    expect(parsePiVersion('  some diagnostic banner\n')).toBe('some diagnostic banner')
  })

  it('空输出（含纯空白）：返回空串，由 getPiVersion 的 unknown 兑底兜住', () => {
    expect(parsePiVersion('')).toBe('')
    expect(parsePiVersion('\n  \n')).toBe('')
  })
})


describe('ProcessManager.getPiVersion 缓存语义', () => {
  let pm: ProcessManager

  beforeEach(() => {
    // 隔离：打包态 env 泄入测试进程会改道 findPackagedPi（同 process-manager-ephemeral R3）
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '')
    execSyncMock.mockReset()
    pm = new ProcessManager(tmpdir())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('失败不缓存：每次调用都重新探测；探测成功后新值生效且永久缓存', async () => {
    // 首次探测失败 → 'unknown'
    execSyncMock.mockImplementation(() => {
      throw new Error('spawn failed')
    })
    await expect(pm.getPiVersion()).resolves.toBe('unknown')
    expect(execSyncMock).toHaveBeenCalledTimes(1)

    // 失败不缓存：再次调用重新探测
    await expect(pm.getPiVersion()).resolves.toBe('unknown')
    expect(execSyncMock).toHaveBeenCalledTimes(2)

    // 探测成功后新值生效
    execSyncMock.mockReturnValue('1.2.3\n')
    await expect(pm.getPiVersion()).resolves.toBe('1.2.3')
    expect(execSyncMock).toHaveBeenCalledTimes(3)

    // 成功值永久缓存：再调用不重探
    await expect(pm.getPiVersion()).resolves.toBe('1.2.3')
    expect(execSyncMock).toHaveBeenCalledTimes(3)
  })

  it('双格式规范化后缓存：官方输出与 Pi-Bolt 分发行均返回上游 Pi 版本', async () => {
    // 官方格式（新 ProcessManager 避免与前序用例共享版本缓存）
    execSyncMock.mockReturnValue('1.12.0\n')
    const pmOfficial = new ProcessManager(tmpdir())
    await expect(pmOfficial.getPiVersion()).resolves.toBe('1.12.0')

    // Pi-Bolt 分发行：缓存值是上游 Pi 1.12.0（而非首个 semver 1.7.4）
    execSyncMock.mockReturnValue('Pi-Bolt 1.7.4, Pi 1.12.0, darwin-arm64, JIT off\n')
    const pmBolt = new ProcessManager(tmpdir())
    await expect(pmBolt.getPiVersion()).resolves.toBe('1.12.0')
    // 规范化结果进入缓存：二次调用读缓存同值且不重探
    await expect(pmBolt.getPiVersion()).resolves.toBe('1.12.0')
    expect(execSyncMock).toHaveBeenCalledTimes(2)
  })
})
