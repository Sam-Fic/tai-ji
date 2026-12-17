/**
 * cwd 观测挂点单测（realtime-file-refresh E4；consistency-attack CA-4）。
 *
 * 两段同簇合并（test-growth 并簇）：
 * - 挂点段（原 cwd-observe-hook.test.ts）：file.tree / file.tree.expand / file.read（带
 *   sessionId）/ git.status 的 handler 通过 service 回调收到已解析的 cwd，再调
 *   `ctx.observeCwd(sessionId, cwd)`（组合根注入，可选）——挂点不自行定位 session→cwd。
 *   mock 型：fileService / gitService / sessionService 全替身，断言挂点调用次数与参数、cwd
 *   回调时机（真实 IO 之前）、缺省装配零变化。不含真实 fs（handler 层无 IO）。
 * - 冷读态段（原 cwd-observe-cold-session.test.ts）：冷读态（内存活跃表未命中）每次
 *   file.tree / file.tree.expand / file.read / git.status 恰一次 `scanPiSessions({ force: true })`
 *   全扫（修复前 observeCwd 挂点 + service 各解析一次 = 2 次）。
 *
 * 运行：cd packages/runtime && npx vitest run test/cwd-observe.test.ts
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import { GitMessageHandler } from '../src/transport/git-message-handler.js'
import { FileError } from '../src/services/file-error.js'

const { scanPiSessions } = vi.hoisted(() => ({ scanPiSessions: vi.fn() }))

vi.mock('../src/infra/pi/session-file-utils.js', () => ({ scanPiSessions }))

import { FileService } from '../src/services/file-service.js'
import { GitService } from '../src/services/git-service.js'
import type { IFileExecutor } from '../src/services/ports/file-executor.js'
import type { IGitExecutor } from '../src/services/ports/git-executor.js'
import type { IGitStateService } from '../src/services/ports/git-state.js'
import type { ISessionService } from '../src/interfaces.js'

type CapturedReply = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

// ── 挂点段（原 cwd-observe-hook.test.ts）─────────────────────────

function makeStubFileHandler(fileServiceMethods: Record<string, ReturnType<typeof vi.fn>>, observeCwd?: ReturnType<typeof vi.fn>) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    fileService: fileServiceMethods,
    observeCwd,
  }
  const handler = new FileMessageHandler(ctx as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { replies, errors, handler }
}

describe('cwd 观测挂点 observeCwd（realtime-file-refresh E4）', () => {
  it('file.tree / file.tree.expand / file.read（带 sessionId）service 回传 cwd → 各调一次 observeCwd(sessionId, cwd)', async () => {
    const observeCwd = vi.fn()
    const listTree = vi.fn(async (_sid: string, onCwd?: (cwd: string) => void) => { onCwd?.('/work/repo'); return [] })
    const expandDir = vi.fn(async (_sid: string, _path: string, onCwd?: (cwd: string) => void) => { onCwd?.('/work/repo'); return [] })
    const readFile = vi.fn(async (_sid: string, _path: string, _etag?: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      return { content: 'x', truncated: false }
    })
    const { handler } = makeStubFileHandler({ listTree, expandDir, readFile }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 's1' }), WS)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 's1', path: 'src' }), WS)
    await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'src/a.ts' }), WS)
    expect(observeCwd.mock.calls).toEqual([['s1', '/work/repo'], ['s1', '/work/repo'], ['s1', '/work/repo']])
    // service 只被调一次：handler 不再在 RPC 之前自行定位再调 observe
    expect(listTree).toHaveBeenCalledTimes(1)
    expect(expandDir).toHaveBeenCalledTimes(1)
    expect(readFile).toHaveBeenCalledTimes(1)
  })

  it('白名单 file.read（无 sessionId）与 file.search.cwd（无 session 上下文）不观测', async () => {
    const observeCwd = vi.fn()
    const { handler } = makeStubFileHandler({
      readFileFromWhitelist: vi.fn().mockResolvedValue({ content: 'x', truncated: false }),
      searchFilesInCwd: vi.fn().mockResolvedValue({ files: [], truncated: false }),
    }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.read', { path: '/home/user/.agents/skills/x/SKILL.md' }), WS)
    await handler.handleFileMessage(buildMsg('file.search.cwd', { cwd: '/repo' }), WS)
    expect(observeCwd).not.toHaveBeenCalled()
  })

  it('observe 先于 service 实际 IO（service 解析 cwd 即回调，零漏事件窗）；RPC 后续失败不影响观测已建立', async () => {
    const order: string[] = []
    const observeCwd = vi.fn(() => { order.push('observe') })
    const expandDir = vi.fn(async (_sid: string, _path: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      order.push('expand')
      throw new FileError('permission_denied', 'denied')
    })
    const { errors, handler } = makeStubFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 's1', path: 'locked' }), WS)
    expect(order).toEqual(['observe', 'expand'])
    expect(errors).toHaveLength(1)
  })

  it('service 解析失败（session_not_found）不回调 cwd → observeCwd 不调用', async () => {
    const observeCwd = vi.fn()
    const expandDir = vi.fn(async () => { throw new FileError('session_not_found', 'gone') })
    const { errors, handler } = makeStubFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 'sX', path: 'src' }), WS)
    expect(observeCwd).not.toHaveBeenCalled()
    expect(errors[0]?.code).toBe('session_not_found')
  })

  it('缺省（存量测试装配无 observeCwd）→ 不抛、行为不变', async () => {
    const { replies, handler } = makeStubFileHandler({ listTree: vi.fn().mockResolvedValue([{ path: 'a', name: 'a', type: 'file' }]) })
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 's1' }), WS)
    expect(replies[0]?.type).toBe('file.tree:result')
  })

  it('git.status service 回传 cwd → 调 observeCwd(sessionId, cwd)', async () => {
    const observeCwd = vi.fn()
    const status = vi.fn(async (_sid: string, onCwd?: (cwd: string) => void) => {
      onCwd?.('/work/repo')
      return { sessionId: 's1', isRepo: true, files: [], stagedCount: 0, unstagedCount: 0, hasConflict: false }
    })
    const reply = vi.fn()
    const handler = new GitMessageHandler({
      send: vi.fn(),
      sendError: vi.fn(),
      reply,
      sessionService: { getSummary: vi.fn() } as unknown as ConstructorParameters<typeof GitMessageHandler>[0]['sessionService'],
      gitService: { getStatus: status } as unknown as ConstructorParameters<typeof GitMessageHandler>[0]['gitService'],
      broadcastChangeSetInvalidated: vi.fn(),
      observeCwd,
    })
    await handler.handleGitMessage(buildMsg('git.status', { sessionId: 's1' }), WS)
    expect(observeCwd).toHaveBeenCalledWith('s1', '/work/repo')
    expect(status).toHaveBeenCalledWith('s1', expect.any(Function))
    expect(reply).toHaveBeenCalledTimes(1)
  })
})

// ── 冷读态段（原 cwd-observe-cold-session.test.ts）───────────────
// 覆盖：冷读态每 RPC 恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)；活跃态零
// scanPiSessions；会话不存在一次 scanPiSessions 判 not-found；index.ts 组合根接线。

const COLD_SID = 'cold-session-1'
const COLD_CWD = '/work/cold'
const ACTIVE_CWD = '/work/active'
const COLD_FILE = '/data/agent/sessions/cold-session-1.jsonl'

function sessionServiceMock(activeCwd: string | undefined): ISessionService {
  return { getSummary: () => (activeCwd === undefined ? undefined : { cwd: activeCwd }) } as unknown as ISessionService
}

function makeFileExecutor(): IFileExecutor {
  return {
    listDir: vi.fn().mockResolvedValue([]),
    stat: vi.fn().mockResolvedValue({ type: 'file', size: 5, mtimeMs: 1 }),
    readFile: vi.fn().mockResolvedValue(''),
    readFileBinary: vi.fn().mockResolvedValue(new Uint8Array()),
    isRegularFile: vi.fn().mockResolvedValue(true),
  }
}

function makeColdFileHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: Array<{ code: string }> = []
  const fileService = new FileService({
    sessionService: sessionServiceMock(activeCwd),
    executor: makeFileExecutor(),
  })
  const handler = new FileMessageHandler({
    fileService,
    observeCwd,
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, payload: payload as Record<string, unknown> })
    },
    sendError: (_ws: unknown, code: string) => {
      errors.push({ code })
    },
  } as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { handler, replies, errors }
}

function makeColdGitHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: Array<{ code: string }> = []
  const stateGetStatus = vi.fn(async (sessionId: string, cwd: string) => ({
    sessionId,
    cwd,
    isRepo: false,
    files: [],
    stagedCount: 0,
    unstagedCount: 0,
    hasConflict: false,
  }))
  const gitService = new GitService({
    sessionService: sessionServiceMock(activeCwd),
    executor: {} as IGitExecutor,
    stateService: { getStatus: stateGetStatus } as unknown as IGitStateService,
  })
  const handler = new GitMessageHandler({
    send: vi.fn(),
    sendError: (_ws: unknown, code: string) => {
      errors.push({ code })
    },
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, payload: payload as Record<string, unknown> })
    },
    sessionService: sessionServiceMock(activeCwd),
    gitService,
    broadcastChangeSetInvalidated: vi.fn(),
    observeCwd,
  } as unknown as ConstructorParameters<typeof GitMessageHandler>[0])
  return { handler, replies, errors, stateGetStatus }
}

beforeEach(() => {
  scanPiSessions.mockReset()
  scanPiSessions.mockReturnValue([{ id: COLD_SID, filePath: COLD_FILE, cwd: COLD_CWD }])
})

describe('observeCwd 冷读态单次解析（CA-4：一次 RPC 恰一次 scanPiSessions）', () => {
  it('冷读态 file.tree / file.tree.expand / file.read：每 RPC 恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)', async () => {
    const observeCwd = vi.fn()
    const { handler, replies } = makeColdFileHandler(undefined, observeCwd)

    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: COLD_SID }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(scanPiSessions).toHaveBeenCalledWith({ force: true })
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD]])

    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: COLD_SID, path: '' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(2)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD]])

    await handler.handleFileMessage(buildMsg('file.read', { sessionId: COLD_SID, path: 'a.ts' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(3)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD], [COLD_SID, COLD_CWD]])
    expect(replies.map((r) => r.type)).toEqual(['file.tree:result', 'file.tree.expand:result', 'file.read:result'])
  })

  it('冷读态 git.status：恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)，stateService 拿同一 cwd', async () => {
    const observeCwd = vi.fn()
    const { handler, replies, stateGetStatus } = makeColdGitHandler(undefined, observeCwd)
    await handler.handleGitMessage(buildMsg('git.status', { sessionId: COLD_SID }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD]])
    expect(stateGetStatus).toHaveBeenCalledWith(COLD_SID, COLD_CWD)
    expect(replies[0]?.type).toBe('git.status:result')
  })

  it('活跃态（内存活跃表命中）：零 scanPiSessions，observeCwd(sid, 活跃 cwd)', async () => {
    const observeCwd = vi.fn()
    const { handler } = makeColdFileHandler(ACTIVE_CWD, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 'active-1' }), WS)
    expect(scanPiSessions).not.toHaveBeenCalled()
    expect(observeCwd.mock.calls).toEqual([['active-1', ACTIVE_CWD]])
  })

  it('会话不存在（磁盘未命中）：一次 scanPiSessions 判定 not-found，不 observe、回 session_not_found', async () => {
    scanPiSessions.mockReturnValue([])
    const observeCwd = vi.fn()
    const { handler, errors } = makeColdFileHandler(undefined, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 'ghost-session' }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(observeCwd).not.toHaveBeenCalled()
    expect(errors[0]?.code).toBe('session_not_found')
  })

  it('index.ts 组合根接线：observeCwd 直接把 service 回传的 cwd 交给 cwdWatcher.observe（不再自行定位）', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(src).toContain('observeCwd: (sid, cwd) => cwdWatcher.observe(sid, cwd)')
    expect(src).not.toContain('createObserveCwd')
  })
})
