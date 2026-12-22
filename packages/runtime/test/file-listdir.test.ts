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
import { FILE_READ_BINARY_MAX_BYTES, LIST_DIR_MAX_ENTRIES, type DirListResult } from '@taiji/shared'
import { createHash } from 'node:crypto'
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

// ── FileService.readBinary 族（自同目录 file-readbinary.test.ts 并簇：同一 FileService/FileMessageHandler 装置，重名顶层标识符加 _m1）──
const SID_m1 = '11111111-2222-3333-4444-555555555555'
const CWD_m1 = '/tmp/proj'

/** executor 全 mock（readBinary 链触 stat/isRegularFile/readFileBinary）。 */
function makeExecutor_m1(
  over: Partial<Record<'stat' | 'readFileBinary' | 'isRegularFile', ReturnType<typeof vi.fn>>> = {},
) {
  return {
    stat: over.stat ?? vi.fn(),
    readFileBinary: over.readFileBinary ?? vi.fn(),
    isRegularFile: over.isRegularFile ?? vi.fn().mockResolvedValue(true),
  }
}

function svc_m1(executor: ReturnType<typeof makeExecutor_m1>, dataDir?: string): FileService {
  return new FileService({
    sessionService: {
      getSummary: vi.fn((id: string) => (id === SID_m1 ? { cwd: CWD_m1 } : undefined)),
    } as unknown as FileServiceOptions['sessionService'],
    executor: executor as unknown as IFileExecutor,
    dataDir,
  })
}

/** stat mock 便捷构造。 */
function statOk_m1(type: 'dir' | 'file', size = 1): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue({ type, size, mtimeMs: 0 })
}

function sha256_m1(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function bytesOf_m1(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

// ── 归属校验（F18）──────────────────────────────────────────────────────

describe('FileService.readBinary 归属校验', () => {
  it('cwd 树内绝对路径放行（不抛 out_of_scope）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf_m1('x')) })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/a.png`)).resolves.toMatchObject({ ok: true })
    expect(executor.readFileBinary).toHaveBeenCalledWith(`${CWD_m1}/a.png`)
  })

  it('相对路径按 session cwd resolve 后放行（markdown 相对资源形态，R10）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf_m1('x')) })
    await expect(svc_m1(executor).readBinary(SID_m1, 'assets/a.png')).resolves.toMatchObject({
      ok: true,
      path: `${CWD_m1}/assets/a.png`,
    })
  })

  it('~ 展开为绝对路径后按归属根判定（展开到 cwd/存储树外 → out_of_scope，非路径格式错误）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf_m1('x')) })
    // cwd = /tmp/proj，~ 无法构造落 cwd 树内的形态——此处验证 ~ 展开语义本身（展开后
    // 不在归属根 → out_of_scope 而非 invalid 路径错误）
    await expect(svc_m1(executor).readBinary(SID_m1, '~/etc/passwd')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  it('存储树域放行（dataDir 注入：<dataDir>/ext-sessions/<sid>/ 内）', async () => {
    const dataDir = '/tmp/fake-data'
    const executor = makeExecutor_m1({ stat: statOk_m1('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf_m1('x')) })
    const result = await svc_m1(executor, dataDir).readBinary(SID_m1, `${dataDir}/ext-sessions/${SID_m1}/artifacts/out.html`)
    expect(result.ok).toBe(true)
    expect(result.path).toBe(`${dataDir}/ext-sessions/${SID_m1}/artifacts/out.html`)
  })

  it('cwd 外且他 session 存储树 → out_of_scope（不触 readFileBinary）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file') })
    await expect(svc_m1(executor, '/tmp/fake-data').readBinary(SID_m1, '/etc/passwd')).rejects.toMatchObject({
      code: 'out_of_scope',
    })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('cwd 外且他 session 的存储树域 → out_of_scope（跨会话隔离）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file') })
    const otherSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    await expect(
      svc_m1(executor, '/tmp/fake-data').readBinary(SID_m1, `/tmp/fake-data/ext-sessions/${otherSid}/artifacts/a.png`),
    ).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  it('session 不存在 → session_not_found', async () => {
    const executor = makeExecutor_m1()
    await expect(svc_m1(executor).readBinary('nope', `${CWD_m1}/a.png`)).rejects.toMatchObject({
      code: 'session_not_found',
    })
  })
})

// ── 错误映射与正常读 ──────────────────────────────────────────────────

describe('FileService.readBinary 错误映射与正常读', () => {
  it('stat ENOENT → not_found', async () => {
    const e = new Error('ENOENT') as NodeJS.ErrnoException
    e.code = 'ENOENT'
    const executor = makeExecutor_m1({ stat: vi.fn().mockRejectedValue(e) })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/gone.png`)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('stat EACCES → permission_denied', async () => {
    const e = new Error('EACCES') as NodeJS.ErrnoException
    e.code = 'EACCES'
    const executor = makeExecutor_m1({ stat: vi.fn().mockRejectedValue(e) })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/locked.png`)).rejects.toMatchObject({
      code: 'permission_denied',
    })
  })

  it('目标为目录 → is_dir', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('dir') })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/dir`)).rejects.toMatchObject({ code: 'is_dir' })
  })

  it('非常规文件（FIFO：stat 两值归一归 file 而 isRegularFile false）→ is_unsupported，不触读', async () => {
    // F-05-1：open(FIFO) 阻塞至写方出现（RPC 永不回执），读前必须拒绝；
    // mock 锚定 executor.stat 归 'file' 而 isRegularFile=false 的形态（真 FIFO 行为由 real-io 用例承接）
    const executor = makeExecutor_m1({
      stat: statOk_m1('file', 0),
      isRegularFile: vi.fn().mockResolvedValue(false),
      readFileBinary: vi.fn(),
    })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/p.fifo`)).rejects.toMatchObject({
      code: 'is_unsupported',
    })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('IfChanged 共用同一形态门（共用 readBinaryBytes）→ is_unsupported', async () => {
    const executor = makeExecutor_m1({
      stat: statOk_m1('file', 0),
      isRegularFile: vi.fn().mockResolvedValue(false),
    })
    await expect(svc_m1(executor).readBinaryIfChanged(SID_m1, `${CWD_m1}/p.fifo`, 'a'.repeat(64))).rejects.toMatchObject({
      code: 'is_unsupported',
    })
  })

  it('超 FILE_READ_BINARY_MAX_BYTES → too_large（读取前拒绝，不发超限读）', async () => {
    const executor = makeExecutor_m1({ stat: statOk_m1('file', FILE_READ_BINARY_MAX_BYTES + 1) })
    await expect(svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/big.png`)).rejects.toMatchObject({ code: 'too_large' })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('恰达上限正常读（边界解除侧）', async () => {
    const payload = new Uint8Array(FILE_READ_BINARY_MAX_BYTES)
    payload[0] = 0x89
    const executor = makeExecutor_m1({ stat: statOk_m1('file', payload.byteLength), readFileBinary: vi.fn().mockResolvedValue(payload) })
    const result = await svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/edge.png`)
    expect(result.ok).toBe(true)
    expect(result.size).toBe(payload.byteLength)
    expect(result.sha256).toBe(sha256_m1(payload))
  })

  it('正常读：sha256/base64/size 与字节一致；非图片字节允许（登记取舍）', async () => {
    const html = new TextEncoder().encode('<html><body>artifact</body></html>')
    const executor = makeExecutor_m1({
      stat: statOk_m1('file', html.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(html),
    })
    const result = await svc_m1(executor).readBinary(SID_m1, `${CWD_m1}/page.html`)
    expect(result.ok).toBe(true)
    expect(result.path).toBe(`${CWD_m1}/page.html`)
    expect(result.size).toBe(html.byteLength)
    expect(result.sha256).toBe(sha256_m1(html))
    expect(Buffer.from(result.base64, 'base64').toString()).toBe('<html><body>artifact</body></html>')
  })

  it('read 二进制竞态 ENOENT → not_found / EACCES → permission_denied / 其他 → read_failed', async () => {
    const enoent = new Error('ENOENT') as NodeJS.ErrnoException
    enoent.code = 'ENOENT'
    const eacces = new Error('EACCES') as NodeJS.ErrnoException
    eacces.code = 'EACCES'
    const plain = new Error('boom')
    const mk = (err: Error) => makeExecutor_m1({ stat: statOk_m1('file'), readFileBinary: vi.fn().mockRejectedValue(err) })
    await expect(svc_m1(mk(enoent)).readBinary(SID_m1, `${CWD_m1}/a.png`)).rejects.toMatchObject({ code: 'not_found' })
    await expect(svc_m1(mk(eacces)).readBinary(SID_m1, `${CWD_m1}/a.png`)).rejects.toMatchObject({ code: 'permission_denied' })
    await expect(svc_m1(mk(plain)).readBinary(SID_m1, `${CWD_m1}/a.png`)).rejects.toMatchObject({ code: 'read_failed' })
  })
})

// ── IfChanged（F19）───────────────────────────────────────────────────

describe('FileService.readBinaryIfChanged 哈希短路', () => {
  it('哈希命中 → unchanged:true 无字节（零传输短路）', async () => {
    const payload = bytesOf_m1('stable-image')
    const executor = makeExecutor_m1({
      stat: statOk_m1('file', payload.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(payload),
    })
    const result = await svc_m1(executor).readBinaryIfChanged(SID_m1, `${CWD_m1}/a.png`, sha256_m1(payload))
    expect(result).toEqual({ ok: true, unchanged: true, sha256: sha256_m1(payload) })
    expect('base64' in result).toBe(false)
  })

  it('哈希未命中 → 全量返回（bytes + 新哈希）', async () => {
    const payload = bytesOf_m1('changed-image')
    const executor = makeExecutor_m1({
      stat: statOk_m1('file', payload.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(payload),
    })
    const staleHash = sha256_m1(bytesOf_m1('old-content'))
    const result = await svc_m1(executor).readBinaryIfChanged(SID_m1, `${CWD_m1}/a.png`, staleHash)
    expect(result.ok).toBe(true)
    expect(result.unchanged).toBe(false)
    if (!result.unchanged) {
      expect(result.sha256).toBe(sha256_m1(payload))
      expect(result.size).toBe(payload.byteLength)
      expect(Buffer.from(result.base64, 'base64').toString()).toBe('changed-image')
    }
  })

  it('非法哈希参数 → invalid_hash（读盘前拒绝，零 IO）', async () => {
    const executor = makeExecutor_m1()
    for (const bad of ['not-a-hash', sha256_m1(bytesOf_m1('x')).toUpperCase(), sha256_m1(bytesOf_m1('x')).slice(0, 63)]) {
      await expect(svc_m1(executor).readBinaryIfChanged(SID_m1, `${CWD_m1}/a.png`, bad)).rejects.toMatchObject({
        code: 'invalid_hash',
      })
    }
    expect(executor.stat).not.toHaveBeenCalled()
  })
})

// ── handler 接线 ─────────────────────────────────────────────────────

interface CapturedReply_m1 { // oe-exempt:20261216:test:handler mock 信封捕获形状，单用例局部非契约面
  id?: string
  type: string
  payload: unknown
}
interface CapturedError_m1 { // oe-exempt:20261216:test:handler mock 错误捕获形状，单用例局部非契约面
  code: string
  id?: string
}

/** mock ctx + 捕获 reply/error（范式同 file-listdir.test makeHandler_m1）。 */
function makeHandler_m1(fileService: { readBinary?: ReturnType<typeof vi.fn>; readBinaryIfChanged?: ReturnType<typeof vi.fn> }) {
  const replies: CapturedReply_m1[] = []
  const errors: CapturedError_m1[] = []
  const ws = {} as Parameters<FileMessageHandler['handleFileMessage']>[1]
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, _message: string, id: string | undefined) => {
      errors.push({ code, id })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ id, type, payload })
    }),
    fileService,
  }
  const handler = new FileMessageHandler(ctx as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
  return { replies, errors, handler, ws }
}

describe('FileMessageHandler readBinary 接线', () => {
  it('handles 清单登记两个新类型（route-coverage 由 handles 自动派生）', () => {
    const { handler } = makeHandler_m1({})
    expect(handler.handles).toContain('file.readBinary')
    expect(handler.handles).toContain('file.readBinaryIfChanged')
  })

  it('file.readBinary → reply file.readBinary:result', async () => {
    const result = { ok: true, path: `${CWD_m1}/a.png`, sha256: 'ab'.repeat(32), size: 4, base64: 'eA==' }
    const { handler, replies, ws } = makeHandler_m1({ readBinary: vi.fn().mockResolvedValue(result) })
    const msg = {
      type: 'file.readBinary',
      id: 'r1',
      payload: { sessionId: SID_m1, path: `${CWD_m1}/a.png` },
    } as unknown as ClientMessage
    await handler.handleFileMessage(msg, ws)
    expect(replies).toHaveLength(1)
    expect(replies[0]?.type).toBe('file.readBinary:result')
    expect(replies[0]?.id).toBe('r1')
    expect(replies[0]?.payload).toMatchObject({ ok: true, path: `${CWD_m1}/a.png` })
  })

  it('file.readBinaryIfChanged → reply 同名 result；错误 → error envelope 透传 code', async () => {
    const { handler, replies, errors, ws } = makeHandler_m1({
      readBinaryIfChanged: vi.fn()
        .mockResolvedValueOnce({ ok: true, unchanged: true, sha256: 'ab'.repeat(32) })
        .mockRejectedValueOnce(new FileError('invalid_hash', 'bad hash')),
    })
    const okMsg = {
      type: 'file.readBinaryIfChanged',
      id: 'r2',
      payload: { sessionId: SID_m1, path: `${CWD_m1}/a.png`, sha256: 'ab'.repeat(32) },
    } as unknown as ClientMessage
    await handler.handleFileMessage(okMsg, ws)
    expect(replies).toHaveLength(1)
    expect(replies[0]?.type).toBe('file.readBinaryIfChanged:result')
    expect(replies[0]?.payload).toMatchObject({ ok: true, unchanged: true })

    const badMsg = {
      type: 'file.readBinaryIfChanged',
      id: 'r3',
      payload: { sessionId: SID_m1, path: `${CWD_m1}/a.png`, sha256: 'zz' },
    } as unknown as ClientMessage
    await handler.handleFileMessage(badMsg, ws)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('invalid_hash')
  })
})
