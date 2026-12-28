# @zhushanwen/pi-delivery-port

## 0.7.2

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.7.1

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.7.0

### Minor Changes

- a4ddf23092: 投递端口新增 `notifyPendingUnregistered`：pending 注销事实已落盘但无投递边沿的场景（如 interrupted 注销），只唤醒在途 collect 等待器复评快照（collectArm 第四态 unregistered-no-entry 结清），不改等待集、不触碰挂起缓冲；调用方须先落盘 pending:unregister 再调（顺序契约）。

## 0.6.0

### Minor Changes

- a5be546086: 投递日志（delivery log）术语统一，breaking（0.x 线 minor 为破坏信号），旧导出不保留别名：

  - `@zhushanwen/pi-delivery-port`：`JournalRecord`→`DeliveryLogRecord`、`JournalScan`→`DeliveryLogScan`、`createDeliveryPort`→`createPort`、`scanJournal`→`scanDeliveryLog`、`collectJournaledDeliveryIds`→`collectDeliveryLoggedIds`（判据字段 `skippedDeliveryLogged` 等随之改名），行为不变。
  - `@zhushanwen/pi-session-manager`：退役导出 `ManagedReconcileNotifyDetails`、`buildManagedReconcileBriefing`、`collectDeliveredDeathPairs`、`collectDeliveredManagedNotifyIds`、`collectUnregisterReasons`。
  - `@zhushanwen/pi-pending-notifications`：pending 登记复活申报键 `reviveEpoch` 改名 `resumed`，落盘旧键自动兼容读，向后兼容。

## 0.5.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.5.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.5.0

### Minor Changes

- ff2ac33ae: 投递语义统一（v13.1）：subagent-core 结果重建单点 rebuildResult + record 事件 status 投影一致性 + ExecutionRecord 聚合拆解（record-round-* 事件改名 record-execution-*，读侧兼容旧名）；subagent-workflow 新增 message_manage 撤回/编辑工具面（pending/landed 两层，显式忙拒语义）；pi-subagent-cli 输出重建规则与 core 单点对齐（镜像注释）。投递端口（delivery-port 禁改豁免适配）扩 loadAll/markOk 两方法供重放与送达凭据落盘。行为面由 tree-plant 交付流程全量门禁覆盖（41 条机器变异锚 + 真机 case）。

  **subagent-core breaking（外部消费方迁移）**：
  - 删 `isResumable` 值导出（无兼容别名）：「可续聊」不再是指针谓词——续聊准入改读 record `status` + 存活判据（hasLiveProcessHandle），语义见 lifecycle-predicates D1c 退役注。
  - `ExecutionRecord` 类型改名 `RecordExecutionState`（无兼容别名）：外部消费方 import 同步改名，字段结构不变。
  - type 最终由 merge 阶段人工确认，此处先按 breaking 事实标 major。

## 0.4.8

### Patch Changes

- 32780386e: Pending registrations are now generation-aware so re-entering the running state keeps a running entity in the active diff. A resumed subagent record, a reused workflow member and a resumed workflow run all keep the same id; the registry used to ignore such re-registrations, so their earlier cancellations kept cancelling the id and the diff reported "nothing running" while work was in flight. Register events take an optional `reviveEpoch` declaration (persisted, undeclared entries keep the previous global-cancellation semantics verbatim), a cancellation covers a registration only when its recorded generation bound reaches it, and the work-running revival seams (chat round start, workflow member reuse, run resume) now re-register with the declaration while close / model-switch cold lookups stay silent. `countActiveFromEntries` / `applyPendingDiff` results are unchanged for existing session files; `delivery-port`'s "cancelled but no payload" state now defers to the live active set, so a declared revival collects as waiting instead of settled.

- 32780386e: Delivery port now validates every envelope payload against the customType contract registry before delivering; unregistered customType or schema-invalid payloads fail fast instead of being written out.

## 0.4.7

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.4.6

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0)

## 0.4.5

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.4.4

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 0.4.3

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.4.2

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.28.0 → @zhushanwen/extension-protocol@0.29.0, @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0)

## 0.4.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.4.0

### Minor Changes

- d2b945a20: `DeliveryDeliverResult` 的 swallowed 分支 reason 收窄为仅 `already-seen`，删除 `duplicate-content` 成员——port 半区不存在内容级判重，幂等判定由显式 id 去重承担。

## 0.3.1

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.3.0

### Minor Changes

- da658a786: 后台任务通知改为边沿即投：移除 60s 合批窗口（`deliver` 选项删除 `merge` 字段、宿主接口移除 `hasRunningBackground`），收取条目 `outcome` 值域扩展为支持结清原因（`SettlementReason`）。

## 0.2.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0)

## 0.2.0

### Minor Changes

- 58a70ebc9: 新增 pi 扩展侧统一投递端口：custom 投递路径通知唯一执行者——deliver 提交（幂等判重 / 合批 / 失败保留策略）、投递日志落盘、session_start 差集重放，并提供 collect 批量收取 API（collectArm / collectArrival / consume / collectRelease）供 result-collect 能力接入。
