/**
 * cwd 观测挂点单测（realtime-file-refresh 设计实体 E4）：file.tree / file.tree.expand / file.read
 * （带 sessionId）/ git.status 的 handler 通过 service 回调收到已解析的 cwd，再调
 * `ctx.observeCwd(sessionId, cwd)`（组合根注入，可选）——挂点不自行定位 session→cwd
 * （冷读态单次 scanPiSessions，见 cwd-observe-cold-session.test.ts）。
 *
 * mock 型：fileService / gitService / sessionService 全替身，断言挂点调用次数与参数、cwd 回调
 * 时机（真实 IO 之前）、缺省装配零变化。不含真实 fs（handler 层无 IO）。
 *
 * 运行：cd packages/runtime && npx vitest run test/cwd-observe-hook.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { ClientMessage } from '@taiji/shared'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import { GitMessageHandler } from '../src/transport/git-message-handler.js'
import { FileError } from '../src/services/file-error.js'

type CapturedReply = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

function makeFileHandler(fileServiceMethods: Record<string, ReturnType<typeof vi.fn>>, observeCwd?: ReturnType<typeof vi.fn>) {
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
    const { handler } = makeFileHandler({ listTree, expandDir, readFile }, observeCwd)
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
    const { handler } = makeFileHandler({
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
    const { errors, handler } = makeFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 's1', path: 'locked' }), WS)
    expect(order).toEqual(['observe', 'expand'])
    expect(errors).toHaveLength(1)
  })

  it('service 解析失败（session_not_found）不回调 cwd → observeCwd 不调用', async () => {
    const observeCwd = vi.fn()
    const expandDir = vi.fn(async () => { throw new FileError('session_not_found', 'gone') })
    const { errors, handler } = makeFileHandler({ expandDir }, observeCwd)
    await handler.handleFileMessage(buildMsg('file.tree.expand', { sessionId: 'sX', path: 'src' }), WS)
    expect(observeCwd).not.toHaveBeenCalled()
    expect(errors[0]?.code).toBe('session_not_found')
  })

  it('缺省（存量测试装配无 observeCwd）→ 不抛、行为不变', async () => {
    const { replies, handler } = makeFileHandler({ listTree: vi.fn().mockResolvedValue([{ path: 'a', name: 'a', type: 'file' }]) })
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
