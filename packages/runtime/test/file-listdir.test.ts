/**
 * file.listDir 契约单测（remote-host-parity F4，LD1–LD5 的 mock 层承接）。
 *
 * 只测 mock 型逻辑（TEST-STRATEGY「新写测试判据」：executor 全 mock，无真 IO）：
 * - 路径归一：~ 展开 / resolve 归一（尾斜杠、.、.. 段）/ 相对与空路径拒绝（invalid_path）
 * - 错误映射：stat ENOENT → not_found / EACCES → permission_denied / 非目录 →
 *   not_a_directory / readdir 竞态 ENOTDIR → not_a_directory / 未分类 → read_failed
 * - 截断：超 LIST_DIR_MAX_ENTRIES → 前 N 条 + truncated:true；未超 → false
 * - handler 接线：分派 → reply 'file.listDir:result' / FileError → error envelope
 *
 * 真实 IO 行为（隐藏目录、symlink 不 follow、坏链接跳过、chmod 000 解除）由
 * test/file-listdir-real-io.test.ts（TAIJI_TEST_INTEGRATION 门控）承接。
 *
 * 运行：cd packages/runtime && pnpm vitest run test/file-listdir.test.ts
 */
import { LIST_DIR_MAX_ENTRIES, type DirListResult } from '@taiji/shared'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FileError } from '../src/services/file-error.js'
import { FileService, type FileServiceOptions } from '../src/services/file-service.js'
import type { FsEntry, IFileExecutor } from '../src/services/ports/file-executor.js'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import type { ClientMessage } from '@taiji/shared'

/** executor 全 mock（含 stat / listDir / readFile；本文件只触前两者）。 */
function makeExecutor(over: Partial<Record<'stat' | 'listDir' | 'readFile', ReturnType<typeof vi.fn>>> = {}) {
  return {
    stat: over.stat ?? vi.fn(),
    listDir: over.listDir ?? vi.fn(),
    readFile: over.readFile ?? vi.fn(),
  }
}

function svc(executor: ReturnType<typeof makeExecutor>): FileService {
  return new FileService({
    sessionService: { getSummary: vi.fn() } as unknown as FileServiceOptions['sessionService'],
    executor: executor as unknown as IFileExecutor,
  })
}

/** stat mock 便捷构造：type + size + mtimeMs（listDir 链只消费 type）。 */
function statOk(type: 'dir' | 'file'): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue({ type, size: 1, mtimeMs: 0 })
}

/** errno 形态的 fs 错误（callFs 按 .code 分类）。 */
function fsErr(code: string): Error {
  const e = new Error(code)
  ;(e as NodeJS.ErrnoException).code = code
  return e
}

function entriesOf(...names: Array<[string, 'dir' | 'file', number?]>): FsEntry[] {
  return names.map(([name, type, size]) => (size === undefined ? { name, type } : { name, type, size }))
}

// ── 路径归一 ─────────────────────────────────────────────────────────────

describe('FileService.listDir 路径归一', () => {
  it('~ 展开为家目录绝对路径后再触 executor（~/proj）', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockResolvedValue([]) })
    await svc(executor).listDir('~/proj')
    expect(executor.stat).toHaveBeenCalledWith(join(homedir(), 'proj'))
    expect(executor.listDir).toHaveBeenCalledWith(join(homedir(), 'proj'))
  })

  it('尾斜杠 / ./ .. 段 resolve 归一（/tmp/x/ → /tmp/x；/tmp/a/../b → /tmp/b）', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockResolvedValue([]) })
    await svc(executor).listDir('/tmp/listdir-x/')
    expect(executor.listDir).toHaveBeenCalledWith('/tmp/listdir-x')
    await svc(executor).listDir('/tmp/listdir-a/../listdir-b')
    expect(executor.listDir).toHaveBeenCalledWith('/tmp/listdir-b')
  })

  it('相对路径拒绝（invalid_path），executor 零触达', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn() })
    await expect(svc(executor).listDir('src/utils')).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(svc(executor).listDir('./src')).rejects.toMatchObject({ code: 'invalid_path' })
    expect(executor.stat).not.toHaveBeenCalled()
    expect(executor.listDir).not.toHaveBeenCalled()
  })

  it('空路径 / 纯空白拒绝（invalid_path）', async () => {
    const executor = makeExecutor()
    await expect(svc(executor).listDir('')).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(svc(executor).listDir('   ')).rejects.toMatchObject({ code: 'invalid_path' })
    expect(executor.stat).not.toHaveBeenCalled()
  })

  it('reply path = 归一后绝对路径（~ 已展开，浏览器导航续传用）', async () => {
    const executor = makeExecutor({
      stat: statOk('dir'),
      listDir: vi.fn().mockResolvedValue(entriesOf(['a.txt', 'file', 10])),
    })
    const result = await svc(executor).listDir('~/proj/sub/')
    expect(result.path).toBe(resolvePath(join(homedir(), 'proj/sub')))
    expect(result.entries).toEqual([{ name: 'a.txt', type: 'file', size: 10 }])
  })
})

// ── 错误映射（契约五码）─────────────────────────────────────────────────

describe('FileService.listDir 错误映射', () => {
  it('stat ENOENT → not_found', async () => {
    const executor = makeExecutor({ stat: vi.fn().mockRejectedValue(fsErr('ENOENT')) })
    await expect(svc(executor).listDir('/tmp/listdir-missing')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('stat EACCES → permission_denied', async () => {
    const executor = makeExecutor({ stat: vi.fn().mockRejectedValue(fsErr('EACCES')) })
    await expect(svc(executor).listDir('/tmp/listdir-denied')).rejects.toMatchObject({ code: 'permission_denied' })
  })

  it('目标不是目录（stat type=file）→ not_a_directory，不触 readdir', async () => {
    const executor = makeExecutor({ stat: statOk('file'), listDir: vi.fn() })
    await expect(svc(executor).listDir('/tmp/listdir-file.txt')).rejects.toMatchObject({ code: 'not_a_directory' })
    expect(executor.listDir).not.toHaveBeenCalled()
  })

  it('readdir EACCES（stat 通过后的权限竞态）→ permission_denied', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockRejectedValue(fsErr('EACCES')) })
    await expect(svc(executor).listDir('/tmp/listdir-race')).rejects.toMatchObject({ code: 'permission_denied' })
  })

  it('readdir 竞态 ENOTDIR（stat 与 readdir 之间目标被替换为文件）→ not_a_directory', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockRejectedValue(fsErr('ENOTDIR')) })
    await expect(svc(executor).listDir('/tmp/listdir-race2')).rejects.toMatchObject({ code: 'not_a_directory' })
  })

  it('未分类 readdir 错误（EIO）→ read_failed（契约五码内显式失败）', async () => {
    const executor = makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockRejectedValue(fsErr('EIO')) })
    await expect(svc(executor).listDir('/tmp/listdir-eio')).rejects.toMatchObject({ code: 'read_failed' })
  })
})

// ── 截断（LIST_DIR_MAX_ENTRIES）─────────────────────────────────────────

describe('FileService.listDir 截断', () => {
  function dirWith(n: number): ReturnType<typeof makeExecutor> {
    const entries: FsEntry[] = Array.from({ length: n }, (_, i) => ({ name: `f${i}.txt`, type: 'file' as const, size: i }))
    return makeExecutor({ stat: statOk('dir'), listDir: vi.fn().mockResolvedValue(entries) })
  }

  it(`超限（${LIST_DIR_MAX_ENTRIES + 1} 条）→ 前 ${LIST_DIR_MAX_ENTRIES} 条 + truncated:true`, async () => {
    const result = await svc(dirWith(LIST_DIR_MAX_ENTRIES + 1)).listDir('/tmp/listdir-big')
    expect(result.entries).toHaveLength(LIST_DIR_MAX_ENTRIES)
    expect(result.truncated).toBe(true)
  })

  it(`恰达上限（${LIST_DIR_MAX_ENTRIES} 条）→ truncated:false（不误报截断）`, async () => {
    const result = await svc(dirWith(LIST_DIR_MAX_ENTRIES)).listDir('/tmp/listdir-exact')
    expect(result.entries).toHaveLength(LIST_DIR_MAX_ENTRIES)
    expect(result.truncated).toBe(false)
  })

  it('上限内小目录 → truncated:false，无文件内容字段（entries 只含 name/type/size）', async () => {
    const executor = makeExecutor({
      stat: statOk('dir'),
      listDir: vi.fn().mockResolvedValue(entriesOf(['src', 'dir'], ['README.md', 'file', 500])),
    })
    const result = await svc(executor).listDir('/tmp/listdir-small')
    expect(result.truncated).toBe(false)
    for (const entry of result.entries) {
      expect(Object.keys(entry).every((k) => ['name', 'type', 'size'].includes(k))).toBe(true)
    }
  })

  it('上限常量锚定 2000（shared SSOT，漂移即红）', () => {
    expect(LIST_DIR_MAX_ENTRIES).toBe(2000)
  })
})

// ── handler 接线（FileMessageHandler）───────────────────────────────────

interface CapturedReply {  // oe-exempt:20261216:test:handler mock 信封捕获形状，单用例局部非契约面
  id: string | undefined
  type: string
  payload: Record<string, unknown>
}
interface CapturedError {  // oe-exempt:20261216:test:handler mock 错误捕获形状，单用例局部非契约面
  code: string
  id: string | undefined
}

/** mock ctx + 捕获 reply/error（范式同 git-file-bundle makeHandler）。 */
function makeHandler(fileService: { listDir: ReturnType<typeof vi.fn> }) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, _message: string, id: string | undefined) => {
      errors.push({ code, id })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    fileService,
  }
  const handler = new FileMessageHandler(ctx as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { replies, errors, handler }
}

function listDirMsg(path: string, id = 'm-ld'): ClientMessage {
  return { type: 'file.listDir', id, payload: { path } } as unknown as ClientMessage
}

describe('FileMessageHandler file.listDir 接线', () => {
  it('handles 清单认领 file.listDir（路由由 handles 派生，漏登记 = route-coverage 红）', () => {
    const { handler } = makeHandler({ listDir: vi.fn() })
    expect(handler.handles).toContain('file.listDir')
  })

  it('成功 → reply file.listDir:result，payload 整体透传 service 结果', async () => {
    const result: DirListResult = { path: '/tmp/listdir-h', entries: [{ name: 'a', type: 'dir' }], truncated: false }
    const { replies, handler } = makeHandler({ listDir: vi.fn().mockResolvedValue(result) })
    await handler.handleFileMessage(listDirMsg('/tmp/listdir-h'), {} as never)
    expect(replies).toEqual([{ id: 'm-ld', type: 'file.listDir:result', payload: result }])
  })

  it('FileError invalid_path → error envelope 携带该 code（非 file_failed 兜底）', async () => {
    const { errors, handler } = makeHandler({
      listDir: vi.fn().mockRejectedValue(new FileError('invalid_path', '相对路径')),
    })
    await handler.handleFileMessage(listDirMsg('relative/path'), {} as never)
    expect(errors).toEqual([{ code: 'invalid_path', id: 'm-ld' }])
  })
})
