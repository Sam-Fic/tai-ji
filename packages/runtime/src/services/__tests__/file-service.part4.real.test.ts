/**
 * 非常规文件读取前置拒绝（真实 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B32 part 4）：源单元见节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { describe, expect, it } from 'vitest'
import { FsExecutor } from '../../infra/fs-executor.js'
import { FileError } from '../file-error.js'
import { FileService } from '../file-service.js'

// ======================================================================
// ← test/git-file-bundle.test.ts（来源: non-regular-file-guard.test.ts）
// ======================================================================
describe('非常规文件读取前置拒绝（P2-3）', () => {
  it('FsExecutor.readFile 对非普通文件（/dev/null）立即拒绝（ENOTREG），不进入 open', async () => {
    if (process.platform === 'win32') return
    const localExecutor = new FsExecutor()
    // 无守卫时 fs/promises readFile('/dev/null') 成功返回 ''（不拒绝）→ 本断言失败
    await expect(localExecutor.readFile('/dev/null')).rejects.toMatchObject({ code: 'ENOTREG' })
  })

  it('FileService.readFile 把 ENOTREG 映射为 FileError(read_failed)（显式失败，不挂起）', async () => {
    if (process.platform === 'win32') return
    const guardSvc = new FileService({
      executor: new FsExecutor(),
      sessionService: { getSummary: (id: string) => ({ id, cwd: '/dev' }) },
    } as unknown as ConstructorParameters<typeof FileService>[0])
    const err = await guardSvc.readFile('s1', 'null').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FileError)
    expect((err as FileError).code).toBe('read_failed')
  })
})
