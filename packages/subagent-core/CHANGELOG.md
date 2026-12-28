# @zhushanwen/subagent-core

## 6.0.1

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 6.0.0

### Major Changes

- a4ddf23092: Fix subagent ask_user silent hang and add observability:

  - host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
  - pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
  - `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
  - `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
  - Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

  Minor bump for `@zhushanwen/subagent-engine-sdk`, `@zhushanwen/pi-extension-logger`, and `@zhushanwen/subagent-core` (barrel re-exports `LogLevel` / `CoreLogger`): `CoreLogger` and `ExtensionLogger` gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`.

- a4ddf23092: 破坏性子路径与导出面变更（workflow 域重做切流）：已发布的 `./workflow2` 子路径改名为 `./workflow`（旧子路径不再提供）；同时退役 4 个旧编排聚合导出类型（`RunModelSwitchAggregateInput`、`RunSwitchAggregateResult`、`RunSwitchMemberFailure`、`RunSwitchMemberState`）。消费方须按 `./workflow` 新契约面迁移。

## 5.0.0

### Major Changes

- a5be546086: Model tiers read side: export `readEffectiveModelTiers`, `formatModelTierList` (`<available_model_tiers>` injection renderer) and tier entry types; workflow engine dispatch now passes run-level thinking-level inheritance through a dedicated `inheritThinkingLevel` channel so tier-built-in levels no longer get overridden by run-level values.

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

## 4.0.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 4.0.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 4.0.1

### Patch Changes

- d4d02f9b5: Fix workflow2 regressions introduced by the legacy cleanup: restore subagent tray widget and journal push wiring, session shutdown cleanup, and lastEngine baseline seeding; add run-domain journal append notifications and wf2-aware run journal reads/writes (model override, terminal check, member reuse bindings, pending sweep evidence).

## 4.0.0

### Major Changes

- 31bf5fee3: Model and thinking-level resolution now follows one rule table across session creation, subagent dispatch, and the two new model-switch tools; two tools change visibility.

  - Rule table: model + thinkingLevel → both applied (an unknown model fails before anything starts, an unsupported thinking level falls back to that model's highest available level); thinkingLevel alone → rejected (a level with no explicit model has no model to belong to; an agent `.md` frontmatter model counts as explicit); model alone → that model's highest available level; neither → inherit the calling session's model AND thinking level (session creation) or the main agent's current model and level (subagent dispatch).
  - `create_managed_session` gains a `thinkingLevel` parameter and no longer falls back to the global default model when neither parameter is given — it inherits the calling session's model and thinking level.
  - New tool `set_session_model` (session-manager): changes the model and thinking level of a session (the calling session by default). A session that is not running is activated first. The result carries the values read back from the engine.
  - New tool `subagent_set_model` (subagent-workflow): changes a subagent record's or a whole workflow run's model and thinking depth. Running subagents switch the model immediately while the thinking level is recorded for the next run; the reply states which case applies.
  - Exposure: `send_to_session`, `read_session_history` and `subagent_message` are now declared to the model on every request (no tool search needed), alongside the two new tools.

- 31bf5fee3: 修复内置 workflow `review-fix-loop` 的聚合器 schema 缺陷：`suggestion_ids` 只在 `freshState()` 中声明而未进入 `aggregatorSchema.properties`，导致结构化输出拒绝该字段、任何含 suggestion 的轮次必然以 `aggregator-failure` 终止。现已在 schema 内声明该字段并移除 `freshState()` 中的无效副本，重建 pi / zcode 双平台产物。

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

- 31bf5fee3: workflow 编排域换代（workflow2 引擎）：barrel 删除旧编排域全部导出（runWorkflow / abortRun / resumeRun / Budget / Trace / AgentCall / WorkflowRun / DoneReason / parseWorkflowDag / lintScript / WorkerHostImpl / generateWorkflowScript / ALL_RUN_OUTCOMES 等约 60 个符号），旧 LauncherDeps 编排世界退役；新增 `./workflow2` 语义子入口（引擎装配 / journal 存储 / 骨架解析 / 沙箱静态检查 / 领域类型），barrel 新增 collapseToSingleLine。proper-lockfile 依赖移除——跨进程锁改零依赖 src/shared/file-lock.ts 目录锁协议（属主 pid+starttime CAS 接管）。

## 3.0.0

### Major Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

- ff2ac33ae: 投递语义统一（v13.1）：subagent-core 结果重建单点 rebuildResult + record 事件 status 投影一致性 + ExecutionRecord 聚合拆解（record-round-* 事件改名 record-execution-*，读侧兼容旧名）；subagent-workflow 新增 message_manage 撤回/编辑工具面（pending/landed 两层，显式忙拒语义）；pi-subagent-cli 输出重建规则与 core 单点对齐（镜像注释）。投递端口（delivery-port 禁改豁免适配）扩 loadAll/markOk 两方法供重放与送达凭据落盘。行为面由 tree-plant 交付流程全量门禁覆盖（41 条机器变异锚 + 真机 case）。

  **subagent-core breaking（外部消费方迁移）**：
  - 删 `isResumable` 值导出（无兼容别名）：「可续聊」不再是指针谓词——续聊准入改读 record `status` + 存活判据（hasLiveProcessHandle），语义见 lifecycle-predicates D1c 退役注。
  - `ExecutionRecord` 类型改名 `RecordExecutionState`（无兼容别名）：外部消费方 import 同步改名，字段结构不变。
  - type 最终由 merge 阶段人工确认，此处先按 breaking 事实标 major。

- ff2ac33ae: workflow DAG 可视化事实化重设计（ADR-0213）。公共导出面新增：WorkflowDagFindingSummary / WorkflowDagPhaseCertainty 两个类型导出；parseWorkflowDag 语义扩展（phaseCertainty sound-or-multi 四态、unsupported 错误臂、新节点 kind）。引擎侧：worker 原生链式签名 agent(name, persona).ask()（PRE 模块级 registerAskSchemas 注册表 + __invalidAsk 契约）、帧名过滤适配 Bun blob: 形态、batch/fan-out 内核反转为纯数据（buildMemberCalls/settleMembers）；方言分析单源 = 包内 analyzeWorkflowScript（lintScript / parseWorkflowDag 消费，不在公共导出面；lintScript 为基线已有导出）。pi-subagent-workflow 扩展的工具面随引擎签名与方言门禁同步（generate/run 拒绝越方言脚本）。

## 2.6.0

### Minor Changes

- 32780386e: Pending registrations are now generation-aware so re-entering the running state keeps a running entity in the active diff. A resumed subagent record, a reused workflow member and a resumed workflow run all keep the same id; the registry used to ignore such re-registrations, so their earlier cancellations kept cancelling the id and the diff reported "nothing running" while work was in flight. Register events take an optional `reviveEpoch` declaration (persisted, undeclared entries keep the previous global-cancellation semantics verbatim), a cancellation covers a registration only when its recorded generation bound reaches it, and the work-running revival seams (chat round start, workflow member reuse, run resume) now re-register with the declaration while close / model-switch cold lookups stay silent. `countActiveFromEntries` / `applyPendingDiff` results are unchanged for existing session files; `delivery-port`'s "cancelled but no payload" state now defers to the live active set, so a declared revival collects as waiting instead of settled.

- 32780386e: Engine transport drops its local time-window options (connect/hello/open/close) and closes channels purely event-driven — timeouts are now solely the runtime's responsibility — and background notifications are validated against the producer schema before sending.

## 2.5.0

### Minor Changes

- 68771ad47: Resource discovery gains two settings-driven slots (`user-discovery`, `project-discovery`) that bridge taiji's subagent load-path settings into pi discovery: they are scanned before the forced `user-pi` dirs (forced dirs still shadow them), and project discovery sits after user discovery so the settings page's "project wins" ordering maps correctly onto the last-writer-wins scan. Same-name duplicates across the two new slots keep the duplicate warning (treated as user sources, not install topology).

  Workflow-dispatched subagents now pass their parent run id as `collectRootId` on `pending:register`, letting the host's `collect_results` merge member ids onto the run's aggregated result, and the unregister reason emitted at record finalization carries the execution outcome instead of the lifecycle status.

## 2.4.2

### Patch Changes

- df5ae796f: worker 脚本宿主预声明段删除 `args` 别名（`$ARGS` 是唯一参数契约）。该别名无文档、全仓零消费者，且与本地构建产物的参数清洗段惯用名 `const args = {}` 在同作用域拼接下解析期冲突（SyntaxError）。删除后：脚本内 `const args` 声明合法（本地清洗副本形态），引擎参数 API 面收敛为 `$ARGS` 单一名。

## 2.4.1

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 2.4.0

### Minor Changes

- 81bf59ceb: subagent_batch 工具切换专用执行体模板 `batch`：批量派发不再走通用 `fan-out` 模板，改为专用的「N 个独立任务并行派发 + 全量收集」模板——**去掉 aggregate 归约节点**，成员结果原样全量返回（`outcome.results`），归约由主 agent 自行完成（批量契约 = 把事实收齐，不替主 agent 下结论）。收集内核（成员对象校验 / 派发 / allSettled 降级 / deliverables 产物契约谓词 / 通知体积保序截断 / partial 收尾）收敛为 `workflows/_shared/batch-collect.cjs` 单实现，`batch` 与 `fan-out` 两模板共用，通用 `fan-out` 模板的可选 `aggregate` 归约段保留供直跑场景按需使用。

- 81bf59ceb: workflow 失败可感知性与派发卫生加固：① 脚本按模板族约定 `return {status:"failed"}` 收尾时，run 终态由 done/partially_succeeded 改档 failed（reason 携 failedStep）——此前脚本层失败结论只存在于 Script Result 段正文，run 终态恒显 completed，托盘画绿勾、通知写 "done (completed)"，页面与 runtime 感知不到失败；② workflow agent 派发空/非字符串/纯空白 prompt 时同步抛错 fail-fast（零池占用、零孤儿 record），不再派出空转轮次。

## 2.3.2

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 2.3.1

### Patch Changes

- 20e2d850c: Unify providers.json / quota-cache.json path formulas into the shared provider-store-paths pure module so all consumers resolve the same storage locations.

## 2.3.0

### Minor Changes

- ada38ebfc: 记录级时间机制退役：空闲计时器（`armIdleTimer` / `DEFAULT_IDLE_TIMEOUT_MS` 等）、armed-receipt 超时（`ARMED_RECEIPT_TIMEOUT_MS` / `TAIJI_SUBAGENT_ARMED_RECEIPT_TIMEOUT_MS`）、取消结算宽限窗（`CANCEL_SETTLE_GRACE_WINDOW_MS`）、控制通道连接超时常量与时间预算工具（`scheduleTimeBudget` / `assertSafeTimerDelay` / `assertEntryTimeBudget` / `maxTurnsToWatchdogMs` 等）全部移除；记录轮次新增 `markRecordRoundActive` 标记。

## 2.2.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 2.2.0

### Minor Changes

- d2b945a20: 通知投递门 `notifyGateAllowsDelivery` 收窄为单维判定（放弃轮标记命中阻断），删除第二参数与 `NotifyGateInbound` 导出类型（跨世代重复帧改由 notifyId 投递日志判重承接）；孤儿 run 对账的存活引用集只解析 v2 注册条目，v1 快照与 pre-W17 link 指针条目按不存在处理（已裁决无存量数据）。

- d2b945a20: 派发模型校验新增 scoped-models 白名单：显式指定的模型（工具参数 / agent frontmatter / 用户热切覆盖）须落在 `<agentDir>/config/providers.json` 的 `scopedModels` 清单内（空清单 = 未启用，ctxModel 继承层不拦），并新增导出 `scopedModelKey` / `assertModelWithinScoped` / `readScopedModels` / `getScopedModelsPath` 与 `ModelConfigService.getScopedModels()`。

## 2.1.2

### Patch Changes

- 701143b67: review-fix-loop 的 suggestion 进入问题台账：aggregator 返回 suggestion_ids，R1/R2+ 与 must-fix 同源追踪；suggestion>0 但 suggestion_ids 缺失/条数不足视为聚合缺陷（重试一次后 aggregator-failure，不再只 WARN 放行）；fixer 任务文档覆盖 suggestion、ES3 覆盖校验对未处理的 active suggestion 判 fix-failure、R2 对账与终态残留清单覆盖 suggestion——修复 suggestion 只在 markdown 表中、漏修仍可达 clean 终态的问题。

- 701143b67: structured-output 工具名 snake_case 化配套：结构化返回提示词与失败诊断改用 `structured_output`，读侧（resume / 结果补收的重放路径）同时识别旧连字符名 `structured-output`，旧 run 记录不失效。

- 701143b67: 修复冷启动扫描崩溃：索引命中腿不再对象展开索引条目（`{ ...hit }` 会把 number 型 turns/totalTokens 等统计字段泄漏进身份基底，collectRecords 迭代即抛 TypeError），改为显式逐字段装配；泄漏形态再出现时按轻量基底降级并 warn（含恢复动作提示）。

## 2.1.1

### Patch Changes

- 3107549df: Fix a cold-start crash where index stat fields leaked into the session identity base; the review-fix-loop script follows the snake_case tool rename.

## 2.1.0

### Minor Changes

- da658a786: EnginePort.listModels 改为 union 门面：manifest 静态快照可枚举时同步返回快照（不发帧），无静态枚举（省略 / null / dynamic:true 空清单）时经协议 listModels RPC 取引擎活清单（10s 控制域超时）。engineDefaults 偏好层成员校验（resolveEngineModelWithTranslation）随之异步化：远程引擎的失效偏好模型引用在派发前被拦截（原先只在引擎侧以 model_not_available 失败）；RPC 失败放行并按引擎一次性 warn，引擎侧 validateModel/run prepare 防线保留。

- da658a786: review-fix-loop（pi 内置版）新增统一 commit 的 content 补修子循环：commit 被提交前检查拦截且恢复需改仓库内文件时，自动派补修 agent 按报错原文补全（上限 2 次，含 git status 快照差集对账与显式路径 add），不再直接 fix-failure 终态交人工。聚合失败重试改为回注失败原因（报告已写好场景命中率提升）。跨轮条目字段继承（防空壳）与补修子循环已单源化：实装移入 workflows/src/review-fix-loop.shared.ts，与 zcode 版（~/.zcode/workflows/review-fix-loop.dwf.ts）共用同一实现，经 pnpm build:workflows 构建拼装双平台产物。

- da658a786: Raise review-fix-loop wall-clock defaults to 2h: reviewer / aggregator / retry / env-fix / repair agent timeouts (was 1h / 20min / 10min) and the git retry / stage / status wrappers (was 60s / 30s) in the pi build; the zcode build's git/sh runner now passes an explicit 2h timeout instead of falling back to the engine's 300s default. Commits carrying pre-commit hooks and instrumented gate runs under load were being killed by the short defaults.

## 2.0.1

### Patch Changes

- 318994f4a: Align the recovery hints embedded in runtime messages with the batch tool rename in `@zhushanwen/pi-subagent-workflow` (`subagents` → `subagent_batch`): the workflow-origin messaging rejection now says results are re-dispatched via `subagent_batch`, the nested-teardown warning points at `subagent_manage action:'list' includeWorkflow:true` plus `subagent_batch`, and the `workflows/fan-out.js` template usage text names `subagent_batch`. No behavior change — these strings name the workflow package's tool registration names (cross-package implicit contract, see docs/extensions/extension-conventions.md) and are locked verbatim by unit and e2e assertions.

## 2.0.0

### Major Changes

- e37e7e659: Reject legacy fan-out args shapes with dedicated migration messages. Legacy shapes (`tasks` elements as plain strings, or a top-level `agents` key) now fail with an explicit migration hint — naming the old shape, the mapping from `agents="/a.md,/b.md"` to per-member `agent`, and the recovery action (re-dispatch a new run with member-object tasks) — both at the ajv chokepoint (`validateRunArgs`) and as a second layer inside the fan-out workflow script for hosts that bypass validation. Rejection semantics are unchanged (schema stays the sole type authority).

- e37e7e659: Breaking: the bundled `workflows/fan-out.js` template (published via the `./workflows/*` export) now takes `tasks` as an array of member objects, and the `agents` param is removed.

  - `tasks: [{ task, agent?, model?, thinkingLevel? }]` — each member can set its own executor, model, and thinking level; fields a member omits inherit the run-level `$MODEL` / `$THINKING_LEVEL`. Old CLI forms `tasks=["..."]` / `agents="..."` fail loudly in `validateRunArgs` before the worker starts — `workflow_run` callers that drive fan-out directly must switch to member objects.
  - `aggregate` remains a template-only param; the batch tool side (`subagents`) changed the same way in `@zhushanwen/pi-subagent-workflow` — see that package's changeset for the tool-side migration table.

  Add the run member view API for workflow run status: `runMemberViews(run, { records?, now })` derives one row per dispatched member (four-state `MemberState`, record-first with trace fallback, per-`stepIndex` dedup), with `RunMemberView` / `RunMemberRecordView` / `RunMemberEventView` types, `lastErrorOf(eventLog)` derivation, and the `memberViewLine` / `truncateRunMemberViews` render-budget pair (8,000-char budget, failed/cancelled rows kept on truncation). `ArgsValidationError` is now exported from the package barrel so hosts can catch it by type.

## 1.6.1

### Patch Changes

- df839883b: Fix packaged-app subagent dispatch failure: session-store path derivation inside pi/engine processes no longer routes through @taiji/shared getDataDir (whose C-proc-26 admission check throws when TAIJI_AGENT_PACKAGED is stripped by the C-proc-09 outbound deny list). Store formulas now import from the new pure module @taiji/shared/session-store-paths, with the base resolved via getEngineDataDir (env TAIJI_AGENT_DATA_DIR → host dataRoot). Adds a bundle-time + postbuild machine gate (C-ext-31) that rejects any staged extension/engine bundle containing the admission-check code.

  Data root migration notice: for standalone pi installs (no taiji env), the session store tree root moves from `~/.taiji-dev` to the pi agent directory (`getAgentDir()`). Records written to the old root before this change will no longer be discovered; no read-only fallback channel is introduced (the old root was the taiji dev tree, never shared with the pi instance, and a fallback would recreate a journal/store dual-root split). The taiji-hosted form is unaffected — its env (`TAIJI_AGENT_DATA_DIR` / `TAIJI_AGENT_PACKAGED`) is always injected.

## 1.6.0

### Minor Changes

- 58a70ebc9: 补齐 staged 引擎 cli 形态的翻译面缺口（ADR-0142）：引擎 manifest 新增可选 modelTranslation 段，RemoteEngine 按声明装配/摘除 translateModelRef 成员（纯查表改写，与 capabilities/modelCatalog 同款注册期快照模式）——此前该成员仅在 in-process 引擎类实装，桌面端派发层翻译整体静默失效，偏好层死值直穿引擎侧报错；派发层编排新增生效回执：翻译面缺席按引擎一次告警，不再静默。

  **BREAKING（relay 通道退役，ADR-0145 M3）**：删除 `./relay-env` 公开子入口——`package.json` 的 `exports` 与 `publishConfig.exports` 同步移除，`src/execution/relay-env.ts` 删除。迁移：relay env 键 / 帧词表改用 `@zhushanwen/subagent-engine-sdk` 的 `control-env` 与 `protocol` 面；引擎 spawn 权收归 runtime control server（standalone 走 local transport，选择谓词 = SDK `isControlEnvActive`）——仍在经 core `./relay-env` 子入口导入的消费方须改为从 SDK control 面导入。

## 1.5.3

### Patch Changes

- 796f01b29: 补齐 staged 引擎 cli 形态的翻译面缺口（ADR-0142）：引擎 manifest 新增可选 modelTranslation 段，RemoteEngine 按声明装配/摘除 translateModelRef 成员（纯查表改写，与 capabilities/modelCatalog 同款注册期快照模式）——此前该成员仅在 in-process 引擎类实装，桌面端派发层翻译整体静默失效，偏好层死值直穿引擎侧报错；派发层编排新增生效回执：翻译面缺席按引擎一次告警，不再静默。

## 1.5.2

### Patch Changes

- 7babdefa7: Fix executeAndAwait engine resolution: the run now resolves its engine through a one-shot window keyed by the record id (the same key as the journal task id) and disposes that window at both settle points, instead of the keyless path that returned a read-only proxy for per-window engines and made engine.run() throw WindowScopeEngineError (this broke canvas reviewer dispatch). Also harden review-fix-loop aggregation: reject duplicate (round, id) entries within one review-append batch instead of silently keeping the last one, and carry title/severity through on aggregator carry-forward entries.

## 1.5.1

### Patch Changes

- 993ee907f: Fix engine descriptor assembly dropping the manifest `processModel` declaration: engines declaring `shared-service` (zcode) were misjudged as `per-window`, so direct subagent dispatch failed with `engine_window_scoped` and workflow members cold-started a fresh engine process per run instead of sharing the registry singleton.

## 1.5.0

### Minor Changes

- 0c4bec66e: Dispatch now resolves model selection through a four-layer priority (explicit override, engine default, task preset, session model), engineDefaults keys are sanitized at write time and read directly at dispatch, and standalone reclamation mechanisms superseded by session-delete cascade are retired.

## 1.4.0

### Minor Changes

- 32854b942: Add a runtime model-switch (setModel) protocol across the subagent engine stack. subagent-engine-sdk grows the engine contract: a `setModel` forward method, an optional `capabilities.setModel` flag ("native" | "unsupported"), a dedicated error-code vocabulary (`engine_model_not_in_snapshot`, `engine_credential_missing`, `engine_state_readback_failed`) plus the `engine_run_not_active` not-active code. pi-rpc adds `buildSetModelCommandFrame` for the pi `set_model` RPC command; pi-subagent-cli implements the pi-side control channel (control responses, engine setModel path, stdin writer). zcode-subagent-cli wires the same method through its app-server launcher. subagent-core orchestrates per-record and run-level switches (chat + workflow re-dispatch, override persistence and aggregate replies) and exports the new switch services and types from its barrel.

## 1.3.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 1.2.1

### Patch Changes

- 492e02447: Export isTargetFile from the resource-discovery module so downstream test suites can derive their expectation sets from the same discovery-layer criterion instead of duplicating the filter logic.

## 1.2.0

### Minor Changes

- b44f1316b: The workflow DAG parser now registers named functions whose body contains exactly one `agent()` call as agent-helpers and projects each helper call site as a virtual agent node (display name from the first argument, phase from the call site's lexical context), so platform-adapter scripts that wrap dispatches in helpers no longer degenerate to a single default-phase node with every runtime instance unmatched. Phase context is scoped at function boundaries (a `phase()` inside a deferred named function no longer pollutes attribution of later call sites), and helper acceptance is resolved by iterative dependency fate instead of evaluation order (multi-agent-call helpers, zero-arg helpers, anonymous callbacks, helper-to-helper chains, mutual-call cycles and duplicate names stay on the lexical fallback path).

- b44f1316b: Add `displayWorkflowName` to the barrel export for basename display of workflow script paths. `WorkflowRecordRegisteredEntryData` gains an optional `scriptPath` field and `buildWorkflowRecordRegisteredEntryData` accepts an optional `scriptPath` param (both fall back to an empty string at runtime, so entry shape is unchanged); resume-rebuilt entries now carry the real `scriptPath` from the run-created frame instead of a hardcoded empty one.

## 1.1.0

### Minor Changes

- a9b6a9fc7: Adds a static workflow blueprint parser and richer run-journal fold projections for workflow visualization consumers. `parseWorkflowDag` is now exported from the package root (together with `WORKFLOW_DAG_DEFAULT_PHASE` and the `WorkflowDag` type family: `WorkflowDagNode`, `WorkflowDagEdge`, `WorkflowDagEdgeKind`, `WorkflowDagPhase`, `WorkflowDagParallelGroup`, `WorkflowDagLoop`, `WorkflowDagNodeKind`, `WorkflowDagParseResult`): it parses a workflow `scriptSource` into a DAG with template agent names preserved, four edge kinds — including dataflow edges derived from member-access references such as `r1.output` — plus phase partitions, parallel groups, and loop back edges paired by `loopId`. Parse failures throw structured errors instead of returning a partial DAG. The run-journal fold gains optional, purely additive projections: `RunAskStepFold` now carries `attempts` (cumulative failure count), `lastRetry` (`attempt`/`backoffMs`/`reason` snapshot), and `usage` (token breakdown from the settled result), and `RunJournalFold.created` carries `argsSummary`; existing consumers are unaffected since every new field is optional. Ships one new bundled runtime dependency, `acorn` (inlined into the dist bundle via `noExternal`).

## 1.0.0

### Major Changes

- 0d36077d4: Breaking: the notify delivery contract in `core/notify-ports.ts` drops two members — `DeliveryPort.hasPendingMessages()` and `DeliveryConfig.busyPolicy` (`'retry-force' | 'park'`). Busy gating is no longer a port capability or a caller policy: delivery progress is driven by the send settle contract (a returned promise must settle; timeouts close as send failures) plus the settled-edge flush, so callers no longer poll pending counts and `retry-force` is the built-in behavior of the backoff chain. `DeliveryHandle.send` options are now the newly exported `DeliverySubmitOptions` — a structural superset of the previous `{ merge?: boolean }` that adds the optional `receiptAnchor` declaration (`'marker'` default | `'acceptance'`: acceptance-without-receipt-anchor submits settle as delivered on acceptance). Host adapters that implemented `hasPendingMessages` or passed `busyPolicy` must remove those members; the built-in notifier's own stub (`hasPendingMessages: () => false`) and config entry (`busyPolicy: 'retry-force'`) were removed with the same change. This mirrors the upstream `@zhushanwen/session-delivery` contract (hand-transcribed types; drift is guarded by the notifier-receipt-anchor behavior-lock test).

## 0.13.0

### Minor Changes

- 8aa4b40e8: Managed-session completion notifications now fire exactly once (notify-once claim ledger):

  - `extension-protocol`: the session-manager channel gains a `watch` action (single-key `notifyId` addressing, fire-and-forget respond payload) and maps the four new watch reasons (stopped / exited / deleted / orphaned) onto existing pending statuses
  - `session-delivery`: delivery messages accept an additive `meta` object (e.g. `notifyId`) that reaches per-message settled callbacks untouched, anchoring delivery receipts
  - `subagent-core`: the registry reconcile sweep explicitly skips `type=session` notification claims, so active claims are never reaped by workflow run-state checks
  - `pi-session-manager`: new watch-coordinator / notify-ledger / notify-content modules orchestrate watch requests with ledger discipline and session-start recovery; ships the `session-manager-ext-config` skill
  - `pi-pending-notifications`: the pending vocabulary gains the `session` type for managed-session notification claims (unknown types still normalize to workflow)

- 8aa4b40e8: Internalized retention helpers: `DEFAULT_STATE_TTL_MS`, `resolveStateTtlMs`, `DEFAULT_ORPHAN_RUN_GRACE_WINDOW_MS` and `resolveOrphanRunGraceWindowMs` are no longer exported from run-state-evidence — they are module-private implementation details with no external consumers. The `TAIJI_SUBAGENT_STATE_TTL_MS` / `TAIJI_WORKFLOW_ORPHAN_RUN_GRACE_WINDOW_MS` env override channels and all retention entry points (`pruneTerminalRunFiles`, `runRetentionMaintenanceRound`, `reapOrphanRuns`) are unchanged.

## 0.12.0

### Minor Changes

- 50f31a73c: Make the available-workflow list item template single-sourced: core's formatAvailableWorkflowRefs gains two boolean options (includeLocation, includeSource — defaults keep the run-rejection format byte-identical) and the two hand-rolled forks in the workflow-script tool now consume it. Deliberate LLM-visible changes: the lint not-found suggestions list now includes the location line (aligned with the run-rejection self-recovery guidance), and the actionList items switch from "[source] name — desc" to "- [source] name: desc" (separator unified to ":"). actionList's LLM-visible output goes from zero coverage to black-box tested (full text, empty state, details/GUI projection), and the formatter itself gains table-driven direct tests over both option axes plus the available filter.

- 50f31a73c: Converge the pi-host sessionDir layout (cwd slug + existsSync probe) into a single source of truth: `resolvePiSessionScopedDir` is now exported from the subagent-core barrel, and the shell extension's `resolveSessionDir` became a thin consumer that injects the live pi SDK `getAgentDir()` via `opts.agentDir`. The previously duplicated slug rule (shell + core copies cross-referenced only by comments, with drift surfacing as runtime failures such as the reconcile sweep wrongly unregistering active runs) is gone; `resolvePiWorkflowStateDir` is now a pure workflow-state suffix derivation over the shared resolver with byte-identical behavior.

- 50f31a73c: Single-source the notify-channel custom_message customType vocabulary in the protocol package (new exports: WORKFLOW_RESULT_CUSTOM_TYPE, SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, SUBAGENT_DIRECTIVE_CUSTOM_TYPE — values unchanged, byte-identical). Producers and consumers now import the same constants instead of mirrored string literals that had zero cross-side anchoring: the shell's completion-notify sender, messageRenderer registration, and directive-entry writer; subagent-core's NOTIFY_CUSTOM_TYPE (compat alias) and the abandoned-notification recovery-hint channel check; the shared COMPLETE_NOTIFY_CUSTOM_TYPES set is now assembled from the constants (with SUBAGENT_DIRECTIVE_CUSTOM_TYPE re-exported), and runtime's event-interpreter / subagent-extractor plus core's notify-summary compare against them. A conformance test in the shell locks the three values and forbids local re-definitions at the producer sites. Also folded into the shell: the fourth GUI attach point now goes through the shared withGuiAttach helper (returns a new object instead of in-place mutation, byte-equivalent payloads), and the in-flight reporter creation plus setInFlightListener wiring moved from the factory root into setupWorkflowDomain (index.ts passes no wiring; behavior unchanged).

- 50f31a73c: **@zhushanwen/subagent-core**: exports `conventionRootDirs` — the ordered convention-root path set (`~/.agents/<kind>`, `<workspaceRoot>/.pi/<kind>`, `<workspaceRoot>/.pi/<kind>/.tmp` when `includeTmp`, `<workspaceRoot>/.agents/<kind>`) derived from the same single-source helpers that `buildScanTargets` consumes for its hardcoded slots.

  **@zhushanwen/pi-subagent-workflow**: the empty-state discovery-roots hint (`(none discovered; roots: ...)`) now projects the core `conventionRootDirs` derivation instead of duplicating the four convention-root joins — convention-root changes land in core only. Injector tests also hardcode the LIST_GUIDE texts as expectations, so guide copy rewrites now fail tests instead of passing silently.

- 50f31a73c: Subagent crash kill-chain hardening (from the 2026-09-24 kill-chain forensics: every "crash" that day was a host-side SIGTERM, and 41 of 64 kill-on-disconnect log lines were normal post-settled reaping). Exit-code folding for signal-killed children is now POSIX 128+signo (SIGTERM reads 143, matching the runtime-side view; bare 128 misled triage). The relay proxy sends a goodbye frame before exiting on host SIGTERM, so runtime logs distinguish normal teardown (info) from abnormal disconnects (warn + kill decision) — kill behavior is unchanged. The orphan sweep tiers disposal by activity: idle orphans are reaped immediately, still-productive ones are marked pending (persisted in the pid file), deferred with a 30-minute hard cap and a recheck timer, ending the restart-storm oscillation where a just-recovered subagent was reaped by the next runtime generation; re-registering a recordId also reaps the superseded live pid instead of orphaning its ledger entry. Shutdown now waits for in-flight kill chains before the runtime exits (unref timers previously died with the process, leaving SIGTERMed-but-alive children). Failure notices to the main agent carry a recovery tail that warns to check action:'list' before manually taking over (parallel recovery rounds duplicated work in the incident), and dispose-time killAll logs which still-active children it is about to kill — the previously missing first-scene evidence for host-side disconnects.

- 50f31a73c: Converge the subagent-record entry vocabulary on subagent-core as the single source: the record store's four appendEntry write sites now use the SUBAGENT_RECORD_CUSTOM_TYPE constant instead of bare literals (the constant is already exported via the core barrel), and the runtime consumers (event-adapter, session-records, subagent-extractor) import it from the core barrel instead of @taiji/shared. The @taiji/shared copy remains as a renderer-only mirror (the renderer bundle does not depend on the Node-side core package) with its stale header comment rewritten to name the real source, and its value is now pinned by literal locks on both sides (shared constants.test.ts and core record-entry-collect.test.ts) so any drift turns red at the offending package.

- 50f31a73c: Move the state-retention cap env parsing into subagent-core: resolveStateMaxRuns and STATE_MAX_RUNS_ENV are now exported from the core barrel, replacing the shell's identical local implementation. The shell's JsonlRunStore also declares `implements RunStore` against the core port type (signature drift is now caught at compile time) and its class doc gains an index of its five interface facets.

- 50f31a73c: Consolidate the workflow-record entry vocabulary and v1 guard into subagent-core as the single source: new exports WORKFLOW_RECORD_CUSTOM_TYPE, WORKFLOW_RECORD_ENTRY_VERSION, and classifyWorkflowRecordEntryData (pure classification, logging policy stays with callers). The pi shell store and the runtime extractors now consume the core barrel instead of holding their own copies, and the duplicated constant in @taiji/shared is removed.

- 50f31a73c: BREAKING CHANGE: the nested `workflow()` orchestration API family is removed (workflow capability audit verdicts C-1/C-2 + A-1, commit 6960477cf).

  - Worker-script `workflow(name, args)` global no longer exists. Scripts saved in `.pi/workflows/` / `~/.pi/agent/workflows/` that call `workflow()` now fail at run start with a ReferenceError — this is not caught by script lint, so existing scripts only break when run. Migration: inline the sub-workflow's steps as direct `agent()` calls, or split the composition into separate `workflow run` invocations. The built-in orchestration workflows (chain / parallel / fan-out / scatter-gather / map-reduce / review-fix-loop in the `workflows/` directory of `@zhushanwen/subagent-core`) remain available; they compose via `agent()` directly.
  - `pipeline()` only accepts the single-array form `pipeline([stage1, stage2, ...])`; the multi-argument Cartesian form `pipeline([items], stage1, stage2, ...)` is removed. Migration: map items through the stages manually, e.g. `await parallel(items.map((item) => stage1(item).then(stage2)))` or an explicit for-loop.
  - `pi.__workflowRun` cross-extension programming API is removed from the extension registration surface. No migration needed: the channel was already unreachable at runtime under pi 0.84.4 per-extension API isolation and had zero consumers.

- 50f31a73c: New `isTerminalDoneReason(reason)` predicate exports the DoneReason terminality verdict (exhaustive switch, no default — adding a DoneReason member forces an explicit classification here at compile time). The shell's anti-laziness wrap-up directive in run-completion notifications now consumes this core predicate instead of a local `TERMINAL_REASONS` string-set mirror, which had already drifted: it contained a ghost member `circular` that core's vocabulary never produces. The shell module is also renamed from `interface/helpers.ts` to `src/workflow-notify.ts` (its content was always workflow-domain notification production, single production consumer `workflow-events.ts`) — internal move, no public surface change.

## 0.11.1

### Patch Changes

- 43a50ae2e: listModels now maps a dynamic empty catalog to null instead of surfacing an error (B1), and round-idle bookkeeping writes the derived manifest projection so reloaded runs observe the manifest without waiting for the next full rebuild (B2). Also recalibrates the D2 latency threshold for instrumented-load runs.

## 0.11.0

### Minor Changes

- 8285841af: Review-fix-loop workflow rework: reviews run in parallel and fixes are dispatched as aggregate-driven groups over a disjoint file bus, reviewer batching is rank-driven (fixed 3 + dynamic 1 per batch), and aggregator issue ids stay continuous across rounds. A disputed lane replaces the old fixer-abort-on-false-positive: a fixer that verifies a finding to be a false positive appeals it with counter-evidence instead of silently skipping or aborting; a human adjudicates after the run. Also ships: run finalize now unregisters pending notifications durably via a direct appendEntry write (closing the reload/factory-ordering window where an emitted unregister could be lost), reconcile sweeps map unregister reasons to statuses instead of hard-coding one, and pi worktree cwd conduction broken by engine protocolization is restored.

## 0.10.5

### Patch Changes

- a59739edb: feat(subagent-core): packageVersion in engine stable identity (D2b version face)
