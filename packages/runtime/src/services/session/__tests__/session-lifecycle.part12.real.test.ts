/** @real-impl src/infra/crash-log.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/session-store.ts, src/infra/system/trash.ts, src/interfaces.ts, src/services/canvas/canvas-service.ts, src/services/message-bus/message-bus.ts, src/services/plugin-service/session-data-store.ts, src/services/ports/config.ts, src/services/ports/git-info.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/preset-service.ts, src/services/session/background-task-reaper.ts, src/services/session/btw-fork-exec.ts, src/services/session/btw-line-spawn-options.ts, src/services/session/btw-service.ts, src/services/session/event-interpreter.ts, src/services/session/outbox-store.ts, src/services/session/runtime-checkpoint.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-entry-removal.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-scanner.ts, src/services/session/session-service.ts, src/services/session/skill-injector.ts, src/services/session/types.ts, src/services/terminal/terminal-service.ts, src/services/workspace/workspace-service.ts, src/utils/protocol-scheduler-store.ts */
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { BUILTIN_PRESET_IDS, type SessionSummary, type SessionSurface } from '@taiji/shared'
import { getAttachmentsDir, getSessionBtwDir, getSessionStoreDir } from '@taiji/shared/paths'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { getBtwSessionsRoot, getBtwThreadDir, getPiAgentDir, isPiSessionId } from '../../../infra/pi/pi-paths.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { trashDirectory, trashDirectory as realTrashDirectory } from '../../../infra/system/trash.js'
import type { IExtensionService, IEventAdapter } from '../../../interfaces.js'
import { CanvasService } from '../../canvas/canvas-service.js'
import { clearRemovedSessionData } from '../../plugin-service/session-data-store.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { PresetResolution } from '../../preset-service.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IConfigStore } from '../../ports/config.js'
import { createBtwLineSpawnOptionsFactory } from '../btw-line-spawn-options.js'
import type { BtwLineSpawnOptionsDeps } from '../btw-line-spawn-options.js'
import { BtwService, BTW_BEHAVIOR_CONTRACT, BtwError, inspectSourceState } from '../btw-service.js'
import type { BtwLineSpawnContext } from '../btw-service.js'
import { forkViaCliPi } from '../btw-fork-exec.js'
import { initRuntimeCheckpointStore } from '../runtime-checkpoint.js'
import type { IScannerSessionOps } from '../session-internal.js'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import { ISessionRegisterDeps, type ILifecycleSessionOps } from '../session-internal.js'
import { SessionLifecycle } from '../session-lifecycle.js'
import { setBtwCascadeOps } from '../session-lifecycle.js'
import { SessionScanner } from '../session-scanner.js'
import { SessionService } from '../session-service.js'
import { SkillInjectionResult, type SkillInjector } from '../skill-injector.js'
import type { IManagedSessionView, ScannedSession } from '../types.js'
import { schedulerStoreFilePath } from '../../../utils/protocol-scheduler-store.js'
import { cleanupDir, makeHarness, makeTmpDir, type BtwHarness, useTmpDataDir, writeSessionFile, cleanEntries, danglingEntries, makeFakeClient } from './helpers/btw-harness.js'
import type { SyncOutboxStorage } from '../outbox-store.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'

// ── 合并的 hoisted mock 状态 ────────────────────────────────────────────
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}))
const piPathsMockState = vi.hoisted(() => ({ piAgentDir: null as string | null }))
const spawnMockState = vi.hoisted(() => ({ enabled: false }))
const { mockPtys, createMockPty } = vi.hoisted(() => {
  // 测试内 mock 形状载体，非契约接口——类型别名（interface 会被 oe-assert 单实现初筛误拦）
  type MockPty = {
    onData: (listener: (data: string) => void) => { dispose: () => void }
    onExit: (listener: (e: { exitCode: number; signal?: number }) => void) => { dispose: () => void }
    write: (data: string) => void
    resize: (cols: number, rows: number) => void
    kill: (signal?: string) => void
    pid: number
    __emitData: (data: string) => void
    __emitExit: (exitCode: number) => void
  }
  const mockPtys: MockPty[] = []
  function createMockPty(): MockPty {
    const dataListeners: Array<(data: string) => void> = []
    const exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = []
    return {
      onData: (listener) => {
        dataListeners.push(listener)
        return { dispose: () => { const i = dataListeners.indexOf(listener); if (i >= 0) dataListeners.splice(i, 1) } }
      },
      onExit: (listener) => {
        exitListeners.push(listener)
        return { dispose: () => { const i = exitListeners.indexOf(listener); if (i >= 0) exitListeners.splice(i, 1) } }
      },
      write: () => {},
      resize: () => {},
      kill: () => {},
      pid: Math.floor(Math.random() * 100000),
      __emitData: (data: string) => { for (const l of dataListeners) l(data) },
      __emitExit: (exitCode: number) => { for (const l of exitListeners) l({ exitCode }) },
    }
  }
  return { mockPtys, createMockPty }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: vi.fn(),
    spawn: (...args: unknown[]) => {
      if (spawnMockState.enabled) return (mocks.spawn as (...a: unknown[]) => unknown)(...args)
      return (actual.spawn as (...a: unknown[]) => unknown)(...args)
    },
  }
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, platform: () => 'linux' }
})
vi.mock('node-pty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node-pty')>()
  return { ...actual, spawn: vi.fn(() => {
    const pty = createMockPty()
    pty.write = vi.fn()
    pty.resize = vi.fn()
    pty.kill = vi.fn()
    mockPtys.push(pty)
    return pty
  }), }
})
vi.mock('../../../infra/crash-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/crash-log.js')>()
  return { ...actual, getCrashLog: () => ({ append: () => {} }), }
})
vi.mock('../runtime-checkpoint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime-checkpoint.js')>()
  return { ...actual, getRuntimeCheckpointStore: () => ({ removeSession: () => {} }), }
})
vi.mock('../background-task-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../background-task-reaper.js')>()
  return { ...actual, reapSessionBackgroundTasks: vi.fn(async () => undefined), }
})
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return { ...actual, getPiAgentDir: () => piPathsMockState.piAgentDir ?? actual.getPiAgentDir(), }
})


// ======================================================================
// ← src/services/session/__tests__/btw-bundle.test.ts
// ======================================================================
const MAIN_SID = 'main-sid-cascade-1'

const CWD = '/Users/x/proj'

const CLIENT_ACTIVITY_AT = 1_700_600_500_000


let restoreDataDir: () => void

let fx: string

let h: BtwHarness

let btwSvc: BtwService

let service: SessionService

let pm: { destroySession: ReturnType<typeof vi.fn>; getClient: ReturnType<typeof vi.fn> }

let workspace: { record: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> }


/** trash port 注入式 mock（禁触真实废纸篓；mockTrashFile 先例——rm 落 tmp 内保 existsSync 断言）。 */
function mockTrashFile(filePath: string): void {
  rmSync(filePath, { force: true, maxRetries: 5, retryDelay: 20 })
}


/** 真 SessionService 最小装置（session-service-plugin-data-clear 同款，构造期零 fs 触点）。 */
function createSetup(): void {
  const client = { lastActivityAt: CLIENT_ACTIVITY_AT, exited: false } as unknown as IPiEngine
  pm = {
    destroySession: vi.fn(async () => undefined),
    getClient: vi.fn(() => client),
  }
  const pmStub = {
    ...pm,
    onSessionExit: vi.fn(),
    hasClient: vi.fn(() => false),
    destroyAll: vi.fn(async () => undefined),
  } as unknown as IProcessManager
  const sessionStore = new PiSessionStore()
  vi.spyOn(sessionStore, 'refreshAll').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'invalidateScanCache').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'trash').mockImplementation(async (filePath: string) => { mockTrashFile(filePath) })
  workspace = { record: vi.fn(), list: vi.fn(() => []) }
  service = new SessionService(
    pmStub,
    { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() },
    () => ({ attach: vi.fn(), detach: vi.fn() } as unknown as IEventAdapter),
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    new PiConfigStore(),
    sessionStore,
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    workspace as unknown as WorkspaceService,
  )
}


/**
 * 分支② 形态建线（无 fork；线目录落真实 `getBtwThreadDir(MAIN_SID)`（<root>/<mainSid>/btw/）
 * + 真实线文件，供删除面断言）。W4a 键统一：返回线 session id（= pi 真实 id）、线目录与
 * 线树（<root>/<线sid>/）。
 */
async function createLine(linePiSid = 'linepi-cascade-1'): Promise<{ sessionId: string; threadDir: string; lineTree: string }> {
  h.deps.resolveMainSessionFile = vi.fn(() => undefined)
  const threadDir = getBtwThreadDir(MAIN_SID)
  const file = writeSessionFile(threadDir, `${linePiSid}.jsonl`, {
    type: 'session', version: 3, id: linePiSid, timestamp: 't', cwd: CWD,
  }, [])
  h.state = { sessionId: linePiSid, sessionFile: file }
  const res = await btwSvc.createLine({ mainSid: MAIN_SID, cwd: CWD })
  return { sessionId: res.sessionId, threadDir, lineTree: join(getSessionStoreDir(), linePiSid) }
}


let cpDir: string

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('btw-cascade', () => {
beforeAll(() => {
  // checkpoint store 是模块单例（??= 一次 init）——显式指到本文件稳定 tmp 目录，
  // 防惰性初始化落到 per-test dataDir（afterEach 即删）后写失败。
  cpDir = mkdtempSync(join(tmpdir(), 'btw-cascade-checkpoint-'))
  initRuntimeCheckpointStore({ dir: cpDir })
})
afterAll(() => {
  rmSync(cpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
beforeEach(() => {
  restoreDataDir = useTmpDataDir()
  fx = makeTmpDir()
  h = makeHarness()
  // 线树软删走真实降级通道（platform 钉 linux，断言落盘效果）；deps 注入形态（C-comm-03）
  h.deps.trashDirectory = vi.fn((dirPath: string) => realTrashDirectory(dirPath))
  btwSvc = new BtwService(h.deps)
  createSetup()
  setBtwCascadeOps(btwSvc)
  // 组合根同款注入（index.ts onLineTerminated）：线终结的 lifecycle 收尾扇出
  //（planned kill 不走 exit 链，Map 条目不自清——本回调是三路终结合一收敛点）。
  h.deps.onLineTerminated = (sessionId) => {
    if (!service.getSession(sessionId)) return
    service.detachSession(sessionId)
    service.removeSessionEntry(sessionId)
    clearRemovedSessionData(sessionId)
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  setBtwCascadeOps(null)
  btwSvc.dispose()
  cleanupDir(fx)
  restoreDataDir()
  vi.restoreAllMocks()
})
describe('P-cascade：删主 session → 杀名下线进程 + 软删线树 + 注册表清空', () => {
  it('active 主分支：closeAllForMain 杀线（destroySession 收尸）+ 逐线软删线树 + listLines 归空', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId, lineTree } = await createLine()
    mkdirSync(join(lineTree, 'subagents'), { recursive: true }) // 线派生数据形态
    expect(existsSync(lineTree)).toBe(true)

    await service.delete(MAIN_SID)

    expect(h.destroyed).toContain(sessionId) // 线进程被杀（派生任务随 pi 进程亡）
    expect(btwSvc.listLines(MAIN_SID)).toEqual([]) // 注册表清空
    expect(existsSync(lineTree)).toBe(false) // 线树 <root>/<线sid>/ 整树软删（级联逐线触发）
    // 线目录（<root>/<mainSid>/btw/）随主树回收（删除编排整树通道），btw 侧不再独立删
    expect(service.getSession(MAIN_SID)).toBeUndefined() // 主本体照常删除
    expect(pm.destroySession).toHaveBeenCalledWith(MAIN_SID)
  })

  it('scanned（冷主）分支：主不在 active Map 仍级联（cwd 取扫描面真值）', async () => {
    const { sessionId, lineTree } = await createLine('linepi-cold-main')
    const coldFile = join(fx, 'cold-main.jsonl')
    vi.spyOn(service, 'findScannedSession').mockReturnValue({
      id: MAIN_SID, cwd: CWD, filePath: coldFile, name: 'cold', lastModified: 1, size: 1, timestamp: 't', outcome: null,
    } as ScannedSession)

    await service.delete(MAIN_SID)

    expect(h.destroyed).toContain(sessionId)
    expect(btwSvc.listLines(MAIN_SID)).toEqual([])
    expect(existsSync(lineTree)).toBe(false)
    expect(service.delete).toBeDefined() // 冷主分支真跑完（trash 面：文件不存在 → 跳 trash）
    expect(vi.mocked(service.findScannedSession)).toHaveBeenCalledTimes(1)
  })

  it('多线：快照枚举逐线处置（枚举先于注册表移除——D9④ 顺序约束；各线树各自软删）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const a = await createLine('linepi-multi-a')
    const b = await createLine('linepi-multi-b')

    await service.delete(MAIN_SID)

    expect(h.destroyed).toEqual(expect.arrayContaining([a.sessionId, b.sessionId]))
    expect(existsSync(a.lineTree)).toBe(false)
    expect(existsSync(b.lineTree)).toBe(false) // 两线共享同一线目录（mainSid 分区）、线树各按线 sid 软删
  })
})
describe('画布解绑集成（F1-11 · D4 归属模型：owner = 创建会话，解绑 = 真删除模块分发）', () => {
  /**
   * 独立 CanvasService（D4 归属模型：数据落 ext-sessions 树 `<dataDir>/ext-sessions/
   * <ownerSid>/canvases/`，测试注入 mkdtemp dataDir 自建自删；构造即挂模块级分发登记——
   * delete 编排的 unbindCanvasOnSessionDeleted 真分发落本实例）。owner 建画布 = 绑定
   * （归属即绑定，旧 bindSession 多对多模型已随 D4 退役）。
   */
  function makeCanvasService(): { svc: CanvasService; dispose: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'btw-cascade-canvas-'))
    const svc = new CanvasService({ dataDir: dir })
    return {
      svc,
      dispose: (): void => {
        svc.dispose()
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      },
    }
  }

  function createCanvas(svc: CanvasService, ownerSid: string): string {
    const created = svc.mutate(
      { action: 'create', params: { statement: '画布绑定解绑探针', criterias: ['c1'], scopeExclusions: [] } },
      'agent',
      ownerSid,
    )
    if (!created.ok) throw new Error(`create 失败：${JSON.stringify(created.error)}`)
    return created.canvasId as string
  }

  it('主会话自身画布：delete(MAIN_SID) 后内存镜像摘除（unbindCanvasOnSessionDeleted 真分发链路）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const canvas = makeCanvasService()
    try {
      const canvasId = createCanvas(canvas.svc, MAIN_SID)
      expect(canvas.svc.getBoundSessions(canvasId)).toEqual([MAIN_SID]) // owner 即绑定

      await service.delete(MAIN_SID)

      expect(canvas.svc.getBoundSessions(canvasId)).toEqual([]) // 真删除即解绑（主删自身挂点）
    } finally {
      canvas.dispose()
    }
  })

  it('btw 线画布：W4a 后线 session id（pi 真实 id）是合法 owner；线直删真实链路不波及主会话画布', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId } = await createLine('linepi-unbind-direct')
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    const canvas = makeCanvasService()
    try {
      // W4a 键统一：线 id = pi 真实会话 id，过 isPiSessionId 归属校验（旧 `btw:` 含冒号
      // 形态必拒——该拒绝面随 vid 退役失去服务对象；线内画布的展示抑制在 renderer 托盘
      // 读侧 derivedSuppressed，线内画布经线 owner 会话托盘承载）。
      const lineCreated = canvas.svc.mutate(
        { action: 'create', params: { statement: '线归属探针', criterias: ['c1'], scopeExclusions: [] } },
        'agent',
        sessionId,
      )
      expect(lineCreated.ok).toBe(true)

      const mainCanvasId = createCanvas(canvas.svc, MAIN_SID)

      await service.delete(sessionId) // btw 线直删分支（解绑分发按线 session id 调用）

      expect(canvas.svc.getBoundSessions(mainCanvasId)).toEqual([MAIN_SID]) // 主画布不受线删除影响
      expect(canvas.svc.getBoundSessions(lineCreated.canvasId as string)).toEqual([]) // 线画布随线真删除解绑
    } finally {
      canvas.dispose()
    }
  })
})
describe('三路并发收敛（D9④）：单入口 closeLine + 幂等', () => {
  it('deleteByCwd 批内连带：主级联 + 活跃线直删同批完成，failed 为空', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId, lineTree } = await createLine('linepi-batch-1')
    // 线在 runtime 是一等注册会话（BtwService 经真实 registerSession 汇入，键 = piId）——批内直删面
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')

    const result = await service.deleteByCwd(CWD)

    expect(result.failed).toEqual([])
    expect(result.deleted).toEqual(expect.arrayContaining([MAIN_SID, sessionId]))
    expect(btwSvc.listLines(MAIN_SID)).toEqual([])
    expect(existsSync(lineTree)).toBe(false) // 线树随级联软删
    expect(h.destroyed).toContain(sessionId)
  })

  it('批内重复处置幂等：主删级联已关线后，批内不记 failed；直删已关线与主会话同语义（not-found）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId } = await createLine('linepi-idem-1')
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    // 显式顺序：主在前（Set 插入序）→ 级联先行 → 批内对已关线的处置落「已不在册」
    const first = await service.deleteByCwd(CWD)
    expect(first.failed).toEqual([]) // 批内幂等：记 deleted 不记 failed（deleteByCwd alreadyGone 分支）

    // W4a 后线与主会话删除语义统一：直删一个已不在册的 id（线或主会话）一律 not-found
    // 抛错——旧 isBtwVirtualId 前缀判别对任意 btw: 形态恒真（幂等 no-op）是 vid 时代的
    // 线特例，成员查询判别下该特例消失（I1：一个会话一个语义）。
    await expect(service.delete(sessionId)).rejects.toThrow(/not found/)
    await expect(service.delete(MAIN_SID)).rejects.toThrow(/not found/)
    // 第二批：全部已删，空批零动作
    const second = await service.deleteByCwd(CWD)
    expect(second.deleted).toEqual([])
    expect(second.failed).toEqual([])
  })

  it('btw.remove 先关线 → 主删级联照常（closeAllForMain 对空注册表幂等零动作）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId, threadDir, lineTree } = await createLine('linepi-remove-then-cascade')

    const closed = await btwSvc.closeLine(sessionId, { deleteSessionFile: true }) // btw.remove 原语
    expect(closed).toBe(true)
    expect(existsSync(join(threadDir, 'linepi-remove-then-cascade.jsonl'))).toBe(false) // 线文件已删
    expect(existsSync(lineTree)).toBe(false) // 线树已软删
    expect(await btwSvc.closeLine(sessionId)).toBe(false) // 二次关线返 false（幂等信号，handler 映射 line_not_found）

    await service.delete(MAIN_SID) // 级联对空注册表零动作（线目录随主树回收，btw 侧不再独立删）
    expect(pm.destroySession).toHaveBeenCalledWith(MAIN_SID)
  })

  it('级联失败 best-effort：closeAllForMain 拒绝不阻断主删除（P2 降级隔离 + warn 留痕）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    setBtwCascadeOps({
      closeLine: vi.fn(async () => true),
      closeAllForMain: vi.fn(async () => { throw new Error('cascade boom') }),
      getLine: vi.fn(() => undefined),
    })

    await expect(service.delete(MAIN_SID)).resolves.toBeUndefined()
    expect(service.getSession(MAIN_SID)).toBeUndefined()
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('[session-lifecycle] btw cascade failed'),
      expect.anything(),
    )
  })
})
describe('btw 线直删的 scheduler 任务库分片清点（scheduler-redesign 方案 B · 级联段 ⑤ 的 btw 半边）', () => {
  it('分片存在 → 直删后按 schedulerStoreFilePath 推导删除（键 = 线自身 sessionId）', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId } = await createLine('linepi-direct-shard')
    // 线在 runtime 是一等注册会话（session meta 可取 cwd 真值）
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    const shard = schedulerStoreFilePath(getPiAgentDir(), CWD, sessionId)
    mkdirSync(join(shard, '..'), { recursive: true })
    writeFileSync(shard, '{"schemaVersion":2,"tasks":[]}\n')
    expect(existsSync(shard)).toBe(true)

    await service.delete(sessionId) // btw 线直删分支

    // 分片随线真删除清点（键 = 线 sessionId；直删分支先于级联 return，段 ⑤ 够不到）
    expect(existsSync(shard)).toBe(false)
  })

  it('无分片（线从未建任务）→ 删除照常完成，零 warn', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId } = await createLine('linepi-direct-noshard')
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    vi.mocked(console.warn).mockClear()

    await expect(service.delete(sessionId)).resolves.toBeUndefined()

    // 无分片是正常路径（线从未建任务）：清点侧零 warn（absent 不属失败）
    const warnText = vi.mocked(console.warn).mock.calls.map((c) => c.join(' ')).join('\n')
    expect(warnText).not.toContain('scheduler task-store shard')
  })

  it('冷线不在册（cwd 取不到）→ skipped 留痕不猜路径，删除主链不阻断', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    // 线在 btw 注册表（createLine 已登记 → isBtwLine 为真）但不在 lifecycle 注册表
    // （不 initializeManagedSession → session meta 无 cwd 真值）。
    const { sessionId } = await createLine('linepi-direct-cold')
    const shard = schedulerStoreFilePath(getPiAgentDir(), CWD, sessionId)
    mkdirSync(join(shard, '..'), { recursive: true })
    writeFileSync(shard, '{"schemaVersion":2,"tasks":[]}\n')

    await expect(service.delete(sessionId)).resolves.toBeUndefined()

    // cwd 缺失 → 不猜路径（分片留着，与 scheduler-shard-purge 的 skipped 分支同纪律）
    expect(existsSync(shard)).toBe(true)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('purge skipped for btw line'),
    )
  })

  it('删除失败（分片路径落成目录）→ warn 不阻断删除主链，线本体照常删除', async () => {
    await service.initializeManagedSession(MAIN_SID, {} as IPiEngine, CWD, 'main')
    const { sessionId } = await createLine('linepi-direct-shardfail')
    await service.initializeManagedSession(sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    const shard = schedulerStoreFilePath(getPiAgentDir(), CWD, sessionId)
    mkdirSync(shard, { recursive: true }) // unlink 对目录抛 EPERM/EISDIR

    await expect(service.delete(sessionId)).resolves.toBeUndefined()

    expect(existsSync(shard)).toBe(true) // 残留分片仅占盘（best-effort）
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('scheduler task-store shard purge failed for btw line'),
    )
  })
})
describe('P-invisible：线不出侧边栏 / 不记工作区历史（runtime 面）', () => {
  it('侧边栏面：SessionScanner 列举过滤 surface !== sidebar（active 腿防线；磁盘腿靠目录隔离）', () => {
    const summary = (id: string, surface?: SessionSurface): SessionSummary => ({
      id, label: id, cwd: fx, status: 'idle', lastActiveAt: 1, surface,
    })
    const svc: IScannerSessionOps = {
      getActiveSummaries: () => [summary('visible-main', 'sidebar'), summary('linepi-invis', 'btw')],
      getActiveFilePaths: () => new Set<string>(),
    }
    const scanner = new SessionScanner(
      svc,
      { scanSessions: () => [] } as unknown as ISessionStore,
      { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() } as unknown as IGitInfoReader,
    )
    const ids = scanner.listPersistedSessions().flatMap(g => g.sessions.map(s => s.id))
    expect(ids).toContain('visible-main')
    expect(ids).not.toContain('linepi-invis')
  })

  it('工作区历史面：btw 线经 registerSession 汇聚点注册不记工作区历史（子代理零调用）', async () => {
    // W5：判据切 surface === 'sidebar'（读注册后记录）；btw 线显式传 'btw' 不记录
    await service.initializeManagedSession('linepi-workspace-1', {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    expect(workspace.record).not.toHaveBeenCalled()
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/btw-line-spawn-options.test.ts
// ======================================================================

const CTX: BtwLineSpawnContext = {
  mainSid: 'main-1',
  cwd: '/workspace/proj',
  threadDir: '/tmp/btw-threads/t1',
  snapshotKind: 'forked',
}


/** 最小可用 deps fake：每个用例按断言目标覆写个别字段。 */
function makeDeps(overrides?: Partial<BtwLineSpawnOptionsDeps>): BtwLineSpawnOptionsDeps {
  return {
    migrationGate: vi.fn(async () => undefined),
    findScannedSession: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    getSkillPaths: vi.fn(() => ['global-skill']),
    getExtensionPaths: vi.fn(async () => ['global-ext']),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    ...overrides,
  }
}


/** 最小 resolution fixture（PresetResolution 必填字段全给）。 */
function makeResolution(overrides?: Partial<PresetResolution>): PresetResolution {
  return {
    extensionPaths: ['preset-ext'],
    skillPaths: ['preset-skill'],
    toolArgs: {},
    flags: { noSkills: false, noContextFiles: false },
    ...overrides,
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('btw-line-spawn-options', () => {
describe('createBtwLineSpawnOptionsFactory', () => {
  it('preset 回落链：主会话扫盘命中时取其 launchPresetId 解析 preset', async () => {
    const deps = makeDeps({
      findScannedSession: vi.fn(() => ({ launchPresetId: 'custom-mode' })),
      getLaunchPresetOptions: vi.fn(async () => makeResolution()),
    })
    await createBtwLineSpawnOptionsFactory(deps)(CTX)
    expect(deps.getLaunchPresetOptions).toHaveBeenCalledWith('custom-mode', CTX.cwd)
  })

  it('preset 回落链：扫盘缺失（活跃 sidecar 缺席）回落 builtin:full（FR-10 兜底）', async () => {
    const deps = makeDeps({ findScannedSession: vi.fn(() => undefined) })
    await createBtwLineSpawnOptionsFactory(deps)(CTX)
    expect(deps.getLaunchPresetOptions).toHaveBeenCalledWith(BUILTIN_PRESET_IDS.FULL, CTX.cwd)
  })

  it('skillPaths/extensionPaths 回落：resolution 有值优先，缺失回落全局解析', async () => {
    const withResolution = makeDeps({
      getLaunchPresetOptions: vi.fn(async () => makeResolution({ skillPaths: ['preset-skill'], extensionPaths: ['preset-ext'] })),
    })
    const resolved = await createBtwLineSpawnOptionsFactory(withResolution)(CTX)
    expect(resolved.skillPaths).toEqual(['preset-skill'])
    expect(resolved.extensionPaths).toEqual(['preset-ext'])
    expect(withResolution.getSkillPaths).not.toHaveBeenCalled()
    expect(withResolution.getExtensionPaths).not.toHaveBeenCalled()

    // resolution 未解析（presetService 未注入/解析失败）→ 全局解析兜底
    const noResolution = makeDeps()
    const fallback = await createBtwLineSpawnOptionsFactory(noResolution)(CTX)
    expect(fallback.skillPaths).toEqual(['global-skill'])
    expect(fallback.extensionPaths).toEqual(['global-ext'])
    // skillPaths: undefined（noSkills 模式的合法产出，B1 语义）同样回落全局
    const undefinedSkill = makeDeps({
      getLaunchPresetOptions: vi.fn(async () => makeResolution({ skillPaths: undefined })),
    })
    const fallbackSkill = await createBtwLineSpawnOptionsFactory(undefinedSkill)(CTX)
    expect(fallbackSkill.skillPaths).toEqual(['global-skill'])
  })

  it('模型终态：恒 model undefined + inheritSessionModel true（不拼 --model，entry 恢复优先）', async () => {
    // preset 带 modelOverride——buildPresetClientOptions 会 spread { model }，工厂必须
    // 显式覆盖为 undefined（V1⑤：拼 --model 会把 fork 快照里用户切换过的模型压回）
    const deps = makeDeps({
      getLaunchPresetOptions: vi.fn(async () => makeResolution({ modelOverride: 'prov/m-pressed' })),
    })
    const options = await createBtwLineSpawnOptionsFactory(deps)(CTX)
    expect(options.model).toBeUndefined()
    expect(options.inheritSessionModel).toBe(true)
  })

  it('迁移门先于一切解析（D8-3：provider 迁移完成前禁启动 pi）', async () => {
    const deps = makeDeps()
    await createBtwLineSpawnOptionsFactory(deps)(CTX)
    expect(deps.migrationGate).toHaveBeenCalledTimes(1)
    const gateCalls = vi.mocked(deps.migrationGate).mock.invocationCallOrder[0]
    const presetCalls = vi.mocked(deps.getLaunchPresetOptions).mock.invocationCallOrder[0]
    expect(gateCalls).toBeLessThan(presetCalls)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/btw-paths.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('btw-paths', () => {
describe('btw 目录布局推导（session-store-layout-inversion 换根后）', () => {
  it('线目录 = <root>/<mainSid>/btw（委托 shared 公式同值；mainSid 即分区键，encodeCwd 层已消除）', () => {
    const sid = '0198ab12-cdef-7000-8000-1234567890ab'
    expect(getBtwThreadDir(sid)).toBe(join(getSessionStoreDir(), sid, 'btw'))
    expect(getBtwThreadDir(sid)).toBe(getSessionBtwDir(sid))
  })

  it('新布局不落 pi 宿主树（<agentDir>/ 不含线目录；不落 sessions/ 扫描面语义保持）', () => {
    const threadDir = getBtwThreadDir('0198ab12-cdef-7000-8000-1234567890ab')
    expect(threadDir.startsWith(getPiAgentDir())).toBe(false)
    expect(threadDir).toContain('ext-sessions')
  })

  it('getBtwSessionsRoot = 旧布局树段锚点（<piAgentDir>/btw，对拍机检逐位对拍 + 树段常量消费；无现役读取方，存量静置）', () => {
    expect(getBtwSessionsRoot()).toBe(join(getPiAgentDir(), 'btw'))
  })

  it('mainSid 非法形态 fail-fast（路径注入 + 虚拟 id 误传防线，校验随 shared 公式）', () => {
    for (const bad of ['', '..', 'a/b', 'a\\b', 'btw:sid-x', ':', 'sid x', '.']) {
      expect(() => getBtwThreadDir(bad), `should reject "${bad}"`).toThrow(/invalid sessionId/)
    }
  })

  it('isPiSessionId 值域 = pi assertValidSessionId 同款', () => {
    expect(isPiSessionId('0198ab12-cdef-7000-8000-1234567890ab')).toBe(true)
    expect(isPiSessionId('a.b-c_d')).toBe(true)
    expect(isPiSessionId('_leading')).toBe(false)
    expect(isPiSessionId('trailing-')).toBe(false) // pi 正则：尾字符须 [A-Za-z0-9]，'-' 收尾拒绝
    expect(isPiSessionId('btw:x')).toBe(false)
    expect(isPiSessionId('')).toBe(false)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/btw-fork-exec-mock.test.ts
// ======================================================================
/**
 * fake bootstrap 子进程：真实 PassThree 流收口（stdin 可写可断言帧内容、stdout 可
 * 投递握手回应、stderr 可注入诊断），exit/error 事件手动发 + kill spy（EventEmitter）。
 * kill 在 RPC 握手交付下不应被任何路径调用（issue #80：宿主不再终止引导进程）。
 */
interface FakeChild extends EventEmitter { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  // oe-exempt:20261105:test:mock 夹具契约面（stub 形状接口，单实现为测试常态）
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

let dir: string;
let fakeChild: FakeChild;
/** stdin 收到的字节（握手帧断言用）。 */
let stdinWrites: string;
let stdinEnded: boolean;

const SRC = join(tmpdir(), "btw-fork-exec-mock-src.jsonl");

/** 握手回应帧（id 必须配对才会被认）。 */
function responseFrame(overrides: Record<string, unknown>): string {
  return `${JSON.stringify({ id: "btw-fork-bootstrap", type: "response", command: "get_state", ...overrides })}\n`;
}

/** 投递一段 stdout 数据（可任意切分，验证跨 chunk 行拼装）。 */
function pushStdout(...chunks: string[]): void {
  for (const chunk of chunks) fakeChild.stdout.write(chunk);
}

/** 跨微任务链 flush（Promise.race / exited 汇合口的推进；非墙钟等待）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

/**
 * 走到「回应已被认」这一步：spawn 断言 + stdin 握手帧断言后投递成功回应。
 * 同一 fakeChild 可被连续多次调用复用（上一个调用已 settle 的监听对后续无扰）。
 * 返回值装在对象里（非 thenable）：裸返回 forkViaCliPi 的 promise 会被
 * `await spawnAndRespond(...)` 的 thenable adoption 连带等待——而 exit 事件只能由
 * 拿到 promise 之后的测试代码发出，裸 promise 即自死锁。
 */
async function spawnAndRespond(sessionFile: string, chunks?: string[]): Promise<{ p: Promise<string> }> {
  stdinWrites = ""; // 复用同一 fakeChild 时清零帧累积，握手帧断言只看本次
  stdinEnded = false;
  const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
  await flush();

  // spawn 参数：--mode rpc --fork <源> --session-dir <线目录>（reap-orphan-pi 判据②的 argv 面）
  // + stdio 三管道（RPC 握手的三条通道，无 'ignore'）
  expect(mocks.spawn).toHaveBeenCalledWith(
    "/fake/pi",
    ["--mode", "rpc", "--fork", SRC, "--session-dir", dir],
    expect.objectContaining({ cwd: dir, stdio: ["pipe", "pipe", "pipe"] }),
  );

  // 启动后立即发出的唯一一条握手命令
  expect(JSON.parse(stdinWrites.trim())).toEqual({ id: "btw-fork-bootstrap", type: "get_state" });

  pushStdout(...(chunks ?? [responseFrame({ success: true, data: { sessionFile } })]));
  await flush();
  return { p };
}

describe("forkViaCliPi mock 双轨（默认档，RPC 握手交付）", () => {
  beforeEach(() => {
    spawnMockState.enabled = true
    dir = mkdtempSync(join(tmpdir(), "btw-fork-exec-mock-"));
    fakeChild = makeFakeChild();
    stdinWrites = "";
    stdinEnded = false;
    // 每次 spawn 造一个新 fake child：stdin 是有状态的流（end 后不可再写），forkViaCliPi
    // 在回应路径会 end 掉 stdin，同一 child 复用会吞掉后续调用的握手帧。
    mocks.spawn.mockImplementation(() => {
      const child = makeFakeChild();
      child.stdin.on("data", (chunk: Buffer) => { stdinWrites += chunk.toString("utf8") });
      child.stdin.on("end", () => { stdinEnded = true });
      fakeChild = child;
      return child as unknown as import("node:child_process").ChildProcessWithoutNullStreams;
    });
    try {
      writeFileSync(SRC, '{"type":"session","id":"src"}\n{"type":"message","id":"e1"}\n');
    } catch {
      // src fixture 只作路径字面量（forkViaCliPi 不读源），写入失败无碍
    }
  });

  afterEach(() => {
    spawnMockState.enabled = false
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    rmSync(SRC, { force: true });
    vi.clearAllMocks();
  });


  it("成功路径：回应即交付声明 → 关 stdin → 等退出 → 退出码 0 返回声明路径；kill 全程未被调用", async () => {
    const forkFile = join(dir, "fresh.jsonl");
    const { p } = await spawnAndRespond(forkFile);

    expect(stdinEnded).toBe(true); // 回应后关闭 stdin（pi 自退的触发面）
    fakeChild.emit("exit", 0);
    await expect(p).resolves.toBe(forkFile);
    expect(fakeChild.kill).not.toHaveBeenCalled(); // 宿主不再终止引导进程（issue #80）
  });

  it("跨 chunk 的回应帧与非 JSON 行、启动期事件帧一律跳过，只认 id 配对的 response", async () => {
    const forkFile = join(dir, "noisy.jsonl");
    // 回应帧拆两段（行拼装）+ 前置噪声（扩展直写 stdout 的非 JSON 行、启动期事件、
    // id 不配对的旧回应）
    const frame = responseFrame({ success: true, data: { sessionFile: forkFile } });
    const { p } = await spawnAndRespond(forkFile, [
      'not-json\n{"type":"event","name":"session_start"}\n',
      responseFrame({ id: "other-request", success: true, data: { sessionFile: "/elsewhere.jsonl" } }),
      frame.slice(0, 40),
      frame.slice(40),
    ]);

    fakeChild.emit("exit", 0);
    await expect(p).resolves.toBe(forkFile);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("回应声明线目录外路径 / 指向调用前已有线文件 → 拒绝（不删不登记），等退出后按失败回落", async () => {
    writeFileSync(join(dir, "pre-existing.jsonl"), '{"type":"session","id":"old"}\n');
    const outside = join(tmpdir(), "outside-thread-dir.jsonl");

    const { p: pOutside } = await spawnAndRespond(outside);
    fakeChild.emit("exit", 0);
    await expect(pOutside).rejects.toThrow(/outside the thread dir/);

    const { p: pPreExisting } = await spawnAndRespond(join(dir, "pre-existing.jsonl"));
    fakeChild.emit("exit", 0);
    await expect(pPreExisting).rejects.toThrow(/pre-existing thread file/);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("success=false 回应 → 等退出 → 清本次新增残留 → fork_failed 携拒绝原因", async () => {
    const { p } = await spawnAndRespond("/x.jsonl", [responseFrame({ success: false, error: "fork source is empty or invalid" })]);
    // pi 回应前已写出半个文件（异常形态的残留）
    writeFileSync(join(dir, "half-written.jsonl"), '{"type":"session","id":"half"}\n');
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toMatchObject({
      code: "fork_failed",
      message: expect.stringContaining("rejected (fork source is empty or invalid)"),
    });
    expect(mocks.spawn).toHaveBeenCalled();
    // 残留被清：线目录回到调用前形态（pre-existing 无，新增无）
    expect(readdirSync(dir)).toEqual([]);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("回应前异常退出（源不可 fork 的 exit 1 形态）→ fork_failed 携 stderr 尾三行，新增 .jsonl 残留被清", async () => {
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();
    expect(JSON.parse(stdinWrites.trim())).toEqual({ id: "btw-fork-bootstrap", type: "get_state" });

    writeFileSync(join(dir, "orphan.jsonl"), '{"type":"session","id":"orphan"}\n');
    fakeChild.stderr.write("Cannot fork: source session file is empty or invalid\nl2\nl3\nl4\n");
    // emit 与 rejects 处理器挂接之间不得插入事件循环等待：rejected promise 无处理器的
    // 窗口跨过宏任务轮转会被 Node 记为 unhandledRejection（vitest 判测试文件有错）
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toThrow(/exited \(code 1\).*l2 \| l3 \| l4/s);
    expect(readdirSync(dir)).toEqual([]); // orphan 残留被清
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("spawn 'error' 事件（ENOENT 形态）→ fork_failed 携原因（M1-b：不 uncaught、不挂起）", async () => {
    const p = forkViaCliPi({ piCommand: "/no/such/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();

    fakeChild.emit("error", new Error("spawn /no/such/pi ENOENT"));

    await expect(p).rejects.toThrow(/spawn failed.*spawn \/no\/such\/pi ENOENT — source=/s);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("stdin 错误（EPIPE 形态：子进程先退 + 写端管道断裂）→ 吞噬不 uncaught，失败裁决仍由退出事实给出", async () => {
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();

    // 真实 EPIPE 形态：引导进程先退（stdin 读端关闭），宿主随后的 write/end 以 error
    // 报在 stdin 流上。forkViaCliPi 对 stdin error 只监听吞噬（错误不携裁决权）——
    // 若吞噬缺失，destroy(error) 派发的 error 事件无人接即 uncaughtException，vitest
    // 直接判本测试文件错误；测试通过本身即「无 uncaughtException」的断言。
    fakeChild.stdin.destroy(new Error("write EPIPE"));
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toMatchObject({
      code: "fork_failed",
      message: expect.stringContaining("exited (code 1)"),
    });
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("线目录不可读（readdir EACCES）→ 基线 fail-fast fork_failed，不以空保护集引导", async () => {
    // chmod 0o000 注入 readdir EACCES（session-residue-cleanup.test.ts 同款注入形态；
    // mkdirSync(recursive) 对已存在目录幂等通过，失败落在基线枚举）。空保护集会把
    // 既有线文件当 fresh 清掉——基线不可知必须 fail-fast（权限恢复先于自删 teardown）。
    const blocked = join(dir, "locked");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "pre-existing.jsonl"), '{"type":"session","id":"old"}\n');
    chmodSync(blocked, 0o000);

    try {
      await expect(forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: blocked, cwd: dir })).rejects.toMatchObject({
        code: "fork_failed",
        message: expect.stringContaining("thread dir unreadable"),
      });
    } finally {
      chmodSync(blocked, 0o755);
    }
    expect(existsSync(join(blocked, "pre-existing.jsonl"))).toBe(true); // 未进入引导，既有文件未触
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("清理点线目录读失败（回应前退出 + 目录被锁）→ 残留未知文案留痕，不冒充无残留", async () => {
    // 基线快照在目录可读时取得；之后 readdir 失败 → 清理点 fresh 未知：不清任何文件
    //（未知态不冒充「无残留」），fork_failed 文案留痕指引手工核对。
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();
    const leftover = join(dir, "half-written.jsonl");
    writeFileSync(leftover, '{"type":"session","id":"half"}\n');
    chmodSync(dir, 0o000);
    try {
      fakeChild.emit("exit", 1);
      await expect(p).rejects.toMatchObject({
        code: "fork_failed",
        message: expect.stringContaining("residue state unknown: thread dir unreadable"),
      });
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(existsSync(leftover)).toBe(true); // 残留未知 → 不清（含手工核对指引）
  });

  it("spawn 同步抛（参数侧异常）→ fork_failed（进程未起、无残留）", async () => {
    mocks.spawn.mockImplementation(() => {
      throw new Error("bad options");
    });
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });

    await expect(p).rejects.toThrow(/pi fork bootstrap spawn failed.*bad options/s);
  });

  it("回应后异常退出（exit code 3）→ 只删声明的交付文件，其他新增文件不碰，fork_failed", async () => {
    const declared = join(dir, "declared.jsonl");
    const { p } = await spawnAndRespond(declared);
    writeFileSync(declared, '{"type":"session","id":"declared"}\n');
    writeFileSync(join(dir, "other-fresh.jsonl"), '{"type":"session","id":"other"}\n');
    fakeChild.emit("exit", 3);

    await expect(p).rejects.toMatchObject({ code: "fork_failed", message: expect.stringContaining("exited (code 3)") });
    expect(existsSync(declared)).toBe(false); // 交付声明在场但进程没干净收尾 → 删声明文件
    expect(existsSync(join(dir, "other-fresh.jsonl"))).toBe(true); // 并发引导的文件不误删
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("无定时器：全流程只挂事件回调，零 setTimeout/setInterval 挂起（ADR-0190 相容）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    try {
      const forkFile = join(dir, "no-timer.jsonl");
      const { p } = await spawnAndRespond(forkFile);
      fakeChild.emit("exit", 0);
      await expect(p).resolves.toBe(forkFile);
      expect(vi.getTimerCount()).toBe(0); // 无任何定时器被调度
    } finally {
      vi.useRealTimers();
    }
  });
});

// ======================================================================
// ← src/services/session/__tests__/btw-lifecycle.test.ts
// ======================================================================
// trashDirectory 改 deps 注入（C-comm-03：services 不得 value import infra——BtwServiceDeps
// 字段）。spy 默认闭包转调真实现；失败用例用 mockRejectedValueOnce（一次性，消费后自动
// 回到此默认形态），无需手动恢复。

describe('btw-lifecycle', () => {
  const trashDirectoryMock = vi.fn((dirPath: string) => realTrashDirectory(dirPath))

  const execFileSyncMock = vi.mocked(execFileSync)

  const MAIN_SID = 'main-sid-001'
  const CWD = '/Users/x/proj'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  /** 分支② 形态建线（无 fork；state 给定 sid + 真实存在的线文件路径）。 */
  async function createNoForkLine(fileSid = 'sid-b2'): Promise<{ sessionId: string; file: string }> {
    h.deps.resolveMainSessionFile = vi.fn(() => undefined)
    const file = writeSessionFile(join(fx, 'thread'), `${fileSid}.jsonl`, {
      type: 'session', version: 3, id: fileSid, timestamp: 't', cwd: CWD,
    }, [])
    h.state = { sessionId: fileSid, sessionFile: file }
    const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
    return { sessionId: res.sessionId, file: res.sessionFilePath }
  }

  beforeEach(() => {
    // 显式 toFake 含 Date：闲置钟 = Date.now，须随 advanceTimersByTime 前进
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    h.deps.trashDirectory = trashDirectoryMock
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('reattach spawn 形态（自建附着编排；restore 离线腿不通用——V5）', () => {
    it('进程存活 → 短路复用（不重复 spawn）', async () => {
      const { sessionId } = await createNoForkLine()
      const c1 = await svc.ensureProcess(sessionId)
      const c2 = await svc.ensureProcess(sessionId)
      expect(c1).toBe(c2)
      expect(h.spawned).toHaveLength(1)
    })

    it('重附着后续问：spawn → switch_session(线文件) → 一致性守卫 → rekey → surface:btw 注册', async () => {
      const { sessionId, file } = await createNoForkLine('sid-r1')
      // 进程引用摘除（原「闲置回收后」形态；回收机制已随 ADR-0122 退役，重附着由
      // 进程死亡/重启场景触发）——直接置 rec.client = undefined 造重附着入口。
      svc.getLine(sessionId)!.client = undefined

      const client = await svc.ensureProcess(sessionId)

      expect(client).toBeDefined()
      expect(h.spawned).toHaveLength(2)
      expect(h.spawned[1].key).toBe(sessionId) // rekey 后 pm 键 ≡ 注册 id（harness rekey 会同步改 key）
      expect(h.spawned[1].client.switchSession).toHaveBeenCalledWith(file)
      expect(h.rekeyed[1]).toEqual([expect.stringMatching(/^btw-attach-/), sessionId]) // tempKey → 线 pi 真实 id（W4a）
      expect(h.registered).toHaveLength(2)
      expect(h.registered[1]).toMatchObject({ id: sessionId, surface: 'btw', file })
      expect(svc.getLine(sessionId)!.contractRounds).toBe(2) // 每轮会话建立重注入契约
      expect(h.traces.map(t => t.round)).toEqual([1, 2])
    })

    it('线文件不存在（首 flush 前即回收）→ thread_file_missing（不代造文件，策略归调用方）', async () => {
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = { sessionId: 'sid-gone', sessionFile: join(fx, 'never-flushed.jsonl') } // 文件不落盘
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      svc.getLine(res.sessionId)!.client = undefined

      await expect(svc.ensureProcess(res.sessionId)).rejects.toMatchObject({ code: 'thread_file_missing' })
    })

    it('[D1] 重附着 = 旧轮挂起请求失效终态：pendingInteraction 结构解除（tick 未走到也不残留豁免）', async () => {
      const { sessionId } = await createNoForkLine('sid-r9')
      svc.setPendingInteraction(sessionId, true)
      h.spawned[0].client.exited = true // 进程亡（挂起请求随之失效），tick 尚未走到

      await svc.ensureProcess(sessionId) // 用户续问 → 重附着

      expect(svc.getLine(sessionId)!.pendingInteraction).toBe(false)
    })

    it('未知线 → line_not_found', async () => {
      await expect(svc.ensureProcess('nosuch-line')).rejects.toMatchObject({ code: 'line_not_found' })
    })

    it('附着落错会话 → state_mismatch 收尸', async () => {
      const { sessionId, file } = await createNoForkLine('sid-ok')
      svc.getLine(sessionId)!.client = undefined
      h.state = { sessionId: 'sid-WRONG', sessionFile: file } // reattach 读回与注册表不符

      await expect(svc.ensureProcess(sessionId)).rejects.toMatchObject({ code: 'state_mismatch' })
      expect(h.destroyed).toContain(h.spawned[1].key) // tempKey 收尸
    })
  })

  describe('关线原语（btw.remove；级联归 M4-a）', () => {
    it('closeLine：杀进程 + 注册表移除 + 文件删除限定本线目录内', async () => {
      // 线文件写在本线目录内（session-store-layout-inversion 布局：<root>/<mainSid>/btw/）
      const inside = writeSessionFile(
        getBtwThreadDir(MAIN_SID), 'inside.jsonl',
        { type: 'session', version: 3, id: 'sid-inside', timestamp: 't', cwd: CWD }, [],
      )
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = { sessionId: 'sid-inside', sessionFile: inside }
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(await svc.closeLine(res.sessionId, { deleteSessionFile: true })).toBe(true)
      expect(h.destroyed).toContain(res.sessionId)
      expect(svc.getLine(res.sessionId)).toBeUndefined()
      expect(existsSync(inside)).toBe(false)
      expect(await svc.closeLine(res.sessionId)).toBe(false) // 幂等
    })

    it('closeLine 不删本线目录外文件（防误删面）', async () => {
      const outside = writeSessionFile(join(fx, 'elsewhere'), 'out.jsonl', {
        type: 'session', version: 3, id: 'sid-out', timestamp: 't', cwd: CWD,
      }, [])
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = { sessionId: 'sid-out', sessionFile: outside }
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(await svc.closeLine(res.sessionId, { deleteSessionFile: true })).toBe(true)
      expect(existsSync(outside)).toBe(true) // 线目录外文件保留（守卫拦截 rm）
    })
  })

  describe('closeLine 线树软删（D5 对称挂树：<root>/<线sid>/ 整树 trashDirectory）', () => {
    /** 建线并在真实线树位置预置派生数据形态（线派生 subagent 记录等）。 */
    async function createLineWithTree(fileSid: string): Promise<{ sessionId: string; lineTree: string }> {
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      const inside = writeSessionFile(
        getBtwThreadDir(MAIN_SID), `${fileSid}.jsonl`,
        { type: 'session', version: 3, id: fileSid, timestamp: 't', cwd: CWD }, [],
      )
      h.state = { sessionId: fileSid, sessionFile: inside }
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      const lineTree = join(getSessionStoreDir(), fileSid)
      mkdirSync(join(lineTree, 'subagents'), { recursive: true })
      writeFileSync(join(lineTree, 'subagents', 'rec.json'), '{}')
      return { sessionId: res.sessionId, lineTree }
    }

    it('删线软删线树整树（含派生数据；非 mac 降级递归删真跑 + 零子进程不触废纸篓）', async () => {
      const { sessionId, lineTree } = await createLineWithTree('sid-tree-1')
      expect(existsSync(lineTree)).toBe(true) // 前提自证：线树与派生数据在盘

      expect(await svc.closeLine(sessionId, { deleteSessionFile: true })).toBe(true)

      expect(existsSync(lineTree)).toBe(false) // 整树消失（<root>/<线sid>/ 递归删净）
      expect(execFileSyncMock).not.toHaveBeenCalled() // 降级通道零子进程
    })

    it('线树不存在（线从未派生数据——常态）→ 存在性守卫零动作，关线不炸', async () => {
      trashDirectoryMock.mockClear() // mock 调用记录跨用例累积，清零后断言本用例零调用
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      const inside = writeSessionFile(
        getBtwThreadDir(MAIN_SID), 'sid-no-tree.jsonl',
        { type: 'session', version: 3, id: 'sid-no-tree', timestamp: 't', cwd: CWD }, [],
      )
      h.state = { sessionId: 'sid-no-tree', sessionFile: inside }
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      const lineTree = join(getSessionStoreDir(), 'sid-no-tree')
      expect(existsSync(lineTree)).toBe(false) // 前提自证：树从未创建

      expect(await svc.closeLine(res.sessionId, { deleteSessionFile: true })).toBe(true)
      expect(trashDirectoryMock).not.toHaveBeenCalled() // 零动作（不空跑 trash 通道）
    })

    it('线树软删失败 → 结构化错误上抛不静默（补账兜底已退役，残留必须出声）', async () => {
      const { sessionId, lineTree } = await createLineWithTree('sid-tree-fail')
      trashDirectoryMock.mockRejectedValueOnce(new Error('移入废纸篓失败（Finder 未在 5s 内响应）'))

      await expect(svc.closeLine(sessionId, { deleteSessionFile: true })).rejects.toThrow(/移入废纸篓失败/)
      expect(existsSync(lineTree)).toBe(true) // 失败保留原地（可撤销语义：不静默变不可逆）
    })
  })

  describe('BtwError code 面（M2-b 恢复指引映射）', () => {
    it('code 字段可判别', () => {
      const e = new BtwError('line_not_found', 'x')
      expect(e).toBeInstanceOf(Error)
      expect(e.code).toBe('line_not_found')
      expect(e.name).toBe('BtwError')
    })
  })
})

// ════════════════ 来源: btw-contract-inject.test.ts ════════════════

describe('btw-contract-inject', () => {
  const MAIN_SID = 'main-sid-001'
  const CWD = '/Users/x/proj'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function createLine(): Promise<{ sessionId: string; file: string }> {
    h.deps.resolveMainSessionFile = vi.fn(() => undefined)
    const file = writeSessionFile(join(fx, 'thread'), 'sid-c1.jsonl', {
      type: 'session', version: 3, id: 'sid-c1', timestamp: 't', cwd: CWD,
    }, [])
    h.state = { sessionId: 'sid-c1', sessionFile: file }
    const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
    return { sessionId: res.sessionId, file: res.sessionFilePath }
  }

  describe('P-contract-inject：线会话建立时注入一次', () => {
    it('载体组合：appendSystemPrompt = 模式 append 段 ⊕ 契约（不覆盖、恰一次）', async () => {
      h.baseOptions = { appendSystemPrompt: 'MODE-APPEND-SEGMENT' }
      await createLine()

      const append = h.spawned[0].options.appendSystemPrompt!
      expect(append).toContain('MODE-APPEND-SEGMENT')
      expect(append).toContain(BTW_BEHAVIOR_CONTRACT)
      expect(append.split(BTW_BEHAVIOR_CONTRACT)).toHaveLength(2) // 恰一次
    })

    it('无模式 append 段 → 纯契约', async () => {
      await createLine()
      expect(h.spawned[0].options.appendSystemPrompt).toBe(BTW_BEHAVIOR_CONTRACT)
    })

    it('trace 断言：create 轮 round=1 恰一条（carrier + 契约文本可断言）', async () => {
      const { sessionId } = await createLine()
      expect(h.traces).toEqual([
        { sessionId, round: 1, carrier: 'append-system-prompt', contract: BTW_BEHAVIOR_CONTRACT },
      ])
    })

    it('重附着轮再注入一次（每会话建立一次，含重附着轮——D9⑤）', async () => {
      const { sessionId } = await createLine()
      // 进程引用摘除（闲置回收已随 ADR-0122 退役；重附着由进程死亡/重启场景触发）
      const rec = svc.getLine(sessionId)!
      rec.client = undefined

      await svc.ensureProcess(sessionId)

      expect(h.traces.map(t => [t.sessionId, t.round])).toEqual([[sessionId, 1], [sessionId, 2]])
      // 新一轮 spawn options 同样携带契约（进程重建 ⇒ prompt 期载体随之重建）
      expect(h.spawned[1].options.appendSystemPrompt).toBe(BTW_BEHAVIOR_CONTRACT)
    })

    it('契约不进注册表字段 / 不经 registerSession 参数（model-only，UI 面不可见的结构侧）', async () => {
      const { sessionId } = await createLine()
      const rec = svc.getLine(sessionId)!
      // 摘除 client（fake 自引用循环）后序列化——断言注册表数据字段不含契约文本
      expect(JSON.stringify({ ...rec, client: undefined })).not.toContain(BTW_BEHAVIOR_CONTRACT)
      // registerSession 收 6 参（id/client/cwd/label/file/surface——W5 hidden 形参已删，
      // btw 显式传 'btw'）——契约无传输通道（surface 是展示归属非契约载体）
      expect(h.registered[0].argc).toBe(6)
      expect(h.registered[0].surface).toBe('btw')
      expect(JSON.stringify(h.registered[0])).not.toContain(BTW_BEHAVIOR_CONTRACT)
    })

    it('契约文本与设计 D9⑤ 一句话版逐字一致（防漂移锚）', () => {
      expect(BTW_BEHAVIOR_CONTRACT).toBe(
        '父任务快照仅供背景；只回答本线新问题、不自动续主任务；仅本线明确要求时才改工作区',
      )
    })
  })
})

// ════════════════ 来源: btw-create-branches.test.ts ════════════════

describe('btw-create-branches', () => {
  const MAIN_SID = 'main-sid-001'
  const CWD = '/Users/x/proj'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  beforeEach(() => {
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.restoreAllMocks()
  })

  /** 源 fixture（干净可 fork）。 */
  function stubCleanSource(): { src: string; forkFile: string } {
    const src = writeSessionFile(join(fx, 'src'), 'main.jsonl', {
      type: 'session', version: 3, id: MAIN_SID, timestamp: 't', cwd: CWD,
    }, cleanEntries())
    h.deps.resolveMainSessionFile = vi.fn(() => src)
    const forkFile = writeSessionFile(join(fx, 'fork'), 'fork.jsonl', {
      type: 'session', version: 3, id: 'sid-f1', timestamp: 't', cwd: CWD, parentSession: src,
    }, cleanEntries())
    h.deps.forkSession = vi.fn(async () => forkFile)
    return { src, forkFile }
  }

  describe('分支①：源已落盘 → 正常 fork（pi 原生 --fork 链路）', () => {
    it('fork → switch_session 附着 → registerSession(surface:btw) → 注册表登记', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-f1', sessionFile: forkFile }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(res).toEqual({ sessionId: 'sid-f1', mainSid: MAIN_SID, snapshotKind: 'forked', sessionFilePath: forkFile })
      // spawn 键 = tempKey → rekey 到线 pi 真实 id（W4a：pm 键 ≡ 注册 id ≡ lifecycle 键）
      expect(h.spawned).toHaveLength(1)
      expect(h.rekeyed[0][0]).toMatch(/^btw-create-/)
      expect(h.spawned[0].key).toBe('sid-f1') // rekey 后 pm 键 ≡ 注册 id
      expect(h.rekeyed).toEqual([[expect.stringMatching(/^btw-create-/), 'sid-f1']])
      // 附着编排：switchSession(forkFile)
      expect(h.spawned[0].client.switchSession).toHaveBeenCalledWith(forkFile)
      // surface:'btw' 注册（6 参 = 尾部 surface，W5 hidden 形参已删；仍不含 parentSession
      // 血缘——关联不进展示链，D4 结构性成立）
      expect(h.registered).toHaveLength(1)
      expect(h.registered[0]).toMatchObject({ id: 'sid-f1', file: forkFile, surface: 'btw', cwd: CWD, label: 'proj' })
      expect(h.registered[0].argc).toBe(6)
      // 落点不变量（V2②③）：env session-dir 强制覆写为线目录
      expect(h.spawned[0].options.env?.PI_CODING_AGENT_SESSION_DIR).toBe(getBtwThreadDir(MAIN_SID))
      // 注册表
      const rec = svc.getLine('sid-f1')!
      expect(rec).toMatchObject({ mainSid: MAIN_SID, piSessionId: 'sid-f1', surface: 'btw', snapshotKind: 'forked', contractRounds: 1 })
      expect(svc.listLines(MAIN_SID).map(l => l.piSessionId)).toEqual(['sid-f1'])
    })

    it('label 覆写透传 registerSession', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-f1', sessionFile: forkFile }
      await svc.createLine({ mainSid: MAIN_SID, cwd: CWD, label: '提问-自定义' })
      expect(h.registered[0].label).toBe('提问-自定义')
    })

    it('同主会话并发 createLine → 串行闸门：前驱完成前不进 fork 编排（清理边界③代码保证）', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-f1', sessionFile: forkFile }
      const order: string[] = []
      let releaseFirst!: () => void
      const gate = new Promise<void>(resolve => { releaseFirst = resolve })
      const fork = vi.fn(async () => {
        order.push('enter')
        if (fork.mock.calls.length === 1) await gate // 首次挂起（模拟引导耗时）
        order.push('exit')
        return forkFile
      })
      h.deps.forkSession = fork

      const first = svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      const second = svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r))
      // 首次挂起期间，第二次调用不得进入 fork 编排——同线目录无并发引导/清理
      expect(order).toEqual(['enter'])

      releaseFirst()
      const settled = await Promise.allSettled([first, second])
      expect(order).toEqual(['enter', 'exit', 'enter', 'exit']) // 第二次在首次完成后才开始
      expect(settled.every(r => r.status === 'fulfilled')).toBe(true)
    })

    it('前驱失败（spawn 收尸路径抛错）→ 调用方收到异常，后续同主会话创建不被阻断', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-f1', sessionFile: forkFile }
      const baseCreate = h.deps.processes.createSession
      const failingCreate = vi.fn(async (...args: Parameters<typeof baseCreate>) => {
        if (failingCreate.mock.calls.length === 1) throw new Error('pm exploded') // 仅首次失败（实现体执行时本次调用已计入 calls）
        return baseCreate(...args)
      })
      h.deps.processes.createSession = failingCreate

      await expect(svc.createLine({ mainSid: MAIN_SID, cwd: CWD })).rejects.toThrow('pm exploded')
      // 串行只排序不传播失败：前驱异常不影响后续创建走完全链
      const second = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      expect(second.sessionId).toBe('sid-f1')
      expect(svc.listLines(MAIN_SID).map(l => l.piSessionId)).toEqual(['sid-f1'])
    })
  })

  describe('分支②：源不存在/为空 → 回落无 fork 新建（落点 = 线目录 + 无快照标记）', () => {
    it('源 unresolved（resolveMainSessionFile 返回 undefined）→ 不调 fork、不 switch、kind=no-source', async () => {
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = { sessionId: 'sid-b2', sessionFile: join(fx, 'threadB', 'x.jsonl') }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(res.snapshotKind).toBe('no-source')
      expect(h.deps.forkSession).not.toHaveBeenCalled()
      expect(h.spawned[0].client.switchSession).not.toHaveBeenCalled()
      expect(h.registered[0]).toMatchObject({ id: 'sid-b2', surface: 'btw', file: join(fx, 'threadB', 'x.jsonl') })
      // 回落 spawn 落点继承：env session-dir = 线目录（V2② 实测同款通道）
      expect(h.spawned[0].options.env?.PI_CODING_AGENT_SESSION_DIR).toBe(getBtwThreadDir(MAIN_SID))
      expect(svc.getLine('sid-b2')?.snapshotKind).toBe('no-source')
      // 不静默：warn 登记不可用原因
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('fork source unavailable'))
    })

    it('源 missing（文件不存在）→ 回落 + forkSession 未被调用', async () => {
      const missing = join(fx, 'gone.jsonl')
      h.deps.resolveMainSessionFile = vi.fn(() => missing)
      h.state = { sessionId: 'sid-b3', sessionFile: join(fx, 't', 'y.jsonl') }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(res.snapshotKind).toBe('no-source')
      expect(h.deps.forkSession).not.toHaveBeenCalled()
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('missing'))
    })

    it('header-only 源（零 entry）→ 宿主前置判空回落，不产空上下文线', async () => {
      const headerOnly = writeSessionFile(join(fx, 'src'), 'hdr.jsonl', {
        type: 'session', version: 3, id: MAIN_SID, timestamp: 't', cwd: CWD,
      }, [])
      h.deps.resolveMainSessionFile = vi.fn(() => headerOnly)
      h.state = { sessionId: 'sid-b4', sessionFile: join(fx, 't', 'z.jsonl') }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(res.snapshotKind).toBe('no-source')
      expect(h.deps.forkSession).not.toHaveBeenCalled()
    })

    it('源 ok 但 fork bootstrap 失败 → catch 回落 no-source（warn 不静默，D3 编排）', async () => {
      const src = writeSessionFile(join(fx, 'src'), 'main.jsonl', {
        type: 'session', version: 3, id: MAIN_SID, timestamp: 't', cwd: CWD,
      }, cleanEntries())
      h.deps.resolveMainSessionFile = vi.fn(() => src)
      h.deps.forkSession = vi.fn(async () => { throw new BtwError('fork_failed', 'bootstrap exited (code 1)') })
      h.state = { sessionId: 'sid-b5', sessionFile: join(fx, 't', 'w.jsonl') }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(res.snapshotKind).toBe('no-source')
      expect(h.deps.forkSession).toHaveBeenCalledTimes(1)
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('falling back to no-snapshot line'))
    })
  })

  describe('分支③：源含进行中 turn → 截断快照标记', () => {
    it('源含悬空 tool-call → kind=truncated（fixture 文件驱动）', async () => {
      const src = writeSessionFile(join(fx, 'src'), 'main.jsonl', {
        type: 'session', version: 3, id: MAIN_SID, timestamp: 't', cwd: CWD,
      }, danglingEntries())
      h.deps.resolveMainSessionFile = vi.fn(() => src)
      const forkFile = writeSessionFile(join(fx, 'fork'), 'fork.jsonl', {
        type: 'session', version: 3, id: 'sid-f3', timestamp: 't', cwd: CWD, parentSession: src,
      }, danglingEntries())
      h.deps.forkSession = vi.fn(async () => forkFile)
      h.state = { sessionId: 'sid-f3', sessionFile: forkFile }

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
      expect(res.snapshotKind).toBe('truncated')
      // fork 文件本身逐字节保留（截断 = 落盘即止，不改写）
      expect(existsSync(forkFile)).toBe(true)
    })

    it('干净源 + 调用方 mainTurnActive 信号 → kind=truncated（纯文本流式增强通道）', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-f1', sessionFile: forkFile }
      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD, mainTurnActive: true })
      expect(res.snapshotKind).toBe('truncated')
    })
  })

  describe('失败路径（fail-fast + 收尸）', () => {
    it('get_state 缺 sessionId/sessionFile → spawn_state_invalid + 进程收尸', async () => {
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = {}
      await expect(svc.createLine({ mainSid: MAIN_SID, cwd: CWD })).rejects.toMatchObject({ code: 'spawn_state_invalid' })
      expect(h.destroyed).toEqual([h.spawned[0].key])
      expect(svc.listLines(MAIN_SID)).toEqual([])
    })

    it('附着会话 id ≠ fork header id → state_mismatch + 收尸（进程绑错 = 实现 bug 拦截）', async () => {
      const { forkFile } = stubCleanSource()
      h.state = { sessionId: 'sid-OTHER', sessionFile: forkFile }
      await expect(svc.createLine({ mainSid: MAIN_SID, cwd: CWD })).rejects.toMatchObject({ code: 'state_mismatch' })
      expect(h.destroyed).toContain(h.spawned[0].key)
      expect(svc.listLines(MAIN_SID)).toEqual([])
    })
  })
})

// ════════════════ 来源: btw-fork-cli.test.ts ════════════════

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `btw-fork-cli${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  const MAIN_SID = 'main-sid-001'
  const CWD = '/Users/x/proj'

  let restoreDataDir: () => void
  let fx: string
  let scriptDir: string

  beforeEach(() => {
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    scriptDir = mkdtempSync(join(tmpdir(), 'taiji-btw-fakepi-'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    cleanupDir(fx)
    rmSync(scriptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    restoreDataDir()
    vi.restoreAllMocks()
  })

  /** 写 fake pi 脚本（node shebang；把 argv 落盘供断言；行为由 body 决定）。 */
  function writeFakePi(name: string, body: string): string {
    const file = join(scriptDir, name)
    writeFileSync(file, `#!/usr/bin/env node\nconst fs = require('node:fs')\nconst args = process.argv.slice(2)\nfs.writeFileSync(${JSON.stringify(join(scriptDir, name + '.argv'))}, JSON.stringify(args))\n${body}\n`)
    chmodSync(file, 0o755)
    return file
  }

  /**
   * RPC 握手响应器（fake pi 的标准尾段）：读 stdin 行，见 get_state 即回
   * success=true + sessionFile=declaredExpr；stdin 结束符触发自退（exitCode）。
   * 这是对 pi rpc-mode 帧形状的镜像（id 原样回带、type:"response"）。
   * beforeRespond：首条 get_state 到达、回应发出前执行的一次性钩子（供「先建 0 字节
   * 文件、握手到达才写正文」的 fake pi 用，把时效从定时器换成真实事件）。
   */
  const rpcResponder = (declaredExpr: string, exitCode: number, beforeRespond = ''): string => `
    let pending = ''
    let answered = false
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      pending += chunk
      let nl
      while ((nl = pending.indexOf('\\n')) !== -1) {
        const line = pending.slice(0, nl)
        pending = pending.slice(nl + 1)
        if (!line.trim()) continue
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        if (frame && frame.type === 'get_state') {
          if (!answered) { answered = true; ${beforeRespond} }
          process.stdout.write(JSON.stringify({ id: frame.id, type: 'response', command: 'get_state', success: true, data: { sessionFile: ${declaredExpr} } }) + '\\n')
        }
      }
    })
    process.stdin.on('end', () => process.exit(${exitCode}))
  `

  describe('forkViaCliPi：一次性 fork bootstrap 机制（RPC 握手交付）', () => {
    it('get_state 回应即交付：返回声明路径（pre-existing 文件不误认）+ argv 双旗标原样传递', async () => {
      const threadDir = join(fx, 'threadA')
      mkdirSync(threadDir, { recursive: true })
      writeFileSync(join(threadDir, 'pre-existing.jsonl'), '{}\n') // 已有文件
      const src = join(fx, 'src.jsonl')
      writeFileSync(src, '{"type":"session","id":"src"}\n{"type":"message","id":"e1"}\n')
      const declared = join(threadDir, '2026T_fresh.jsonl')
      const script = writeFakePi('ok.js', `
        const dir = args[args.indexOf('--session-dir') + 1]
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(${JSON.stringify(declared)}, '{"type":"session","id":"fresh"}\\n')
        ${rpcResponder(JSON.stringify(declared), 0)}
      `)

      const got = await forkViaCliPi({ piCommand: script, sourceFile: src, threadDir, cwd: fx })

      expect(got).toBe(declared) // pi 声明的交付物，不是目录里已有的文件
      const argv = JSON.parse(readFileSync(join(scriptDir, 'ok.js.argv'), 'utf8')) as string[]
      expect(argv).toEqual(['--mode', 'rpc', '--fork', src, '--session-dir', threadDir])
    })

    it('回应前退出（写完文件但未回应即 exit 0）→ fork_failed + 残留被清（交付只能由 pi 声明）', async () => {
      // 旧实现的回归锚形态反转：v0.13.4 满载 flake 修复靠「exit 先到也查交付物」救回；
      // 握手交付下 exit-无回应 = pi 没声明交付，宿主不得从目录里猜——写完的文件按本次
      // 残留删除，防止下次启动目录扫描把它登记成线（issue #80 第二条登记路径）。
      const threadDir = join(fx, 'threadB')
      mkdirSync(threadDir, { recursive: true })
      const src = join(fx, 'src-race.jsonl')
      writeFileSync(src, '{"type":"session","id":"src"}\n{"type":"message","id":"e1"}\n')
      const script = writeFakePi('race.js', `
        const dir = args[args.indexOf('--session-dir') + 1]
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(dir + '/2026T_race.jsonl', '{"type":"session","id":"race"}\\n')
        // 不注册 stdin 响应器 → 不回应，进程自然退出（exit 0）
      `)

      await expect(
        forkViaCliPi({ piCommand: script, sourceFile: src, threadDir, cwd: fx }),
      ).rejects.toMatchObject({ code: 'fork_failed', message: expect.stringContaining('exited (code 0)') })
      expect(readdirSync(threadDir).filter(f => f.endsWith('.jsonl'))).toEqual([]) // 残留已清
    })

    it('bootstrap 异常退出（无文件）→ BtwError fork_failed 携带 stderr（调用方回落分支②）', async () => {
      const script = writeFakePi('fail.js', `process.stderr.write('Cannot fork: source session file is empty or invalid\\n')\nprocess.exit(1)`)

      await expect(
        forkViaCliPi({ piCommand: script, sourceFile: '/nope.jsonl', threadDir: join(fx, 't2'), cwd: fx }),
      ).rejects.toMatchObject({ code: 'fork_failed', message: expect.stringContaining('exited (code 1)') })
      expect(readFileSync(join(scriptDir, 'fail.js.argv'), 'utf8')).toContain('--fork')
    })

    it('piCommand 不存在（spawn ENOENT）→ 快速 BtwError fork_failed（不 uncaught）', async () => {
      await expect(
        forkViaCliPi({ piCommand: join(fx, 'no-such-pi-binary'), sourceFile: '/x.jsonl', threadDir: join(fx, 't5'), cwd: fx }),
      ).rejects.toMatchObject({ code: 'fork_failed', message: expect.stringContaining('spawn failed') })
    })
  })

  describe('createLine 默认 fork 装配链（resolvePiCommand → forkViaCliPi → 附着）', () => {
    /**
     * 非原子交付 fake pi（issue #80 验收 1 的回归输入）：先 openSync 建出 0 字节
     * .jsonl（旧实现的「文件出现即 SIGTERM」会在此窗口截断——无信号后该形态对宿主
     * 不可见）；等宿主 get_state 帧到达（宿主 spawn 后立即发握手，帧在管道缓冲）才写
     * header + 逐条复制源 entry，写完才回应。0 字节窗口只存在到握手到达，无定时等待。
     * 交付物由声明承载，不再依赖文件可见时机。
     */
    function writeNonAtomicForkPi(name: string): string {
      return writeFakePi(name, `
        const dir = args[args.indexOf('--session-dir') + 1]
        const src = args[args.indexOf('--fork') + 1]
        const counterFile = ${JSON.stringify(scriptDir)} + '/counter'
        const prev = fs.existsSync(counterFile) ? fs.readFileSync(counterFile, 'utf8') : '0'
        const n = (parseInt(prev, 10) || 0) + 1
        fs.writeFileSync(counterFile, String(n))
        const file = dir + '/2026T_cli_' + n + '.jsonl'
        const sid = 'cli-' + n
        fs.mkdirSync(dir, { recursive: true })
        const fd = fs.openSync(file, 'w')
        ${rpcResponder('file', 0, `
          const header = JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: 't', cwd: process.cwd() })
          const entries = fs.readFileSync(src, 'utf8').split('\\n')
            .map(l => l.trim()).filter(l => l)
            .map(l => JSON.parse(l))
            .filter(o => o.type !== 'session')
            .map(o => JSON.stringify(o))
          fs.writeSync(fd, header + '\\n' + entries.join('\\n') + (entries.length ? '\\n' : ''))
          fs.closeSync(fd)
        `)}
      `)
    }

    it('非原子写 fake pi × 5 次 createLine 全链：完整 fork 登记、无 0 字节残留、无截断误登记', async () => {
      const h: BtwHarness = makeHarness()
      const svc = new BtwService(h.deps)
      try {
        // forkViaCliPi 的 spawn cwd = 线 cwd——必须是真实存在的目录（不存在 → spawn ENOENT）
        const cwd = join(fx, 'proj')
        mkdirSync(cwd, { recursive: true })
        const src = join(fx, 'src.jsonl')
        const srcEntries = [
          { type: 'message', id: 'e1', message: { role: 'user', content: [{ type: 'text', text: 'q1' }] } },
          { type: 'message', id: 'e2', message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } },
        ]
        writeFileSync(src, [
          JSON.stringify({ type: 'session', version: 3, id: 'main', timestamp: 't', cwd }),
          ...srcEntries.map(e => JSON.stringify(e)),
        ].join('\n') + '\n')
        h.deps.resolvePiCommand = () => writeNonAtomicForkPi('chain.js')
        h.deps.forkSession = undefined // 强制走默认 CLI 链

        for (let i = 1; i <= 2; i++) {
          const mainSid = `main-cli-${i}`
          h.deps.resolveMainSessionFile = vi.fn(() => src)
          const threadDir = getBtwThreadDir(mainSid)
          const forkFile = join(threadDir, `2026T_cli_${i}.jsonl`)
          // get_state 读回须与 fork header id 一致（附着一致性检查）
          h.state = { sessionId: `cli-${i}`, sessionFile: forkFile }

          const res = await svc.createLine({ mainSid, cwd })

          // 回落原因前置：describe 级 warn spy 吞掉了 fork bootstrap 的回落日志，走到回落时
          // 先把底层原因顶进断言差异，否则只剩 snapshotKind 不匹配这一条黑盒现象
          const fallbackWarn = vi.mocked(console.warn).mock.calls.map(c => String(c[0]))
            .find(m => m.includes('falling back to no-snapshot line'))
          expect(fallbackWarn, `第 ${i} 次创建回落 no-source，底层原因见 actual`).toBeUndefined()

          expect(res).toMatchObject({ sessionId: `cli-${i}`, snapshotKind: 'forked', sessionFilePath: forkFile })
          expect(existsSync(forkFile)).toBe(true)
          // 无 0 字节残留：线目录恰一个 .jsonl 且非空（非原子 open 的 0 字节窗口已被内容覆盖）
          expect(readdirSync(threadDir).filter(f => f.endsWith('.jsonl'))).toEqual([`2026T_cli_${i}.jsonl`])
          expect(readFileSync(forkFile, 'utf8').length).toBeGreaterThan(0)
          // 完整性（issue #80 更正③ 的前缀口径）：源全部记录按序构成 fork 文件 header 后的
          // 前缀（两边解析再序列化后比较），不能比条数——完整 fork 可多 pi 追加记录
          const forkLines = readFileSync(forkFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
          expect(forkLines[0]).toMatchObject({ id: `cli-${i}`, type: 'session' })
          expect(forkLines.slice(1, 1 + srcEntries.length).map(l => JSON.stringify(l))).toEqual(srcEntries.map(e => JSON.stringify(e)))
          expect(h.spawned.at(-1)!.client.switchSession).toHaveBeenCalledWith(forkFile)
          expect(h.registered.at(-1)).toMatchObject({ id: `cli-${i}`, surface: 'btw' })
        }

        // argv 双旗标原样传递（V2① 同款组合）
        const argv = JSON.parse(readFileSync(join(scriptDir, 'chain.js.argv'), 'utf8')) as string[]
        expect(argv).toEqual(['--mode', 'rpc', '--fork', src, '--session-dir', getBtwThreadDir('main-cli-2')])
      } finally {
        svc.dispose()
      }
    })

    it('回应后异常退出（exit 3）：登记不发生（回落 no-source）+ 声明文件残留被清 + 重启扫描不登记', async () => {
      const h: BtwHarness = makeHarness()
      const svc = new BtwService(h.deps)
      try {
        const cwd = join(fx, 'proj2')
        mkdirSync(cwd, { recursive: true })
        const src = join(fx, 'src2.jsonl')
        writeFileSync(src, '{"type":"session","id":"main2"}\n{"type":"message","id":"e1"}\n')
        h.deps.resolveMainSessionFile = vi.fn(() => src)
        h.deps.forkSession = undefined // 强制走默认 CLI 链
        h.deps.resolvePiCommand = () => writeFakePi('exit3.js', `
          const dir = args[args.indexOf('--session-dir') + 1]
          fs.mkdirSync(dir, { recursive: true })
          const file = dir + '/2026T_exit3.jsonl'
          fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: 'exit3', timestamp: 't', cwd: process.cwd() }) + '\\n')
          ${rpcResponder('file', 3)}
        `)
        h.state = { sessionId: 'exit3', sessionFile: join(fx, 't', 'exit3-line.jsonl') }

        const res = await svc.createLine({ mainSid: MAIN_SID, cwd })

        expect(res.snapshotKind).toBe('no-source') // 登记不发生：不按 forked 登记
        // warn 原因分层：回落原因 = 引导失败（带退出码），不是「源不可用」
        const fallbackWarn = vi.mocked(console.warn).mock.calls.map(c => String(c[0]))
          .find(m => m.includes('falling back to no-snapshot line'))
        expect(fallbackWarn).toBeDefined()
        expect(fallbackWarn).toContain('exited (code 3)')
        // 残留被清：线目录零 .jsonl（声明的文件已删，重启目录扫描不会把它登记成线）
        expect(readdirSync(getBtwThreadDir(MAIN_SID)).filter(f => f.endsWith('.jsonl'))).toEqual([])
        // 重启形态：全新实例目录扫描，无 exit3 条目（第二条登记路径被堵住）
        const svc2 = new BtwService(h.deps)
        try {
          const rebuilt = svc2.rebuildFromDisk()
          expect(rebuilt.map(r => r.piSessionId)).not.toContain('exit3')
        } finally {
          svc2.dispose()
        }
      } finally {
        svc.dispose()
      }
    })
  })
})

// ════════════════ 来源: btw-no-abort.test.ts ════════════════

describe('btw-no-abort', () => {
  const MAIN_SID = 'main-sid-001'
  const CWD = '/Users/x/proj'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  beforeEach(() => {
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.restoreAllMocks()
  })

  describe('P-no-abort 结构侧：建线路径与主会话零耦合', () => {
    it('deps 无主进程通道时 createLine 照常完成 + 主会话文件字节级不变', async () => {
      // 主会话 fixture（模拟主 turn 落盘中：含分支 + 悬空 tool-call）
      const mainFile = writeSessionFile(join(fx, 'main'), 'main.jsonl', {
        type: 'session', version: 3, id: MAIN_SID, timestamp: 't', cwd: CWD,
      }, cleanEntries())
      const before = readFileSync(mainFile)
      h.deps.resolveMainSessionFile = vi.fn(() => mainFile)
      const forkFile = writeSessionFile(join(fx, 'fork'), 'fork.jsonl', {
        type: 'session', version: 3, id: 'sid-n1', timestamp: 't', cwd: CWD, parentSession: mainFile,
      }, cleanEntries())
      h.deps.forkSession = vi.fn(async () => forkFile)
      h.state = { sessionId: 'sid-n1', sessionFile: forkFile }

      // deps 全集只含进程/注册/解析/追踪面——不存在任何「向主进程发命令」的通道（构造性证明）
      expect(Object.keys(h.deps).sort()).toEqual([
        'buildLineSpawnOptions', 'forkSession', 'processes',
        'registerSession', 'resolveMainSessionFile', 'resolvePiCommand', 'traceContractInjection',
        'trashDirectory', // D5 线树软删通道（C-comm-03 deps 注入形态；仍非主进程命令通道）
        // W5：onWillReclaim 挂点随闲置回收机制残留删除（ADR-0122 清查收尾）已不在 deps 面
      ])

      const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      // 主会话文件字节级不变（宿主零直写；pi fork 只读源）
      expect(readFileSync(mainFile)).toEqual(before)
      // fork 交接是只读 handoff：源路径原样传递
      expect(h.deps.forkSession).toHaveBeenCalledWith({ sourceFile: mainFile, threadDir: expect.any(String), cwd: CWD })
      // 进程键从不使用主会话 id（不 touch 主进程的 ProcessManager 条目）
      for (const key of [...h.spawned.map(s => s.key), ...h.rekeyed.map(([, to]) => to)]) {
        expect(key).not.toBe(MAIN_SID)
      }
      expect(res.sessionId).toBe('sid-n1')
    })

    it('建线只产生 btw 自己的进程条目（spawn 键 = btw 临时键，rekey 到线 pi 真实 id）', async () => {
      h.deps.resolveMainSessionFile = vi.fn(() => undefined)
      h.state = { sessionId: 'sid-n2', sessionFile: join(fx, 't', 'x.jsonl') }

      await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })

      expect(h.spawned).toHaveLength(1)
      expect(h.rekeyed[0][0]).toMatch(/^btw-create-/)
      expect(h.rekeyed[0][1]).toBe('sid-n2') // rekey 目标 = 线 pi 真实 id（W4a：pm 键 ≡ 注册 id）
      // 主进程 destroy 面零触达：destroyed 只可能含 btw 自己的键（临时键或线 pi 真实 id）
      expect(h.destroyed.every(k => k.startsWith('btw-create-') || k === 'sid-n2')).toBe(true)
    })
  })
})

// ════════════════ 来源: btw-pi-fork-semantics.test.ts ════════════════

describe('btw-pi-fork-semantics', () => {
  const dirs: string[] = []
  function tmp(): string { const d = makeTmpDir('taiji-btw-pifork-'); dirs.push(d); return d }
  afterEach(() => { while (dirs.length) cleanupDir(dirs.pop()!) })

  function readJsonl(file: string): Record<string, unknown>[] {
    return readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
  }

  describe('pi 原生 forkFrom（实装 0.84.4）—— P-fork-equivalence / P-fork-source', () => {
    it('全树复制：含分支 fixture 逐字节等价 + parentSession=源 + 新 id（P-fork-equivalence）', () => {
      const root = tmp()
      const proj = join(root, 'proj')
      mkdirSync(proj, { recursive: true })
      const srcEntries = danglingEntries() // 含分支 e1→[e2|e3] + 悬空 tool-call
      const src = writeSessionFile(root, 'src.jsonl', {
        type: 'session', version: 3, id: 'main-src-001', timestamp: '2026-09-22T00:00:00.000Z', cwd: proj,
      }, srcEntries)
      const threadDir = join(root, 'threadA')

      const mgr = SessionManager.forkFrom(src, proj, threadDir)
      const forkedFile = mgr.getSessionFile()!
      expect(forkedFile.startsWith(threadDir)).toBe(true)
      expect(existsSync(forkedFile)).toBe(true)

      const lines = readJsonl(forkedFile)
      const header = lines[0] as { type: string; id: string; parentSession: string }
      expect(header.type).toBe('session')
      expect(header.id).not.toBe('main-src-001')
      expect(header.parentSession).toBe(src)
      // 逐字节等价：非 header entry 集 = 源全集（含分支 e3、悬空 tool-call e2）
      expect(lines.slice(1)).toEqual(srcEntries)
      expect(lines.some(l => l.id === 'e3')).toBe(true)
    })

    it('源缺失 / 空文件 → pi 显式 throw，不产目标文件（P-fork-source 分支② 依据）', () => {
      const root = tmp()
      const missing = join(root, 'missing.jsonl')
      expect(() => SessionManager.forkFrom(missing, root, join(root, 't1'))).toThrow(/empty or invalid/)

      const empty = join(root, 'empty.jsonl')
      writeFileSync(empty, '')
      expect(() => SessionManager.forkFrom(empty, root, join(root, 't2'))).toThrow(/empty or invalid/)

      expect(existsSync(join(root, 't1'))).toBe(false)
      expect(existsSync(join(root, 't2'))).toBe(false)
    })

    it('header-only 源：pi 产出零 entry 快照（边界），宿主前置判 unavailable 更严（G2 防线）', () => {
      const root = tmp()
      const headerOnly = writeSessionFile(root, 'header-only.jsonl', {
        type: 'session', version: 3, id: 'main-hdr-001', timestamp: 't', cwd: root,
      }, [])
      // pi 边界行为（实证）：零非 header entry 不 throw → 产出仅 header 的 fork 文件
      const mgr = SessionManager.forkFrom(headerOnly, root, join(root, 't3'))
      const lines = readJsonl(mgr.getSessionFile()!)
      expect(lines.length).toBe(1)
      // 宿主侧 inspectSourceState 判 empty → createLine 回落无 fork 分支（不产空上下文线）
      expect(inspectSourceState(headerOnly)).toEqual({ state: 'unavailable', reason: 'empty' })
    })

    it('inspectSourceState：ok 态含分支 + 悬空判定；缺失/未解析/尾部半行容忍', () => {
      const root = tmp()
      const src = writeSessionFile(root, 'src.jsonl', {
        type: 'session', version: 3, id: 'm-1', timestamp: 't', cwd: root,
      }, danglingEntries())
      expect(inspectSourceState(src)).toEqual({ state: 'ok', hasDanglingToolCall: true })

      const clean = writeSessionFile(root, 'clean.jsonl', {
        type: 'session', version: 3, id: 'm-2', timestamp: 't', cwd: root,
      }, cleanEntries())
      expect(inspectSourceState(clean)).toEqual({ state: 'ok', hasDanglingToolCall: false })

      expect(inspectSourceState(undefined)).toEqual({ state: 'unavailable', reason: 'unresolved' })
      expect(inspectSourceState(join(root, 'nope.jsonl'))).toEqual({ state: 'unavailable', reason: 'missing' })

      appendFileSync(clean, '{"type":"message","id":"partial')
      expect(inspectSourceState(clean)).toEqual({ state: 'ok', hasDanglingToolCall: false })
    })
  })

  // ══ 真实 pi 进程级 RPC 握手探针（pi 升级漂移防线；集成门控）══
  //
  // forkViaCliPi 的交付判定建立在 pi rpc-mode 的进程级语义上（PS-51 登记的三断言）：
  //   ① RPC 命令只在启动流程末尾处理（--fork 的 forkFrom 在此之前已完成）；
  //   ② get_state 回应携带 sessionFile = 本次 fork 写出的文件；
  //   ③ stdin 读到结束符 → 自身关停流程 → exit 0。
  // pi 升级若漂移（回应形状改 / stdin EOF 不退 / fork 不再同步完成），本探针以
  // 「fork 文件前缀 ≠ 源」或 forkViaCliPi 直接失败暴露。宿主不做运行时内容比对
  // （issue #80 裁决点③：每次 fork 多读一遍文件的成本对不上保护范围），漂移防线
  // 就是本探针 + PS-51 锚点行号复审。
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
    `真实 pi 进程级握手探针${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
    () => {
      /**
       * 定位真实 pi（生产 dev 形态优先）：从 cwd 向上找 apps/electron/resources/pi 的
       * prepare 产物二进制（与打包同源）；缺失时跳过（探针静默跳过 = 防线缺失，所以
       * CI worktree 由 setup-worktree.sh 保证产物在场）。
       */
      function resolveRealPi(): string | undefined {
        const binary = process.platform === 'win32'
          ? `pi-windows-${process.arch}.exe`
          : `pi-${process.platform}-${process.arch}`
        let cur = process.cwd()
        for (let i = 0; i < 8; i++) {
          const candidate = join(cur, 'apps', 'electron', 'resources', 'pi', binary)
          if (existsSync(candidate)) return candidate
          const parent = dirname(cur)
          if (parent === cur) return undefined
          cur = parent
        }
        return undefined
      }

      const realPi = resolveRealPi()

      it.skipIf(!realPi)('真实 pi --fork：get_state 回应交付 + stdin EOF 自退 exit 0 + fork 文件前缀 = 源', async () => {
        const root = tmp()
        const srcEntries = cleanEntries()
        const src = writeSessionFile(root, 'probe-src.jsonl', {
          type: 'session', version: 3, id: 'probe-main-001', timestamp: '2026-12-01T00:00:00.000Z', cwd: root,
        }, srcEntries)
        const threadDir = join(root, 'thread-probe')

        // 生产同款入口：forkViaCliPi 全链（含握手、stdin EOF 自退、退出码 0 门槛——
        // 任一不满足它直接抛 fork_failed，探针随之红）
        const got = await forkViaCliPi({ piCommand: realPi!, sourceFile: src, threadDir, cwd: root })

        expect(got.startsWith(threadDir)).toBe(true)
        expect(got.endsWith('.jsonl')).toBe(true)
        const forkLines = readFileSync(got, 'utf8')
        expect(forkLines.endsWith('\n')).toBe(true) // 以换行结束（逐行 append 的产物形态）
        const parsed = forkLines.trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
        expect(parsed[0]).toMatchObject({ type: 'session' })
        expect((parsed[0] as { id: string }).id).not.toBe('probe-main-001') // 新 id
        // 前缀判定（不能比条数：完整 fork 比源多 pi 自己追加的设置记录，探针基线 32/32
        // 实测多 1 条 thinking_level_change——issue #80 探针更正③）
        expect(parsed.slice(1, 1 + srcEntries.length).map(l => JSON.stringify(l)))
          .toEqual(srcEntries.map(e => JSON.stringify(e)))
      }, 30_000)
    },
  )
})

// ════════════════ 来源: btw-registry.test.ts ════════════════

describe('btw-registry', () => {
  const PROJ_A = '/Users/x/proj-a'
  const PROJ_B = '/Users/x/proj-b'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  beforeEach(() => {
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.restoreAllMocks()
  })

  function seedThread(mainSid: string, lineSid: string, cwd: string, entries = cleanEntries()): string {
    // cwd 不再参与布局（mainSid 即分区键），仅作为 header 字段被重建读回
    const dir = getSessionBtwDir(mainSid)
    mkdirSync(dir, { recursive: true })
    return writeSessionFile(dir, `2026-09-22T00-00-00-000Z_${lineSid}.jsonl`, {
      type: 'session', version: 3, id: lineSid, timestamp: 't', cwd,
    }, entries)
  }

  describe('rebuildFromDisk：启动目录扫描重建', () => {
    it('按 <root>/<mainSid>/btw/*.jsonl 重建：session id（= header id）/header cwd/mainSid 目录 + surface 复原', () => {
      seedThread('main-a', 'line-1', PROJ_A)
      seedThread('main-b', 'line-2', PROJ_B)

      const rebuilt = svc.rebuildFromDisk()

      expect(rebuilt).toHaveLength(2)
      const byId = new Map(rebuilt.map(r => [r.piSessionId, r]))
      expect(byId.get('line-1')).toMatchObject({
        piSessionId: 'line-1', mainSid: 'main-a', cwd: PROJ_A, surface: 'btw',
        snapshotKind: 'unknown', contractRounds: 0,
        threadDir: getBtwThreadDir('main-a'),
      })
      expect(byId.get('line-1')!.client).toBeUndefined() // 重建不 spawn（惰性）
      expect(byId.get('line-2')).toMatchObject({ mainSid: 'main-b', cwd: PROJ_B, surface: 'btw' })
      // sessionFilePath 指向真实文件
      expect(byId.get('line-1')!.sessionFilePath).toContain('main-a')
    })

    it('listLines(mainSid) 按归属过滤 + createdAt 升序', () => {
      seedThread('main-a', 'line-1', PROJ_A)
      seedThread('main-a', 'line-2', PROJ_A)
      seedThread('main-b', 'line-9', PROJ_B)
      svc.rebuildFromDisk()

      expect(svc.listLines('main-a').map(l => l.piSessionId)).toEqual(['line-1', 'line-2'])
      expect(svc.listLines('main-b').map(l => l.piSessionId)).toEqual(['line-9'])
      expect(svc.listAllLines()).toHaveLength(3)
    })

    it('幂等：重复扫描不产重复条目（活跃条目优先不覆盖）', () => {
      seedThread('main-a', 'line-1', PROJ_A)
      expect(svc.rebuildFromDisk()).toHaveLength(1)
      expect(svc.rebuildFromDisk()).toHaveLength(0) // 已登记 → 不重复产出
      expect(svc.listAllLines()).toHaveLength(1)
    })

    it('坏文件 / 无 cwd header / 非法 sid / 非 sid 目录名 → warn 跳过（登记不静默）', () => {
      seedThread('main-a', 'line-1', PROJ_A)
      const root = getSessionStoreDir()
      const btwDir = getSessionBtwDir('main-a')
      // 无法解析的 jsonl
      writeFileSync(join(btwDir, 'broken.jsonl'), 'not-json\n')
      // header 无 cwd
      writeSessionFile(btwDir, 'nocwd.jsonl', { type: 'session', version: 3, id: 'line-x' }, cleanEntries())
      // 非 sid 目录名（新布局一级即 sessionId 分区；树内遍历规约：非合法形态跳过不代删）
      mkdirSync(join(root, 'not a sid!'), { recursive: true })
      // 非法 header id（含冒号 → isPiSessionId 拒，W4a 后注册键 = header id 原样）
      writeSessionFile(btwDir, 'badid.jsonl', { type: 'session', version: 3, id: 'btw:evil', cwd: PROJ_A }, cleanEntries())

      const rebuilt = svc.rebuildFromDisk()

      expect(rebuilt.map(r => r.piSessionId)).toEqual(['line-1'])
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('skip unparsable'))
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('without cwd'))
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('non-session dir name'))
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('invalid session id'))
    })

    it('空存储树（首启无树）→ []', () => {
      expect(svc.rebuildFromDisk()).toEqual([])
      expect(existsSync(getSessionStoreDir())).toBe(false)
    })

    it('无 btw 域目录的会话分区跳过（常态：主会话树无线）', () => {
      const root = getSessionStoreDir()
      mkdirSync(join(root, 'main-plain', 'attachments'), { recursive: true }) // 只有其他域
      expect(svc.rebuildFromDisk()).toEqual([])
    })

    it('重建条目 reattach 轮 surface:btw 注册（surface 复原经既有 registerSession）', async () => {
      const file = seedThread('main-a', 'line-1', PROJ_A)
      svc.rebuildFromDisk()
      h.state = { sessionId: 'line-1', sessionFile: file }

      const client = await svc.ensureProcess('line-1')

      expect(client).toBeDefined()
      expect(h.spawned[0].client.switchSession).toHaveBeenCalledWith(file)
      expect(h.registered[0]).toMatchObject({ id: 'line-1', surface: 'btw', file, cwd: PROJ_A })
      expect(h.spawned[0].options.env?.PI_CODING_AGENT_SESSION_DIR).toBe(getBtwThreadDir('main-a'))
      expect(svc.getLine('line-1')!.contractRounds).toBe(1)
    })
  })
})

// ════════════════ 来源: btw-surface-dual-write.test.ts ════════════════

describe('btw-surface-dual-write', () => {
  const MAIN_SID = 'main-sid-w3'
  const CWD = '/Users/x/proj-w3'

  let restoreDataDir: () => void
  let fx: string
  let h: BtwHarness
  let svc: BtwService

  beforeEach(() => {
    restoreDataDir = useTmpDataDir()
    fx = makeTmpDir()
    h = makeHarness()
    svc = new BtwService(h.deps)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    svc.dispose()
    cleanupDir(fx)
    restoreDataDir()
    vi.restoreAllMocks()
  })

  /** 分支② 形态建线（无 fork；state 给定 sid + 真实存在的线文件路径）。
   *  W4a 键统一：返回线 session id（= pi 真实 id）。 */
  async function createNoForkLine(fileSid: string): Promise<{ sessionId: string; file: string }> {
    h.deps.resolveMainSessionFile = vi.fn(() => undefined)
    const file = writeSessionFile(join(fx, 'thread'), `${fileSid}.jsonl`, {
      type: 'session', version: 3, id: fileSid, timestamp: 't', cwd: CWD,
    }, [])
    h.state = { sessionId: fileSid, sessionFile: file }
    const res = await svc.createLine({ mainSid: MAIN_SID, cwd: CWD })
    return { sessionId: res.sessionId, file: res.sessionFilePath }
  }

  /** surface 断言（三条路径共用）：注册表记录 surface==='btw'。 */
  function expectBtwSurface(rec: { surface?: string } | undefined): void {
    expect(rec).toBeDefined()
    expect(rec!.surface).toBe('btw')
  }

  describe('W3 surface 落地：btw 线注册表记录 surface（验收项 10③，W5 hidden 退场后收敛为单字段）', () => {
    it('写路径①createLine：注册表记录 surface=btw + registerSession 第 6 参显式传 btw', async () => {
      const { sessionId } = await createNoForkLine('sid-create')

      // 注册表记录回读（btwService.getLine，runtime 层直取不经协议）
      expectBtwSurface(svc.getLine(sessionId))
      // btw 直注册链：deps.registerSession 调用带 surface='btw'（6 参形态）
      expect(h.registered).toHaveLength(1)
      expect(h.registered[0]).toMatchObject({ id: sessionId, surface: 'btw' })
      expect(h.registered[0].argc).toBe(6)
    })

    it('写路径②ensureProcess（reattach）：重附着后 surface 仍成立', async () => {
      const { sessionId } = await createNoForkLine('sid-reattach')
      svc.getLine(sessionId)!.client = undefined // 摘进程引用造重附着入口

      await svc.ensureProcess(sessionId)

      // 记录对象幂等重写 + registerSession 第 6 参再次显式传 btw
      expectBtwSurface(svc.getLine(sessionId))
      expect(h.registered).toHaveLength(2)
      expect(h.registered[1]).toMatchObject({ id: sessionId, surface: 'btw' })
    })

    it('写路径③rebuildFromDisk（重启重建）：重建条目 surface=btw', async () => {
      // 直接往磁盘树 <root>/<mainSid>/btw/*.jsonl 落一条线文件（root = tmp 数据目录下的
      // ext-sessions 存储树）——rebuildFromDisk 的扫描源；新 BtwService 实例 = 重启后的
      // 空注册表，rebuild 从磁盘树重建。
      const lineSid = 'sid-rebuild'
      const dir = getSessionBtwDir(MAIN_SID)
      writeSessionFile(dir, `2026-09-22T00-00-00-000Z_${lineSid}.jsonl`, {
        type: 'session', version: 3, id: lineSid, timestamp: 't', cwd: CWD,
      }, [])
      const svc2 = new BtwService(h.deps)

      const rebuilt = svc2.rebuildFromDisk()

      // W4a 键统一：注册键 = 线 session id（= header id 原样）
      expect(rebuilt.map(r => r.piSessionId)).toContain(lineSid)
      expectBtwSurface(svc2.getLine(lineSid))
      expect(svc2.getLine(lineSid)!.piSessionId).toBe(lineSid)
      svc2.dispose()
    })

    it('三路径合流：create → reattach → rebuild 后同一线的 surface 恒为 btw（终身不可变）', async () => {
      const { sessionId } = await createNoForkLine('sid-immutable')
      expectBtwSurface(svc.getLine(sessionId))

      svc.getLine(sessionId)!.client = undefined
      await svc.ensureProcess(sessionId)
      expectBtwSurface(svc.getLine(sessionId))

      // 重启形态：把该线的磁盘条目落进 btw 目录后以新实例重建（createNoForkLine 的线文件
      // 在 fx 下、不在扫描范围，重建前显式播种）
      const lineSid = sessionId // W4a：线 id 即 pi 真实 id（旧 vid 去前缀翻译层已删）
      writeSessionFile(getSessionBtwDir(MAIN_SID), `2026-09-22T00-00-00-000Z_${lineSid}.jsonl`, {
        type: 'session', version: 3, id: lineSid, timestamp: 't', cwd: CWD,
      }, [])
      const svc2 = new BtwService(h.deps)
      svc2.rebuildFromDisk()
      expectBtwSurface(svc2.getLine(sessionId))
      svc2.dispose()
    })
  })
})

// ======================================================================
// ← src/services/session/__tests__/session-cascade-bundle.test.ts
// ======================================================================
/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}



function uniqueSid(): string {
  return 'attachcascade' + Math.random().toString(36).slice(2, 10)
}


function makeLifecycle(sid: string, filePath: string, cwd: string): SessionLifecycle {
  const svc = {
    findScannedSession: vi.fn(() => ({
      id: sid,
      filePath,
      cwd,
      timestamp: new Date().toISOString(),
      name: 'test',
      outcome: null,
      lastModified: Date.now(),
      size: 100,
    })),
    removeSessionEntry: vi.fn(),
  } as unknown as ILifecycleSessionOps
  const sessionStore = {
    trash: vi.fn(async () => {}),
    // D5 整树软删经 ISessionStore.trashDirectory 端口（组合根注入 infra trashDirectory）：
    // mock 同源委托真实 infra 函数——platform 钉 linux 走 rmSync 分支，保住「真实 fs
    // 落盘效果」断言意图（no-op mock 会让树留在原地、断言必红）。
    trashDirectory: (dirPath: string) => trashDirectory(dirPath),
    invalidateMetaCache: vi.fn(),
    invalidateScanCache: vi.fn(),
    refreshAll: vi.fn(),
  } as unknown as ISessionStore
  const registerDeps = {
    adapterFactory: vi.fn(),
    getMessageBus: vi.fn(() => null),
    outboxStore: memOutboxStore(),
    broadcastGlobal: vi.fn(),
  } as unknown as ISessionRegisterDeps
  return new SessionLifecycle(
    svc,
    {} as unknown as IProcessManager,
    {} as unknown as IConfigStore,
    sessionStore,
    {} as unknown as WorkspaceService,
    registerDeps,
  )
}


/**
 * 级联删除用例骨架：建 tmp 会话文件 +（seedAttachmentDir 时）树内附件目录树 → 断言种子在位 →
 * 驱动 `SessionLifecycle.delete` → 用例断言 → finally 双清理（workDir + session 存储树目录）。
 * 树目录经 shared 公式推导（globalSetup 钉扎的 tmp 数据目录内，不触真实数据目录）。
 */
async function withCascadeFixture(
  seedAttachmentDir: boolean,
  run: (ctx: { sid: string; filePath: string; attachmentDir: string; lifecycle: SessionLifecycle }) => Promise<void>,
): Promise<void> {
  const sid = uniqueSid()


  const workDir = mkdtempSync(join(tmpdir(), 'taiji-attachment-cascade-'))
  const filePath = join(workDir, `${sid}.jsonl`)
  writeFileSync(filePath, '{"type":"session"}\n')
  const attachmentDir = getAttachmentsDir(sid)
  if (seedAttachmentDir) {
    mkdirSync(attachmentDir, { recursive: true })
    writeFileSync(join(attachmentDir, 'paste-1.png'), 'png-bytes')
    writeFileSync(join(attachmentDir, 'paste-2.png'), 'png-bytes')
    expect(existsSync(attachmentDir)).toBe(true)
  }

  try {
    const lifecycle = makeLifecycle(sid, filePath, workDir)
    await run({ sid, filePath, attachmentDir, lifecycle })
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    // 整树软删的残留面（树删失败 / 未建树的形态）+ 附件目录自身一并清理
    rmSync(join(getSessionStoreDir(), sid), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rmSync(attachmentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-attachment-cascade', () => {
describe('SessionLifecycle.delete —— 附件目录随整树软删回收', () => {
  it('删会话 → `<root>/<sessionId>/` 整树消失（附件目录随树进废纸篓）', async () => {
    await withCascadeFixture(true, async ({ sid, attachmentDir, lifecycle }) => {
      await lifecycle.delete(sid)
      expect(existsSync(attachmentDir)).toBe(false)
      expect(existsSync(join(getSessionStoreDir(), sid))).toBe(false)
    })
  })

  it('重复删除幂等：树已不存在时 delete 不抛（存在性守卫，不空跑软删通道）', async () => {
    await withCascadeFixture(false, async ({ sid, attachmentDir, lifecycle }) => {
      await lifecycle.delete(sid) // 首次：树本就不存在（幂等 no-op）
      await lifecycle.delete(sid) // 再次：仍不抛
      expect(existsSync(attachmentDir)).toBe(false)
    })
  })
})
});

const { TerminalService } = await import('../../terminal/terminal-service.js')

const { SessionEntryRemovalOrchestrator } = await import('../session-entry-removal.js')


function createService(): InstanceType<typeof TerminalService> {
  return new TerminalService({
    publish: () => {},
    configService: {
      getTerminalConfig: () => ({ config: { shell: '/bin/echo', shellArgs: [] }, corrupted: false }),
    },
  })
}


/** 组合根 index.ts 的会话删除接线形态（u4：destroySessionPties，会话维度全实例杀）。 */
function createRemovalOrchestrator(svc: InstanceType<typeof TerminalService>): InstanceType<typeof SessionEntryRemovalOrchestrator> {
  return new SessionEntryRemovalOrchestrator({
    getSession: () => undefined,
    removeEntry: () => {},
    toSummary: (s) => ({ id: s.id, label: s.id, cwd: '', status: 'dead', lastActiveAt: 0, modelId: '', tokenCount: 0 }) as SessionSummary,
    cancelRespawn: () => {},
    clearSessionViewed: () => {},
    // index.ts: `sessionService.setOnSessionDelete((sid) => { terminalService.destroySessionPties(sid) })`
    fireOnSessionDelete: (sid) => { svc.destroySessionPties(sid) },
    getOnSessionDestroyedHandlers: () => [],
    unwatchBackgroundTasks: () => {},
    disposeHistoryReader: () => {},
    disposeTraceSync: () => {},
    disposeProjection: () => {},
    disposeRecords: () => {},
    clearMessageBusSession: () => {},
  })
}


const source = readFileSync(new URL('../../../index.ts', import.meta.url), 'utf8')

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('terminal-lifecycle-cascade', () => {
beforeEach(() => {
  piPathsMockState.piAgentDir = '/mock/pi-agent-dir'
  mockPtys.length = 0
  vi.clearAllMocks()
})
afterEach(() => {
  piPathsMockState.piAgentDir = null
  vi.restoreAllMocks()
})
describe('u4 ①会话删除级联（收敛链扇出 → 会话维度全实例杀）', () => {
  it('多实例会话删除：该会话全部实例进程被杀，他会话实例不受影响', async () => {
    const svc = createService()
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-b', undefined, 80, 24)
    const [aPty1, aPty2, bPty] = mockPtys

    // 走真实销毁收敛链（四路删除路径的唯一汇聚点），而非直接调服务方法——
    // 链内 onSessionDelete 扇出步即 index.ts 接线点。
    createRemovalOrchestrator(svc).remove('sess-a')

    expect(aPty1!.kill).toHaveBeenCalledTimes(1)
    expect(aPty2!.kill).toHaveBeenCalledTimes(1)
    expect(bPty!.kill).not.toHaveBeenCalled()
    expect(svc.listInstances('sess-a')).toEqual([])
    expect(svc.listInstances('sess-b')).toHaveLength(1)
  })

  it('删除不可重得的会话（无实例）不抛：收敛链扇出对新会话是 no-op', async () => {
    const svc = createService()
    expect(() => createRemovalOrchestrator(svc).remove('sess-none')).not.toThrow()
    expect(svc.listInstances('sess-none')).toEqual([])
  })
})
describe('u4 ②shutdown 终端清理步 + 幂等', () => {
  it('destroyAllPties 幂等：二次调用不抛、同一实例不重复杀、无实例时 no-op', async () => {
    const svc = createService()
    // 无实例时先调一次（shutdown 早于任何终端使用 / 已清理过的重入形态）
    expect(() => svc.destroyAllPties()).not.toThrow()

    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-b', undefined, 80, 24)
    const [aPty, bPty] = mockPtys

    svc.destroyAllPties()
    expect(aPty!.kill).toHaveBeenCalledTimes(1)
    expect(bPty!.kill).toHaveBeenCalledTimes(1)

    // 重复调用（shutdown 重入 / 多信号）不得抛错，也不得对已回收实例重复 kill
    expect(() => svc.destroyAllPties()).not.toThrow()
    expect(aPty!.kill).toHaveBeenCalledTimes(1)
    expect(bPty!.kill).toHaveBeenCalledTimes(1)
    expect(svc.listInstances('sess-a')).toEqual([])
    expect(svc.listInstances('sess-b')).toEqual([])
  })

  it('destroyAllPties 调用点在 index.ts shutdown 链在场', () => {
    expect(source).toContain('terminalService.destroyAllPties()')
  })
})
describe('u4 ③组合根会话删除接线（源码级机械对照）', () => {
  it('会话删除回调调 destroySessionPties（唯一会话维度回收入口，不残留 destroyPty 旧名）', () => {
    expect(source).toContain('terminalService.destroySessionPties(sid)')
    // destroyPty 旧名已从 port/实现整体删除；本断言防其以过渡态名义回流
    expect(source).not.toMatch(/terminalService\.destroyPty\(sid\)/)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-delivery-injection.test.ts
// ======================================================================

/** 最小装置：真 registry + mock client/deps + 可编程 spy 注入器。 */
function makeSkillInjectionHarness(injectorResult?: Partial<SkillInjectionResult>) {
  const calls: string[] = []
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => {
      calls.push('prompt')
      return {}
    }),
  }
  const view = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    isGenerating: false,
    isCompacting: false,
    isBashRunning: false,
  }
  const publish = vi.fn((_sid: string, msg: { type: string }) => {
    calls.push(`publish:${msg.type}`)
  })
  const inject = vi.fn(async (_client: unknown, text: string): Promise<SkillInjectionResult> => ({
    text: `<<injected:${text}>>`,
    notices: [],
    ...injectorResult,
  }))
  const injector = { inject } as unknown as SkillInjector
  const settledCbs: Array<(sid: string) => void> = []
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === view.id ? (view as unknown as IManagedSessionView) : undefined),
      ensureActive: async (sid) => {
        calls.push(`ensureActive:${sid}`)
        return client as unknown as never
      },
      subscribeAgentSettled: (cb) => {
        settledCbs.push(cb)
        return () => {}
      },
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish } as unknown as IMessageBus),
      outboxStore: memOutboxStore(),
    },
    injector,
  )
  const emitSettled = (sid = view.id): void => {
    for (const cb of settledCbs) cb(sid)
  }
  return { registry, client, view, publish, inject, calls, emitSettled }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-delivery-injection', () => {
describe('A2-MF-C：deliverText 挂 skill 注入', () => {
  it('sendDirect：prompt 之前注入原始内容，notice 在 prompt 之后（顺序契约）', async () => {
    const notices = [{ reason: 'skill_missing' as const, skills: ['ghost'] }]
    const h = makeSkillInjectionHarness({ notices })
    await h.registry.sendDirect('s1', '首条消息')
    // 注入收到原始内容（prompt 之前）
    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.inject.mock.calls[0][1]).toBe('首条消息')
    // prompt 收到注入产物（三参形态：images undefined + streamingBehavior undefined）
    expect(h.client.prompt).toHaveBeenCalledWith('<<injected:首条消息>>', undefined, undefined)
    // 顺序：ensureActive → occupancy 'dispatching' 置位帧（[RT-4#10] 前移至 prompt 之前，
    // RPC 往返窗内预检/回收豁免不再呈 idle）→ prompt → notice（发送成功后才发布）。
    // prompt 后的置位重复调用被原语全等去重（不再广播第二帧）。
    // [chat-log T-b2] skill 注入提示行记录化双发：session.skillNotice 帧（renderer 会话内存态
    // 消费方归后续枝迁移）+ message.notice{kind:'skill'} 记录帧（重同步可得）
    expect(h.calls).toEqual([
      'ensureActive:s1', 'publish:session.occupancy', 'prompt',
      'publish:session.skillNotice', 'publish:message.notice',
    ])
    const noticeMsg = h.publish.mock.calls.find(([, msg]) => (msg as { type: string }).type === 'session.skillNotice')
    expect(noticeMsg![0]).toBe('s1')
    expect((noticeMsg![1] as unknown as { payload: { reason: string; skills: string[] } }).payload)
      .toEqual({ sessionId: 's1', reason: 'skill_missing', skills: ['ghost'] })
    const recordMsg = h.publish.mock.calls.find(([, msg]) => (msg as { type: string }).type === 'message.notice')
    expect(recordMsg![0]).toBe('s1')
    expect((recordMsg![1] as unknown as { payload: Record<string, unknown> }).payload).toMatchObject({
      sessionId: 's1', kind: 'skill', details: { reason: 'skill_missing', skills: ['ghost'] },
    })
  })

  it('[RT-4#10] 置位先于 prompt：prompt 执行时点 occupancy 已 dispatching（RPC 往返窗内状态不再回退）', async () => {
    const h = makeSkillInjectionHarness()
    let occupancyAtPrompt: { turn?: string; isGenerating?: boolean } | null = null
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      // prompt mock 执行时点读取 session 视图：前移置位后此处必须已是 dispatching
      occupancyAtPrompt = {
        turn: (h.view as unknown as { occupancy?: { turn: string } }).occupancy?.turn,
      }
      return {}
    })
    await h.registry.sendDirect('s1', '内容')
    // prompt 执行时点：dispatching 已写入（旧实现此点仍是 idle——置位在 prompt 之后）
    expect(occupancyAtPrompt).toEqual({ turn: 'dispatching' })
  })

  it('[RT-4#10] prompt 失败按拒绝分型定终态：processing 拒绝 → idle（v3 busy 分型重试退役）', async () => {
    const h = makeSkillInjectionHarness()
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('prompt failed: Cannot ... Agent is already processing'),
    )
    await expect(h.registry.sendDirect('s1', 'x')).rejects.toThrow('Agent is already processing')
    // v3：processing 不再分型反转（busy 分型重试随忙闲门禁退役）——与一切真失败同型收尾
    //（'reject-other'：turn 没跑起来 → idle，错误经调用方 throw 显式上报）
    expect(h.view.isGenerating).toBe(false)
    expect((h.view as unknown as { occupancy?: { turn: string } }).occupancy?.turn).toBe('idle')
  })

  it('[RT-4#10] prompt 失败按拒绝分型定终态：非 busy 真失败 → idle（不卡 dispatching）', async () => {
    const h = makeSkillInjectionHarness()
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('EPIPE gone'))
    await expect(h.registry.sendDirect('s1', 'x')).rejects.toThrow('EPIPE gone')
    // 'reject-other' 行：turn 没跑起来 → idle
    expect(h.view.isGenerating).toBe(false)
    expect((h.view as unknown as { occupancy?: { turn: string } }).occupancy?.turn).toBe('idle')
  })

  it('内核 send 入口（session_manager send / create 直投消费方）：同款注入', async () => {
    const h = makeSkillInjectionHarness()
    await h.registry.getOrCreateDelivery('s1').sendChecked({ payload: { kind: 'text', content: 'agent 构造' } })
    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.inject.mock.calls[0][1]).toBe('agent 构造')
    expect(h.client.prompt).toHaveBeenCalledWith('<<injected:agent 构造>>', undefined, 'steer')
  })

  it('busy 入队 → settled flush 的投递同样经注入（queued 路径不旁路）', async () => {
    const h = makeSkillInjectionHarness()
    // busy 置位/复位经转移原语（u3c 单写原语收尾；publish null 与改前直写一致零广播）
    applySessionOccupancyTransition(h.view, null, 'generating')
    const handle = h.registry.getOrCreateDelivery('s1')
    handle.send({ payload: { kind: 'text', content: '排队的消息' } })
    expect(h.inject).not.toHaveBeenCalled() // busy 期只入队，未注入
    expect(handle.depth()).toBe(1)
    // idle 边沿（settled + 标志复位）→ flush：此刻才注入 + prompt
    applySessionOccupancyTransition(h.view, null, 'idle')
    h.emitSettled()
    await vi.waitFor(() => expect(handle.depth()).toBe(0), { interval: 1 })
    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.inject.mock.calls[0][1]).toBe('排队的消息')
    expect(h.client.prompt).toHaveBeenCalledWith('<<injected:排队的消息>>', undefined, 'steer')
  })

  it('prompt 失败：notice 不发布（发送成功后时机契约的否定用例）', async () => {
    const h = makeSkillInjectionHarness({ notices: [{ reason: 'skill_missing', skills: ['ghost'] }] })
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('pi reject'))
    await expect(h.registry.sendDirect('s1', 'x')).rejects.toThrow('pi reject')
    // skillNotice 零发布（notice 时机契约否定用例不变）；[RT-4#10] occupancy 帧例外——
    // 前移置位 + 失败收尾会产生 dispatching/idle 两帧（合法派生视图，不属于 notice 否定用例）
    expect(h.publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.skillNotice')).toHaveLength(0)
  })

  it('notices 为空：不发布 skillNotice（no-op 零噪音）；真注入器纯文本 no-op 原文通过', async () => {
    const h = makeSkillInjectionHarness()
    await h.registry.sendDirect('s1', '纯文本')
    // skillNotice 零发布；occupancy 帧是 D2 挂点迁移后的合法派生视图输出（'dispatching'），
    // 不在本断言否定用例内（顺序契约用例已单独锁定）
    expect(h.publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.skillNotice')).toHaveLength(0)
    // 真 SkillInjector：无标记在 parseSkillMarkers 短路，不触达映射源与任何 RPC
    //（映射源若被读取即翻红——stub 计数断言在下方）
    const { createSessionDeliveryRegistry: createReal } = await import('../session-delivery-registry.js')
    const { SkillInjector } = await import('../skill-injector.js')
    let sourceReads = 0
    const realClient = { prompt: vi.fn(async () => ({})) }
    const real = createReal(
      {
        getSession: () => h.view as unknown as IManagedSessionView,
        ensureActive: async () => realClient as unknown as never,
        subscribeAgentSettled: () => () => {},
        recordWorkspace: () => {},
        getMessageBus: () => null,
        outboxStore: memOutboxStore(),
      },
      // [A1 接线] D7 切源后 SkillInjector 构造必传映射源（空扫描 stub：本用例只走
      // 无标记 no-op 短路，读取计数恒 0）
      new SkillInjector({
        getGlobalSkills: () => {
          sourceReads++
          return []
        },
        getProjectSkills: async () => {
          sourceReads++
          return []
        },
      }),
    )
    await real.sendDirect('s1', '纯文本无标记')
    expect(sourceReads).toBe(0)
    expect(realClient.prompt).toHaveBeenCalledWith('纯文本无标记', undefined, undefined)
  })
})
});
