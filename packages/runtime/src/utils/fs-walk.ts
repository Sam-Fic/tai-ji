import { readdirSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { tryStatOrNull } from './stat-or-null.js'

/**
 * 递归列举目录树下全部普通文件（路径 = join 拼接，非 realpath）。
 *
 * 统一手写递归 walker 骨架（栈式 readdirSync({ withFileTypes: true })）：默认不跟随
 * 符号链接（Dirent 语义：symlink 既非 isDirectory 也非 isFile，既不递归也不收录）；
 * 默认目录读取失败原样上抛（错误分级归调用方——ENOENT 跳过 / 子树降级 / 顶层上抛
 * 各由调用方经 skipDirOn 与外部 try 表达）。
 */
export type WalkFilesOptions = {
  /**
   * 目录读取失败时返回 true = 跳过该目录（继续其余子树）；缺省 = 原样上抛。
   * 典型用法：`skipDirOn: isEnoent`（不存在目录 = 合法空态）。
   */
  skipDirOn?: (error: unknown) => boolean
  /**
   * 是否跟随符号链接判定文件/目录（缺省 false）。true 时对 symlink 条目做一次
   * statSync 跟随：目标目录继续递归、目标普通文件收录、stat 失败跳过（断链/权限）。
   */
  followSymlinks?: boolean
}

export function walkFiles(root: string, opts: WalkFilesOptions = {}): string[] {
  const out: string[] = []
  const stack: string[] = [root]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (error: unknown) {
      if (opts.skipDirOn?.(error) === true) continue
      throw error
    }
    for (const entry of entries) {
      const entryPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(entryPath)
        continue
      }
      if (entry.isFile()) {
        out.push(entryPath)
        continue
      }
      if (entry.isSymbolicLink() && opts.followSymlinks === true) {
        const target = tryStatOrNull(entryPath)
        if (target?.isDirectory()) stack.push(entryPath)
        else if (target?.isFile()) out.push(entryPath)
      }
    }
  }
  return out
}
