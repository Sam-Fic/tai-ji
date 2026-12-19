import { mkdirSync, openSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/** holder stderr 日志固定名（F11/E2）：跨进程消费点（log-retention 固定名排除、排障文档）同名引用。 */
export const HOLDER_STDERR_LOG_NAME = 'pi-holder-stderr.log'

/**
 * 打开 holder stderr 日志文件（E4，G2/F1/F11）：fresh 启动时上一代改名 `.1`（单代保留，
 * 覆盖更早的 `.1`）→ `openSync 'w'` 0600 → 返回 fd。调用方（HolderSupervisor.start）把
 * fd 作为 spawn stdio 第三项传给 holder，随后立即 closeSync 自己的副本——读者唯一归
 * holder，升级渡口交接后旧 main 死亡不影响该 inode 的写入者。
 *
 * 为什么固定名不轮转（F11）：Node 无 dup2，fd 持有者换不了文件；按天命名 + mtime 清理
 * 会在 holder 静默超 keepDays 后 unlink 活跃文件，后续 stderr 写进孤儿 inode 静默丢失
 * （log-retention.ts 自述陷阱）。单文件上界 = 两代（当前 + `.1`），实测日量 69–150KB。
 *
 * 独立模块（零 electron、零本地 import）：真机探针与 supervisor 共用同一打开逻辑，
 * 保证验收走生产代码路径。
 */
export function openHolderStderrFile(logsDir: string): number {
  mkdirSync(logsDir, { recursive: true })
  const file = join(logsDir, HOLDER_STDERR_LOG_NAME)
  try {
    renameSync(file, `${file}.1`)
  } catch (error) {
    // ENOENT = 上一代不存在（首次启动），改名目标态已成立；其它错误（权限等）上抛走
    // start() 同步失败路径（attachIfNeeded reject，失败可见）。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return openSync(file, 'w', 0o600)
}
