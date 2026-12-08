import { existsSync, lstatSync, statSync } from 'node:fs'

/**
 * 收录前验证 session 路径是常规文件。符号链接按指向判定；FIFO/socket/设备/目录均拒绝，
 * 避免后续同步首行读取被非常规文件永久阻塞。文件缺失按无值处理，其余异常显式 warn。
 */
export function isRegularSessionFile(filePath: string): boolean {
  try {
    const entryStat = lstatSync(filePath)
    const targetStat = entryStat.isSymbolicLink() ? statSync(filePath) : entryStat
    if (targetStat.isFile()) return true
    console.warn(`[session-file-utils] non-regular session file skipped: ${filePath}`)
    return false
  } catch (err) {
    let brokenLink = false
    try { brokenLink = lstatSync(filePath).isSymbolicLink() } catch { brokenLink = false }
    if (existsSync(filePath) || brokenLink) {
      console.warn(`[session-file-utils] session file stat failed, file skipped: ${filePath}: ${String(err)}`)
    }
    return false
  }
}
