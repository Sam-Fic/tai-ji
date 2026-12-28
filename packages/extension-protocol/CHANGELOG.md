# @zhushanwen/extension-protocol

## 3.1.1

### Patch Changes

- 10005e2974: Add a `./pending-entries` subpath export (types + ESM dist entry) so consumers can import pending-entry classification helpers directly instead of loading the full barrel.

## 3.1.0

### Minor Changes

- e606d75e52: pending-entries: add classifyPendingEntryEvent single-point primitive for event-stream consumers

  New `classifyPendingEntryEvent(entry)` + `PendingEntryEventView` — per-entry classification (customType dispatch + id/type extraction) for incremental event-stream consumers (pi-subagent-cli harvest gate consumes it via stdout `entry_appended` events). CustomType literals stay in this protocol SSOT; consumers must not copy the mapping locally (same discipline as `scanPendingEntries`). Pure algorithm, zero deps.

## 3.0.0

### Major Changes

- a4ddf23092: 破坏性子路径退役：移除已发布的 `./workflow-canvas` 子路径（exports / publishConfig.exports / tsup entry 与 `src/workflow-canvas` 源码同步删除）。workflow-next overlay 切流后该子路径零生产消费方，但已发布面收窄属破坏性变更——消费方须迁移到 workflow-next 画布契约。

- a4ddf23092: 新增 `./workflow-contract` 导出子路径：workflow-next 契约面（workflow run 事件 / 控制面命令 DTO / error-code 契约）的形状与词表 SSOT 下沉到本发布包，`@taiji/shared/workflow-next` 同步改为转发桶——npm 消费方类型解析直接落在已发布包（修复 private `@taiji/shared` 不进依赖树导致的 `Cannot find module` 解析失败面）。

## 2.0.0

### Major Changes

- a5be546086: Add model-tiers contract module: new `./model-tiers` and `./model-ref` export subpaths with tier table schema, validation, effective-table resolution and tier-ref expansion; add `model-config:log` log contract; fs-guard gains three-state `regularFileGate` read gate (symlink-following) alongside `isRegularFileSync`.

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

## 1.0.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 1.0.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 1.0.0

### Major Changes

- 31bf5fee3: Background task protocol adds a runtime vocabulary and a string narrowing guard: `BACKGROUND_TASK_STATES` (single-source export of the four task states) and `isBackgroundTaskState` (unknown state strings narrow to false), so boundary consumers like the sleep-poll guard no longer hand-copy the state literals.

- 31bf5fee3: Model and thinking-level resolution now follows one rule table across session creation, subagent dispatch, and the two new model-switch tools; two tools change visibility.

  - Rule table: model + thinkingLevel → both applied (an unknown model fails before anything starts, an unsupported thinking level falls back to that model's highest available level); thinkingLevel alone → rejected (a level with no explicit model has no model to belong to; an agent `.md` frontmatter model counts as explicit); model alone → that model's highest available level; neither → inherit the calling session's model AND thinking level (session creation) or the main agent's current model and level (subagent dispatch).
  - `create_managed_session` gains a `thinkingLevel` parameter and no longer falls back to the global default model when neither parameter is given — it inherits the calling session's model and thinking level.
  - New tool `set_session_model` (session-manager): changes the model and thinking level of a session (the calling session by default). A session that is not running is activated first. The result carries the values read back from the engine.
  - New tool `subagent_set_model` (subagent-workflow): changes a subagent record's or a whole workflow run's model and thinking depth. Running subagents switch the model immediately while the thinking level is recorded for the next run; the reply states which case applies.
  - Exposure: `send_to_session`, `read_session_history` and `subagent_message` are now declared to the model on every request (no tool search needed), alongside the two new tools.

- 31bf5fee3: readOutputTail 对非常规文件（FIFO / 设备 / 目录）前置 lstat 判定并拒绝读取，避免无写端 FIFO 上同步 open 永久阻塞调用方线程；非普通文件返回 undefined 并输出诊断日志。

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

- 31bf5fee3: workflow 域契约换代：CONTRACTS 索引删除 7 个旧 workflow 域契约、新增 6 个 workflow2 域契约（journal 事件 / run 视图 / 派发参数等按新引擎形态重定义）；新增 `./workflow-canvas` 子出口（E31 共享画布派生：纯函数零 DOM，GUI/TUI 双呈现面共用）。`./aggregation` 与 `./provider-store-paths` 子入口补齐 dist 构建条目与 publishConfig.exports 登记——此前 npm 安装态解析这两个子入口会 ERR_PACKAGE_PATH_NOT_EXPORTED。

## 0.36.0

### Minor Changes

- ff2ac33ae: 新增 ./fs-guard 子出口：非常规文件读防线单源（lstat 前置判别 isRegularFileSync + 形态名词词表 specialFileKindOf），自 @zhushanwen/session-delivery 迁入（[DR2-6]——跨层消费方单源收在双方既有依赖的契约包，内核包回到零 fs）。node 内建依赖按包纪律走独立子出口，不进 index 桶出口（background-task / scheduler-store 同款）；additive，无破坏性。

- ff2ac33ae: Add the quota-watch contract surface for the provider-aggregation watch feature: two customType contracts `quota-watch:finished` (delivery-side producer/consumer schemas for the wake-up and failure notices, reason vocabulary covering recovered / deadline / terminated / first-query-failed / poll-failed / no-window plus the delivery-synthesized no-result) and `quota-watch:hint` (route-exhaustion arm-hint payload with providerIds and memberRefs index-aligned), both registered in the contracts index. Add provider-store-paths helpers `getQuotaWatchDir` / `getQuotaWatchStatePath` / `getQuotaWatchResultPath` / `getQuotaWatchLogPath` (session-tree `ext-sessions/<sessionId>/quota-watch/` formulas shared by the extension writer and the CLI writer) and `getQuotaSecretPath`. Register both notice customTypes in the system-notice registry: `quota-watch:finished` as a result-audience delivery-port notice, `quota-watch:hint` as an agent-audience non-display immediate-channel notice (context-only injection, no turn trigger).

- ff2ac33ae: Remove the orphaned `taiji:model-select` contract registration.

  **BREAKING（0.x 版本线按 pre-1.0 惯例以 minor 记录）**：`@zhushanwen/extension-protocol` 删除契约登记面 `contracts/taiji__model-select.ts`（`TaijiModelSelectContract` 及其 Producer/Schema 导出）与 contracts 索引条目 `taiji:model-select`。零生产者零消费者（源码侧 MODEL_SELECT_CUSTOM_TYPE 通道已随 063255ee2 前的 retirement changeset 退役）；孤儿登记的唯一残留消费面是 git 忽略的构建产物 chunk（干净检出 contracts-index-sync 门禁红）。迁移：模型切换语义由 pi 落盘 `model_change` entry 承载（pi-semantics PS-76/PS-111）。

- ff2ac33ae: Prevent forged prompt markers from controlling durable user message identities.

  **BREAKING（0.x 版本线按 pre-1.0 惯例以 minor 记录）**：`@zhushanwen/extension-protocol` 删除公共导出 `MODEL_SELECT_CUSTOM_TYPE` 及其 `src/extensions/model-select.ts` 模块；`@zhushanwen/pi-host-internals` 的 `model_select` 转发通道（`taiji:model-select` custom message）一并退役。迁移：模型切换改由 pi 落盘的 `model_change` entry 承载，runtime 经尾读确认（`buildSnapshotMessages`）与历史窗口（`liftHistoryToEntries`）两路喂 core `dispatchModelChangeEntry`，不再有 `taiji:model-select` custom message。

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

- ff2ac33ae: session-manager 跨会话互操作协议定稿：list action 参数扩为四个可选字段（search / includeArchived / limit / offset），结果增 total / hasMore，条目摘要增 lastActiveAt / archived；additive 兼容——旧 runtime 不读新字段、旧 extension 不发新字段仍可互通。运行时语义：任意会话可互寻址（归属门改存在性门），未送达计数按发起方维度计算不跨方串数。

- ff2ac33ae: 跨会话 agent 文本改走 pi custom_message：新增 session-manager-cross-send 契约（customType + details 来源 schema + assertCrossSessionSendDetails），extension-protocol 导出 SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE；pi-rpc 新增内部命令帧构造 buildInternalCustomMessageParams（对接 host-internals 的 `__taiji_cross_session_send__` 命令，桥接 pi RPC 命令面缺失的 custom message 能力）。

## 0.35.0

### Minor Changes

- 32780386e: Export the model-snapshot refresh internal-command contract as a single-source constant pair: `REFRESH_MODELS_COMMAND` (`__taiji_refresh_models__`) and its registration-name form `REFRESH_MODELS_COMMAND_NAME`. The write side (`@zhushanwen/pi-provider-live-sync`) registers the command via `pi.registerCommand`, and the read side (runtime `SessionModelControl`) triggers it on demand to reload pi's engine model snapshot when `set_model` hits a stale snapshot; a constant shared by both sides makes name drift fail at compile time instead of silently degrading model switching (an unregistered command would be forwarded to the LLM as a plain prompt).

- 32780386e: Add versioned customType contract schemas with producer assertions and legacy-aware consumer parsing.

- 32780386e: Pending registrations are now generation-aware so re-entering the running state keeps a running entity in the active diff. A resumed subagent record, a reused workflow member and a resumed workflow run all keep the same id; the registry used to ignore such re-registrations, so their earlier cancellations kept cancelling the id and the diff reported "nothing running" while work was in flight. Register events take an optional `reviveEpoch` declaration (persisted, undeclared entries keep the previous global-cancellation semantics verbatim), a cancellation covers a registration only when its recorded generation bound reaches it, and the work-running revival seams (chat round start, workflow member reuse, run resume) now re-register with the declaration while close / model-switch cold lookups stay silent. `countActiveFromEntries` / `applyPendingDiff` results are unchanged for existing session files; `delivery-port`'s "cancelled but no payload" state now defers to the live active set, so a declared revival collects as waiting instead of settled.

## 0.34.0

### Minor Changes

- 68771ad47: TreeItem 新增可选 `fullLabel` 字段：行完整原文供宿主渲染悬停浮层与复制（label 保持短名，缺省即旧行为）；新增导出 `getProviderInstancesPath` 与 `PROVIDER_INSTANCES_FILENAME`，声明 provider-instances.json 跨进程读写路径。

- 68771ad47: 新增导出 `getRemoteConfigCachePath` 与 `REMOTE_CONFIG_DIRNAME`：remote-config 域缓存 `<dataDir>/remote-config/<domain>.json` 的跨进程路径公式，runtime 写侧与 pi 扩展读侧同源消费。

## 0.33.0

### Minor Changes

- df5ae796f: 新增系统消息通知契约词表与查表入口（customType 集合双轨是本表要消灭的漂移源，消费侧统一走查表函数）：

  - `SYSTEM_NOTICES` 登记表：全部 custom message 通知的 (customType, source) 二元组登记（受众 / 通道 / 可见性 / 载荷形态 / 去抖 / owner / 触发条件七项必填），机器检查 `scripts/check-system-notice-contract.mjs` 消费同一张表
  - `systemNoticeOf(customType, source)` / `systemNoticesOf(audience)`：消费侧唯一查表入口（此前 shared 侧手写 `COMPLETE_NOTIFY_CUSTOM_TYPES` 集合，现从登记表派生）
  - smart-context 通知契约：`SMART_CONTEXT_NOTICE_CUSTOM_TYPE` / `COMPACTION_ENTRY_APPENDED_SOURCE` 常量 + `parseSmartContextNoticeDetails` / `parseCompactionPersistSignal` 防御性解析（写侧扩展 / 读侧 runtime 与 ui 同源消费）

## 0.32.0

### Minor Changes

- eed443751: 模型切换信号词表成为公共导出：新增 `MODEL_SELECT_CUSTOM_TYPE`（值 `taiji:model-select`），作为模型切换 custom message 的 customType 单源——写侧为 `@zhushanwen/pi-host-internals` 的 `model_select` 转发，读侧为 runtime event-interpreter 分诊。

## 0.31.0

### Minor Changes

- 81bf59ceb: `SessionManagerCreateParams` 新增可选 `model` 字段（`"provider/modelId"`，additive）：create action 可指定新会话的生效模型，类型范围检查同步扩展（非 string 走 error envelope）。

## 0.30.0

### Minor Changes

- f050b6853: Add public subpath exports `./aggregation` (model-routing domain contract: types + validation/pure functions) and `./provider-store-paths` (providers.json / quota-cache.json path formulas). Both modules moved from the private @taiji/shared so npm-published extensions can consume the same single source.

## 0.29.0

### Minor Changes

- ada38ebfc: 后台任务进程探测（ps / pgrep）的 5 秒超时保护退役：spawnSync 同步等待自然返回，失败照旧按不可达处理；卡死的外部命令会阻塞调用方（含进程退出收殓路径），不再按超时保守跳过。

- ada38ebfc: 托盘面板行升级为富行：`@zhushanwen/extension-protocol` 的 tree item 新增可选字段 `subLabel`（主名下方副文本）、`statusLabel`（状态文字覆盖，如「已中断（可续跑）」）与 `actions`（行尾内联操作按钮，与 action-bar 条目同形；三个字段均为可选，不认识它们的旧宿主按字段忽略、退回旧行为）。`@zhushanwen/pi-subagent-workflow` 的托盘 widget 随之迁移：slug 与失败分类从行名拼接迁入 `subLabel` 副文本，取消/重试/中止/续跑按钮收进行尾 `actions` 槽，进行中计数为 0 时不再推送角标（修复红色「0」角标常驻）。

## 0.28.0

### Minor Changes

- 0b1d27d5e: Tray panel rows are now interactive, and the workflow tray widget recovers

  after session restore.

  `@zhushanwen/extension-protocol`: action-bar items accept an optional
  `confirm` message. Supporting hosts render a two-step confirmation (first
  click arms a danger-styled confirm state with this message, second click
  executes; the confirm state resets on timeout or pointer leave). Older
  hosts ignore the field and execute on first click as before — the protocol
  version is not bumped.

  `@zhushanwen/pi-subagent-workflow`:

  - Tray rows declare host actions: clicking a subagent or workflow row
  navigates the host UI (a workflow row opens the run visualization
  overlay positioned on that run). Row-end action buttons are declared
  for running subagents (cancel), failed subagents (retry), running
  workflows (abort) and interrupted workflows (resume), with two-step
  confirmation on destructive actions.
  - Tray panel strings (titles, section labels, action buttons and confirm
  texts) are now localized (zh-CN / en-US) following the UI locale
  preference.
  - Fix: the workflow tray widget no longer stays empty after a session
  restore — a one-shot disk cold read recovers runs when the in-memory
  projection is empty, and interrupted (still resumable) runs are no
  longer treated as terminally settled by the rebuild (only entries with
  status `done` count as terminal proof), so resumable runs remain
  visible and actionable after restore.

## 0.27.0

### Minor Changes

- d2b945a20: 后台任务登记文件读失败（权限等，文件存在但不可读）从折叠成空表改为 warn 留痕后上抛，读改写不再可能在空表视图上合并写回、以空表重建唯一登记文件而静默丢失全部条目，重试 / 跳过 / 显式失败的取舍交归调用方。

- d2b945a20: 破坏性变更：scheduler 任务存储从「会话 JSONL 事件条目 + 重放折叠」改为独立 JSON 快照任务库。桶出口删除 `replayFoldEntries` / `TASK_ENTRY_TYPE` / `SchedulerEntryOp` / `TaskSnapshot` 族导出；新增 `./scheduler-store` 子出口（`readSchedulerStore` / `schedulerStoreFilePath`，node:fs 依赖不进桶出口）。任务快照按 sessionId 分片存放于 `getAgentDir()/scheduler/` 下，原子替换写；`--no-session` 模式任务照常持久化。

- d2b945a20: 新增 smart-context 通知通道词表导出 `SMART_CONTEXT_NOTICE_CUSTOM_TYPE` / `COMPACTION_ENTRY_APPENDED_SOURCE` / `parseCompactionPersistSignal` 与 `CompactionPersistSignal` 类型，后台压缩落盘信号的 customType 与 details 判据收敛为写侧扩展与读侧 runtime 同引的单源。

## 0.26.0

### Minor Changes

- 701143b67: GUI 组件协议增量：新增 `text-input` 输入原语组件（值变更经 plugin.uiEvent 回传插件）、`HostContainerAction` 宿主容器导航类型（打开浮层/抽屉的目标标签页）、`TreeItem.action` 行点击动作与 action-bar 按钮 `hostAction`（命令链与容器导航两条执行路径）。新增 subagent 投影判据单点导出 `isRunningProjection` / `failedRoundOf` / `failureCauseLabel`（+ 入参类型 `SubagentProjectionRecord` / `SubagentFailureLike`——插件侧托盘 widget 与宿主 renderer 共享的占用/失败轮/失败分类判据，入参取两侧 SubagentRecord 形状子集）。

## 0.25.0

### Minor Changes

- 3107549df: Add plugin-provider protocol types: capability-derived scope payloads, manifest capability extension, and the plugin invoke/event/uiEvent channel shapes used by the provider plugin platform.

## 0.24.0

### Minor Changes

- da658a786: Add pending-entry settlement outcome fields (outcome fill rule unified across snapshot and backfill channels) and the shared PERMISSION_APPROVAL_TITLE marker constant.

## 0.23.0

### Minor Changes

- df839883b: The session-manager protocol gains two new actions, `delete` and `archive` (`SESSION_MANAGER_ACTIONS` grows from 7 to 9 entries), together with their `SessionManagerDeleteParams` / `SessionManagerArchiveParams` / `SessionManagerDeleteResult` / `SessionManagerArchiveResult` types and the `isSessionManagerDeleteParams` / `isSessionManagerArchiveParams` guards, all exported from the package entry. `ChannelErrorResult` gains an optional `code` field carrying a structured error code; the change is additive (older runtimes never emit it, older extensions ignore it): `isChannelErrorResult` accepts `code` when absent or a string, and `formatChannelErrorText` emits an extra `error_code: <code>` line only when it is present.

- df839883b: Added a runtime dependency on the new `@zhushanwen/state-machine` package; the plan lifecycle state machine is now declared with it. The public transition API is unchanged — same legal transitions and the same `{ ok: true, next } | { ok: false }` return shape as before, so no consumer changes are required.

## 0.22.0

### Minor Changes

- 58a70ebc9: Canvas schema entries now carry a required `ownerSessionId`; cross-session canvas access is rejected with a new `forbidden` error code. Pending-entry scans expose first-seen register types and unregister statuses (`scanPendingFields` / `MAPPED_PENDING_STATUSES`), and the background-task registry moves to the session store tree at `<dataDir>/ext-sessions/<sessionId>/background-tasks/`.

## 0.21.0

### Minor Changes

- 7babdefa7: Add the problem-solving canvas protocol contract as a new `extensions/canvas` module: CANVAS_MARKER request envelope with guards, the 16-action canvas vocabulary with a per-action × actor permission matrix, the six-tool mapping, CanvasState / CanvasNode / CanvasEdge / ReviewReport schemas, the domain event vocabulary with ACTION_EVENT_MAP, an error-code table with recovery hints, and per-action params runtime guards (including argument polarity and materiality checks). Single source shared by the pi-canvas extension (writer), the runtime CanvasService, and the renderer canvas views.

## 0.20.0

### Minor Changes

- 0c4bec66e: Add per-engine default model RPC contract: getSubagentEngineConfig reply now carries engineModels/engineDefaults, and setSubagentEngineDefaultModel is registered as a new engine protocol method. SubagentEngineModelInfo is unified into this package as the single source (type-only re-exports for downstream packages).

## 0.19.0

### Minor Changes

- 32854b942: Export the shared scheduler view id constant `SCHEDULER_MODAL_VIEW_ID` from the package entry point, single-sourcing the view-id contract between the scheduler-manager plugin (ViewHost partition key) and the renderer workflow overlay.

## 0.18.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 0.17.0

### Minor Changes

- 0d36077d4: Extends the plan contract surface: `PlanReviewDecision` gains the `dismiss` member, `PlanReviewRequest` gains the optional `selfReview` field (agent self-review summary attached to review requests), the `extensions/plan` contract family (state machine, review contract, legacy entries) is now exported from the package root, and the `PLAN_STATE_CUSTOM_TYPE` constant moves into this package.

## 0.16.0

### Minor Changes

- 8aa4b40e8: Managed-session completion notifications now fire exactly once (notify-once claim ledger):

  - `extension-protocol`: the session-manager channel gains a `watch` action (single-key `notifyId` addressing, fire-and-forget respond payload) and maps the four new watch reasons (stopped / exited / deleted / orphaned) onto existing pending statuses
  - `session-delivery`: delivery messages accept an additive `meta` object (e.g. `notifyId`) that reaches per-message settled callbacks untouched, anchoring delivery receipts
  - `subagent-core`: the registry reconcile sweep explicitly skips `type=session` notification claims, so active claims are never reaped by workflow run-state checks
  - `pi-session-manager`: new watch-coordinator / notify-ledger / notify-content modules orchestrate watch requests with ledger discipline and session-start recovery; ships the `session-manager-ext-config` skill
  - `pi-pending-notifications`: the pending vocabulary gains the `session` type for managed-session notification claims (unknown types still normalize to workflow)

## 0.15.0

### Minor Changes

- 50f31a73c: Single-source the notify-channel custom_message customType vocabulary in the protocol package (new exports: WORKFLOW_RESULT_CUSTOM_TYPE, SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, SUBAGENT_DIRECTIVE_CUSTOM_TYPE — values unchanged, byte-identical). Producers and consumers now import the same constants instead of mirrored string literals that had zero cross-side anchoring: the shell's completion-notify sender, messageRenderer registration, and directive-entry writer; subagent-core's NOTIFY_CUSTOM_TYPE (compat alias) and the abandoned-notification recovery-hint channel check; the shared COMPLETE_NOTIFY_CUSTOM_TYPES set is now assembled from the constants (with SUBAGENT_DIRECTIVE_CUSTOM_TYPE re-exported), and runtime's event-interpreter / subagent-extractor plus core's notify-summary compare against them. A conformance test in the shell locks the three values and forbids local re-definitions at the producer sites. Also folded into the shell: the fourth GUI attach point now goes through the shared withGuiAttach helper (returns a new object instead of in-place mutation, byte-equivalent payloads), and the in-flight reporter creation plus setInFlightListener wiring moved from the factory root into setupWorkflowDomain (index.ts passes no wiring; behavior unchanged).

## 0.14.0

### Minor Changes

- 43a50ae2e: Adds `action-bar` as the first interactive GuiComponent primitive, and sinks the scheduler task folder and its formatters from the scheduler extension into this shared protocol package (single source for cross-package schedule draft handling).

## 0.13.0

### Minor Changes

- 8285841af: Adds the plan-review marker protocol (`PLAN_REVIEW_MARKER`) and the scheduler-create interactive protocol (`SCHEDULE_CREATE_MARKER`), plus a new `scheduler-create` submodule with schedule draft helpers (`dateToOnceCron`, `onceCronToDate`, `isScheduleDraft`) and `PlanReview` shared types for the plan review workflow. Also adds the new `ui-form` submodule: the unified ask/form protocol with `UI_FORM_MARKER`, `uiFormInteract`, the `FormQuestion` type family (`FormQuestion`/`ChoiceQuestion`/`TextQuestion`/`ScheduleQuestion`/`FormOption`/`FormAnswers`/`UiFormInteractResult`/`UiFormInteractOptions`), and the `isFormQuestion`/`isFormAnswers` shape guards.

  **Removal**: the retired `askUserInteract` export is gone from the public surface — GUI ask-user interactions moved to the unified form protocol (`uiFormInteract` in the `ui-form` submodule). The bundled `@zhushanwen/pi-ask-user` extension ships its own independent copy, so already-installed ask-user versions are unaffected. `ASK_USER_MARKER` remains exported as a legacy frame identifier until its removal window.

## 0.12.0

### Minor Changes

- a59739edb: Widen the custom widget icon path whitelist to the complete SVG `d` command set:

  - `validateWidgetIconPaths` now accepts `S`/`s`/`T`/`t` (smooth cubic /
  quadratic curve commands) on top of the previous `MLCQAZHV` command letters.
  The old charset rejected 58 of the 5869 `d` strings across the 1746
  `@lucide/vue` icons (~1%), so about 1% of valid shapes silently fell back to
  a built-in icon plus a warn. Visible to extension authors: a `{ paths }`
  value previously rejected as `illegal-char` may now validate.
  - No other character is added — `e`/`E` (exponent notation) and every other
  non-command character stay rejected; the limits (at most 8 paths, 512 chars
  per path, 2048 chars in total) are unchanged.

- a59739edb: Composer task tray protocol fields (all additive, backward compatible):

  - `WidgetMeta` gains optional `icon?: string | { paths: string[] }` and
  `badge?: string`: a tray icon reference (host-resolved lucide key, or
  extension-defined shape as path `d` strings) and a short
  extension-formatted badge text (host truncates to 6 chars, full text in
  title). Shape belongs to the extension, style stays host-locked (the
  renderer fixes stroke width/color/size, so custom shapes are always the
  same thin-line family as lucide icons). Old hosts/old extensions are
  unaffected — both fields are optional and the `isGuiRenderResult` guard
  does not inspect meta shape.
  - `tab-bar` props gain optional `sections?: GuiComponent[][]` (same length
  as `tabs`): section i is the subtree rendered while `tabs[i]` is active.
  Omitted keeps the current display-only tab-bar; the host owns the active
  index locally (a push never resets the user's local tab choice), and a
  length mismatch degrades to display-only plus a warn.
  - New `validateWidgetIconPaths` helper (`WidgetIconPathsValidation` /
  `WidgetIconPathsRejection`): whitelist validation for custom icon path
  `d` strings (charset `^[MLCQAZHVSTmlcqazhvst0-9 ,.\-]+$` — S/s/T/t smooth
  curve commands included so ~1% of real-world shapes are not rejected; at
  most 8 paths, at most 512 chars per path, at most 2048 chars in total).
  Never throws — it returns the validated paths copy or a rejection reason
  so the host can fall back to a built-in icon and warn.

## 0.11.0

### Minor Changes

- 65a462c: First public release of `@zhushanwen/extension-protocol` on npm. The package was previously workspace-only while `@zhushanwen/subagent-core` (and renderer consumers) declare it as a dependency, so publishing subagent-core without it would replace `workspace:*` with a range that resolves to nothing on the registry (npm install E404). Publishing at the current 0.10.0 version keeps the monorepo version line intact.
