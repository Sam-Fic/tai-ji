/** @real-impl src/infra/fs-executor.ts, src/interfaces.ts, src/services/file-error.ts, src/services/file-service.ts */
/**
 * file.listDir 真实 IO 集成测试（remote-host-parity F4，LD1–LD4 真机行为的仓内承接）。
 *
 * 真文件系统协作（mkdtemp 唯一临时目录，test-guard/integration-fs-pool.json 在册）：
 * 真实 FsExecutor + 真实 FileService，覆盖 mock 层无法证明的 OS 组合行为——
 * - 隐藏目录收录 / 空目录空数组 / dir 不带 size、file 带 size
 * - chmod 000 → permission_denied，恢复权限后同路径列举成功（解除侧）
 * - 上限截断（2001 个真文件 → 2000 条 + truncated:true）
 * - symlink 语义：指向目录的 symlink 不被 follow（Dirent.isDirectory() 为 false →
 *   按 file 收录）、坏 symlink 跳过不阻塞整次列举
 *
 * 门控：整文件走 TAIJI_TEST_INTEGRATION（TAIJI_TEST_INTEGRATION=1 时真跑；默认单测
 * 不收集）。运行：TAIJI_TEST_INTEGRATION=1 pnpm vitest run src/services/__tests__/file-listdir-real-io.test.ts
 */
import { INTEGRATION_TESTS_ENABLED } from '../../../../../test-guard/integration-gate.ts'
import { LIST_DIR_MAX_ENTRIES } from '@taiji/shared'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FsExecutor } from '../../infra/fs-executor.js'
import { FileError } from '../file-error.js'
import { FileService, type FileServiceOptions } from '../file-service.js'
import type { IFileService } from '../../interfaces.js'

/** 非根进程判定：root 忽略文件权限位，chmod 000 用例在 root 下无意义（CI 防误红）。 */
const NOT_ROOT = (process.getuid?.() ?? 0) !== 0

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('FileService.listDir 真实 IO（集成门控）', () => {
  let root = ''
  let service: IFileService

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'listdir-real-'))
    // LD1 fixture：子目录 ×2（含隐藏）、文件 ×2（不同 size）、symlink ×3、空目录
    mkdirSync(join(root, 'visible-dir'))
    mkdirSync(join(root, '.hidden-dir'))
    mkdirSync(join(root, 'empty-dir'))
    writeFileSync(join(root, 'readme.md'), 'a'.repeat(500))
    writeFileSync(join(root, 'data.bin'), 'b'.repeat(1234))
    symlinkSync(join(root, 'visible-dir'), join(root, 'symlink-to-dir'))
    symlinkSync(join(root, 'readme.md'), join(root, 'symlink-to-file'))
    symlinkSync(join(root, 'no-such-target'), join(root, 'broken-symlink'))
    // LD2 fixture：chmod 000 目录（用例内上锁/解锁，非根才有效）
    mkdirSync(join(root, 'locked-dir'))
    service = new FileService({
      sessionService: { getSummary: () => undefined } as unknown as FileServiceOptions['sessionService'],
      executor: new FsExecutor(),
    })
  })

  afterAll(() => {
    if (root === '') return
    // 解锁后清理（chmod 000 目录本身无子项，rm 父目录条目即可；防御性 force）
    try {
      chmodSync(join(root, 'locked-dir'), 0o755)
    } catch {
      // 已被清理或从未上锁
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('LD1 正常列举：隐藏目录收录、类型与 size 正确、无文件内容字段', async () => {
    const result = await service.listDir(root)
    expect(result.path).toBe(root)
    const byName = new Map(result.entries.map((e) => [e.name, e]))
    expect(byName.get('.hidden-dir')).toMatchObject({ type: 'dir' })
    expect(byName.get('visible-dir')).toMatchObject({ type: 'dir' })
    expect(byName.get('readme.md')).toMatchObject({ type: 'file', size: 500 })
    expect(byName.get('data.bin')).toMatchObject({ type: 'file', size: 1234 })
    // 无文件内容字段（契约：entries 只含 name/type/size/mtimeMs）
    for (const entry of result.entries) {
      expect(Object.keys(entry).every((k) => ['name', 'type', 'size', 'mtimeMs'].includes(k))).toBe(true)
    }
    expect(result.truncated).toBe(false)
  })

  it('LD1 空目录 → entries 空数组 + truncated:false', async () => {
    const result = await service.listDir(join(root, 'empty-dir'))
    expect(result.entries).toEqual([])
    expect(result.truncated).toBe(false)
  })

  it('LD2 不存在路径 → 结构化 not_found（非空列表伪装）', async () => {
    await expect(service.listDir(join(root, 'no-such-dir'))).rejects.toMatchObject({ code: 'not_found' })
  })

  it('LD2 普通文件 → not_a_directory', async () => {
    await expect(service.listDir(join(root, 'readme.md'))).rejects.toMatchObject({ code: 'not_a_directory' })
  })

  it.skipIf(!NOT_ROOT)('LD2 chmod 000 → permission_denied；恢复权限后同路径列举成功（解除侧）', async () => {
    const locked = join(root, 'locked-dir')
    chmodSync(locked, 0o000)
    try {
      await expect(service.listDir(locked)).rejects.toMatchObject({ code: 'permission_denied' })
    } finally {
      chmodSync(locked, 0o755)
    }
    const result = await service.listDir(locked)
    expect(result.path).toBe(locked)
    expect(result.entries).toEqual([])
  })

  it(`LD3 超限（${LIST_DIR_MAX_ENTRIES + 1} 个真文件）→ 前 ${LIST_DIR_MAX_ENTRIES} 条 + truncated:true`, async () => {
    const big = join(root, 'big-dir')
    mkdirSync(big)
    for (let i = 0; i < LIST_DIR_MAX_ENTRIES + 1; i++) {
      writeFileSync(join(big, `f${i}.txt`), '')
    }
    const result = await service.listDir(big)
    expect(result.entries).toHaveLength(LIST_DIR_MAX_ENTRIES)
    expect(result.truncated).toBe(true)
    rmSync(big, { recursive: true, maxRetries: 5, retryDelay: 20 })
  })

  it('LD4 相对路径拒绝（invalid_path）；尾斜杠绝对路径接受', async () => {
    await expect(service.listDir('relative/dir')).rejects.toMatchObject({ code: 'invalid_path' })
    const result = await service.listDir(`${root}/`)
    expect(result.path).toBe(root)
    expect(result.entries.length).toBeGreaterThan(0)
  })

  it('LD4 symlink 语义：指向目录的 symlink 不被 follow（按 file 收录非 dir）；坏 symlink 跳过不阻塞', async () => {
    const result = await service.listDir(root)
    const byName = new Map(result.entries.map((e) => [e.name, e]))
    // Dirent.isDirectory() 对 symlink 为 false（不 follow）→ 以 file 形态收录（stat follow 取 size）
    expect(byName.get('symlink-to-dir')).toMatchObject({ type: 'file' })
    expect(byName.get('symlink-to-file')).toMatchObject({ type: 'file', size: 500 })
    // 坏 symlink（stat ELOOP/ENOENT）跳过单条，不抛、不阻塞整次列举
    expect(byName.has('broken-symlink')).toBe(false)
    expect(result.truncated).toBe(false)
  })

  it('FileError 结构化（code 字段在真实错误链上保持），与 raw fs 错误可区分', async () => {
    try {
      await service.listDir(join(root, 'readme.md'))
      expect.unreachable('应抛 not_a_directory')
    } catch (e) {
      expect(e).toBeInstanceOf(FileError)
      expect((e as FileError).code).toBe('not_a_directory')
    }
  })
})
