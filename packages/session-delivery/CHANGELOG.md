# @zhushanwen/session-delivery

## 3.0.0

### Major Changes

- a5be546086: 消息域内核收敛（breaking：旧类型/旧端口面/旧状态词表移除，无兼容别名）：

  - 删除合批（一条目一次 send）。
  - 状态机五态收敛为两态 `pending | delivered`：`DeliveryEntryState`→`DeliveryEntryStatus`（值域 `'queued' | 'delivering' | 'delivered' | 'failed' | 'cancelled'` → `'pending' | 'delivered'`），条目新增 `attempted` 字段。
  - 终局行族与三级判重（幂等重建归 outbox 记录）。
  - `DeliveryFailurePolicy` 词表收敛为单值 `'retain'`（留队并上报）：原 `'forget' | 'retain' | 'failed'` 三值移除，调用方传 `onFailure` 只剩 `'retain'`。
  - corrupt-quarantine 隔离器退役：`CorruptQuarantineInfo`、`corruptQuarantineInfoOf`、`corruptQuarantineTargetOf`、`quarantineCorruptLines`、`withCorruptLineQuarantine` 移除；只读损坏评估 `assessCorruptLines` 保留（零写副作用）。
  - `DeliveryStore` 端口收敛为最小面 `persist` / `ack` / `loadUndelivered` / `loadAll`：`discard` / `loadTerminalIds` / `hasTerminal` / `markOk` 移除；`loadAll()` 返回形状简化为 `{ records }`（原 `{ records, okIds, corruptLines }`）。
  - 退役导出（无替代）：`DeliveryEntryState`、`DeliveryOverwriteOutcome`、`DeliveryTerminalRecord`、`DrainResult`、`LruSet`、`CorruptQuarantineInfo`、`corruptQuarantineInfoOf`、`corruptQuarantineTargetOf`、`quarantineCorruptLines`、`withCorruptLineQuarantine`。
  - 新增导出：用户消息 outbox 持久契约族 `OutboxMessage`、`OutboxState`、`OutboxStorage`、`StartupPlan`、`OutboxIntent`、`OutboxPresence`、`OutboxPresenceProbe`、`OUTBOX_FILE_NAME`、`outboxLineShapeError`、`createEmptyOutboxState`、`upsertPending`、`removePending`、`markAttempted`、`markDeliveredSlot`、`clearDeliveredSlot`、`markLastError`、`takeStartupPlan`（outbox.json 为用户消息未送达态唯一持久形态；磁盘记录 `createDiskDeliveryStore` 保留并兼容读旧 delivery-records 目录）。

- a5be546086: 新增 outbox 持久契约导出族（OutboxMessage、OutboxState、OutboxStorage、takeStartupPlan 等），供投递方实现落盘补投与启动重放计划。

## 2.3.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 2.3.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 2.3.0

### Minor Changes

- ff2ac33ae: `DeliveryEntry` now carries a resolved `intent` field (fixed at enqueue time as `msg.intent ?? config.intent`, same resolution as `DeliveryStoreRecord.intent`) that is persisted and surfaced in store records and delivery views, so consumers such as the UI timing badge read the true delivery intent instead of deriving it from the `lane` field.

- ff2ac33ae: 非常规文件读防线（isRegularFileSync / specialFileKindOf，fs-guard）迁出投递内核包至 @zhushanwen/extension-protocol 的 ./fs-guard 子出口：内核包恢复「零 node:fs import」登记纪律（[DR2-6]，wave6 DR-9 单源落点对账）。两导出随包移除，消费方（runtime 投递记录装配方 / sidecar 读点 / 扩展宿主 close 计数读点）同批切换 import，行为不变。

- ff2ac33ae: DeliveryEntry gains a required `intent` field; intent is now finalized at enqueue time (kernel-resolved when the entry is created instead of at send time, so re-enqueued rows replay their original timing), and the view/query frames pass `intent` through so queue rows show the user's chosen timing instead of the lane masquerading as timing. Introduced in commit a2d0eaf04.

## 2.2.0

### Minor Changes

- d2b945a20: 投递终态语义变更：ack 现在磁盘先行——store.ack 写盘成功后才登记内存终态；写盘失败时内存保持未终态并抛/记 `DeliveryAckPersistError`（含 entryId、目标终态、恢复提示），不再出现「内存已终态、磁盘未终态」的分叉。confirmDelivered 失败返回 false（边沿重驱动即重试）、cancel 失败上抛（用户驱动 RPC 显式失败）、drain 失败逐条降级留痕。恢复与判重以磁盘为唯一权威；接受写盘失败期间的语义后果为 at-least-once（宁可恢复后可能重投，不做内存单方终态）。

## 2.1.0

### Minor Changes

- da658a786: Wire the session.delivery topic on delivery runtime creation; settlement backfill now reads the authoritative reason channel.

## 2.0.0

### Major Changes

- 58a70ebc9: Unified delivery kernel v3: durable `DeliveryStore` persistence port (with a disk outbox implementation `createDiskDeliveryStore`), three receipt anchors (`marker` / `acceptance` / `details-id` with injectable `DeliveryProofCheck`), per-payload failure policies (`forget` / `retain`), and design-level deferral reasons. Breaking: `DeliveryTombstone` is retired in favor of `DeliveryTerminalRecord`, and `SendReceipt` is now a discriminated union instead of a boolean interface.

## 1.1.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 1.0.0

### Major Changes

- 0d36077d4: The delivery kernel grows an ownership layer with typed contracts exported from the package root: entry state machine and dual views (`DeliveryLane`, `DeliveryEntryState`, `DeliveryEntry`, `DeliveryTombstone`, `DeliveryEntriesFull`, `DeliveryEntriesProjection`), the v2 handle surface (`DeliveryHandleV2` — a superset of `DeliveryHandle`, existing consumers keep working unchanged — plus `DeliverySubmitOptions`, `DeliverySendResult`, `DeliveryCancelResult`, `DrainResult`, `DeliveryWarnSink`, `DeliveryConfigWithWarn`), and the `DeliveryReclaimError` error class (rejects pending waiters on cancel/drain; discriminate via `instanceof`). Submits now carry an explicit `receiptAnchor` declaration (`'marker'` default | `'acceptance'`) so acceptance-only channels cannot deadlock in-flight entries. Contract tightening shipped in the same change: `DeliveryPort.hasPendingMessages()` and `DeliveryConfig.busyPolicy` are gone — busy gating now derives from send settlements and the settled-edge flush instead of a port capability plus a caller-chosen policy, so host adapters must drop those members.

## 0.11.0

### Minor Changes

- 8aa4b40e8: Managed-session completion notifications now fire exactly once (notify-once claim ledger):

  - `extension-protocol`: the session-manager channel gains a `watch` action (single-key `notifyId` addressing, fire-and-forget respond payload) and maps the four new watch reasons (stopped / exited / deleted / orphaned) onto existing pending statuses
  - `session-delivery`: delivery messages accept an additive `meta` object (e.g. `notifyId`) that reaches per-message settled callbacks untouched, anchoring delivery receipts
  - `subagent-core`: the registry reconcile sweep explicitly skips `type=session` notification claims, so active claims are never reaped by workflow run-state checks
  - `pi-session-manager`: new watch-coordinator / notify-ledger / notify-content modules orchestrate watch requests with ledger discipline and session-start recovery; ships the `session-manager-ext-config` skill
  - `pi-pending-notifications`: the pending vocabulary gains the `session` type for managed-session notification claims (unknown types still normalize to workflow)

## 0.10.1

### Patch Changes

- a59739edb: refactor: drop dead shells and share runtime/subagent primitives
