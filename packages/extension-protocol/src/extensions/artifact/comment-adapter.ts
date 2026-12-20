/**
 * 公共评论接缝 = 单一事务型 CommentAdapter 端口。
 *
 * execute(command) 在消费者自己的事务内完成状态判定、聚合副作用与持久化（design 默认
 * 适配器内部私有拆单文件 store + 四态 workflow；canvas / plan 以同一端口泛化，本期不实现）。
 * onDeliveryReceipt / onTurnEnded 由 runtime 入 per-session 队列转给 adapter。
 */
import type { Anchor } from './anchor'
import type { ArtifactKey, ProviderId } from './provider'
import type { CommentThread, DeliveryRecordStatus, ThreadView } from './thread'

export const COMMENT_ERROR_CODES = [ // oe-exempt:20261219:framework:契约公共错误码词表（下游 adapter/面板消费面）
  'invalid_transition',
  'ownership_mismatch',
  'thread_not_found',
  'ambiguous_thread',
  'comments_store_corrupt',
  'adapter_not_registered',
  'delivery_conflict',
  'delivery_not_active',
  'deliver_in_progress',
  'session_not_found',
] as const
export type CommentErrorCode = (typeof COMMENT_ERROR_CODES)[number]

export type CommentError = {
  code: CommentErrorCode
  recover: string
}

export type CommentCommand =
  | { type: 'add'; key: ArtifactKey; anchor: Anchor; body: string }
  | { type: 'reply'; key: ArtifactKey; threadId: string; body: string }
  | { type: 'deliver'; key: ArtifactKey; threadId: string }
  | { type: 'resend'; key: ArtifactKey; threadId: string }
  | { type: 'respond'; key: ArtifactKey; threadId: string; verdict: 'adopted' | 'rejected'; note?: string }
  | { type: 'action'; key: ArtifactKey; threadId: string; actionId: string }

export type CommentCommandResult =
  | { thread: CommentThread }
  | { accepted: { threadId: string; deliveryId: string } }
  | { error: CommentError }

export type DeliveryReceipt = {
  sessionId: string
  threadId: string
  deliveryId: string
  status: Exclude<DeliveryRecordStatus, 'accepted'>
  reason?: string
}

export type CommentAdapter = {
  providerId: ProviderId
  list(sessionId: string, key?: ArtifactKey): Promise<CommentThread[]>
  get(sessionId: string, threadId: string): Promise<CommentThread | null>
  view(thread: CommentThread): ThreadView
  execute(command: CommentCommand): Promise<CommentCommandResult>
  onDeliveryReceipt(receipt: DeliveryReceipt): Promise<void>
  onTurnEnded(sessionId: string): Promise<void>
  /** 发送受理后的 dispatched 标记回写（宿主经 per-session mutation 队列调，存储写同序）；
   *  adapter 未实现时标记由宿主侧降级跳过。可选：仅含异步发送的 adapter 需要。 */
  markDispatched?(sessionId: string, threadId: string, deliveryId: string): Promise<void>
}

export function commentError(code: CommentErrorCode, recover: string): CommentError {
  return { code, recover }
}
