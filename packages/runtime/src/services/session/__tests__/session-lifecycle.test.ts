/**
 * session-lifecycle 同被测对象多测试文件合并产物（P5 落盘）。
 * 来源：
 *   - test/session-lifecycle-bundle.test.ts
 *   - test/session-lifecycle-create-fork-anchor.test.ts
 *   - test/session-lifecycle-preset.test.ts
 *   - test/session-lifecycle-w5.test.ts
 *
 * 合并口径：vi.mock 统一到文件顶层（node:fs / node:fs/promises / session-fork /
 * session-file-utils / pi-paths / trash）；各来源顶层 hook 收进各自 describe 作用域；
 * 重名 helper 改名（makeAnchorEnv / makeW5Mocks）。用例名与断言逐字保留。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { type SessionSummary, BatchDeleteResult } from '@taiji/shared';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { IEventAdapter } from '../../../interfaces.js';
import type { IConfigStore } from '../../ports/config.js';
import { type IProcessManager, IPiEngine } from '../../ports/pi-engine.js';
import { type ISessionStore, ScannedSessionMeta } from '../../ports/session.js';
import type { PresetResolution } from '../../preset-service.js';
import type { WorkspaceService } from '../../workspace/workspace-service.js';
import { stripSessionEndEntries } from '../restore-seeding.js';
import { type ILifecycleSessionOps, ISessionRegisterDeps } from '../session-internal.js';
import { SessionLifecycle, setMigrationGate } from '../session-lifecycle.js';
import type { IManagedSessionView } from '../types.js';

// ── 合并 mock：node:fs（existsSync 默认委托真实实现，测试按需接管；其余返确定性无害值）──
const fsMock = vi.hoisted(() => ({ existsSync: vi.fn((_path: string): boolean => true) }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsMock.existsSync.mockImplementation((path: string) => actual.existsSync(path))
  return {
    ...actual,
    existsSync: fsMock.existsSync,
    readFileSync: vi.fn(() => '{"type":"session","id":"s1"}\n'),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
    mkdirSync: vi.fn(),
    statSync: vi.fn(() => ({ size: 100, mtimeMs: 0 })),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, unlink: vi.fn(async () => {}) }
})

// session-fork：createForkedSessionFile + resolveEntryIdByTimestamp 双双可观察
//（默认返回值在锚定源 / preset 源各自的 beforeEach 设置）
const forkMock = vi.hoisted(() => ({
  createForkedSessionFile: vi.fn(),
  resolveEntryIdByTimestamp: vi.fn(),
}))
vi.mock('../session-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-fork.js')>()
  return {
    ...actual,
    createForkedSessionFile: forkMock.createForkedSessionFile,
    resolveEntryIdByTimestamp: forkMock.resolveEntryIdByTimestamp,
  }
})

// cleanupMigrateResidues 锚定 session-file-utils 路径 mock（与生产 import 锚点一致）
const sidecarMock = vi.hoisted(() => ({
  cleanupMigrateResidues: vi.fn(),
}))
vi.mock('../../../infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/session-file-utils.js')>()
  return {
    ...actual,
    cleanupMigrateResidues: sidecarMock.cleanupMigrateResidues,
  }
})

// pi-paths：fork/delete 路径固定假路径（fs/trash 已 mock，无真实 IO）
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => '/tmp/sessions',
    getPiAgentDir: () => '/tmp/agent',
  }
})

// D5 整树软删通道：真实 trash 会调系统 trash CLI（Finder），测试环境不可达——两条通道一并 mock
vi.mock('../../../infra/system/trash.js', () => ({
  trash: vi.fn(async () => {}),
  trashDirectory: vi.fn(async () => {}),
}))

// ======================================================================
// ← test/session-lifecycle-bundle.test.ts
// ======================================================================
// ── Mock 协作者 ────────────────────────────────────────────────────

interface MockClient {
  getState: MockInstance<() => Promise<Record<string, unknown> | undefined>>
  switchSession: MockInstance<(sessionPath: string) => Promise<void>>
  setSessionName: MockInstance<(name: string) => Promise<unknown>>
}


function makeClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
      sessionId: 'pi-session-1',
      sessionFile: '/tmp/session.jsonl',
    }),
    switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockResolvedValue(undefined),
    setSessionName: vi.fn<(name: string) => Promise<unknown>>().mockResolvedValue(undefined),
    ...overrides,
  }
}


function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 'sid-1',
    cwd: '/repo',
    label: 'test-session',
    modelId: 'p/m',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    ...overrides,
  }
}


function makeEnv() {
  const clientMap = new Map<string, MockClient>()
  const sessionMap = new Map<string, IManagedSessionView>()

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn(() => undefined),
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const pm = {
    createSession: vi.fn(async (id: string) => {
      const client = makeClient()
      clientMap.set(id, client)
      return client
    }),
    destroySession: vi.fn(async () => {}),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    getSessionIdByClient: vi.fn(() => undefined),
    hasClient: vi.fn(() => false),
    rekey: vi.fn((oldId: string, newId: string) => {
      const c = clientMap.get(oldId)
      if (c) { clientMap.delete(oldId); clientMap.set(newId, c) }
    }),
    onSessionExit: vi.fn(() => {}),
    destroyAll: vi.fn(async () => {}),
    withEphemeralPi: vi.fn(async <T>(_sessionFile: string, fn: (c: IPiEngine) => Promise<T>) =>
      fn(makeClient() as unknown as IPiEngine)),
  } as unknown as IProcessManager

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
  } as unknown as ISessionStore

  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

  return {
    lifecycle, svc, pm, sessionStore, clientMap, sessionMap,
    mountActive: (id: string, client: MockClient, session?: IManagedSessionView) => {
      clientMap.set(id, client)
      sessionMap.set(id, session ?? makeSessionView({ id }))
    },
  }
}


type Env = ReturnType<typeof makeEnv>


// ════════════════ 来源: session-lifecycle-deletebycwd.test.ts ════════════════

/**
 * 构造 lifecycle + delete spy + 注入 mock。
 * delete spy 默认 resolve（成功）；用例可按 id 判定 reject 模拟部分失败。
 */
function makeDeleteByCwdHarness(deleteImpl?: (id: string) => Promise<void>) {
  const workspace = { record: vi.fn() } as unknown as WorkspaceService
  const pm = {} as unknown as IProcessManager
  const configStore = {} as unknown as IConfigStore
  const sessionStore = {
    scanSessions: vi.fn((): ScannedSessionMeta[] => []),
    refreshAll: vi.fn(),
  } as unknown as ISessionStore
  // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法），无强转；deleteByCwd 只真实消费
  // getActiveSummaries（delete 被下方 spy 覆盖，不走其余成员），空 vi.fn 仅为满足接口侧
  const svc: ILifecycleSessionOps = {
    getActiveSummaries: vi.fn((): SessionSummary[] => []),
    toSummary: vi.fn(),
    findScannedSession: vi.fn(),
    getSkillPaths: vi.fn(),
    getExtensionPaths: vi.fn(),
    getReplaceSystemPrompt: vi.fn(),
    getLaunchPresetOptions: vi.fn(),
    fetchAndBroadcastContext: vi.fn(),
    removeSessionEntry: vi.fn(),
    notifySessionCreated: vi.fn(),
  }

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspace, registerDeps)
  // spyOn 实例方法 delete，覆盖真实文件/trash/unlink 路径，专注 deleteByCwd 聚合逻辑。
  const deleteSpy = vi.spyOn(lifecycle, 'delete').mockImplementation(
    deleteImpl ?? (async () => {}),
  )
  return { lifecycle, svc, sessionStore, deleteSpy }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle', () => {
// ── Tests ─────────────────────────────────────────────────────────

describe('SessionLifecycle · F1/F2 失败路径', () => {
  let env: Env
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>
  let existsSyncMock: MockInstance<(path: string) => boolean>

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    env = makeEnv()
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    existsSyncMock = vi.mocked(existsSync)
  })

  afterEach(() => {
    consoleWarnSpy.mockRestore()
    setMigrationGate(Promise.resolve())
  })

  // ── F7 (remote-host-parity): cwd 不存在 → 显式 cwd_not_found 零创建（原 INV-7 静默降级已退役）
  describe('F7: cwd 不存在时显式报错 cwd_not_found（零创建，不回退 homedir）', () => {
    it('cwd 不存在时抛 cwd_not_found，不创建 session', async () => {
      const nonExistentCwd = '/tmp/non-existent-dir-taiji-test'
      // 模拟 cwd 不存在
      existsSyncMock.mockImplementation((path: string) => {
        if (path === nonExistentCwd) return false
        return true
      })

      await expect(env.lifecycle.create(nonExistentCwd, 'test-session')).rejects.toMatchObject({
        code: 'cwd_not_found',
        message: expect.stringContaining(nonExistentCwd),
      })
      // 零创建：无 spawn、无 Map 注册（sessionMap 在 makeEnv 闭包内，经 keys 断言等价观察点）
      expect(env.pm.createSession).not.toHaveBeenCalled()
    })

    it('cwd 为空字符串时保持 homedir 兼容（E7 两空场景，非跨机回退拦截面）', async () => {
      existsSyncMock.mockImplementation(() => true)

      const summary = await env.lifecycle.create('', 'test-session')
      expect(summary.cwd).toBe(homedir())
    })

    it('cwd 存在时不抛错，保持原值', async () => {
      const validCwd = '/tmp/valid-dir-taiji-test'
      existsSyncMock.mockImplementation((path: string) => {
        return path === validCwd || path === process.cwd()
      })

      const summary = await env.lifecycle.create(validCwd, 'test-session')
      expect(summary.cwd).toBe(validCwd)
    })
  })

  // ── F2: cwd 空串/未指定/存在的宿主默认语义（E7 两空场景保持） ─────
  describe('F2: cwd 空字符串/未指定时宿主默认目录语义保持', () => {
    it('cwd 为空字符串时使用 homedir（E7 两空场景，专属 warn）', async () => {
      const emptyCwd = ''
      existsSyncMock.mockImplementation(() => true)

      const summary = await env.lifecycle.create(emptyCwd, 'test-session')

      // session.cwd 应为 homedir（宿主默认目录语义）
      expect(summary.cwd).toBe(homedir())
      // 应输出空串场景专属警告
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('create cwd is empty'),
      )
    })

    it('cwd 为 undefined 时使用 process.cwd()（内部入口缺省，存在则保持）', async () => {
      existsSyncMock.mockImplementation(() => true)

      const summary = await env.lifecycle.create(undefined, 'test-session')

      // session.cwd 应为 runtime 进程 cwd
      expect(summary.cwd).toBe(process.cwd())
    })

    it('cwd 存在时保持原值，不输出降级警告', async () => {
      const validCwd = '/tmp/valid-dir-taiji-test'
      existsSyncMock.mockImplementation(() => true)

      const summary = await env.lifecycle.create(validCwd, 'test-session')

      // session.cwd 应保持原值
      expect(summary.cwd).toBe(validCwd)
      // 不应输出空串场景警告
      expect(consoleWarnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('create cwd is empty'),
      )
    })
  })
})
describe('W1: SessionLifecycle.deleteByCwd — folder 维度批量删除', () => {
  beforeEach(() => vi.clearAllMocks())

  it('W1TC1 串行删除 + 部分失败聚合', async () => {
    // scanSessions: s1/s2（persisted）；getActiveSummaries: s3（active，未 flush 的边界场景）
    const { lifecycle, svc, sessionStore, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', cwd: '/p', filePath: '/p/s1.jsonl' } as ScannedSessionMeta,
      { id: 's2', cwd: '/p', filePath: '/p/s2.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's3', cwd: '/p' } as SessionSummary,
    ])
    // Set 插入顺序：先 active 的 s3，再 scan 的 s1/s2 → 循环顺序 s3, s1, s2
    deleteSpy.mockImplementation(async (id: string) => {
      if (id === 's2') throw new Error('EPERM')
    })

    const result: BatchDeleteResult = await lifecycle.deleteByCwd('/p')

    // 失败聚合（不中断循环）
    expect(result.cwd).toBe('/p')
    expect(result.failed).toEqual([{ sessionId: 's2', error: 'EPERM' }])
    // deleted 含 s1/s3（不依赖顺序）
    expect(result.deleted).toHaveLength(2)
    expect(result.deleted).toEqual(expect.arrayContaining(['s1', 's3']))
    expect(result.deleted).not.toContain('s2')
    // delete 被调 3 次（每个 session 一次，失败的也调）
    expect(deleteSpy).toHaveBeenCalledTimes(3)
  })

  it('W1TC2 空 folder 幂等', async () => {
    const { lifecycle, sessionStore, svc, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'x', cwd: '/other', filePath: '/other/x.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([])

    const result = await lifecycle.deleteByCwd('/empty')

    expect(result).toEqual({ cwd: '/empty', deleted: [], failed: [] })
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('W1TC3 active + scanned 去重', async () => {
    // s3 同时出现在 active（getActiveSummaries）和 persisted（scanSessions）→ Set 去重为 1 个
    const { lifecycle, svc, sessionStore, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's3', cwd: '/p', filePath: '/p/s3.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's3', cwd: '/p' } as SessionSummary,
    ])

    const result = await lifecycle.deleteByCwd('/p')

    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith('s3')
    expect(result).toEqual({ cwd: '/p', deleted: ['s3'], failed: [] })
  })

  it('W11：header cwd 为死路径的 session，deleteByCwd(死路径) 命中（真实历史值匹配）', async () => {
    // W11（patchSessionCwd 迁 tmp 管线）后的扫描侧消费边界：源文件 header 永久保持
    // 死路径 cwd（pi append 不重写 header），deleteByCwd 按扫描条目的真实历史 cwd 命中——
    // 旧方案（restore 时 patch 成 home）下 deleteByCwd(死路径) 不会命中。此用例锁定
    // 「按真实历史值删除」的接受行为（plan W11 步骤 5 / 验收 4 扫描侧断言）。
    const deadCwd = '/gone/worktree-abc'
    const { lifecycle, svc, sessionStore, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'dead-cwd-1', cwd: deadCwd, filePath: '/gone/worktree-abc/dead-cwd-1.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([])

    const result = await lifecycle.deleteByCwd(deadCwd)

    expect(deleteSpy).toHaveBeenCalledWith('dead-cwd-1')
    expect(result.deleted).toEqual(['dead-cwd-1'])
    // deleteByCwd(home) 不再命中该 session（home 是旧方案的修补值，死路径才是真实历史值）
    deleteSpy.mockClear()
    const byHome = await lifecycle.deleteByCwd(homedir())
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(byHome.deleted).toEqual([])
  })

  it('W1TC1b 全部 reject → deleted=[] 且 failed 含全部，循环不中断', async () => {
    // setup：folder('/p') 下 2 session（s1, s2），delete spy 对两者都 mockRejectedValue
    const { lifecycle, svc, sessionStore, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', cwd: '/p', filePath: '/p/s1.jsonl' } as ScannedSessionMeta,
      { id: 's2', cwd: '/p', filePath: '/p/s2.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([])
    deleteSpy.mockRejectedValue(new Error('EPERM'))

    const result: BatchDeleteResult = await lifecycle.deleteByCwd('/p')

    // 全失败：deleted=[]，failed 包含全部 session（continue 语义，第一个失败不阻断第二个）
    expect(result.cwd).toBe('/p')
    expect(result.deleted).toEqual([])
    expect(result.failed).toHaveLength(2)
    expect(result.failed).toEqual([
      { sessionId: 's1', error: 'EPERM' },
      { sessionId: 's2', error: 'EPERM' },
    ])
    // delete 被调 2 次（每个 session 一次，第一个失败不阻断第二个）
    expect(deleteSpy).toHaveBeenCalledTimes(2)
  })

  it('W1TC4 持久化枚举走 force 旁路 TTL——TTL 窗口内刚落盘 session 不漏删', async () => {
    // 回归防护（W26 审查修正）：deleteByCwd 是写语义彻底清理，scanSessions 必须传
    // { force: true } 绕过目录 TTL 快照——快照漏掉刚落盘 session → 漏删；快照含已删条目
    // → delete 内 findScannedSession 找不到 → Session not found → 误报 failed。
    const { lifecycle, svc, sessionStore, deleteSpy } = makeDeleteByCwdHarness()
    ;(sessionStore.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's-fresh', cwd: '/p', filePath: '/p/s-fresh.jsonl' } as ScannedSessionMeta,
    ])
    ;(svc.getActiveSummaries as ReturnType<typeof vi.fn>).mockReturnValue([])

    const result = await lifecycle.deleteByCwd('/p')

    // 枚举必须走 force（若回退 TTL 快照，本用例语义即破坏——漏删/误报）
    expect(sessionStore.scanSessions).toHaveBeenCalledWith({ force: true })
    // 刚落盘 session 被枚举并删除，无 failed 误报
    expect(deleteSpy).toHaveBeenCalledWith('s-fresh')
    expect(result).toEqual({ cwd: '/p', deleted: ['s-fresh'], failed: [] })
  })
})
});

// ======================================================================
// ← test/session-lifecycle-strip-session-end.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-strip-session-end', () => {
describe('W9: stripSessionEndEntries', () => {
  it('剔除含 "type":"session_end" 的行，保留其他行（双引号 JSON.stringify 格式）', () => {
    const input = [
      JSON.stringify({ type: 'session', id: 's1', cwd: '/x', timestamp: '2026-01-01T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' }, timestamp: '2026-01-01T00:00:01.000Z' }),
      JSON.stringify({ type: 'session_end', outcome: 'done', reason: 'end_turn', timestamp: '2026-01-01T00:00:02.000Z' }),
      JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: 'bye' }, timestamp: '2026-01-01T00:00:03.000Z' }),
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(3)
    // session_end 行被剔除
    expect(lines.find((l) => l.includes('session_end'))).toBeUndefined()
    // 其他行保留（含 type）
    expect(JSON.parse(lines[0]).type).toBe('session')
    expect(JSON.parse(lines[1]).type).toBe('message')
    expect(JSON.parse(lines[1]).id).toBe('m1')
    expect(JSON.parse(lines[2]).type).toBe('message')
    expect(JSON.parse(lines[2]).id).toBe('m2')
    // 末尾保留换行（pi _persist 期望每行 \n 结尾）
    expect(result.endsWith('\n')).toBe(true)
  })

  it('容忍 "type": "session_end" 带空格变体', () => {
    const input = [
      '{"type": "session", "id": "s1"}',
      '{"type": "session_end", "outcome": "stopped"}',
      '{"type": "message", "id": "m1"}',
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('"session"')
    expect(lines[1]).toContain('"message"')
  })

  it('容忍单引号变体（手写或非 JSON.stringify 来源）', () => {
    const input = [
      "{'type':'session','id':'s1'}",
      "{'type':'session_end','outcome':'done'}",
      "{'type':'message','id':'m1'}",
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(2)
    expect(lines.find((l) => l.includes('session_end'))).toBeUndefined()
  })

  it('无 session_end 行时原样返回（含末尾换行）', () => {
    const input = [
      '{"type":"session","id":"s1"}',
      '{"type":"message","id":"m1"}',
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    // 内容等价（剔除空串后再 join 等价于原行集 + 末尾 \n）
    expect(result.split('\n').filter((l) => l !== '')).toEqual([
      '{"type":"session","id":"s1"}',
      '{"type":"message","id":"m1"}',
    ])
    expect(result.endsWith('\n')).toBe(true)
  })

  it('多行 session_end 全部剔除（容错：异常多次写入场景）', () => {
    const input = [
      '{"type":"session","id":"s1"}',
      '{"type":"session_end","outcome":"done"}',
      '{"type":"session_end","outcome":"stopped"}',
      '{"type":"session_end","outcome":"error"}',
      '{"type":"message","id":"m1"}',
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(2)
    expect(lines.filter((l) => l.includes('session_end'))).toHaveLength(0)
  })

  it('只含 session_end 的文件 → 返回空串（不残留换行）', () => {
    const input = '{"type":"session_end","outcome":"done"}\n'
    const result = stripSessionEndEntries(input)
    expect(result).toBe('')
  })

  it('空串输入 → 返回空串', () => {
    expect(stripSessionEndEntries('')).toBe('')
  })

  it('不误剔除 type 含 session_end 子串但非完整 type 字段（如 "type":"message_session_end_xxx"）', () => {
    // 正则要求完整 "type":"session_end"，故 message_session_end_xxx 不应被剔除
    const input = [
      '{"type":"session","id":"s1"}',
      '{"type":"message_session_end_xxx","id":"weird"}',
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('message_session_end_xxx')
  })

  it('保留 session_end 行内其他字段不会污染判断（outcome/reason 含 session_end 字样也按整行剔除）', () => {
    const input = [
      '{"type":"session","id":"s1"}',
      '{"type":"session_end","outcome":"done","reason":"contained session_end in reason"}',
    ].join('\n') + '\n'

    const result = stripSessionEndEntries(input)
    const lines = result.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"session"')
  })
})
});

// ======================================================================
// ← test/session-lifecycle-create-fork-anchor.test.ts
// ======================================================================

interface ClientOverrides {
  getState?: () => Promise<Record<string, unknown> | undefined>
  setSessionName?: (name: string) => Promise<unknown>
}

function makeAnchorEnv(opts: {
  /** createSession 产出的 client 形态（每次调用新建，clientMap 收集） */
  clientOverrides?: ClientOverrides
  /** registerSession 装配依赖 adapterFactory 抛错（触发 create 的 M3 catch） */
  adapterFactoryThrows?: boolean
  resolution?: PresetResolution | undefined
} = {}) {
  const clientMap = new Map<string, Record<string, unknown>>()
  // [W2 语义] 最近一次 switchSession 实参（真实 pi 行为：switch_session 永久重绑写目标）
  const lastSwitchTarget = { value: undefined as string | undefined }
  const makeClient = (): Record<string, unknown> => ({
    // getState 的 sessionFile 跟随最近一次 switchSession 实参——未切换过 = spawn 初值
    getState: vi.fn(opts.clientOverrides?.getState ?? (async () => ({
      sessionId: 'pi-s1',
      sessionFile: lastSwitchTarget.value ?? '/tmp/pi.jsonl',
    }))),
    switchSession: vi.fn(async (p: string) => { lastSwitchTarget.value = p }),
    setSessionName: vi.fn(opts.clientOverrides?.setSessionName ?? (async () => undefined)),
    prompt: vi.fn(async () => ({})),
  })

  const pm = {
    createSession: vi.fn(async (id: string) => {
      const client = makeClient()
      clientMap.set(id, client)
      return client
    }),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => {}),
  } as unknown as IProcessManager

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => opts.resolution),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active', lastActiveAt: 1,
    })),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
  } as unknown as ISessionStore

  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => {
      if (opts.adapterFactoryThrows) throw new Error('init failed')
      return { attach: vi.fn(), detach: vi.fn() } as unknown as IEventAdapter
    },
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, svc, pm, sessionStore, workspaceService, clientMap, lastSwitchTarget }
}

describe('create 特征锚定（复杂度债务偿还 W3）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMock.existsSync.mockReturnValue(true)
    setMigrationGate(Promise.resolve())
    forkMock.createForkedSessionFile.mockResolvedValue({ filePath: '/fake/sessions/forked.jsonl', sessionId: 'forked-id' })
    forkMock.resolveEntryIdByTimestamp.mockResolvedValue('resolved-entry-1')
  })
  it('A1: getState 抛错 → 「Failed to get session state from pi: <原因>」+ safeDestroy(tempId) + 不通知创建', async () => {
    const { lifecycle, pm, svc } = makeAnchorEnv({
      clientOverrides: { getState: async () => { throw new Error('rpc boom') } },
    })

    await expect(lifecycle.create('/repo', 'label')).rejects.toThrow('Failed to get session state from pi: rpc boom')
    // safeDestroy 目标是内部 tempId（错误发生在 rekey 之前，pi id 'pi-s1' 不可达）
    expect(pm.destroySession).toHaveBeenCalledTimes(1)
    expect(pm.destroySession).not.toHaveBeenCalledWith('pi-s1')
    // 错误路径不触发创建收敛点
    expect(svc.notifySessionCreated).not.toHaveBeenCalled()
  })

  it('A2: pi 未返回 sessionId → 「pi did not return a session ID」+ safeDestroy(tempId)', async () => {
    const { lifecycle, pm } = makeAnchorEnv({
      clientOverrides: { getState: async () => ({ sessionId: '', sessionFile: undefined }) },
    })

    await expect(lifecycle.create('/repo', 'label')).rejects.toThrow('pi did not return a session ID')
    expect(pm.destroySession).toHaveBeenCalledTimes(1)
  })

  it('A3: registerSession 失败（adapterFactory 抛错）→ 原错误 rethrow + safeDestroy 用 pi 真实 id（M3 僵尸进程防护）', async () => {
    const { lifecycle, pm } = makeAnchorEnv({ adapterFactoryThrows: true })

    await expect(lifecycle.create('/repo', 'label')).rejects.toThrow('init failed')
    // 清理目标是真实 pi id（已 rekey），不是 tempId
    expect(pm.destroySession).toHaveBeenCalledWith('pi-s1')
  })

  it('A4: pi 异常未返回 sessionFile（undefined）→ 全部 sidecar persist 零调用（无路径可落盘）', async () => {
    const { lifecycle, sessionStore } = makeAnchorEnv({
      clientOverrides: { getState: async () => ({ sessionId: 'pi-s1', sessionFile: undefined }) },
    })

    await lifecycle.create('/repo', 'label', {
      presetId: 'preset-1',
      projectId: 'proj-1',
      spawnSource: 'agent',
      parentAgentSessionId: 'pa-1',
    })

    // 时序锚定：sessionFilePath undefined（pi 异常）→ 第一层检查跳过所有 sidecar 写点。
    // 注意与 pi 延迟写入窗口区分：窗口内路径有值、文件未 flush，V9-④ 从根源修复后 preset/
    // project/agent 照常落盘（skipJsonlExistsGuard 放行，见 A5b）；本用例是「无路径」
    // 的异常时序，两层检查（truthy 检查）语义保持。
    expect(sessionStore.persistPresetBinding).not.toHaveBeenCalled()
    expect(sessionStore.persistProjectBinding).not.toHaveBeenCalled()
    expect(sessionStore.persistAgentBinding).not.toHaveBeenCalled()
    // 内存链路照常：refreshAll（scan 合并兜底）与创建通知不缺位
    expect(sessionStore.refreshAll).toHaveBeenCalled()
  })

  it('A5: sessionFile 已落盘 + projectId/spawnSource → persistProjectBinding / persistAgentBinding 精确传参', async () => {
    const { lifecycle, sessionStore } = makeAnchorEnv()

    await lifecycle.create('/repo', 'label', {
      projectId: 'proj-1',
      spawnSource: 'agent',
      parentAgentSessionId: 'pa-1',
    })

    expect(sessionStore.persistProjectBinding).toHaveBeenCalledWith('/tmp/pi.jsonl', 'proj-1', { skipJsonlExistsGuard: true })
    expect(sessionStore.persistAgentBinding).toHaveBeenCalledWith('/tmp/pi.jsonl', 'agent', 'pa-1', { skipJsonlExistsGuard: true })
  })

  it('A5b: V9-④ 从根源修复——create 路径（sessionFilePath 有值）三绑定 persist 携 skipJsonlExistsGuard 放行 existsSync 检查', async () => {
    const { lifecycle, sessionStore } = makeAnchorEnv()

    await lifecycle.create('/repo', 'label', {
      presetId: 'preset-1',
      projectId: 'proj-1',
      spawnSource: 'agent',
      parentAgentSessionId: 'pa-1',
    })

    // pi 延迟写入窗口（.jsonl 未 flush）：create 写点是 preset/agent 的唯一持久化时机
    //（无 turn-end 补偿），必须以 trusted create 语义放行检查直接落盘，否则重启后
    // preset 绑定永久回退 builtin:full / agent badge 丢失。
    expect(sessionStore.persistPresetBinding).toHaveBeenCalledWith('/tmp/pi.jsonl', 'preset-1', { skipJsonlExistsGuard: true })
    expect(sessionStore.persistProjectBinding).toHaveBeenCalledWith('/tmp/pi.jsonl', 'proj-1', { skipJsonlExistsGuard: true })
    expect(sessionStore.persistAgentBinding).toHaveBeenCalledWith('/tmp/pi.jsonl', 'agent', 'pa-1', { skipJsonlExistsGuard: true })
    // [U8a W4] model 写点已退役——初始模型信息由 pi 对话落 JSONL + 扫描反向读提供，
    // 此处不再断言任何 model sidecar 落盘。
  })

  it('A6: persistLabel=true → setSessionName RPC 持久化；缺省（display-only 派生名）不调 RPC', async () => {
    const { lifecycle, clientMap } = makeAnchorEnv()

    await lifecycle.create('/repo', 'derived-preview', { persistLabel: true })
    // clientMap 键是 create 时的 tempId（rekey 只改 pm 内部键）——取唯一 client 断言
    const clientAfter = [...clientMap.values()][0] as { setSessionName: ReturnType<typeof vi.fn> }
    expect(clientAfter.setSessionName).toHaveBeenCalledWith('derived-preview')

    const env2 = makeAnchorEnv()
    await env2.lifecycle.create('/repo', 'derived-preview-2')
    const client2 = [...env2.clientMap.values()][0] as { setSessionName: ReturnType<typeof vi.fn> }
    expect(client2.setSessionName).not.toHaveBeenCalled()
  })

  // remote-host-parity 移动链回归锚：本用例锁 create 全链 id 归一（spawn tempId → 读回
  // piSessionId → rekey 归一 → registry 键/回执 id = piSessionId）。对话流
  // subscribe/broadcast 的 sessionId 源自 registry 键，会话树名随 rekey 迁移到同 id——
  // 任一环改用 tempId 即「树名 ≠ 广播 id」双轨，移动端 html 预览（按对话流 sid 锚定
  // artifacts）构造性 not_found。
  it('A7: pi 真实 id ≠ tempId → pm.rekey(tempId, piId)（进程句柄重绑）', async () => {
    const { lifecycle, pm } = makeAnchorEnv({
      clientOverrides: { getState: async () => ({ sessionId: 'pi-real-1', sessionFile: undefined }) },
    })

    const created = await lifecycle.create('/repo', 'label')
    expect(pm.rekey).toHaveBeenCalledTimes(1)
    const [oldId, newId] = (pm.rekey as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string]
    expect(newId).toBe('pi-real-1')
    expect(oldId).not.toBe('pi-real-1') // oldId 是内部 tempId（uuid 形态）
    // 注册进 Map 的键是真实 pi id
    expect(lifecycle.has('pi-real-1')).toBe(true)
    // create 回执 id = 同一 id（移动壳 setActiveId/useChat.send 以它锚定对话流）
    expect(created.id).toBe('pi-real-1')
  })
})

describe('forkSession 特征锚定（复杂度债务偿还 W3）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMock.existsSync.mockReturnValue(true)
    setMigrationGate(Promise.resolve())
    forkMock.createForkedSessionFile.mockResolvedValue({ filePath: '/fake/sessions/forked.jsonl', sessionId: 'forked-id' })
    forkMock.resolveEntryIdByTimestamp.mockResolvedValue('resolved-entry-1')
  })
  function mockSource(svc: ILifecycleSessionOps, overrides: Record<string, unknown> = {}): void {
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'src', filePath: '/fake/src.jsonl', cwd: '/repo', name: 'src', launchPresetId: undefined,
      ...overrides,
    })
  }

  it('A8: fromPiEntryId 缺失 → 按 timestamp+role 解析（resolveEntryIdByTimestamp 收源文件路径与匹配参数）', async () => {
    const { lifecycle, svc, pm } = makeAnchorEnv()
    mockSource(svc)

    await lifecycle.forkSession('src', undefined, true, 'forked', {
      fromMessageTimestamp: 1723500000000,
      fromMessageRole: 'user',
    })

    expect(forkMock.resolveEntryIdByTimestamp).toHaveBeenCalledWith('/fake/src.jsonl', 1723500000000, 'user')
    // 解析出的 entryId 作为 fork 锚点贯穿 createForkedSessionFile（实参与 resolveEntryId 返回值一致）
    const forkArgs = forkMock.createForkedSessionFile.mock.calls[0] as unknown[]
    expect(forkArgs[1]).toBe('resolved-entry-1')
    expect(forkArgs[4]).toBe('resolved-entry-1')
    expect(pm.createSession).toHaveBeenCalledTimes(1)
  })

  it('A9: C-RL-6 优先级——options.modelOverride 覆盖 preset.modelOverride（Landing Chip > preset）', async () => {
    const resolution = {
      extensionPaths: [], skillPaths: [], toolArgs: {}, flags: {},
      modelOverride: 'preset-model', thinkingLevel: undefined,
    } as unknown as PresetResolution
    const { lifecycle, svc, pm } = makeAnchorEnv({ resolution })
    mockSource(svc)

    await lifecycle.forkSession('src', 'entry1', true, 'forked', { modelOverride: 'landing-model' })
    let opts = (pm.createSession as ReturnType<typeof vi.fn>).mock.calls[0]![2] as Record<string, unknown>
    expect(opts.model).toBe('landing-model')

    // 无 override → 仅继承源 preset（旧行为）
    const env2 = makeAnchorEnv({ resolution })
    mockSource(env2.svc)
    await env2.lifecycle.forkSession('src', 'entry1', true, 'forked')
    opts = (env2.pm.createSession as ReturnType<typeof vi.fn>).mock.calls[0]![2] as Record<string, unknown>
    expect(opts.model).toBe('preset-model')
  })

  it('A10: projectId 继承优先级——active 内存态 > 扫描 sidecar 值（W-RT-5 同模式）', async () => {
    const { lifecycle, svc, sessionStore } = makeAnchorEnv()
    mockSource(svc, { projectId: 'sidecar-proj' })
    // 源 session active 且内存态带 projectId（延迟写入窗口的内存兜底形态）
    await lifecycle.registerSession('src', {} as unknown as IPiEngine, '/repo', 'src')
    const record = lifecycle.get('src') as unknown as { projectId?: string }
    record.projectId = 'mem-proj'

    await lifecycle.forkSession('src', 'entry1', true, 'forked')
    expect(sessionStore.persistProjectBinding).toHaveBeenCalledWith('/fake/sessions/forked.jsonl', 'mem-proj')

    // 无 active（源未注册）→ fallback 扫描 sidecar 值
    const env2 = makeAnchorEnv()
    mockSource(env2.svc, { projectId: 'sidecar-proj' })
    await env2.lifecycle.forkSession('src', 'entry1', true, 'forked')
    expect(env2.sessionStore.persistProjectBinding).toHaveBeenCalledWith('/fake/sessions/forked.jsonl', 'sidecar-proj')
  })

  // ── D6 源生效值继承档（state-truth-sync C5 / ⛔ 探针 P4）──
  // 链 = `staging override > 源 session 当前生效值 > 源 preset > 全局默认`。
  // 源真值读取 = 活跃内存实例 meta > 扫描 meta 反向读 JSONL 值（resolveForkSourceEffectiveBinding）。
  describe('D6 源生效值继承档（P4 三类源 + 继承档序）', () => {
    /** fork 一次并取 pi createSession options（第三参）。 */
    async function forkOnce(
      env: ReturnType<typeof makeAnchorEnv>,
      options?: { modelOverride?: string; thinkingOverride?: string },
    ): Promise<Record<string, unknown>> {
      await env.lifecycle.forkSession('src', 'entry1', true, 'forked', options)
      expect(env.pm.createSession).toHaveBeenCalledTimes(1)
      return (env.pm.createSession as ReturnType<typeof vi.fn>).mock.calls[0]![2] as Record<string, unknown>
    }

    /** 注册活跃源实例并直写生效值（switchModel/setThinkingLevel 直写内存实例的形态）。 */
    async function registerActiveSource(
      env: ReturnType<typeof makeAnchorEnv>,
      meta: { modelId?: string; thinkingLevel?: string },
    ): Promise<void> {
      await env.lifecycle.registerSession('src', {} as unknown as IPiEngine, '/repo', 'src')
      const record = env.lifecycle.get('src') as unknown as { modelId?: string; thinkingLevel?: string }
      record.modelId = meta.modelId
      record.thinkingLevel = meta.thinkingLevel
    }

    it('P4① 活跃源（内存实例有 meta）→ 继承 modelId + thinkingLevel（spawn options + hydrate 两面）', async () => {
      const env = makeAnchorEnv()
      mockSource(env.svc)
      await registerActiveSource(env, { modelId: 'mem/flash', thinkingLevel: 'high' })

      const opts = await forkOnce(env)

      // pi spawn options（override 档产物）
      expect(opts.model).toBe('mem/flash')
      expect(opts.thinkingLevel).toBe('high')
      // 目标 5 hydrate：新 session meta（registerSession modelOverride 播种，与 staging
      // override 路径同构）。[U8a W5] sidecar 落盘断言已删——fork 继承持久层 = 产物 JSONL
      // path 上的 model_change / assistant entry，反向读可见断言落
      // session-lifecycle-gate.test.ts（真实 createForkedSessionFile 产物）。
      expect(env.lifecycle.get('forked-id')?.modelId).toBe('mem/flash')
      expect((env.lifecycle.get('forked-id') as unknown as { thinkingLevel?: string }).thinkingLevel).toBe('high')
    })

    it('P4② pi 已退出源（扫描 meta 有值）→ 继承扫描值', async () => {
      const env = makeAnchorEnv()
      // 无内存实例（源 pi 已退出/未恢复），source 来自 findScannedSession（反向读 JSONL 真值）
      mockSource(env.svc, { modelId: 'side/flash', thinkingLevel: 'medium' })

      const opts = await forkOnce(env)

      expect(opts.model).toBe('side/flash')
      expect(opts.thinkingLevel).toBe('medium')
    })

    it('P4③ 「切模→死→直接 fork」陈旧窗口源（sidecar 是旧值）→ 读到的就是旧值（D6 已接受代价，不修不挡）', async () => {
      // 场景：源切到 side/flash 后 pi 死亡（未 restore），sidecar 仍停留切模前旧值——
      // fork 不触发源 restore 自愈，读到旧值即继承旧值（残留风险 P4 声明内行为；
      // 恢复路径 = fork 后 chip 改选。严格优于现状：现状恒落 preset/默认档）
      const env = makeAnchorEnv()
      mockSource(env.svc, { modelId: 'stale/model', thinkingLevel: 'low' })

      const opts = await forkOnce(env)

      expect(opts.model).toBe('stale/model')
      expect(opts.thinkingLevel).toBe('low')
    })

    it('E9: 源真值不可读（无 sidecar 且实例不在内存）→ 回落源 preset 档（现行为，不劣化）', async () => {
      const resolution = {
        extensionPaths: [], skillPaths: [], toolArgs: {}, flags: {},
        modelOverride: 'preset-model', thinkingLevel: 'low',
      } as unknown as PresetResolution
      const env = makeAnchorEnv({ resolution })
      mockSource(env.svc) // 无 modelId/thinkingLevel（老会话无 sidecar）

      const opts = await forkOnce(env)

      expect(opts.model).toBe('preset-model')
      expect(opts.thinkingLevel).toBe('low')
    })

    it('档序: staging override > 源生效值——fork-ask 暂存值优先（ADR-0056 行为不变）', async () => {
      const env = makeAnchorEnv()
      mockSource(env.svc, { modelId: 'side/flash', thinkingLevel: 'high' })

      const opts = await forkOnce(env, { modelOverride: 'staging/m', thinkingOverride: 'low' })

      expect(opts.model).toBe('staging/m')
      expect(opts.thinkingLevel).toBe('low')
    })

    it('空串归一: 活跃实例 modelId 空串占位（restore 播种形态）不吞档——字段级回落 sidecar 扫描值', async () => {
      const env = makeAnchorEnv()
      mockSource(env.svc, { modelId: 'side/flash', thinkingLevel: 'medium' })
      await registerActiveSource(env, { modelId: '', thinkingLevel: undefined })

      const opts = await forkOnce(env)

      // ''/undefined 不得以 nullish 检查漏网短路吞掉扫描 meta 档（nonEmptyStr 归一）
      expect(opts.model).toBe('side/flash')
      expect(opts.thinkingLevel).toBe('medium')
    })
  })
})

// ======================================================================
// ← test/session-lifecycle-preset.test.ts
// ======================================================================

function makeResolution(overrides: Partial<PresetResolution> = {}): PresetResolution {
  return {
    extensionPaths: ['/ext/builtin.js'],
    skillPaths: [],
    toolArgs: { tools: ['read', 'grep'] },
    flags: { noSkills: false, noContextFiles: false },
    modelOverride: undefined,
    thinkingLevel: undefined,
    ...overrides,
  }
}

function makeMocks(opts: {
  resolution?: PresetResolution | undefined
  launchPresetOptionsImpl?: (presetId: string, cwd: string) => Promise<PresetResolution | undefined>
} = {}) {
  const recordFn = vi.fn()
  const workspace = { record: recordFn } as unknown as WorkspaceService

  // [W2 语义变更] mock getState 的 sessionFile 跟随最近一次 switchSession 实参——真实 pi
  // 行为（switch_session 后 get_state.sessionFile 即写目标，ADR-0063 I1）；未 switch 过时
  // 保持原固定值（create 路径 pi 新 session 延迟写入窗口的 mock 语义，tc1-tc4 依赖）。
  // session-lifecycle 的 attach 断言依赖该语义（原固定假路径会被判 I1 分裂）。
  let lastSwitchTarget: string | undefined
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'pi-s1', sessionFile: lastSwitchTarget ?? '/tmp/pi.jsonl' })),
    switchSession: vi.fn(async (p: string) => { lastSwitchTarget = p }),
    prompt: vi.fn(async () => ({})),
  } as unknown as IPiEngine

  const createSessionMock = vi.fn(async (_id: string, _cwd: string, _options?: Record<string, unknown>) => client)
  const pm = {
    createSession: createSessionMock,
    rekey: vi.fn(),
    destroySession: vi.fn(async () => {}),
    // D5② 短路预检读点（session-dead-structural-fixes）：undefined = 无 client → 不短路 → 全流程。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager

  const session = { id: 'pi-s1', cwd: '/repo', sessionFilePath: '/tmp/pi.jsonl' } as IManagedSessionView

  const defaultLaunchImpl = opts.launchPresetOptionsImpl ?? (async (presetId: string) => {
    void presetId
    return opts.resolution
  })

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => ['/default/ext']),
    getSkillPaths: vi.fn(() => ['/default/skill']),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(defaultLaunchImpl),
    toSummary: vi.fn((): SessionSummary => ({
      id: session.id, cwd: session.cwd, label: 'repo', status: 'idle', lastActiveAt: 1,
    })),
    // S3-W2：创建入口收敛点（lifecycle 三处 return 前调用）
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const persistPresetBindingFn = vi.fn()
  const sessionStore = {
    refreshAll: vi.fn(),
    // W26（D9-1）：delete/fork/rename 路径新增目录 TTL 缓存失效调用点（ISessionStore 接口新成员）
    invalidateScanCache: vi.fn(),
    persistPresetBinding: persistPresetBindingFn,
    trash: vi.fn(),
    // D5 整树软删（ISessionStore.trashDirectory）：本文件 fs 全 mock（tc8 只断言
    // .preset.json unlink 调用），stub no-op 即可——树删落盘效果由 cascade 测试族真跑覆盖。
    trashDirectory: vi.fn(async () => {}),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspace, registerDeps)
  return { lifecycle, recordFn, createSessionMock, session, svc, persistPresetBindingFn, sessionStore }
}

describe('session-lifecycle preset integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMock.existsSync.mockReturnValue(true)
    forkMock.createForkedSessionFile.mockResolvedValue({ filePath: '/tmp/forked.jsonl', sessionId: 'forked-id' })
  })

  // ── create ──

  it('tc1: create 带 presetId → createSession options 含 preset 字段 + persistPresetBinding 调用', async () => {
    const resolution = makeResolution({
      toolArgs: { tools: ['read', 'grep'] },
      flags: { noSkills: true, noContextFiles: true },
      modelOverride: 'preset-model',
    })
    const { lifecycle, createSessionMock, persistPresetBindingFn, svc } = makeMocks({ resolution })

    await lifecycle.create('/repo', 'label', { presetId: 'builtin:readonly' })

    expect(svc.getLaunchPresetOptions).toHaveBeenCalledWith('builtin:readonly', '/repo')
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    const opts = createSessionMock.mock.calls[0]![2]!
    expect(opts.tools).toEqual(['read', 'grep'])
    expect(opts.noSkills).toBe(true)
    expect(opts.noContextFiles).toBe(true)
    expect(opts.model).toBe('preset-model')
    expect(opts.extensionPaths).toEqual(['/ext/builtin.js'])
    // persistPresetBinding 写 sidecar（V9-④ 从根源修复：create 路径携 skipJsonlExistsGuard 放行检查）
    expect(persistPresetBindingFn).toHaveBeenCalledWith('/tmp/pi.jsonl', 'builtin:readonly', { skipJsonlExistsGuard: true })
  })

  it('tc2: create 无 presetId → fallback 现有逻辑，不调 getLaunchPresetOptions', async () => {
    const { lifecycle, createSessionMock, persistPresetBindingFn, svc } = makeMocks()

    await lifecycle.create('/repo', 'label')

    expect(svc.getLaunchPresetOptions).not.toHaveBeenCalled()
    expect(persistPresetBindingFn).not.toHaveBeenCalled()
    const opts = createSessionMock.mock.calls[0]![2]!
    expect(opts.extensionPaths).toEqual(['/default/ext'])
    expect(opts.skillPaths).toEqual(['/default/skill'])
    // 不含 preset 字段
    expect(opts.tools).toBeUndefined()
    expect(opts.noSkills).toBeUndefined()
  })

  it('tc3: create Landing Chip 优先级：modelOverride/thinkingOverride 覆盖 preset 字段（C-RL-6）', async () => {
    const resolution = makeResolution({
      modelOverride: 'preset-model',
      thinkingLevel: 'medium',
    })
    const { lifecycle, createSessionMock } = makeMocks({ resolution })

    await lifecycle.create('/repo', 'label', {
      presetId: 'p1',
      modelOverride: 'landing-model',
      thinkingOverride: 'high',
    })

    const opts = createSessionMock.mock.calls[0]![2]!
    // Landing 传入赢过 preset 字段
    expect(opts.model).toBe('landing-model')
    expect(opts.thinkingLevel).toBe('high')
  })

  it('tc4: create getLaunchPresetOptions 返回 undefined → fallback 现有逻辑，不抛错', async () => {
    const { lifecycle, createSessionMock, persistPresetBindingFn, svc } = makeMocks({
      launchPresetOptionsImpl: async () => undefined,
    })

    await lifecycle.create('/repo', 'label', { presetId: 'deleted-preset' })

    expect(svc.getLaunchPresetOptions).toHaveBeenCalledWith('deleted-preset', '/repo')
    const opts = createSessionMock.mock.calls[0]![2]!
    // fallback 到 svc 默认
    expect(opts.extensionPaths).toEqual(['/default/ext'])
    expect(opts.skillPaths).toEqual(['/default/skill'])
    expect(opts.tools).toBeUndefined()
    // presetId 传入值仍写 sidecar（create 路径放行检查，同 tc1）
    expect(persistPresetBindingFn).toHaveBeenCalledWith('/tmp/pi.jsonl', 'deleted-preset', { skipJsonlExistsGuard: true })
  })

  // ── restoreSession ──

  it('tc5: restoreSession 用 target.launchPresetId 读 preset 覆盖 options，sidecar 不清理', async () => {
    const resolution = makeResolution({ toolArgs: { excludeTools: ['bash'] } })
    const { lifecycle, createSessionMock, svc, sessionStore } = makeMocks({ resolution })
    const unlinkMock = (await import('node:fs')).unlinkSync as unknown as ReturnType<typeof vi.fn>
    unlinkMock.mockClear()

    // findScannedSession 返回带 launchPresetId 的 target
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1', filePath: '/tmp/s1.jsonl', cwd: '/repo', name: 's1',
      launchPresetId: 'builtin:readonly',
    })

    await lifecycle.restoreSession('s1')

    expect(svc.getLaunchPresetOptions).toHaveBeenCalledWith('builtin:readonly', '/repo')
    const opts = createSessionMock.mock.calls[0]![2]!
    expect(opts.excludeTools).toEqual(['bash'])
    // .preset.json sidecar 不被 unlink（preset 是 launch 配置不是终态）
    const presetUnlinks = unlinkMock.mock.calls.filter(c => String(c[0]).endsWith('.preset.json'))
    expect(presetUnlinks).toHaveLength(0)
  })

  it('tc6: restoreSession target.launchPresetId undefined → builtin:full 兜底（FR-10）', async () => {
    const { lifecycle, svc } = makeMocks({ resolution: makeResolution() })

    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1', filePath: '/tmp/s1.jsonl', cwd: '/repo', name: 's1',
      launchPresetId: undefined,
    })

    await lifecycle.restoreSession('s1')

    expect(svc.getLaunchPresetOptions).toHaveBeenCalledWith('builtin:full', '/repo')
  })

  // ── forkSession ──

  it('tc7: forkSession 继承 source.launchPresetId + forkedFilePath 写新 sidecar', async () => {
    const resolution = makeResolution({ toolArgs: { noTools: true } })
    const { lifecycle, createSessionMock, svc, persistPresetBindingFn } = makeMocks({ resolution })

    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'src', filePath: '/tmp/src.jsonl', cwd: '/repo', name: 'src',
      launchPresetId: 'builtin:readonly',
    })

    await lifecycle.forkSession('src', 'entry1', false, 'forked')

    expect(svc.getLaunchPresetOptions).toHaveBeenCalledWith('builtin:readonly', '/repo')
    const opts = createSessionMock.mock.calls[0]![2]!
    expect(opts.noTools).toBe(true)
    // forkedFilePath 写新 sidecar
    expect(persistPresetBindingFn).toHaveBeenCalledWith('/tmp/forked.jsonl', 'builtin:readonly')
  })

  // ── delete ──

  it('tc8: delete 清理 .preset.json sidecar（active + 非 active 两路径）', async () => {
    const { lifecycle, sessionStore } = makeMocks()
    const unlinkMock = (await import('node:fs')).unlinkSync as unknown as ReturnType<typeof vi.fn>
    unlinkMock.mockClear()

    // active 路径：session 存在（S3 迁移：delete 判定读 lifecycle 自持 Map——真
    // registerSession 注册 s1，不再 stub svc.getSession）
    const { svc } = makeMocks()
    const lifecycle2 = new SessionLifecycle(
      svc,
      { destroySession: vi.fn(async () => {}) } as unknown as IProcessManager,
      { getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })) } as unknown as IConfigStore,
      sessionStore,
      { record: vi.fn() } as unknown as WorkspaceService,
      {
        adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
        getMessageBus: () => null,
        broadcastGlobal: () => {},
      },
    )
    await lifecycle2.registerSession('s1', {} as unknown as IPiEngine, '/repo', 's1', '/tmp/s1.jsonl')

    await lifecycle2.delete('s1')

    // .preset.json 被 unlink
    const presetUnlink = unlinkMock.mock.calls.find(c => String(c[0]).endsWith('.preset.json'))
    expect(presetUnlink).toBeDefined()

    // 非 active 路径
    unlinkMock.mockClear()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's2', filePath: '/tmp/s2.jsonl', cwd: '/repo',
    })

    await lifecycle2.delete('s2')

    const presetUnlink2 = unlinkMock.mock.calls.find(c => String(c[0]).endsWith('.preset.json'))
    expect(presetUnlink2).toBeDefined()
  })
})

// ======================================================================
// ← test/session-lifecycle-w5.test.ts
// ======================================================================

function makeW5Mocks() {
  const recordFn = vi.fn()
  const workspace = { record: recordFn } as unknown as WorkspaceService

  const client = {
    getState: vi.fn(async () => ({ sessionId: 'pi-s1', sessionFile: '/tmp/pi.jsonl' })),
    prompt: vi.fn(async () => ({})),
  } as unknown as IPiEngine

  const pm = {
    createSession: vi.fn(async () => client),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => {}),
  } as unknown as IProcessManager

  // S3 迁移：注册走真 registerSession——sessionCwd（可能已降级）原样存入注册记录的 cwd；
  // toSummary 透传记录 cwd，保证 summary.cwd 反映真实降级结果（原 stub initializeManagedSession
  // 回写 session.cwd 的等价观察链）。
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, cwd: s.cwd, label: 'repo', status: 'idle', lastActiveAt: 1,
    })),
    // S3-W2：创建入口收敛点（lifecycle 三处 return 前调用）
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    getLaunchPresetOptions: vi.fn(async () => undefined),
    findScannedSession: vi.fn(() => undefined),
    removeSessionEntry: vi.fn(),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = { refreshAll: vi.fn() } as unknown as ISessionStore

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspace, registerDeps)
  return { lifecycle, recordFn, pm }
}

describe('W5: session-lifecycle create 子代理调用（homedir 过滤归位 service 层）', () => {
  beforeEach(() => vi.clearAllMocks())

  it('cwd 未降级（existsSync=true）→ workspaceService.record 被调用，参数为 cwd', async () => {
    fsMock.existsSync.mockReturnValue(true)
    const { lifecycle, recordFn } = makeW5Mocks()
    await lifecycle.create('/my/repo', 'repo')
    expect(recordFn).toHaveBeenCalledTimes(1)
    expect(recordFn).toHaveBeenCalledWith('/my/repo')
  })

  it('cwd 降级到 homedir（existsSync=false）→ 子代理仍被调用，参数为 homedir（过滤由 service 层负责）', async () => {
    fsMock.existsSync.mockImplementation((p?: string) => p === homedir())
    const { lifecycle, recordFn } = makeW5Mocks()
    await lifecycle.create('', 'empty-select')
    // [方案A] 空串（E7 两空场景）落 homedir，lifecycle record（service 层 homedir 检查负责过滤）
    expect(recordFn).toHaveBeenCalledTimes(1)
    expect(recordFn).toHaveBeenCalledWith(homedir())
  })

  it('显式 cwd 不存在（existsSync=false）→ cwd_not_found 零创建，子代理不触达（F7）', async () => {
    fsMock.existsSync.mockReturnValue(false)
    const { lifecycle, recordFn } = makeW5Mocks()
    await expect(lifecycle.create('/deleted/path', 'deleted')).rejects.toMatchObject({
      code: 'cwd_not_found',
    })
    expect(recordFn).not.toHaveBeenCalled()
  })

  it('surface=btw 的 create → 子代理不被调用（W5 工作区历史判据切换，回归防护）', async () => {
    fsMock.existsSync.mockReturnValue(true)
    const { lifecycle, recordFn } = makeW5Mocks()
    await lifecycle.create('/repo', 'repo', { surface: 'btw' })
    expect(recordFn).not.toHaveBeenCalled()
  })

  it('surface 缺省（生产主路径）→ 子代理被调用', async () => {
    fsMock.existsSync.mockReturnValue(true)
    const { lifecycle, recordFn } = makeW5Mocks()
    await lifecycle.create('/repo', 'repo')
    expect(recordFn).toHaveBeenCalledWith('/repo')
  })
})
