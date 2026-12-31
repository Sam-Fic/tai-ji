export {
  type DeliveryIntent,
  type DeliveryPayload,
  type TextPayload,
  type CustomPayload,
  type DeliveryMessage,
  type DeliveryMeta,
  type DeliveryPort,
  type DeliveryConfig,
  type DeliveryHandle,
  type SendReceipt,
  // 设计内等待契约：port 半区产单与内核消费的唯一词表点
  type DeliveryDeferReason,
  // 条目契约（消息域收敛版）：两态状态 / 双视图
  type DeliveryLane,
  type DeliveryEntryStatus,
  type DeliveryEntry,
  type DeliveryEntriesFull,
  type DeliveryEntriesProjection,
  // 送达凭据锚（三档）/ 失败保留策略（单值）/ DeliveryStore 最小面 / 持久记录
  type DeliveryReceiptAnchor,
  type DeliveryFailurePolicy,
  type DeliveryProofCheck,
  type DeliveryStore,
  type DeliveryStoreRecord,
  // 提交选项 / 结果 / 句柄超集（types.ts 集中声明供适配器 import）
  type DeliverySubmitOptions,
  type DeliverySendResult,
  type DeliveryHandleV2,
  type DeliveryCancelResult,
} from './types.js'

export {
  createDelivery,
  type DeliveryWarnSink,
  type DeliveryConfigWithWarn,
} from './delivery.js'

export {
  // 用户回收错误类：cancel 对挂起 waiter 的 reject，消费方 instanceof 判别
  DeliveryReclaimError,
  // 终局持久化失败分型错误（磁盘权威裁决）：ack 写盘失败 → 内存不登记终态，消费方
  // instanceof 判别后显式上报（外部送达事实不回滚，恢复后可能重报）
  DeliveryAckPersistError,
  // 受理前持久化失败分型错误：persist 抛错 = 无承诺产生，消费方 instanceof 判别后
  // 走拒收 + 债权 disarm 路径
  DeliveryPersistFailedError,
} from './errors.js'

export {
  // 磁盘投递记录（子代理 chat 承诺域写侧 + 旧 delivery-records 目录只读兼容）：
  // fs 窄接口注入，本包零 node:fs import；目录/文件路径由装配方动态推导
  createDiskDeliveryStore,
  // 读失败显式分型（读失败 ≠ 空文件）：消费方 instanceof 判别 / 诊断定位
  DiskStoreReadError,
  type DiskDeliveryStore,
  type DiskDeliveryStoreDeps,
  type DiskStoreFs,
  // 生产磁盘布局契约跨进程单源（宿主写侧 / 扩展宿主 close 计数读点）
  DELIVERY_RECORDS_DIRNAME,
  deliveryRecordFileId,
  deliveryRecordsFileName,
  // close 回执 pending:N 口径单一实现（C07-4 修正口径）
  countUnsettledRecords,
  type DiskStoreLoadAllResult,
  // 行形校验（损坏行判定双口单源：折叠层计数与只读评估共用）
  outboxLineShapeError,
  // 损坏行只读评估（零写副作用；扩展宿主 close 计数读点消费）
  assessCorruptLines,
  type CorruptAssessInfo,
} from './disk-store.js'

// ─── 消息 outbox 契约（设计锁定，实现期不改）：未送达消息的唯一持久形态与纯函数
// 语义。用户消息域的持久权威（每 session 一份 outbox.json + 启动单槽校验）。────
export {
  type OutboxIntent,
  type OutboxMessage,
  type OutboxState,
  type OutboxStorage,
  OUTBOX_FILE_NAME,
  createEmptyOutboxState,
  upsertPending,
  removePending,
  markAttempted,
  markLastError,
  markDeliveredSlot,
  clearDeliveredSlot,
  type OutboxPresence,
  type OutboxPresenceProbe,
  type StartupPlan,
  takeStartupPlan,
} from './outbox.js'

export {
  type DeliveryProjectionState,
  type DeliveryFacts,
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
} from './projection.js'
