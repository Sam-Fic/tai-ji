---
"@zhushanwen/session-delivery": major
---

消息域内核收敛（breaking：旧类型/旧端口面/旧状态词表移除，无兼容别名）：

- 删除合批（一条目一次 send）。
- 状态机五态收敛为两态 `pending | delivered`：`DeliveryEntryState`→`DeliveryEntryStatus`（值域 `'queued' | 'delivering' | 'delivered' | 'failed' | 'cancelled'` → `'pending' | 'delivered'`），条目新增 `attempted` 字段。
- 终局行族与三级判重（幂等重建归 outbox 记录）。
- `DeliveryFailurePolicy` 词表收敛为单值 `'retain'`（留队并上报）：原 `'forget' | 'retain' | 'failed'` 三值移除，调用方传 `onFailure` 只剩 `'retain'`。
- corrupt-quarantine 隔离器退役：`CorruptQuarantineInfo`、`corruptQuarantineInfoOf`、`corruptQuarantineTargetOf`、`quarantineCorruptLines`、`withCorruptLineQuarantine` 移除；只读损坏评估 `assessCorruptLines` 保留（零写副作用）。
- `DeliveryStore` 端口收敛为最小面 `persist` / `ack` / `loadUndelivered` / `loadAll`：`discard` / `loadTerminalIds` / `hasTerminal` / `markOk` 移除；`loadAll()` 返回形状简化为 `{ records }`（原 `{ records, okIds, corruptLines }`）。
- 退役导出（无替代）：`DeliveryEntryState`、`DeliveryOverwriteOutcome`、`DeliveryTerminalRecord`、`DrainResult`、`LruSet`、`CorruptQuarantineInfo`、`corruptQuarantineInfoOf`、`corruptQuarantineTargetOf`、`quarantineCorruptLines`、`withCorruptLineQuarantine`。
- 新增导出：用户消息 outbox 持久契约族 `OutboxMessage`、`OutboxState`、`OutboxStorage`、`StartupPlan`、`OutboxIntent`、`OutboxPresence`、`OutboxPresenceProbe`、`OUTBOX_FILE_NAME`、`outboxLineShapeError`、`createEmptyOutboxState`、`upsertPending`、`removePending`、`markAttempted`、`markDeliveredSlot`、`clearDeliveredSlot`、`markLastError`、`takeStartupPlan`（outbox.json 为用户消息未送达态唯一持久形态；磁盘记录 `createDiskDeliveryStore` 保留并兼容读旧 delivery-records 目录）。
