import type { IEventAdapter } from '../src/interfaces.js';
import type { IConfigStore } from '../src/services/ports/config.js';
import { type IProcessManager, IPiEngine } from '../src/services/ports/pi-engine.js';
import { type ISessionStore, ScannedSessionMeta } from '../src/services/ports/session.js';
import { stripSessionEndEntries } from '../src/services/session/restore-seeding.js';
import { type ILifecycleSessionOps, ISessionRegisterDeps } from '../src/services/session/session-internal.js';
import { SessionLifecycle, setMigrationGate } from '../src/services/session/session-lifecycle.js';
import type { IManagedSessionView } from '../src/services/session/types.js';
import type { WorkspaceService } from '../src/services/workspace/workspace-service.js';
import { type SessionSummary, BatchDeleteResult } from '@taiji/shared';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/session-lifecycle.test.ts
// ======================================================================

// Mock fs.existsSync 以控制 cwd 存在性检查
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  return {
    ...original,
    existsSync: vi.fn((path: string) => {
      // 默认行为：除特定测试场景外，路径存在
      return original.existsSync(path)
    }),
  }
})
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
