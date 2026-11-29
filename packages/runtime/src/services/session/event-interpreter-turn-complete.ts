/**
 * `message.turn_complete` 记录帧构造单点（chat-log T-b2，api.md「协议帧」表）。
 *
 * agent_end 翻译点的双发（托管定稿）：runtime 同时发既有 `message.complete` 帧与新
 * `message.turn_complete` 记录帧——同 seq 段、记录帧入日志。`message.complete` 的真正退役
 * （mock / route-inbound / 全部消费方迁移）归后续枝。
 *
 * 字段语义（与 message.complete 逐字段同源，消费方按任一人手都能收敛）：
 * - reason：'stop' | 'aborted' | 'error'——由 message.complete 的 stopReason 派生；
 * - stopReason：pi 原始值透传（缺省不补）；
 * - willRetry：true = attempt 级终态（不收尾、不出提示行），仅 error 路径可能出现；
 * - key：turnKey = 本回合首个 assistant `message_start` 的 live key（消费方按它把回合终态
 *   挂到本回合占位气泡）；缺省（本回合无 assistant 占位）退化为 ''——不猜。
 */
import type { ServerMessage } from '@taiji/shared'

export function buildTurnCompleteFrame(
  sessionId: string,
  turnKey: string | undefined,
  completePayload: unknown,
): ServerMessage {
  const payload = (completePayload ?? {}) as { stopReason?: unknown; willRetry?: unknown }
  const stopReason = typeof payload.stopReason === 'string' ? payload.stopReason : undefined
  const reason = stopReason === 'aborted' ? 'aborted' : stopReason === 'error' ? 'error' : 'stop'
  return {
    type: 'message.turn_complete',
    payload: {
      sessionId,
      key: turnKey ?? '',
      reason,
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(payload.willRetry === true ? { willRetry: true } : {}),
    },
  } as ServerMessage
}
