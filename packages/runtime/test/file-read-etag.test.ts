/**
 * file.read etag 读链单测（realtime-file-refresh E5，preview 枝）。
 *
 * mock 型（fake executor，无真实 IO）：FileService.readFile / readFileFromWhitelist 的
 * etag 计算与 notModified 短路 + FileMessageHandler 的 ifNoneMatch 透传与回执字段。
 * etag = `${mtimeMs}-${size}` 双判据（fact-check I-08 / ARG-24 VS Code 同款）。
 *
 * 运行：cd packages/runtime && npx vitest run test/file-read-etag.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { FileService, type FileServiceOptions } from '../src/services/file-service.js'
import type { IFileExecutor } from '../src/services/ports/file-executor.js'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import type { ClientMessage } from '@taiji/shared'

const executor = { listDir: vi.fn(), stat: vi.fn(), readFile: vi.fn() }
const sessionService = { getSummary: vi.fn() }
const ALLOWED = ['/home/user/.agents/skills']

function svc(): FileService {
  return new FileService({
    sessionService: sessionService as unknown as FileServiceOptions['sessionService'],
    executor: executor as unknown as IFileExecutor,
    allowedReadDirs: ALLOWED,
  })
}

const WS = {} as never

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

function makeHandler(serviceOver: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const replies: Array<{ id: string; type: string; payload: Record<string, unknown> }> = []
  const errors: Array<{ id: string; code: string }> = []
  const handler = new FileMessageHandler({
    fileService: serviceOver as unknown as FileService,
    reply: (_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ id: id ?? '', type, payload: payload as Record<string, unknown> })
    },
    sendError: (_ws: unknown, code: string, _message: string, id: string | undefined) => {
      errors.push({ id: id ?? '', code })
    },
  } as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { replies, errors, handler }
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionService.getSummary.mockReturnValue({ cwd: '/repo' })
})

describe('FileService.readFile etag（E5）', () => {
  it('无 ifNoneMatch → 全量 content + etag = `${mtimeMs}-${size}`（形状向后兼容）', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 1234.5 })
    executor.readFile.mockResolvedValueOnce('file content')
    const result = await svc().readFile('s1', 'docs/a.md')
    expect(result).toEqual({ content: 'file content', truncated: false, etag: '1234.5-100' })
    expect(executor.readFile).toHaveBeenCalledTimes(1)
  })

  it('ifNoneMatch 命中 etag → notModified=true + content 空串 + etag 等于请求值，不执行 readFile（零成本）', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 1234.5 })
    const result = await svc().readFile('s1', 'docs/a.md', '1234.5-100')
    expect(result).toEqual({ content: '', truncated: false, etag: '1234.5-100', notModified: true })
    expect(executor.readFile).not.toHaveBeenCalled()
  })

  it('ifNoneMatch 未命中（mtime 变）→ 全量 content + 新 etag', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 9999 })
    executor.readFile.mockResolvedValueOnce('new content')
    const result = await svc().readFile('s1', 'docs/a.md', '1234.5-100')
    expect(result).toEqual({ content: 'new content', truncated: false, etag: '9999-100' })
  })

  it('ifNoneMatch 未命中（size 变）→ 全量 content + 新 etag（双判据之 size）', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 200, mtimeMs: 1234.5 })
    executor.readFile.mockResolvedValueOnce('grew')
    const result = await svc().readFile('s1', 'docs/a.md', '1234.5-100')
    expect(result).toEqual({ content: 'grew', truncated: false, etag: '1234.5-200' })
  })

  it('>1MB 截断路径同样带 etag', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 2_000_000, mtimeMs: 7 })
    executor.readFile.mockResolvedValueOnce('x'.repeat(2_000_000))
    const result = await svc().readFile('s1', 'docs/big.md')
    expect(result.truncated).toBe(true)
    expect(result.etag).toBe('7-2000000')
  })
})

describe('FileService.readFileFromWhitelist etag（E5 白名单路径）', () => {
  it('无 ifNoneMatch → 全量 content + etag', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 50, mtimeMs: 42 })
    executor.readFile.mockResolvedValueOnce('skill body')
    const result = await svc().readFileFromWhitelist('/home/user/.agents/skills/demo/SKILL.md')
    expect(result).toEqual({ content: 'skill body', truncated: false, etag: '42-50' })
  })

  it('ifNoneMatch 命中 → notModified 短路（不读内容）', async () => {
    executor.stat.mockResolvedValueOnce({ type: 'file', size: 50, mtimeMs: 42 })
    const result = await svc().readFileFromWhitelist('/home/user/.agents/skills/demo/SKILL.md', '42-50')
    expect(result).toEqual({ content: '', truncated: false, etag: '42-50', notModified: true })
    expect(executor.readFile).not.toHaveBeenCalled()
  })
})

describe('FileMessageHandler — file.read etag 透传', () => {
  it('请求 ifNoneMatch → 透传 service；回执带 etag / notModified', async () => {
    const readFile = vi.fn().mockResolvedValue({ content: '', truncated: false, etag: '1-2', notModified: true })
    const { replies, handler } = makeHandler({ readFile })
    await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'x/a.ts', ifNoneMatch: '1-2' }), WS)
    expect(readFile).toHaveBeenCalledWith('s1', 'x/a.ts', '1-2')
    expect(replies[0]?.payload).toMatchObject({ content: '', path: 'x/a.ts', etag: '1-2', notModified: true })
  })

  it('无 ifNoneMatch → service 收 undefined；回执 etag 照带（消费方按可选字段处理）', async () => {
    const readFile = vi.fn().mockResolvedValue({ content: 'hello', truncated: false, etag: '3-4' })
    const { replies, handler } = makeHandler({ readFile })
    await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'x/a.ts' }), WS)
    expect(readFile).toHaveBeenCalledWith('s1', 'x/a.ts', undefined)
    expect(replies[0]?.payload).toMatchObject({ content: 'hello', path: 'x/a.ts', etag: '3-4' })
  })

  it('白名单路（无 sessionId）：ifNoneMatch 透传 readFileFromWhitelist', async () => {
    const readFileFromWhitelist = vi.fn().mockResolvedValue({ content: 'skill', truncated: false, etag: '5-6', notModified: true })
    const { replies, handler } = makeHandler({ readFileFromWhitelist })
    await handler.handleFileMessage(buildMsg('file.read', { path: '/home/user/.agents/skills/demo/SKILL.md', ifNoneMatch: '5-6' }), WS)
    expect(readFileFromWhitelist).toHaveBeenCalledWith('/home/user/.agents/skills/demo/SKILL.md', '5-6')
    expect(replies[0]?.payload).toMatchObject({ notModified: true, etag: '5-6' })
  })
})
