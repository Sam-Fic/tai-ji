/**
 * file.readBinary / file.readBinaryIfChanged 契约单测（remote-host-parity F18/F19，IMG1/IMG2
 * 的 mock 层承接）。
 *
 * 只测 mock 型逻辑（TEST-STRATEGY「新写测试判据」：executor 全 mock，无真 IO）：
 * - 归属校验（F18）：cwd 树内放行 / 存储树域放行 / 两支皆外 → out_of_scope（不触 stat/read）
 * - 错误映射：stat ENOENT → not_found / EACCES → permission_denied / 目录 → is_dir /
 *   超限 → too_large（读取前拒绝）/ read 二进制失败分类 / 未分类 → read_failed
 * - 正常读：base64/sha256/size 与字节一致；非图片字节（HTML）允许（登记取舍）
 * - IfChanged（F19）：同哈希 → unchanged:true 无字节 / 异哈希 → 全量 / 非法哈希 →
 *   invalid_hash（读盘前拒绝，零 IO）
 * - handler 接线：分派 → reply 'file.readBinary:result' / 'file.readBinaryIfChanged:result'
 *   / FileError → error envelope（code 透传）
 *
 * 真实 IO 行为（归属根 realpath 归一、边界字节文件、存储树域实际路径）由
 * test/file-readbinary-real-io.test.ts（TAIJI_TEST_INTEGRATION 门控）承接。
 *
 * 运行：cd packages/runtime && pnpm vitest run test/file-readbinary.test.ts
 */
import { FILE_READ_BINARY_MAX_BYTES } from '@taiji/shared'
import type { ClientMessage } from '@taiji/shared'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { FileError } from '../src/services/file-error.js'
import { FileService, type FileServiceOptions } from '../src/services/file-service.js'
import type { IFileExecutor } from '../src/services/ports/file-executor.js'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'

const SID = '11111111-2222-3333-4444-555555555555'
const CWD = '/tmp/proj'

/** executor 全 mock（readBinary 链触 stat/isRegularFile/readFileBinary）。 */
function makeExecutor(
  over: Partial<Record<'stat' | 'readFileBinary' | 'isRegularFile', ReturnType<typeof vi.fn>>> = {},
) {
  return {
    stat: over.stat ?? vi.fn(),
    readFileBinary: over.readFileBinary ?? vi.fn(),
    isRegularFile: over.isRegularFile ?? vi.fn().mockResolvedValue(true),
  }
}

function svc(executor: ReturnType<typeof makeExecutor>, dataDir?: string): FileService {
  return new FileService({
    sessionService: {
      getSummary: vi.fn((id: string) => (id === SID ? { cwd: CWD } : undefined)),
    } as unknown as FileServiceOptions['sessionService'],
    executor: executor as unknown as IFileExecutor,
    dataDir,
  })
}

/** stat mock 便捷构造。 */
function statOk(type: 'dir' | 'file', size = 1): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue({ type, size, mtimeMs: 0 })
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function bytesOf(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

// ── 归属校验（F18）──────────────────────────────────────────────────────

describe('FileService.readBinary 归属校验', () => {
  it('cwd 树内绝对路径放行（不抛 out_of_scope）', async () => {
    const executor = makeExecutor({ stat: statOk('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf('x')) })
    await expect(svc(executor).readBinary(SID, `${CWD}/a.png`)).resolves.toMatchObject({ ok: true })
    expect(executor.readFileBinary).toHaveBeenCalledWith(`${CWD}/a.png`)
  })

  it('相对路径按 session cwd resolve 后放行（markdown 相对资源形态，R10）', async () => {
    const executor = makeExecutor({ stat: statOk('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf('x')) })
    await expect(svc(executor).readBinary(SID, 'assets/a.png')).resolves.toMatchObject({
      ok: true,
      path: `${CWD}/assets/a.png`,
    })
  })

  it('~ 展开为绝对路径后按归属根判定（展开到 cwd/存储树外 → out_of_scope，非路径格式错误）', async () => {
    const executor = makeExecutor({ stat: statOk('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf('x')) })
    // cwd = /tmp/proj，~ 无法构造落 cwd 树内的形态——此处验证 ~ 展开语义本身（展开后
    // 不在归属根 → out_of_scope 而非 invalid 路径错误）
    await expect(svc(executor).readBinary(SID, '~/etc/passwd')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  it('存储树域放行（dataDir 注入：<dataDir>/ext-sessions/<sid>/ 内）', async () => {
    const dataDir = '/tmp/fake-data'
    const executor = makeExecutor({ stat: statOk('file'), readFileBinary: vi.fn().mockResolvedValue(bytesOf('x')) })
    const result = await svc(executor, dataDir).readBinary(SID, `${dataDir}/ext-sessions/${SID}/artifacts/out.html`)
    expect(result.ok).toBe(true)
    expect(result.path).toBe(`${dataDir}/ext-sessions/${SID}/artifacts/out.html`)
  })

  it('cwd 外且他 session 存储树 → out_of_scope（不触 readFileBinary）', async () => {
    const executor = makeExecutor({ stat: statOk('file') })
    await expect(svc(executor, '/tmp/fake-data').readBinary(SID, '/etc/passwd')).rejects.toMatchObject({
      code: 'out_of_scope',
    })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('cwd 外且他 session 的存储树域 → out_of_scope（跨会话隔离）', async () => {
    const executor = makeExecutor({ stat: statOk('file') })
    const otherSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    await expect(
      svc(executor, '/tmp/fake-data').readBinary(SID, `/tmp/fake-data/ext-sessions/${otherSid}/artifacts/a.png`),
    ).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  it('session 不存在 → session_not_found', async () => {
    const executor = makeExecutor()
    await expect(svc(executor).readBinary('nope', `${CWD}/a.png`)).rejects.toMatchObject({
      code: 'session_not_found',
    })
  })
})

// ── 错误映射与正常读 ──────────────────────────────────────────────────

describe('FileService.readBinary 错误映射与正常读', () => {
  it('stat ENOENT → not_found', async () => {
    const e = new Error('ENOENT') as NodeJS.ErrnoException
    e.code = 'ENOENT'
    const executor = makeExecutor({ stat: vi.fn().mockRejectedValue(e) })
    await expect(svc(executor).readBinary(SID, `${CWD}/gone.png`)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('stat EACCES → permission_denied', async () => {
    const e = new Error('EACCES') as NodeJS.ErrnoException
    e.code = 'EACCES'
    const executor = makeExecutor({ stat: vi.fn().mockRejectedValue(e) })
    await expect(svc(executor).readBinary(SID, `${CWD}/locked.png`)).rejects.toMatchObject({
      code: 'permission_denied',
    })
  })

  it('目标为目录 → is_dir', async () => {
    const executor = makeExecutor({ stat: statOk('dir') })
    await expect(svc(executor).readBinary(SID, `${CWD}/dir`)).rejects.toMatchObject({ code: 'is_dir' })
  })

  it('非常规文件（FIFO：stat 两值归一归 file 而 isRegularFile false）→ is_unsupported，不触读', async () => {
    // F-05-1：open(FIFO) 阻塞至写方出现（RPC 永不回执），读前必须拒绝；
    // mock 锚定 executor.stat 归 'file' 而 isRegularFile=false 的形态（真 FIFO 行为由 real-io 用例承接）
    const executor = makeExecutor({
      stat: statOk('file', 0),
      isRegularFile: vi.fn().mockResolvedValue(false),
      readFileBinary: vi.fn(),
    })
    await expect(svc(executor).readBinary(SID, `${CWD}/p.fifo`)).rejects.toMatchObject({
      code: 'is_unsupported',
    })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('IfChanged 共用同一形态门（共用 readBinaryBytes）→ is_unsupported', async () => {
    const executor = makeExecutor({
      stat: statOk('file', 0),
      isRegularFile: vi.fn().mockResolvedValue(false),
    })
    await expect(svc(executor).readBinaryIfChanged(SID, `${CWD}/p.fifo`, 'a'.repeat(64))).rejects.toMatchObject({
      code: 'is_unsupported',
    })
  })

  it('超 FILE_READ_BINARY_MAX_BYTES → too_large（读取前拒绝，不发超限读）', async () => {
    const executor = makeExecutor({ stat: statOk('file', FILE_READ_BINARY_MAX_BYTES + 1) })
    await expect(svc(executor).readBinary(SID, `${CWD}/big.png`)).rejects.toMatchObject({ code: 'too_large' })
    expect(executor.readFileBinary).not.toHaveBeenCalled()
  })

  it('恰达上限正常读（边界解除侧）', async () => {
    const payload = new Uint8Array(FILE_READ_BINARY_MAX_BYTES)
    payload[0] = 0x89
    const executor = makeExecutor({ stat: statOk('file', payload.byteLength), readFileBinary: vi.fn().mockResolvedValue(payload) })
    const result = await svc(executor).readBinary(SID, `${CWD}/edge.png`)
    expect(result.ok).toBe(true)
    expect(result.size).toBe(payload.byteLength)
    expect(result.sha256).toBe(sha256(payload))
  })

  it('正常读：sha256/base64/size 与字节一致；非图片字节允许（登记取舍）', async () => {
    const html = new TextEncoder().encode('<html><body>artifact</body></html>')
    const executor = makeExecutor({
      stat: statOk('file', html.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(html),
    })
    const result = await svc(executor).readBinary(SID, `${CWD}/page.html`)
    expect(result.ok).toBe(true)
    expect(result.path).toBe(`${CWD}/page.html`)
    expect(result.size).toBe(html.byteLength)
    expect(result.sha256).toBe(sha256(html))
    expect(Buffer.from(result.base64, 'base64').toString()).toBe('<html><body>artifact</body></html>')
  })

  it('read 二进制竞态 ENOENT → not_found / EACCES → permission_denied / 其他 → read_failed', async () => {
    const enoent = new Error('ENOENT') as NodeJS.ErrnoException
    enoent.code = 'ENOENT'
    const eacces = new Error('EACCES') as NodeJS.ErrnoException
    eacces.code = 'EACCES'
    const plain = new Error('boom')
    const mk = (err: Error) => makeExecutor({ stat: statOk('file'), readFileBinary: vi.fn().mockRejectedValue(err) })
    await expect(svc(mk(enoent)).readBinary(SID, `${CWD}/a.png`)).rejects.toMatchObject({ code: 'not_found' })
    await expect(svc(mk(eacces)).readBinary(SID, `${CWD}/a.png`)).rejects.toMatchObject({ code: 'permission_denied' })
    await expect(svc(mk(plain)).readBinary(SID, `${CWD}/a.png`)).rejects.toMatchObject({ code: 'read_failed' })
  })
})

// ── IfChanged（F19）───────────────────────────────────────────────────

describe('FileService.readBinaryIfChanged 哈希短路', () => {
  it('哈希命中 → unchanged:true 无字节（零传输短路）', async () => {
    const payload = bytesOf('stable-image')
    const executor = makeExecutor({
      stat: statOk('file', payload.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(payload),
    })
    const result = await svc(executor).readBinaryIfChanged(SID, `${CWD}/a.png`, sha256(payload))
    expect(result).toEqual({ ok: true, unchanged: true, sha256: sha256(payload) })
    expect('base64' in result).toBe(false)
  })

  it('哈希未命中 → 全量返回（bytes + 新哈希）', async () => {
    const payload = bytesOf('changed-image')
    const executor = makeExecutor({
      stat: statOk('file', payload.byteLength),
      readFileBinary: vi.fn().mockResolvedValue(payload),
    })
    const staleHash = sha256(bytesOf('old-content'))
    const result = await svc(executor).readBinaryIfChanged(SID, `${CWD}/a.png`, staleHash)
    expect(result.ok).toBe(true)
    expect(result.unchanged).toBe(false)
    if (!result.unchanged) {
      expect(result.sha256).toBe(sha256(payload))
      expect(result.size).toBe(payload.byteLength)
      expect(Buffer.from(result.base64, 'base64').toString()).toBe('changed-image')
    }
  })

  it('非法哈希参数 → invalid_hash（读盘前拒绝，零 IO）', async () => {
    const executor = makeExecutor()
    for (const bad of ['not-a-hash', sha256(bytesOf('x')).toUpperCase(), sha256(bytesOf('x')).slice(0, 63)]) {
      await expect(svc(executor).readBinaryIfChanged(SID, `${CWD}/a.png`, bad)).rejects.toMatchObject({
        code: 'invalid_hash',
      })
    }
    expect(executor.stat).not.toHaveBeenCalled()
  })
})

// ── handler 接线 ─────────────────────────────────────────────────────

// ── handler 接线 ─────────────────────────────────────────────────────

interface CapturedReply { // oe-exempt:20261216:test:handler mock 信封捕获形状，单用例局部非契约面
  id?: string
  type: string
  payload: unknown
}
interface CapturedError { // oe-exempt:20261216:test:handler mock 错误捕获形状，单用例局部非契约面
  code: string
  id?: string
}

/** mock ctx + 捕获 reply/error（范式同 file-listdir.test makeHandler）。 */
function makeHandler(fileService: { readBinary?: ReturnType<typeof vi.fn>; readBinaryIfChanged?: ReturnType<typeof vi.fn> }) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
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
    const { handler } = makeHandler({})
    expect(handler.handles).toContain('file.readBinary')
    expect(handler.handles).toContain('file.readBinaryIfChanged')
  })

  it('file.readBinary → reply file.readBinary:result', async () => {
    const result = { ok: true, path: `${CWD}/a.png`, sha256: 'ab'.repeat(32), size: 4, base64: 'eA==' }
    const { handler, replies, ws } = makeHandler({ readBinary: vi.fn().mockResolvedValue(result) })
    const msg = {
      type: 'file.readBinary',
      id: 'r1',
      payload: { sessionId: SID, path: `${CWD}/a.png` },
    } as unknown as ClientMessage
    await handler.handleFileMessage(msg, ws)
    expect(replies).toHaveLength(1)
    expect(replies[0]?.type).toBe('file.readBinary:result')
    expect(replies[0]?.id).toBe('r1')
    expect(replies[0]?.payload).toMatchObject({ ok: true, path: `${CWD}/a.png` })
  })

  it('file.readBinaryIfChanged → reply 同名 result；错误 → error envelope 透传 code', async () => {
    const { handler, replies, errors, ws } = makeHandler({
      readBinaryIfChanged: vi.fn()
        .mockResolvedValueOnce({ ok: true, unchanged: true, sha256: 'ab'.repeat(32) })
        .mockRejectedValueOnce(new FileError('invalid_hash', 'bad hash')),
    })
    const okMsg = {
      type: 'file.readBinaryIfChanged',
      id: 'r2',
      payload: { sessionId: SID, path: `${CWD}/a.png`, sha256: 'ab'.repeat(32) },
    } as unknown as ClientMessage
    await handler.handleFileMessage(okMsg, ws)
    expect(replies).toHaveLength(1)
    expect(replies[0]?.type).toBe('file.readBinaryIfChanged:result')
    expect(replies[0]?.payload).toMatchObject({ ok: true, unchanged: true })

    const badMsg = {
      type: 'file.readBinaryIfChanged',
      id: 'r3',
      payload: { sessionId: SID, path: `${CWD}/a.png`, sha256: 'zz' },
    } as unknown as ClientMessage
    await handler.handleFileMessage(badMsg, ws)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('invalid_hash')
  })
})
