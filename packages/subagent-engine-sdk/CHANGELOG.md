# @zhushanwen/subagent-engine-sdk

## 0.18.0

### Minor Changes

- a4ddf23092: Fix subagent ask_user silent hang and add observability:

  - host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
  - pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
  - `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
  - `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
  - Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

  Minor bump for `@zhushanwen/subagent-engine-sdk`, `@zhushanwen/pi-extension-logger`, and `@zhushanwen/subagent-core` (barrel re-exports `LogLevel` / `CoreLogger`): `CoreLogger` and `ExtensionLogger` gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`.

## 0.17.0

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

## 0.16.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.16.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.16.0

### Minor Changes

- 31bf5fee3: Rename five public types to the `Engine*` family and keep the old names as deprecated aliases for one release cycle.

  The generic-word disambiguation pass renamed `RunContext` → `EngineRunContext` (port-contract) and `RunParams` → `EngineRunParams`, `RunResult` → `EngineRunWireResult`, `CancelParams` → `EngineCancelParams`, `ReadParams` → `EngineReadParams` (protocol/methods) without a version bump. This changeset restores the five old names as `@deprecated` type aliases pointing at the new types, so third-party engines keep compiling; remove the aliases at the next major. Wire shapes are unchanged.

## 0.15.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

- ff2ac33ae: Engine child env gains the L0 infra key `TAIJI_AGENT_PI_EXECUTABLE` plus a matching optional `piExecutable` option on `EngineChildEnvOptions` (injected via `injectL0InfraKeys`, deliberately not deny-listed so nested pi inherits the same anchor), letting engines pin nested pi invocations to the runtime-provisioned binary instead of falling back to a PATH lookup.

## 0.14.1

### Patch Changes

- 68771ad47: Comment-only maintenance: update wire-field-locks references. No runtime behavior change.

## 0.14.0

### Minor Changes

- ada38ebfc: 引擎杀链从「SIGTERM → 优雅窗等待 → SIGKILL 升级」改为 SIGTERM+SIGKILL 背靠背直发：`killChain` 改为同步返回，`KillChainOptions.graceMs` / `PidChainOptions.graceMs` / `DEFAULT_KILL_GRACE_MS` / `DEFAULT_NATIVE_INTERRUPT_GRACE_MS` 与宿主超时合成终态（`HOST_TIMEOUT_ABORT_REASON` / `synthesizeTimeoutOutcome` / `engineTimeoutDetail`）移除，引擎进程探测不再设超时。

## 0.13.0

### Minor Changes

- d2b945a20: Removed the never-wired env-based nested-spawn rejection API (`assertNotNestedSpawn`, `NestedSpawnRejectedError`) as part of retiring nested dispatch: child processes are assembled without dispatch tools, so env detection was dead code. The env marking and native-marker stripping primitives (`NESTED_SPAWN_ENV`, `buildNestedSpawnEnv`, `ExecutionNestingContext`) are unchanged.

## 0.12.1

### Patch Changes

- 701143b67: Strip `TAIJI_RUNTIME_ID` from the environment of processes spawned by the subagent engine: the runtime instance marker issued by the supervisor per spawn is now on the engine env deny list, so descendant processes no longer inherit a stale instance id from an already-exited runtime and present it as their own.

## 0.12.0

### Minor Changes

- da658a786: AgentOutcome gains additive promptDisposition and observations fields.

## 0.11.0

### Minor Changes

- 58a70ebc9: Relay 通道退役、control 通道上位的公共面变更（relay-spawn-transport M3，ADR-0145）：

  - 删除 `relay-env` 与 `relay-frames` 模块及其 re-export——`TAIJI_SUBAGENT_RELAY_*` env 键与 relay 帧词表（kind / dir / reject reason）不再从 SDK 导出；
  - 新增 `control-env` 模块：control 通道 env 键（`TAIJI_SUBAGENT_CONTROL_SOCKET` / `TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID`）与 transport 选择谓词 `isControlEnvActive` 的单源；
  - `protocol` 面新增 control 协议词表（control 帧 / 方法）与 `ENGINE_TRANSPORT_ERROR_CODES` 族。

  迁移：relay env / 帧常量的导入改指 control 面；托管态判定一律经 `isControlEnvActive`（禁各处自读 env）。0.x 版本线按 pre-1.0 惯例以 minor 记录本次破坏性表面变更（removed exports）。

## 0.10.1

### Patch Changes

- 0c4bec66e: Unify zcode synced provider config path segments behind the SDK path helpers so the CLI and runtime resolve the same locations; kill-chain inherits the shared errno predicate.

## 0.10.0

### Minor Changes

- 32854b942: Add a runtime model-switch (setModel) protocol across the subagent engine stack. subagent-engine-sdk grows the engine contract: a `setModel` forward method, an optional `capabilities.setModel` flag ("native" | "unsupported"), a dedicated error-code vocabulary (`engine_model_not_in_snapshot`, `engine_credential_missing`, `engine_state_readback_failed`) plus the `engine_run_not_active` not-active code. pi-rpc adds `buildSetModelCommandFrame` for the pi `set_model` RPC command; pi-subagent-cli implements the pi-side control channel (control responses, engine setModel path, stdin writer). zcode-subagent-cli wires the same method through its app-server launcher. subagent-core orchestrates per-record and run-level switches (chat + workflow re-dispatch, override persistence and aggregate replies) and exports the new switch services and types from its barrel.

## 0.9.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 0.8.0

### Minor Changes

- 0d36077d4: 修复 npm 发布形态 `./server` 导出入口断裂：publishConfig.exports['./server'] 的 import/default 条件此前误指 TS 源码（src/server/index.ts），而 files 白名单不含 src，npm 消费者经 ESM/default 条件解析必报 MODULE_NOT_FOUND；现全部条件改指 dist 产物，对齐 './' 与 './protocol' 出口形态。

## 0.7.1

### Patch Changes

- 8aa4b40e8: Source-only annotation pass: oe-exempt framework markers added to protocol contract type exports (ReconciledMarkerData / ModelCatalogEntry); no behavior change.

## 0.7.0

### Minor Changes

- 50f31a73c: New `relay-frames` module exports the relay channel frame vocabulary as the single source: `RELAY_FRAME_KINDS` (handshake/accept/reject/data/exit), `RELAY_FRAME_DIRS` (down/up/up-stderr), and `RELAY_REJECT_REASONS` (version/identity/duplicate/malformed), plus derived union types. The runtime relay registry previously spelled these sixteen frame literals inline at construction and comparison sites — the runtime side now imports the constants, and the zero-dependency relay.mjs proxy keeps its embedded literals but gains conformance assertions locking every protocol point (frame construction, negotiation comparison, pump direction, exit) to the SSOT values, closing the gap where the env-constant family had a static lock while the frame vocabulary relied only on end-to-end behavioral tests.

- 50f31a73c: Subagent crash kill-chain hardening (from the 2026-09-24 kill-chain forensics: every "crash" that day was a host-side SIGTERM, and 41 of 64 kill-on-disconnect log lines were normal post-settled reaping). Exit-code folding for signal-killed children is now POSIX 128+signo (SIGTERM reads 143, matching the runtime-side view; bare 128 misled triage). The relay proxy sends a goodbye frame before exiting on host SIGTERM, so runtime logs distinguish normal teardown (info) from abnormal disconnects (warn + kill decision) — kill behavior is unchanged. The orphan sweep tiers disposal by activity: idle orphans are reaped immediately, still-productive ones are marked pending (persisted in the pid file), deferred with a 30-minute hard cap and a recheck timer, ending the restart-storm oscillation where a just-recovered subagent was reaped by the next runtime generation; re-registering a recordId also reaps the superseded live pid instead of orphaning its ledger entry. Shutdown now waits for in-flight kill chains before the runtime exits (unref timers previously died with the process, leaving SIGTERMed-but-alive children). Failure notices to the main agent carry a recovery tail that warns to check action:'list' before manually taking over (parallel recovery rounds duplicated work in the incident), and dispose-time killAll logs which still-active children it is about to kill — the previously missing first-scene evidence for host-side disconnects.

## 0.6.1

### Patch Changes

- 43a50ae2e: Design-code-sync round 1: fixes dangling references, tightens message purity, and splits the error-mapping path.

## 0.6.0

### Minor Changes

- 8285841af: Protocol surface hardening plus a shared zcode path module. `RunContextParams.cwd` is now optional — absent means the engine falls back to its own process cwd (additive wire semantics; worktree-isolated runs still carry the worktree path). Tolerant semantics for unknown members are codified: engines must answer unknown forward methods with the registered `engine_method_unsupported` passthrough error code (never hang or crash), and hosts answer unknown `host/*` reverse channels with `{unsupported:true}` so the sending engine takes its own degradation path. The AgentEvent vocabulary is compile-locked (per-member `EventName` constraint, SSOT constant, noop-safe markers for unknown-event tolerance), and the field-attribution criteria and evolution policy are codified as the protocol constitution headers (ADR-0071). New `zcode-db-paths` module exports `ZCODE_HOST_DB_SUFFIX` / `ZCODE_ISOLATED_DB_SEGMENTS` as the single source of the zcode session-db path contract shared by the engine write side and the host read side. The engine env deny list additionally strips `TAIJI_PRESET_FALLBACK_FROM` / `TAIJI_PRESET_FALLBACK_TO` (per-run facts that would false-disclose when inherited one hop into sub-agents).

## 0.5.1

### Patch Changes

- a59739edb: refactor: drop dead shells and share runtime/subagent primitives
