import { mkdirSync, openSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/** holder stderr 日志固定名（F11/E2）：log-retention 固定名排除经本常量消费（单一事实源）。 */
export const HOLDER_STDERR_LOG_NAME = 'pi-holder-stderr.log'

/** 日志文件权限（仅持有者读写）：stderr 可能携带会话内容，不得组/其他用户可读。 */
const LOG_FILE_MODE = 0o600

/** 打开结果：fd 形态可用；degraded = 日志通道不可用（调用方降级 stdio 并留痕，holder 仍启动）。 */
export type HolderStderrOpenResult =
  | { kind: 'fd'; fd: number }
  | { kind: 'degraded'; errno: string; message: string }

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
 * 失败降级（dmg-r1-4）：日志是诊断辅助而非 holder 核心能力——mkdir/rename/open 的
 * 非 ENOENT 错误（EACCES 等）不得上抛拖垮 start()（会致 attach 链硬失败、runtime 直连、
 * 丢掉跨升级保活 pi 的 holder 能力），返回 degraded 交调用方降级 stdio 并留痕。
 *
 * 独立模块（零 electron、零本地 import）：真机探针与 supervisor 共用同一打开逻辑，
 * 保证验收走生产代码路径。
 */
export function openHolderStderrFile(logsDir: string): HolderStderrOpenResult {
  const file = join(logsDir, HOLDER_STDERR_LOG_NAME)
  try {
    mkdirSync(logsDir, { recursive: true })
    try {
      renameSync(file, `${file}.1`)
    } catch (error) {
      // ENOENT = 上一代不存在（首次启动），改名目标态已成立；其它错误（权限等）交给
      // 下方统一降级分支。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { kind: 'fd', fd: openSync(file, 'w', LOG_FILE_MODE) }
  } catch (error) {
    return {
      kind: 'degraded',
      errno: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
      message: String(error),
    }
  }
}
