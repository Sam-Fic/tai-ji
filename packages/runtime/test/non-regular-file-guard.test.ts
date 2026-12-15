/**
 * 非常规文件读取前置拒绝单测（prune-attacks card05 P2-3，文件预览路径）。
 *
 * 真实 FsExecutor + 字符设备 `/dev/null` 作非常规文件占位（无需临时目录 / mkfifo）：
 * - FsExecutor.readFile：lstat 判非普通文件 → 抛 ENOTREG（不进入 open，FIFO 无写端时
 *   不会占死 libuv 线程池线程，预览/失效重读不挂起）
 * - FileService.readFile：ENOTREG 映射 FileError('read_failed')（显式失败面，非挂起）
 * 常规文件回归由 file-read-etag 等既有用例覆盖（mock executor 路径）、以及集成用例覆盖。
 *
 * 运行：cd packages/runtime && npx vitest run test/non-regular-file-guard.test.ts
 */
import { describe, it, expect } from 'vitest'
import { FsExecutor } from '../src/infra/fs-executor.js'
import { FileService } from '../src/services/file-service.js'
import { FileError } from '../src/services/file-error.js'

describe('非常规文件读取前置拒绝（P2-3）', () => {
  it('FsExecutor.readFile 对非普通文件（/dev/null）立即拒绝（ENOTREG），不进入 open', async () => {
    if (process.platform === 'win32') return
    const executor = new FsExecutor()
    // 无守卫时 fs/promises readFile('/dev/null') 成功返回 ''（不拒绝）→ 本断言失败
    await expect(executor.readFile('/dev/null')).rejects.toMatchObject({ code: 'ENOTREG' })
  })

  it('FileService.readFile 把 ENOTREG 映射为 FileError(read_failed)（显式失败，不挂起）', async () => {
    if (process.platform === 'win32') return
    const svc = new FileService({
      executor: new FsExecutor(),
      sessionService: { getSummary: (id: string) => ({ id, cwd: '/dev' }) },
    } as unknown as ConstructorParameters<typeof FileService>[0])
    const err = await svc.readFile('s1', 'null').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FileError)
    expect((err as FileError).code).toBe('read_failed')
  })
})
