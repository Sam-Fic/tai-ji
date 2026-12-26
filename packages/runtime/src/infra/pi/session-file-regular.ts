import { regularFileGate } from '@zhushanwen/extension-protocol/fs-guard'

/**
 * 收录前验证 session 路径是常规文件。符号链接按指向判定；FIFO/socket/设备/目录均拒绝，
 * 避免后续同步首行读取被非常规文件永久阻塞。文件缺失按无值处理，其余异常显式 warn。
 * 判别 = extension-protocol regularFileGate 单源（lstat 前置 + 末级 symlink 跟随）。
 */
export function isRegularSessionFile(filePath: string): boolean {
  const gate = regularFileGate(filePath)
  if (gate.kind === 'regular') return true
  if (gate.kind === 'missing') return false
  if (gate.kind === 'special') {
    console.warn(`[session-file-utils] non-regular session file skipped: ${filePath}`)
    return false
  }
  console.warn(`[session-file-utils] session file stat failed, file skipped: ${filePath}: ${gate.reason}`)
  return false
}
