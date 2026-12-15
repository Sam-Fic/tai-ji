/**
 * cwd 观测挂点冷读态单次解析单测（realtime-file-refresh E4；consistency-attack CA-4）。
 *
 * mock 型（零真实 fs 写删）：file / git 域读 RPC 的 cwd 由 service 解析后经回调回传 handler →
 * `ctx.observeCwd(sessionId, cwd)`；handler 不再自行定位一次 session→cwd——冷读态（内存活跃
 * 表未命中）每次 file.tree / file.tree.expand / file.read / git.status 恰一次
 * `scanPiSessions({ force: true })` 全扫（修复前 observeCwd 挂点 + service 各解析一次 = 2 次）。
 *
 * 覆盖：
 * - 冷读态 file.tree / file.tree.expand / file.read：每 RPC 恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)
 * - 冷读态 git.status：恰一次 scanPiSessions + observeCwd(sid, 磁盘 cwd)
 * - 活跃态：零 scanPiSessions（第一级内存活跃表命中）+ observeCwd(sid, 活跃 cwd)
 * - 会话不存在：一次 scanPiSessions（判定 not-found 所需），不 observe、回 session_not_found
 * - index.ts 组合根接线：observeCwd 直接把 service 回传的 cwd 交给 cwdWatcher.observe
 *
 * 运行：cd packages/runtime && npx vitest run test/cwd-observe-cold-session.test.ts
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ClientMessage } from '@taiji/shared'

const { scanPiSessions } = vi.hoisted(() => ({ scanPiSessions: vi.fn() }))

vi.mock('../src/infra/pi/session-file-utils.js', () => ({ scanPiSessions }))

import { FileService } from '../src/services/file-service.js'
import { GitService } from '../src/services/git-service.js'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import { GitMessageHandler } from '../src/transport/git-message-handler.js'
import type { IFileExecutor } from '../src/services/ports/file-executor.js'
import type { IGitExecutor } from '../src/services/ports/git-executor.js'
import type { IGitStateService } from '../src/services/ports/git-state.js'
import type { ISessionService } from '../src/interfaces.js'

const WS = {} as never
const COLD_SID = 'cold-session-1'
const COLD_CWD = '/work/cold'
const ACTIVE_CWD = '/work/active'
const COLD_FILE = '/data/agent/sessions/cold-session-1.jsonl'

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

function sessionServiceMock(activeCwd: string | undefined): ISessionService {
  return { getSummary: () => (activeCwd === undefined ? undefined : { cwd: activeCwd }) } as unknown as ISessionService
}

function makeFileExecutor(): IFileExecutor {
  return {
    listDir: vi.fn().mockResolvedValue([]),
    stat: vi.fn().mockResolvedValue({ type: 'file', size: 5, mtimeMs: 1 }),
    readFile: vi.fn().mockResolvedValue(''),
  }
}

function makeFileHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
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

function makeGitHandler(activeCwd: string | undefined, observeCwd: ReturnType<typeof vi.fn>) {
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
    const { handler, replies } = makeFileHandler(undefined, observeCwd)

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
    const { handler, replies, stateGetStatus } = makeGitHandler(undefined, observeCwd)
    await handler.handleGitMessage(buildMsg('git.status', { sessionId: COLD_SID }), WS)
    expect(scanPiSessions).toHaveBeenCalledTimes(1)
    expect(observeCwd.mock.calls).toEqual([[COLD_SID, COLD_CWD]])
    expect(stateGetStatus).toHaveBeenCalledWith(COLD_SID, COLD_CWD)
    expect(replies[0]?.type).toBe('git.status:result')
  })

  it('活跃态（内存活跃表命中）：零 scanPiSessions，observeCwd(sid, 活跃 cwd)', async () => {
    const observeCwd = vi.fn()
    const { handler } = makeFileHandler(ACTIVE_CWD, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree', { sessionId: 'active-1' }), WS)
    expect(scanPiSessions).not.toHaveBeenCalled()
    expect(observeCwd.mock.calls).toEqual([['active-1', ACTIVE_CWD]])
  })

  it('会话不存在（磁盘未命中）：一次 scanPiSessions 判定 not-found，不 observe、回 session_not_found', async () => {
    scanPiSessions.mockReturnValue([])
    const observeCwd = vi.fn()
    const { handler, errors } = makeFileHandler(undefined, observeCwd)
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
