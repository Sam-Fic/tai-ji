/**
 * Artifact 域 —— artifact.ticket WS 封装（remote-host-parity F9/E5）。
 *
 * 请求-响应形态（对称 file.ts）：
 * - artifact.ticket → 'artifact.ticket:result' 同步 reply
 *
 * 票据是产物 HTTP 端点（runtime `/artifact/<sid>/<ticket>/<rel>`）的唯一准入凭据：
 * 经已鉴权 WS 签发、绑定 sessionId、runtime 内存态（重启全失效）、连接断开撤销。
 * 客户端只管签发与缓存判定（懒过期读 expiresAt），无轮询无定时器（ADR-0097/0190）。
 */
import { command } from '../request'

/**
 * 签发产物端点票据。
 * @param sessionId 会话 id（runtime 侧过 isPiSessionId + 会话存在校验，非法 fail-fast）
 * @returns ticket = 高熵 base64url（路径段安全）；expiresAt = epoch ms 绝对过期时刻，
 *          客户端据此做缓存懒过期判定（与 runtime 读时判定同口径，无余量补偿）
 */
export async function ticket(sessionId: string): Promise<{ ticket: string; expiresAt: number }> {
  return command('artifact.ticket', { sessionId })
}
