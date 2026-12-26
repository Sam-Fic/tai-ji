/** @real-impl src/infra/fs-executor.ts, src/interfaces.ts, src/services/file-service.ts */
/**
 * file.readBinary / readBinaryIfChanged 真实 IO 集成测试（remote-host-parity F18/F19，
 * IMG1/IMG2 真机行为的仓内承接）。
 *
 * 真文件系统协作（mkdtemp 唯一临时目录，test-guard/integration-fs-pool.json 在册）：
 * 真实 FsExecutor + 真实 FileService，覆盖 mock 层无法证明的 OS 组合行为——
 * - 归属根 realpath 归一：macOS /tmp → /private/tmp 词法劈叉下 cwd 树内读取仍放行
 * - 存储树域实际路径读取（session tree 内 artifacts 域文件）
 * - 非图片字节（HTML）按字节返回允许（登记取舍）
 * - is_dir（真实目录）/ not_found（真实缺失）
 *
 * 门控：整文件走 TAIJI_TEST_INTEGRATION（TAIJI_TEST_INTEGRATION=1 时真跑；默认单测
 * 不收集）。运行：TAIJI_TEST_INTEGRATION=1 pnpm vitest run src/services/__tests__/file-readbinary-real-io.test.ts
 */
import { INTEGRATION_TESTS_ENABLED } from '../../../../../test-guard/integration-gate.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execSync } from 'node:child_process'
import { FsExecutor } from '../../infra/fs-executor.js'
import { FileService, type FileServiceOptions } from '../file-service.js'
import type { IFileService } from '../../interfaces.js'

const SID = '11111111-2222-3333-4444-555555555555'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('FileService.readBinary 真实 IO（集成门控）', () => {
  let root = '' // session cwd 树（fixture 根）
  let dataDir = '' // 存储树根（ext-sessions 挂载点）
  let service: IFileService
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'readbin-real-'))
    dataDir = mkdtempSync(join(tmpdir(), 'readbin-data-'))
    // cwd 树 fixture：真实图片字节 + 非图片 HTML
    writeFileSync(join(root, 'photo.png'), pngBytes)
    writeFileSync(join(root, 'page.html'), new TextEncoder().encode('<html>artifact</html>'))
    mkdirSync(join(root, 'dir'))
    // 存储树域 fixture：<dataDir>/ext-sessions/<sid>/artifacts/report.html
    const artifactsDir = join(dataDir, 'ext-sessions', SID, 'artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(join(artifactsDir, 'report.html'), new TextEncoder().encode('<html>report</html>'))
    service = new FileService({
      sessionService: { getSummary: (id: string) => (id === SID ? { cwd: root } : undefined) },
      executor: new FsExecutor(),
      dataDir,
    } as unknown as FileServiceOptions)
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('cwd 树内真实图片字节：base64/sha256/size 全一致（realpath 归一后 /tmp 劈叉不误拒）', async () => {
    const result = await service.readBinary(SID, join(root, 'photo.png'))
    expect(result.ok).toBe(true)
    expect(result.size).toBe(pngBytes.byteLength)
    expect(result.sha256).toBe(sha256(pngBytes))
    expect(Array.from(Buffer.from(result.base64, 'base64'))).toEqual(Array.from(pngBytes))
  })

  it('非图片字节（HTML）按字节返回允许（IMG1 登记取舍）', async () => {
    const result = await service.readBinary(SID, join(root, 'page.html'))
    expect(result.ok).toBe(true)
    expect(Buffer.from(result.base64, 'base64').toString()).toBe('<html>artifact</html>')
  })

  it('存储树域实际路径读取（session tree artifacts 域）', async () => {
    const result = await service.readBinary(SID, join(dataDir, 'ext-sessions', SID, 'artifacts', 'report.html'))
    expect(result.ok).toBe(true)
    expect(Buffer.from(result.base64, 'base64').toString()).toBe('<html>report</html>')
  })

  it('真实目录 → is_dir；真实缺失 → not_found；归属外真实路径 → out_of_scope', async () => {
    await expect(service.readBinary(SID, join(root, 'dir'))).rejects.toMatchObject({ code: 'is_dir' })
    await expect(service.readBinary(SID, join(root, 'no-such.png'))).rejects.toMatchObject({ code: 'not_found' })
    await expect(service.readBinary(SID, '/etc/hosts')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  it('真实 FIFO → is_unsupported（读前拒绝，不挂起，F-05-1）', async () => {
    // 真 FIFO 证明 stat 两值归一归 'file' 而形态门拦截：open(FIFO) 若未被拦将永久阻塞本用例
    execSync(`mkfifo ${JSON.stringify(join(root, 'p.fifo'))}`)
    await expect(service.readBinary(SID, join(root, 'p.fifo'))).rejects.toMatchObject({
      code: 'is_unsupported',
    })
  })

  it('IfChanged 真实字节：正确哈希短路（无 bytes）/ 错误哈希全量 / 非法哈希拒绝', async () => {
    const okChanged = await service.readBinaryIfChanged(SID, join(root, 'photo.png'), sha256(pngBytes))
    expect(okChanged).toEqual({ ok: true, unchanged: true, sha256: sha256(pngBytes) })

    const stale = sha256(new TextEncoder().encode('stale'))
    const full = await service.readBinaryIfChanged(SID, join(root, 'photo.png'), stale)
    expect(full.ok).toBe(true)
    expect(full.unchanged).toBe(false)
    if (!full.unchanged) expect(full.sha256).toBe(sha256(pngBytes))

    await expect(service.readBinaryIfChanged(SID, join(root, 'photo.png'), 'zz')).rejects.toMatchObject({
      code: 'invalid_hash',
    })
  })
})
