import { existsSync, renameSync, rmSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'

/**
 * 目录原子换代（tmp 目录 → 目标目录，旧目录经备份名中转）。
 *
 * POSIX rename / Windows 都不能把目录直接 rename 覆盖到已存在的非空目标目录
 * （ENOTEMPTY/EPERM），故换代走三步：旧目录原子挪到 backupDir（内容全程在盘，非先毁
 * 后写）→ tmp 顶上 destDir → 成功后按需删 backupDir。任一步失败：
 * - 挪旧失败：destDir 未动，直接抛；
 * - 顶上失败：backupDir 挪回 destDir 恢复旧版本后抛（恢复也失败：默认抛组合错误并带
 *   backupDir 路径——旧内容仍在盘可手工找回；提供 onRestoreError 时由调用方决定呈报
 *   方式，随后仍上抛原错误）；
 * - 删备份失败：换代已成功，仅磁盘残留，走 onCleanupError（缺省忽略）。
 */
export type AtomicReplaceDirOptions = {
  /** 旧目录备份路径（须与 destDir 同父目录/同文件系统；命名与生命周期归调用方）。 */
  backupDir: string
  /** 换代成功后删除 backupDir（默认 true）。false = 保留供调用方后续回滚/清理。 */
  removeBackup?: boolean
  /** 先清掉 backupDir 残留（默认 false）；plugin 安装替换位在每次 commit 前清旧残留。 */
  clearBackupFirst?: boolean
  /** 备份清理失败回调（缺省忽略）。 */
  onCleanupError?: (error: unknown) => void
  /** 回滚（恢复旧目录）失败回调：提供时先回调、随后上抛原错误；缺省抛组合错误。 */
  onRestoreError?: (restoreError: unknown, originalError: unknown) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function restoreOrThrow(
  backupDir: string,
  destDir: string,
  originalError: unknown,
  opts: AtomicReplaceDirOptions,
  renameBack: () => void,
): never {
  try {
    renameBack()
  } catch (restoreError) {
    if (opts.onRestoreError) {
      opts.onRestoreError(restoreError, originalError)
      throw originalError
    }
    throw new Error(
      `atomic replace failed and restore also failed: destDir=${destDir}, `
      + `old version preserved at ${backupDir} (${messageOf(restoreError)}); `
      + `original error: ${messageOf(originalError)}`,
    )
  }
  throw originalError
}

/** 同步目录原子换代（见模块头注释）。 */
export function atomicReplaceDirSync(tmpDir: string, destDir: string, opts: AtomicReplaceDirOptions): void {
  const { backupDir } = opts
  if (opts.clearBackupFirst === true) {
    try {
      rmSync(backupDir, { recursive: true, force: true })
    // eslint-disable-next-line taste/no-silent-catch -- 残留清理尽力而为；随后 rename 会给出真实结局
    } catch {
      // 残留清理失败不阻断换代（后续 rename 决定成功与否）
    }
  }
  const hadOld = existsSync(destDir)
  if (hadOld) renameSync(destDir, backupDir)
  try {
    renameSync(tmpDir, destDir)
  } catch (e: unknown) {
    if (hadOld) {
      restoreOrThrow(backupDir, destDir, e, opts, () => { renameSync(backupDir, destDir) })
    }
    throw e
  }
  if (hadOld && opts.removeBackup !== false) {
    try {
      rmSync(backupDir, { recursive: true, force: true })
    } catch (cleanupErr: unknown) {
      opts.onCleanupError?.(cleanupErr)
    }
  }
}

/** 异步目录原子换代（fs/promises）。 */
export async function atomicReplaceDir(tmpDir: string, destDir: string, opts: AtomicReplaceDirOptions): Promise<void> {
  const { backupDir } = opts
  if (opts.clearBackupFirst === true) {
    try {
      await rm(backupDir, { recursive: true, force: true })
    // eslint-disable-next-line taste/no-silent-catch -- 残留清理尽力而为；随后 rename 会给出真实结局
    } catch {
      // 残留清理失败不阻断换代（后续 rename 决定成功与否）
    }
  }
  const hadOld = existsSync(destDir)
  if (hadOld) await rename(destDir, backupDir)
  try {
    await rename(tmpDir, destDir)
  } catch (e: unknown) {
    if (hadOld) {
      await restoreOrThrowAsync(backupDir, destDir, e, opts, () => rename(backupDir, destDir))
    }
    throw e
  }
  if (hadOld && opts.removeBackup !== false) {
    try {
      await rm(backupDir, { recursive: true, force: true })
    } catch (cleanupErr: unknown) {
      opts.onCleanupError?.(cleanupErr)
    }
  }
}

async function restoreOrThrowAsync(
  backupDir: string,
  destDir: string,
  originalError: unknown,
  opts: AtomicReplaceDirOptions,
  renameBack: () => Promise<void>,
): Promise<never> {
  try {
    await renameBack()
  } catch (restoreError) {
    if (opts.onRestoreError) {
      opts.onRestoreError(restoreError, originalError)
      throw originalError
    }
    throw new Error(
      `atomic replace failed and restore also failed: destDir=${destDir}, `
      + `old version preserved at ${backupDir} (${messageOf(restoreError)}); `
      + `original error: ${messageOf(originalError)}`,
    )
  }
  throw originalError
}
