/**
 * Delivery 四态投影（公共面 re-export）：唯一实现已迁至 `@zhushanwen/session-core`
 * facet（`facet/delivery-projection.ts`）——主会话 outbox 与子代理 chat 承诺队列
 * 共用同一台状态机（subagent-core 受依赖闭包红线禁 import 本包，故状态机必须落
 * 两边都能依赖的零依赖包）。本文件仅保公共 API 逐名不变。
 */
export {
  type DeliveryProjectionState,
  type DeliveryFacts,
  type DeliveryEntryLike,
  type OutboxMessageLike,
  type DeliveryStoreRecordLike,
  initialDeliveryFacts,
  projectDeliveryState,
  attemptedFacts,
  failedFacts,
  deferralFacts,
  retryAcceptedFacts,
  resendFacts,
  deliveredFacts,
  factsFromDeliveryEntry,
  factsFromOutboxMessage,
  factsFromDeliveryRecord,
} from '@zhushanwen/session-core'
