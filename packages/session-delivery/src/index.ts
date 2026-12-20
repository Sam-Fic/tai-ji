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
  // 设计内等待契约（MF-1-4）：port 半区产单与内核消费的唯一词表点
  type DeliveryDeferReason,
  // u-contracts（投递所有权内核契约根）：条目状态机/双视图
  type DeliveryLane,
  type DeliveryEntryState,
  type DeliveryEntry,
  // v3（统一消息投递内核，设计 §3.3/§3.5）：送达凭据三档 / 失败保留策略 /
  // DeliveryStore 持久化存储端口 / 终局记录（DeliveryTombstone 已退役）
  type DeliveryReceiptAnchor,
  type DeliveryFailurePolicy,
  type DeliveryProofCheck,
  type DeliveryStore,
  type DeliveryStoreRecord,
  type DeliveryTerminalRecord,
  type DeliveryEntriesFull,
  type DeliveryEntriesProjection,
} from './types.js'

export {
  createDelivery,
  // v2 内核扩展类型（DeliveryHandleV2 为 DeliveryHandle 超集，既有消费者零改动）
  type DeliverySubmitOptions,
  type DeliverySendResult,
  type DeliveryHandleV2,
  type DeliveryCancelResult,
  type DrainResult,
  // [DG-2] 编辑耐久原语结果三态（payload 唯一写方收口）
  type DeliveryOverwriteOutcome,
  type DeliveryWarnSink,
  type DeliveryConfigWithWarn,
} from './delivery.js'

export {
  // 用户回收错误类（D4-1）：cancel/drain 对挂起 waiter 的 reject，消费方 instanceof 判别
  DeliveryReclaimError,
  // 终局持久化失败分型错误（磁盘权威裁决）：ack 写盘失败 → 内存不登记终态，消费方
  // instanceof 判别后显式上报（外部送达事实不回滚，恢复后可能重投）
  DeliveryAckPersistError,
  // 受理前持久化失败分型错误（v13.1 D8/D9 分型锚）：persist 抛错 = 无承诺产生，
  // 消费方 instanceof 判别后走拒收 + 债权 disarm 路径
  DeliveryPersistFailedError,
} from './errors.js'

export {
  // v3 波 4（统一消息投递 §3.8 文本行）：磁盘投递记录——DeliveryStore 的 runtime 半区
  // 实现（fs 窄接口注入，本包零 node:fs import；目录/文件路径由 runtime 侧动态推导；
  // v13.1 行型族 = 子代理 / settled·ack / discard / meta / ok，读失败 DiskStoreReadError）
  createDiskDeliveryStore,
  // 读失败显式分型（读失败 ≠ 空文件）：消费方 instanceof 判别 / 诊断定位
  DiskStoreReadError,
  type DiskDeliveryStore,
  type DiskDeliveryStoreDeps,
  type DiskStoreFs,
  // v13.1 生产磁盘布局契约跨进程单源（runtime 装配方写 / 扩展宿主 close 计数端口读）
  DELIVERY_RECORDS_DIRNAME,
  deliveryRecordFileId,
  deliveryRecordsFileName,
  // v13.1 D1a close 回执 pending:N 口径单一实现（C07-4 修正口径）
  countUnsettledRecords,
  type DiskStoreLoadAllResult,
} from './disk-store.js'

export {
  // [C02-1/C05-1/C05-2] corruptLines 隔离单源（读侧消费方装配点应用，store 不实现隔离）：
  // withCorruptLineQuarantine = runtime registry buildRuntime 装配点；隔离信息收窄与
  // 查询形态供重放 D4 分支消费（隔离已发生 → 完好部分重放；不可用 → 保守上报不重投）
  withCorruptLineQuarantine,
  quarantineCorruptLines,
  // [DG-3] 只读损坏评估（assess 与 archive 分离）：计数读点消费，不写侧文件不焊接，
  // 只报「损坏行是否已被提取覆盖」——未覆盖行存在 = 折叠视图可能漏计 = 计数未知。
  assessCorruptLines,
  type CorruptAssessInfo,
  corruptQuarantineTargetOf,
  corruptQuarantineInfoOf,
  type CorruptQuarantineInfo,
} from './corrupt-quarantine.js'

export {
  // 消息 outbox 契约（message-domain L0 锁定）：未送达消息唯一持久形态与纯函数语义；
  // 磁盘 IO 与存在性探测在 runtime outbox-store.ts（OutboxStorage 同步实现）
  type OutboxIntent,
  type OutboxMessage,
  type OutboxState,
  type OutboxStorage,
  OUTBOX_FILE_NAME,
  createEmptyOutboxState,
  upsertPending,
  removePending,
  markAttempted,
  markDeliveredSlot,
  clearDeliveredSlot,
  type OutboxPresence,
  type OutboxPresenceProbe,
  type StartupPlan,
  takeStartupPlan,
} from './outbox.js'
