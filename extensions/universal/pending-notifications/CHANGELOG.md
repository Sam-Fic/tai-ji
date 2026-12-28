# @zhushanwen/pi-pending-notifications

## 0.13.2

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1, @zhushanwen/pi-delivery-port@0.7.1 → @zhushanwen/pi-delivery-port@0.7.2)

## 0.13.1

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0, @zhushanwen/pi-delivery-port@0.7.0 → @zhushanwen/pi-delivery-port@0.7.1)

## 0.13.0

### Minor Changes

- a4ddf23092: collect_results 收取链两修：① pending 注销顺序契约——unregister entry 同步落盘后才经投递端口唤醒 collect 等待器（保证第四态复评能读到注销记录；落盘失败跳过唤醒）；② 批量收取去重（appendCollectedUnique）+ 未收齐 id 的复评重收，消除跨来源重复条目与漏收。

## 0.12.10

### Patch Changes

- a5be546086: 投递日志（delivery log）术语统一，breaking（0.x 线 minor 为破坏信号），旧导出不保留别名：

  - `@zhushanwen/pi-delivery-port`：`JournalRecord`→`DeliveryLogRecord`、`JournalScan`→`DeliveryLogScan`、`createDeliveryPort`→`createPort`、`scanJournal`→`scanDeliveryLog`、`collectJournaledDeliveryIds`→`collectDeliveryLoggedIds`（判据字段 `skippedDeliveryLogged` 等随之改名），行为不变。
  - `@zhushanwen/pi-session-manager`：退役导出 `ManagedReconcileNotifyDetails`、`buildManagedReconcileBriefing`、`collectDeliveredDeathPairs`、`collectDeliveredManagedNotifyIds`、`collectUnregisterReasons`。
  - `@zhushanwen/pi-pending-notifications`：pending 登记复活申报键 `reviveEpoch` 改名 `resumed`，落盘旧键自动兼容读，向后兼容。

## 0.12.9

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.12.8

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.12.7

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0)

## 0.12.6

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0, @zhushanwen/pi-delivery-port@0.4.8 → @zhushanwen/pi-delivery-port@0.5.0)

## 0.12.5

### Patch Changes

- 32780386e: Pending registrations are now generation-aware so re-entering the running state keeps a running entity in the active diff. A resumed subagent record, a reused workflow member and a resumed workflow run all keep the same id; the registry used to ignore such re-registrations, so their earlier cancellations kept cancelling the id and the diff reported "nothing running" while work was in flight. Register events take an optional `reviveEpoch` declaration (persisted, undeclared entries keep the previous global-cancellation semantics verbatim), a cancellation covers a registration only when its recorded generation bound reaches it, and the work-running revival seams (chat round start, workflow member reuse, run resume) now re-register with the declaration while close / model-switch cold lookups stay silent. `countActiveFromEntries` / `applyPendingDiff` results are unchanged for existing session files; `delivery-port`'s "cancelled but no payload" state now defers to the live active set, so a declared revival collects as waiting instead of settled.

## 0.12.4

### Patch Changes

- 68771ad47: `collect_results` now resolves workflow member ids to their workflow run id: `pending:register` entries accept an optional `collectRootId` (persisted, normalized on read, and only honored as a non-empty string), and both explicit ids and the default wait set merge current-session subagent members onto their workflow run — so collecting a member id returns the run's aggregated result instead of missing it. Ids whose root is missing, cross-session, not a workflow, or already unregistered-but-first-seen keep conservative behavior (member id passed through unchanged).

## 0.12.3

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0, @zhushanwen/pi-delivery-port@0.4.4 → @zhushanwen/pi-delivery-port@0.4.5)

## 0.12.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0, @zhushanwen/pi-delivery-port@0.4.3 → @zhushanwen/pi-delivery-port@0.4.4)

## 0.12.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0, @zhushanwen/pi-delivery-port@0.4.2 → @zhushanwen/pi-delivery-port@0.4.3)

## 0.12.0

### Minor Changes

- ada38ebfc: collect_results 工具移除 `timeout_ms` 参数与缺省 1 小时超时：阻塞等待只在全部等待结果到达或用户中止时返回，不再有到点部分收取路径，工具描述同步更新。

## 0.11.4

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0, @zhushanwen/pi-delivery-port@0.4.0 → @zhushanwen/pi-delivery-port@0.4.1)

## 0.11.3

### Patch Changes

- d2b945a20: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.26.0 → @zhushanwen/extension-protocol@0.27.0, @zhushanwen/pi-delivery-port@0.3.1 → @zhushanwen/pi-delivery-port@0.4.0)

## 0.11.2

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.11.1

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0, @zhushanwen/pi-delivery-port@0.3.0 → @zhushanwen/pi-delivery-port@0.3.1)

## 0.11.0

### Minor Changes

- da658a786: `collect_results` 的 `outcome` 终态标注改读注销 reason 的结清解析（不可判读时新增 `unknown` 标注）；unregister 事件 reason 缺失或畸形时按 `no_result` 结算并留痕告警，不再误标为 `completed`。

## 0.10.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/pi-delivery-port@0.2.0 → @zhushanwen/pi-delivery-port@0.2.1)

## 0.10.0

### Minor Changes

- 58a70ebc9: 新增 collect_results 工具：一次调用等待并批量收取后台操作结果（bash 后台命令、workflow 等）；未指定 ids 时缺省收取当前会话全部活跃操作（自动排除 managed-session 终身条目），超时返回已到达子集、其余照常推送。

## 0.9.0

### Minor Changes

- 796f01b29: pending_notifications 结果 details 新增 summary 收起态一行摘要，并新增 TUI 折叠态渲染。

## 0.8.6

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0)

## 0.8.5

### Patch Changes

- 993ee907f: Trim the pending_notifications description by dropping the internal state-maintenance note (EventBus/session-entries bookkeeping is invisible to callers), as part of the tool-declaration slimming pass.

## 0.8.4

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.19.0 → @zhushanwen/extension-protocol@0.20.0)

## 0.8.3

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0)

## 0.8.2

### Patch Changes

- 802af968f: (no changeset body; patch version bump)

## 0.8.1

### Patch Changes

- 0d36077d4: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.16.0 → @zhushanwen/extension-protocol@0.17.0)

## 0.8.0

### Minor Changes

- 8aa4b40e8: Managed-session completion notifications now fire exactly once (notify-once claim ledger):

  - `extension-protocol`: the session-manager channel gains a `watch` action (single-key `notifyId` addressing, fire-and-forget respond payload) and maps the four new watch reasons (stopped / exited / deleted / orphaned) onto existing pending statuses
  - `session-delivery`: delivery messages accept an additive `meta` object (e.g. `notifyId`) that reaches per-message settled callbacks untouched, anchoring delivery receipts
  - `subagent-core`: the registry reconcile sweep explicitly skips `type=session` notification claims, so active claims are never reaped by workflow run-state checks
  - `pi-session-manager`: new watch-coordinator / notify-ledger / notify-content modules orchestrate watch requests with ledger discipline and session-start recovery; ships the `session-manager-ext-config` skill
  - `pi-pending-notifications`: the pending vocabulary gains the `session` type for managed-session notification claims (unknown types still normalize to workflow)

## 0.7.7

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.13.0 → @zhushanwen/extension-protocol@0.14.0)

## 0.7.6

### Patch Changes

- 8285841af: Documents the direct appendEntry unregister producers (workflow finalizeRun, reconcile sweeps, session-start reconcile) in the event contract header so the emit-side producer list matches the durable write path; no behavior change.

## 0.7.5

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
