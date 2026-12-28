# @zhushanwen/pi-subagent-cli

## 0.15.3

### Patch Changes

- 10005e2974: Load `classifyPendingEntryEvent` from the `./pending-entries` leaf subpath so the CLI binary's node-native TypeScript fallback resolves it without extension-protocol's barrel.

## 0.15.2

### Patch Changes

- e606d75e52: engine: hold round harvest while bash background tasks are pending (pending-hold)

  The pi engine harvested (SIGKILL) the child process the moment the model settled a turn. A subagent that ended its turn with blocking background tasks still running lost their completion notifications forever — the in-process notification receiver was killed before the tasks finished, so the subagent never woke up to produce its final result and the parent only ever saw an intermediate "turn completed" notice (2026-12-25 W4 incident).

  Harvest gate is now `agent_settled AND bash pending set empty`. The pending set is maintained by the stdout pump from `entry_appended(pending:register/unregister)` session events (pi RPC mode forwards all session events; bash-domain entries only — workflow/session debts never hold a round). While held, the completion steer wakes the next round; the settle after the set empties harvests normally. Fully event-driven, no timers. Abort/force-close paths unchanged (kill chain still converges a held round). Parent-visible contract: one final completion notification per round — intermediate turns no longer notify.

## 0.15.1

### Patch Changes

- a4ddf23092: Fix subagent ask_user silent hang and add observability:

  - host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
  - pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
  - `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
  - `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
  - Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

  Minor bump for `@zhushanwen/subagent-engine-sdk`, `@zhushanwen/pi-extension-logger`, and `@zhushanwen/subagent-core` (barrel re-exports `LogLevel` / `CoreLogger`): `CoreLogger` and `ExtensionLogger` gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`.

## 0.15.0

### Minor Changes

- a5be546086: 子代理协议术语统一：record→subagent、journal→run log、round→turn、epoch→reopenGeneration、rootSessionId→mainSessionId（导出、wire 契约字段、落盘 entry、引擎身份 env 键随之改名）。旧导出与旧契约 id 不保留别名，独立消费方须按下列逐条映射改名。

  ## @zhushanwen/extension-protocol（major）

  导出改名（旧名移除）：
  - `SUBAGENT_JOURNAL_MARKER`→`SUBAGENT_LOG_MARKER`、`SubagentJournalDomain`→`SubagentLogDomain`、`SubagentJournalEvent`→`SubagentRunLogEvent`、`SubagentJournalReport`→`SubagentLogReport`、`JOURNAL_REPORT_ACK`→`LOG_REPORT_ACK`、`isSubagentJournalReport`→`isSubagentLogReport`、`isJournalReportAck`→`isLogReportAck`
  - `failedRoundOf`→`failedTurnOf`
  - `PENDING_REVIVE_EPOCH_KEY`→`PENDING_RESUMED_KEY`（新增 `PENDING_RESUMED_LEGACY_KEY`，旧落盘申报键 `reviveEpoch` 仍兼容读）
  - `SubagentRecordEntry`（含 `Schema`/`Producer`/`ProducerSchema`/`Contract`）→`SubagentEntry`（同族改名）
  - `ExtensionLogRecordEventJournal*`→`ExtensionLogRecordEvents*`、`ExtensionLogRunEventJournal*`→`ExtensionLogRunEventLog*`

  契约 id（customType）改名：`record-event-journal:log`→`record-events:log`、`run-event-journal:log`→`run-event-log:log`。
  契约 id 退役：`pi-artifact:log`、`pi-host-run-store:log`、`pi-engine/read-fallback:log`、`engine-sdk/env:log`、`engine-sdk/spawn:log`、`run-event-dispatch:log`、`pi-permission/ast:log`、`taiji-client-msg-id-mapper:log`、`taiji.client-msg-id`。

  artifact 契约模块整体退役（`export * from './extensions/artifact/index'` 移除，artifacts / preview / comment / bridge / anchor 全族无替代导出）：`ANCHOR_KINDS`、`ARTIFACT_FORMATS`、`ARTIFACT_KINDS`、`ARTIFACT_MARKER`、`ARTIFACT_MARKER_ACTIONS`、`ARTIFACT_TARGETS`、`Anchor`、`AnchorKind`、`AnchorMatch`、`AnchorRect`、`AnchorResolution`、`AnchorResolveItem`、`AnchorSelection`、`ArtifactFormat`、`ArtifactInvalidation`、`ArtifactInvalidationCause`、`ArtifactInvalidationListener`、`ArtifactKey`、`ArtifactKind`、`ArtifactManifest`、`ArtifactMarkerAction`、`ArtifactMarkerKeyInput`、`ArtifactMarkerParams`、`ArtifactMarkerRequest`、`ArtifactProvider`、`ArtifactRef`、`ArtifactRendererPort`、`ArtifactTarget`、`BRIDGE_LIMITS`、`BRIDGE_PROTOCOL`、`BlockAnchor`、`BridgeAnchorsResolved`、`BridgeBridgeError`、`BridgeCapability`、`BridgeCommandType`、`BridgeContentSize`、`BridgeElementPicked`、`BridgeEnvelope`、`BridgeHello`、`BridgeNotify`、`BridgeNotifyType`、`BridgeRequestType`、`COMMENT_DELIVERY_MARKER_PREFIX`、`COMMENT_ERROR_CODES`、`CellAnchor`、`CommentAdapter`、`CommentCommand`、`CommentCommandResult`、`CommentError`、`CommentErrorCode`、`CommentReply`、`CommentThread`、`CustomAnchor`、`DATA_TJ_ID`、`DeliveryReceipt`、`DeliveryRecord`、`DeliveryRecordStatus`、`ElementAnchor`、`GraphEdgeAnchor`、`GraphNodeAnchor`、`LineAnchor`、`PROVIDER_IDS`、`PlanItemAnchor`、`PointAnchor`、`ProviderId`、`ReconcileError`、`ReconcileResult`、`TextQuoteAnchor`、`ThreadView`、`canvasGraphRenderer`、`commentDeliveryMarker`、`commentError`、`inferKindAndFormat`、`isAnchorKind`、`isArtifactMarkerPayload`、`isArtifactMarkerRequest`、`isHtmlFamilyFile`、`isValidArtifactKey`、`parseArtifactManifest`、`parseBridgeNotify`、`parseCommentDeliveryId`、`parseCommentDeliveryIds`、`planDocumentProvider`、`renderCommentDeliveryBlock`、`sidecarPathFor`、`validateArtifactRelPath`。

  随契约退役的 schema 导出：`ExtensionLogPiArtifact`、`ExtensionLogPiArtifactContract`、`ExtensionLogPiArtifactProducer`、`ExtensionLogPiArtifactProducerSchema`、`ExtensionLogPiArtifactSchema`、`ExtensionLogPiEngineReadFallback`、`ExtensionLogPiEngineReadFallbackContract`、`ExtensionLogPiEngineReadFallbackProducer`、`ExtensionLogPiEngineReadFallbackProducerSchema`、`ExtensionLogPiEngineReadFallbackSchema`、`ExtensionLogPiHostRunStore`、`ExtensionLogPiHostRunStoreContract`、`ExtensionLogPiHostRunStoreProducer`、`ExtensionLogPiHostRunStoreProducerSchema`、`ExtensionLogPiHostRunStoreSchema`、`ExtensionLogRecordEventJournal`、`ExtensionLogRecordEventJournalContract`、`ExtensionLogRecordEventJournalProducer`、`ExtensionLogRecordEventJournalProducerSchema`、`ExtensionLogRecordEventJournalSchema`、`ExtensionLogRunEventDispatch`、`ExtensionLogRunEventDispatchContract`、`ExtensionLogRunEventDispatchProducer`、`ExtensionLogRunEventDispatchProducerSchema`、`ExtensionLogRunEventDispatchSchema`、`ExtensionLogRunEventJournal`、`ExtensionLogRunEventJournalContract`、`ExtensionLogRunEventJournalProducer`、`ExtensionLogRunEventJournalProducerSchema`、`ExtensionLogRunEventJournalSchema`、`ExtensionLogTaijiClientMsgIdMapper`、`ExtensionLogTaijiClientMsgIdMapperContract`、`ExtensionLogTaijiClientMsgIdMapperProducer`、`ExtensionLogTaijiClientMsgIdMapperProducerSchema`、`ExtensionLogTaijiClientMsgIdMapperSchema`、`TaijiClientMsgId`、`TaijiClientMsgIdContract`、`TaijiClientMsgIdProducer`、`TaijiClientMsgIdProducerSchema`、`TaijiClientMsgIdSchema`。

  wire/落盘契约字段改名：`subagent-record` 条目 `rootSessionId`→`mainSessionId`、`parentRecordId`→`parentSubagentId`（写侧只写新键，旧落盘键读侧归一回落）；`subagent__*` 错误载荷 `recordId`→`subagentId`；`workflow-result` `eventsJournalPath`→`runLogPath`；subagent-group-notify 成员 `epoch`→`reopenGeneration`、`round`→`turn`（写侧只写新键，旧落盘通知旧键读侧回落）；subagent-bg-notify `outcome`→`turnOutcome`、`round`→`turn`、`epoch`→`reopenGeneration`、`totalRounds`→`totalTurns`、`lastRound*`→`lastTurn*`（写侧只写新键，除旧 `epoch` 外的旧键读侧回落；旧 `epoch` 按 C-5 裁决不入 schema、读侧忽略）；`pending:register` 新增 `deathSeq`；pending 申报键 `reviveEpoch`→`resumed`（旧落盘键兼容读）。

  ## @zhushanwen/subagent-core（major）

  改名（旧名移除）：`ChatRounds`→`ChatTurns`、`ChatRoundsDeps`→`ChatTurnsDeps`、`ContinuationRoundHandlers`→`ContinuationTurnHandlers`、`ENV_ROOT_SESSION_ID`→`ENV_MAIN_SESSION_ID`、`ENV_SELF_RECORD_ID`→`ENV_SELF_SUBAGENT_ID`、`JournalAppendListener`→`LogAppendListener`、`JournalCorruptedError`→`RunLogCorruptedError`、`JournalDomain`→`LogDomain`、`JournalWriter`→`RunLogWriter`、`JournaledDeliveryGenerations`→`DeliveryLogGenerations`、`LEGACY_RECORD_EVENT_TYPE_ALIASES`→`LEGACY_SUBAGENT_EVENT_TYPE_ALIASES`、`MemberReviveOutcome`→`MemberResumeOutcome`、`RECORD_BINDING_SIDECAR_EXT`→`BINDING_SIDECAR_EXT`、`RECORD_EVENTS_HEADER_TYPE`→`SUBAGENT_EVENTS_HEADER_TYPE`、`RECORD_EVENTS_SUFFIX`→`SUBAGENT_EVENTS_SUFFIX`、`RECORD_EVENT_TYPES`→`SUBAGENT_EVENT_TYPES`、`ROUND_REPLY_RECOVERY_TAIL`→`TURN_REPLY_RECOVERY_TAIL`、`ROUND_TERMINAL_STOP_REASONS`→`TURN_TERMINAL_STOP_REASONS`、`RecordAccess`→`SubagentAccess`、`RecordCreatedEvent`→`SubagentCreatedEvent`、`RecordEvent`→`SubagentEvent`、`RecordEventEnvelope`→`SubagentEventEnvelope`、`RecordEventFoldState`→`SubagentEventFoldState`、`RecordEventHeader`→`SubagentEventHeader`、`RecordEventInput`→`SubagentEventInput`、`RecordEventStream`→`SubagentEventStream`、`RecordEventType`→`SubagentEventType`、`RecordEventsWriteFace`→`SubagentEventsWriteFace`、`RecordLifecycle`→`SubagentLifecycle`、`RecordModelOverrideEvent`→`SubagentModelOverrideEvent`、`RecordReopenedEvent`→`SubagentReopenedEvent`、`RecordSettledEvent`→`SubagentSettledEvent`、`ResurrectDeniedError`→`ReopenDeniedError`、`RoundsCtx`→`TurnsCtx`、`RunEventJournal`→`RunEventLog`、`RunJournalScan`→`RunLogScan`、`SubagentAbandonedRoundDiskMark`→`SubagentAbandonedTurnDiskMark`、`SubagentAbandonedRoundMark`→`SubagentAbandonedTurnMark`、`SubagentEpoch`→`SubagentReopenGeneration`、`SubagentExecutionStatus`→`SubagentStatus`、`SubagentLastRoundView`→`SubagentLastTurnView`、`SubagentOutcome`→`TurnOutcome`、`SubagentRecordEntryClassification`→`SubagentEntryClassification`、`SubagentRecordEntryKind`→`SubagentEntryKind`、`SubagentRecordEntryV2`→`SubagentEntryV2`、`SubagentRecordRegisteredEntryData`→`SubagentRegisteredEntryData`、`SubagentRecordSettledEntryData`→`SubagentSettledEntryData`、`SubagentRecordSnapshot`→`SubagentSnapshot`、`SubagentRecordStore`→`SubagentStore`、`SubagentRecordView`→`SubagentView`、`SubagentRoundFacts`→`SubagentTurnFacts`、`SubagentRoundSettlementOutcome`→`SubagentTurnSettlementOutcome`、`abandonedRoundMarkFromDiskMark`→`abandonedTurnMarkFromDiskMark`、`abandonedRoundMarkToDiskMark`→`abandonedTurnMarkToDiskMark`、`appendWorkflowJournalEvent`→`appendWorkflowRunLogEvent`、`applyRecordEvent`→`applySubagentEvent`、`classifySubagentRecordEntryData`→`classifySubagentEntryData`、`cleanupExpiredEngineJournals`→`cleanupEngineArtifacts`、`clearPiWorkflowRootSessionId`→`clearPiWorkflowMainSessionId`、`collectJournaledDeliveryGenerations`→`collectDeliveryLogGenerations`、`createRecordEventStream`→`createSubagentEventStream`、`foldRecordEvents`→`foldSubagentEvents`、`hasPiWorkflowRootSessionId`→`hasPiWorkflowMainSessionId`、`hydrateReviveBaseline`→`hydrateResumeBaseline`、`isRecordEventHeader`→`isSubagentEventHeader`、`isRecordEventHeaderLine`→`isSubagentEventHeaderLine`、`journaledGenerationHit`→`deliveryLogGenerationHit`、`lastRoundFromFold`→`lastTurnFromFold`、`lookupMemberRecordId`→`lookupMemberSubagentId`、`markResurrectedImpl`→`markResumedImpl`、`notifyJournalAppended`→`notifyLogAppended`、`parseRecordEventFileLine`→`parseSubagentEventFileLine`、`parseRecordEventLine`→`parseSubagentEventLine`、`peekMemberRecordId`→`peekMemberSubagentId`、`readJournalEvents`→`readRunLogEvents`、`readJournalText`→`readRunLogText`、`readRecordBinding`→`readBinding`、`recordEventsPath`→`subagentEventsPath`、`resolveReconcileRecordEpoch`→`resolveReconcileRecordGeneration`、`resurrectClosed`→`resumeClosed`、`roundUsageSnapshot`→`turnUsageSnapshot`、`runRetentionMaintenanceRound`→`runRetentionMaintenanceSweep`、`scanRunJournal`→`scanRunLog`、`scanRunJournalWithReadStatus`→`scanRunLogWithReadStatus`、`setJournalAppendListener`→`setLogAppendListener`、`setPiWorkflowRootSessionId`→`setPiWorkflowMainSessionId`、`settleRoundImpl`→`settleTurnImpl`、`settleRoundToIdle`→`settleTurnToIdle`、`startEngineJournalGcTimer`→`startEngineArtifactGcTimer`、`startRoundImpl`→`startTurnImpl`、`summarizeResultForJournal`→`summarizeResultForRunLog`、`toRecordEventHeader`→`toSubagentEventHeader`、`updateRecordBinding`→`updateBinding`、`workflow2JournalPathFor`→`workflow2RunLogPathFor`、`workflowRunJournalPath`→`workflowRunLogPath`、`workflowRunJournalPathIn`→`workflowRunLogPathIn`、`writeRecordBinding`→`writeBinding`。

  退役（无替代导出）：`ExecutionMode`、`ExternalState`、`FileHandleLike`、`JournalFsDeps`、`JournalLine`、`JournalWiring`、`JournalWiringOptions`、`JournalWriterOpts`、`LegacyArgsSummaryIssue`、`LegacyArgsSummaryResult`、`LegacyFormatError`、`PoolFsDeps`、`PruneTerminalRunFilesOptions`、`PruneTerminalRunFilesResult`、`RUN_EVENTS_SUFFIX`、`RecordBoundEvent`、`RecordExecutionIdleEvent`、`RecordExecutionStartedEvent`、`RunEventLineIssue`、`RunEventLineIssueKind`、`RunEventLineResult`、`SubagentSession`、`SubagentSessionResult`、`WorkflowRunEnumerationStore`、`assertNotLegacyRunOnly`、`buildBoundEventPayload`、`cleanupExpiredJournals`、`createPiHostRunEnumeration`、`createRunEventJournal`、`createSubagentSession`、`eventsToSessionView`、`findRunSettledEvent`、`isBoundSignatureUnchanged`、`latestModelOverride`、`legacyRecordPath`、`mapExternalState`、`parseLegacyArgsSummary`、`parseRecordStreamLine`、`pruneTerminalRunFiles`、`replayJournal`、`resolveJournalPath`、`resolveRunEventJournal`、`runEventJournalDirOf`、`runEventJournalPathIn`、`runEventJournalPathOf`、`setRunEventJournalDirForTest`、`wireEventJournal`。

  新增导出族：`ActiveSubagentEvent`、`RETIRED_SUBAGENT_EVENT_TYPES`、`RetiredSubagentEventType`、`RunLogScanWithReadStatus`、`SubagentEventAnchor`、`SubagentResult`、`SubagentRetiredBoundEvent`、`SubagentState`、`SubagentTurnEndedEvent`、`SubagentTurnStartedEvent`、`Workflow2RunEventsRead`、`anchorFieldsOf`、`anchorSignatureOf`、`createSubagentState`、`findSessionFileBySubagentIdentity`。

  ## @zhushanwen/subagent-engine-sdk（minor，0.x 破坏信号）

  `CONTROL_ENV_ROOT_SESSION_ID`→`CONTROL_ENV_MAIN_SESSION_ID`；协议新增 fresh run 预生成 `sessionFile` 字段并移除 host / handleReady 反向通道（`sessionRef` 改经 run 应答回传），随之退役 `HostHandleReadyParams`、`sessionIdFromHandle`、`toReplayedTurn`、`aggregateUsage`、`eventsToSessionView`、`replayJournal`、`resolveJournalPath`。

  ## @zhushanwen/zcode-subagent-cli（major）

  引擎侧 `replayJournal`、`replayJournalToSessionView` 退役（会话读取降级 outcome-only、退役引擎事件流水）；zcode 引擎新增旧 wire 键兼容读；会话库迁至独立子目录（`ZCODE_SESSION_DB_PATH` 隔离库）。

  ## @zhushanwen/pi-subagent-cli（minor，0.x 破坏信号）

  `replayJournalToSessionView` 退役；pi 引擎退役 read 回退链。

  ## 迁移说明

  - 独立消费方（非本仓 workspace 内包）：「@zhushanwen/extension-protocol」跳到 2.x 后按上表改名；extension-protocol 的 artifact / comment / bridge / taiji.client-msg-id 协议整体不再提供。
  - 旧落盘数据：`reviveEpoch` 申报键、subagent-group-notify 旧键（`epoch`/`round`）、subagent-bg-notify 旧键（`outcome`/`round`/`totalRounds`/`lastRound*`；旧 `epoch` 例外——按 C-5 裁决不入 schema、读侧忽略即归世代 0 语义）、`subagent-record` 旧字段（`rootSessionId`/`parentRecordId`）、zcode 旧 wire 键均保一代读容忍，写侧只写新键。

## 0.14.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.14.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.14.0

### Minor Changes

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

## 0.13.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

- ff2ac33ae: Fix silent hijacking of the packaged subagent pi launch: `getPiInvocation` adds a highest-priority env-anchored branch keyed on `TAIJI_AGENT_PI_EXECUTABLE` (runtime L0 injection, qualified by pi-binary basename whitelist + on-disk existence), so a same-named global `pi` on the user's PATH can no longer shadow the anchored binary and crash subagents at startup (2026-12-07 undici incident); absent env keeps the previous fallback chain unchanged.

- ff2ac33ae: 投递语义统一（v13.1）：subagent-core 结果重建单点 rebuildResult + record 事件 status 投影一致性 + ExecutionRecord 聚合拆解（record-round-* 事件改名 record-execution-*，读侧兼容旧名）；subagent-workflow 新增 message_manage 撤回/编辑工具面（pending/landed 两层，显式忙拒语义）；pi-subagent-cli 输出重建规则与 core 单点对齐（镜像注释）。投递端口（delivery-port 禁改豁免适配）扩 loadAll/markOk 两方法供重放与送达凭据落盘。行为面由 tree-plant 交付流程全量门禁覆盖（41 条机器变异锚 + 真机 case）。

  **subagent-core breaking（外部消费方迁移）**：
  - 删 `isResumable` 值导出（无兼容别名）：「可续聊」不再是指针谓词——续聊准入改读 record `status` + 存活判据（hasLiveProcessHandle），语义见 lifecycle-predicates D1c 退役注。
  - `ExecutionRecord` 类型改名 `RecordExecutionState`（无兼容别名）：外部消费方 import 同步改名，字段结构不变。
  - type 最终由 merge 阶段人工确认，此处先按 breaking 事实标 major。

## 0.12.1

### Patch Changes

- 68771ad47: chore: refresh dependency range (triggered by @zhushanwen/pi-rpc@1.4.0 → @zhushanwen/pi-rpc@1.5.0, @zhushanwen/subagent-engine-sdk@0.14.0 → @zhushanwen/subagent-engine-sdk@0.14.1)

## 0.12.0

### Minor Changes

- df5ae796f: Raw mirror 记录新增生效模型 stamp：spawn 期按派发 `params.model` 播种、get_state 握手回读播种（双写取先生效者）、setModel 仅 switched 结局回读更新，经 per-record `m` 字段随帧透传（缺席 = 旧形态帧，消费方逐字段兼容），供宿主侧把引擎调用归属到孙进程自身生效模型。

## 0.11.0

### Minor Changes

- ada38ebfc: pi 引擎 CLI 的提示投递确认退役 30 秒超时通道：确认结果类型 `PromptAckKind` 不再含 `timeout` 态，`DEFAULT_PROMPT_ACK_TIMEOUT_MS` / `PROMPT_ACK_TIMEOUT_ENV`（`TAIJI_SUBAGENT_PROMPT_ACK_TIMEOUT_MS`）与 `resolvePromptAckTimeoutMs` 导出移除；引擎侧 grace/超时参数随协议同步收紧。

## 0.10.0

### Minor Changes

- d2b945a20: 子进程杀链失败成为显式终态：`killAllActiveChildren` 改为异步并返回三分类记账 `DisposeReapTally`（killed / finished / leaked，leaked 带 pid 与失败原因），杀不死的进程对应 run 以新退出码 125 显式失败收尾（新增导出 `KILL_FAILED_EXIT_CODE` / `settleExitAsKillFailed` / `describeKillFailure`），不再以「已杀 N 个」的虚高计数掩盖进程泄漏。

## 0.9.2

### Patch Changes

- 701143b67: structured-output 工具名 snake_case 化配套：结构化返回提示词与失败诊断改用 `structured_output`，读侧（resume / 结果补收的重放路径）同时识别旧连字符名 `structured-output`，旧 run 记录不失效。

## 0.9.1

### Patch Changes

- 3107549df: Recognize the snake_case tool names (`structured_output`) alongside the legacy hyphenated ones, so session and journal replay keeps working across the tool rename.

## 0.9.0

### Minor Changes

- da658a786: Engine fact chain hardening: queue edges, exit-0 anti-forgery, auto_retry frames, and the late-terminal contract; raw stop reasons and diagnostics now bind to the stop frame with same-frame semantics.

## 0.8.1

### Patch Changes

- a89eb7208: fix: resolve task-pi spawn correctly when the engine process runs under the Electron executor

  Packaged taiji spawns the engine CLI with the host Electron binary as the node
  executor (ELECTRON_RUN_AS_NODE=1), so the engine process execPath is Electron,
  not the pi binary. getPiInvocation's "non-node/bun execPath means pi binary"
  heuristic then spawned Electron with pi CLI flags, which the node option parser
  rejects ("bad option: --mode", exit 9) — every subagent/workflow dispatch failed
  within milliseconds. Branch 2 now requires the execPath basename to match the pi
  binary naming (npm bin or pi-<platform>-<arch>); otherwise it falls through to
  `pi` on PATH, which the runtime already makes resolvable via the injected PATH
  prefix.

## 0.8.0

### Minor Changes

- 58a70ebc9: Prompt 送达回执制度化 + fd3 raw 镜像（relay-spawn-transport M2/M3，ADR-0145）：

  - 新增 prompt-ack tracker：pi 的 prompt response 是唯一成功回执（`success:true` + disposition `started` / `queued` / `handled` 三态皆受理），stdout 活性只取消「写入后 30s 完全零输出」计时器（`TAIJI_SUBAGENT_PROMPT_ACK_TIMEOUT_MS` 可覆盖/关闭）——零输出 → `engine_prompt_not_delivered`、`success:false` → `engine_prompt_rejected`（带 pi error 文本）、stdin 不可用 / EPIPE 立即失败；**不自动重试**（prompt 可能已产生副作用）。
  - 新增 fd3 raw stdout 镜像写入：`TAIJI_ENGINE_RAW_MIRROR=1` 宣告后按字节层行切分写 `{v,recordId,seq,b64}` NDJSON 到 fd3，per-recordId 进程级单调 seq，写失败/队列超限丢弃计数（不阻塞主链，live 流是派生视图）。
  - spawn 环境形状随之调整：control env 取代 relay env，任务 pi env 出站契约与 `TAIJI_ENGINE_RAW_MIRROR` 剥除由测试锁定。

## 0.7.2

### Patch Changes

- 993ee907f: chore: refresh dependency range (triggered by @zhushanwen/pi-rpc@1.2.0 → @zhushanwen/pi-rpc@1.3.0)

## 0.7.1

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.10.0 → @zhushanwen/subagent-engine-sdk@0.10.1)

## 0.7.0

### Minor Changes

- 32854b942: Add a runtime model-switch (setModel) protocol across the subagent engine stack. subagent-engine-sdk grows the engine contract: a `setModel` forward method, an optional `capabilities.setModel` flag ("native" | "unsupported"), a dedicated error-code vocabulary (`engine_model_not_in_snapshot`, `engine_credential_missing`, `engine_state_readback_failed`) plus the `engine_run_not_active` not-active code. pi-rpc adds `buildSetModelCommandFrame` for the pi `set_model` RPC command; pi-subagent-cli implements the pi-side control channel (control responses, engine setModel path, stdin writer). zcode-subagent-cli wires the same method through its app-server launcher. subagent-core orchestrates per-record and run-level switches (chat + workflow re-dispatch, override persistence and aggregate replies) and exports the new switch services and types from its barrel.

## 0.6.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 0.5.0

### Minor Changes

- 0d36077d4: Writes the subagent identity env chain into spawned child processes (selfRecordId / agent / task / depth / rootSessionId / rootCwd per the SDK identity-env key table), applied after the outbound-env deny list.

## 0.4.5

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.7.0 → @zhushanwen/subagent-engine-sdk@0.7.1)

## 0.4.4

### Patch Changes

- 50f31a73c: Subagent crash kill-chain hardening (from the 2026-09-24 kill-chain forensics: every "crash" that day was a host-side SIGTERM, and 41 of 64 kill-on-disconnect log lines were normal post-settled reaping). Exit-code folding for signal-killed children is now POSIX 128+signo (SIGTERM reads 143, matching the runtime-side view; bare 128 misled triage). The relay proxy sends a goodbye frame before exiting on host SIGTERM, so runtime logs distinguish normal teardown (info) from abnormal disconnects (warn + kill decision) — kill behavior is unchanged. The orphan sweep tiers disposal by activity: idle orphans are reaped immediately, still-productive ones are marked pending (persisted in the pid file), deferred with a 30-minute hard cap and a recheck timer, ending the restart-storm oscillation where a just-recovered subagent was reaped by the next runtime generation; re-registering a recordId also reaps the superseded live pid instead of orphaning its ledger entry. Shutdown now waits for in-flight kill chains before the runtime exits (unref timers previously died with the process, leaving SIGTERMed-but-alive children). Failure notices to the main agent carry a recovery tail that warns to check action:'list' before manually taking over (parallel recovery rounds duplicated work in the incident), and dispose-time killAll logs which still-active children it is about to kill — the previously missing first-scene evidence for host-side disconnects.

## 0.4.3

### Patch Changes

- 43a50ae2e: Test hardening: pin git locale and strip ambient relay env in baseline suites so suite results no longer depend on host locale/relay state.

## 0.4.2

### Patch Changes

- 8285841af: Restores worktree cwd conduction lost by engine protocolization: a `cwd` present on the run-context wire is now merged back into the local full task before `engine.run`. Absent `cwd` stays absent (additive wire semantics) and the engine falls back to its own process cwd, so worktree-isolated subagent sessions spawn with the intended working directory again.

## 0.4.1

### Patch Changes

- a59739edb: refactor: drop dead shells and share runtime/subagent primitives
