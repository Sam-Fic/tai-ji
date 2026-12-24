import { lstatSync, statSync, type Stats } from 'node:fs'

/**
 * stat 查询统一入口（存在性 / 类型判定）。
 *
 * 替代 `existsSync(p)` 后再 `statSync(p)` 的双系统调用，以及「先 stat 再判 isFile/
 * isDirectory」的手写形态。`statOrNull` 语义 = `statSync(p, { throwIfNoEntry: false })`：
 * 仅 ENOENT 返回 null，其余 IO 失败（EACCES/EISDIR 等）原样上抛——把「不存在」与
 * 「读不到」分开（existsSync 会把 EACCES 也当不存在）。
 *
 * `tryStatOrNull` / `tryLstatOrNull` 是容错版：任何 stat 失败都返回 null，等价于旧式
 * `try { const st = statSync(p) } catch { 默认值 }`——仅供确实只需「拿到或拿到不了」
 * 的只读探测（调用方不区分 ENOENT 与 EACCES 的既有语义）。
 */

/** stat 查询（跟随 symlink）：ENOENT → null，其余错误上抛。 */
export function statOrNull(path: string): Stats | null {
  return statSync(path, { throwIfNoEntry: false }) ?? null
}

/** lstat 查询（不跟随 symlink）：ENOENT → null，其余错误上抛。 */
export function lstatOrNull(path: string): Stats | null {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null
}

/** 容错 stat：任意失败 → null（等价旧式 try{statSync}catch 降级）。 */
export function tryStatOrNull(path: string): Stats | null {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/** 容错 lstat：任意失败 → null。 */
export function tryLstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}
