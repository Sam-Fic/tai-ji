# @zhushanwen/zcode-subagent-cli

## 2.0.1

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.17.0 → @zhushanwen/subagent-engine-sdk@0.18.0)

## 2.0.0

### Major Changes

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

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

## 0.9.2

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.14.1 → @zhushanwen/subagent-engine-sdk@0.15.0)

## 0.9.1

### Patch Changes

- 68771ad47: Disposing a zcode engine over an already-finalized connection (never spawned, or already reaped by the shutdown kill-chain or a crash) no longer hangs: the shutdown runtime path short-circuits to an immediate channel dispose when the connection is not alive, instead of waiting forever on a close event that can never fire. The in-flight-turn harvest performed on dispose stays an idempotent no-op for already-reaped connections.

## 0.9.0

### Minor Changes

- ada38ebfc: zcode 引擎的中止链路退役 grace 等待窗与 stop 超时：abort 直落杀链收割共享进程（不再等宽限窗内终态），连接 shutdown 与 session/stop 请求不再接受超时/宽限参数，相关常量表（`constants.ts` 的 grace/timeout 项）移除。

## 0.8.6

### Patch Changes

- d2b945a20: Test-infrastructure only: vitest project configuration reworked (no runtime code change).

## 0.8.5

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.12.0 → @zhushanwen/subagent-engine-sdk@0.12.1)

## 0.8.4

### Patch Changes

- 3107549df: Follow the snake_case tool rename and skip nested codemode calls when judging structured-output delivery.

## 0.8.3

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.11.0 → @zhushanwen/subagent-engine-sdk@0.12.0)

## 0.8.2

### Patch Changes

- 796f01b29: 跨引擎翻译目标通道定版：zai-coding-cn/* 的 zcode 对应通道经凭据链实证维持 account:bigmodel-individual-coding-plan（bigmodel 与 zai 是两个独立账号家族，凭据与可用性证据均指向 bigmodel 家族——同日中间态 zai-individual 已回退，目标通道以 ADR-0142 决策 1 为准）；package.json manifest 新增 modelTranslation 翻译表声明（远程代理形态翻译面供数源，与 preparer 代码表对账锁步）；app-server launcher 补齐 standalone 账号链路：源码内存补丁三锚（entitled 翻转 / standalone 选项 / 认证头端口注入，锚点抗漂移 + 结构校验）、account-provider 元数据键供给（缺时追加 + 无凭据支撑的孤儿值矫正，有凭据支撑的既有值不覆写）、account 直通模型大小写归一。

## 0.8.1

### Patch Changes

- f6248708b: fix(zcode-engine): mirror resolved reasoningLevel into create thoughtLevel — sole effective reasoning channel on zcode CLI 3.15.x

  zcode CLI 的 session/create 处理器把 model 经 formatProtocolModelSelection 转 "provider/modelId" 字符串时丢弃 model.options（schema 声明并接收、handler 不透传），reasoning 档位实际只由独立 thoughtLevel → app.setThoughtLevel 应用。引擎此前只发 model.options.reasoningLevel：thinkingLevel 缺席（子代理派发默认形态）与 thinkingLevel=off/minimal（CLI 值域无 off 档被跳过）两个形态的会话推理档位为空，turn 阶段被拒 reasoning-level-missing（"Reasoning level is required"）。修复：解析出的 reasoningLevel 镜像为 create 帧 thoughtLevel（reasoningLevelFor 已把缺席/off 族/非命中档归一到值域内，镜像值即意图档位）；options 保留兼容旧 CLI 代际；无值域模型维持 thinkingLevel 透传现状。同批同步 RX2-F1 非常见档位提示措辞（透传 → 解析后下发）。

## 0.8.0

### Minor Changes

- 993ee907f: Fix reasoning-level resolution for registry models whose catalog rules use lowercase stems (match case-insensitively — GLM-5.3-Flash was rejected with reasoning-level-not-supported) and let an explicit thinking level pick within the catalog value domain. Allow `account:*` model refs for engine dispatches: the app-server launcher injects `entitled:true` for zhipu-account builtin entries and neutralizes the external-spawn account gate in the CLI bundle (in-memory, no files touched), so plan-family account providers (e.g. account:zai-individual-coding-plan) load into the registry.

- 993ee907f: Launcher skip log now distinguishes "catalog unreadable/corrupt" from "no zhipu-account entries" when the built-in provider patch layer is skipped, so troubleshooting points at the actual cause.

## 0.7.0

### Minor Changes

- 0c4bec66e: Provider startup sync: pi provider configuration is mapped into zcode's config at spawn time, and real provider_config.json reads are intercepted to serve a merged (real + injected) view so credentials and model entries stay consistent across both engines.

## 0.6.0

### Minor Changes

- 32854b942: Add a runtime model-switch (setModel) protocol across the subagent engine stack. subagent-engine-sdk grows the engine contract: a `setModel` forward method, an optional `capabilities.setModel` flag ("native" | "unsupported"), a dedicated error-code vocabulary (`engine_model_not_in_snapshot`, `engine_credential_missing`, `engine_state_readback_failed`) plus the `engine_run_not_active` not-active code. pi-rpc adds `buildSetModelCommandFrame` for the pi `set_model` RPC command; pi-subagent-cli implements the pi-side control channel (control responses, engine setModel path, stdin writer). zcode-subagent-cli wires the same method through its app-server launcher. subagent-core orchestrates per-record and run-level switches (chat + workflow re-dispatch, override persistence and aggregate replies) and exports the new switch services and types from its barrel.

## 0.5.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 0.4.4

### Patch Changes

- 0d36077d4: Server frame loop consolidates onto the shared SDK server entry (classify/handle helpers); engine-specific ack semantics unchanged.

## 0.4.3

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.7.0 → @zhushanwen/subagent-engine-sdk@0.7.1)

## 0.4.2

### Patch Changes

- 50f31a73c: Fire-and-forget reverse requests (`host/streamDelta`, `host/handleReady`) no longer risk crashing the engine process via unhandled rejection: a failed reverse request now logs a warning and the run continues without that channel report. A synchronous write failure (e.g. closed stdout) inside a reverse request is contained — the pending entry and its timer are cleaned up and the call rejects with an actionable message. The retired `schemaEnv` context channel is dropped from run-context restoration; schema enforcement now travels as the wire `task.schema` field.

## 0.4.1

### Patch Changes

- 43a50ae2e: Design-code-sync round 1 fixes on the zcode engine side: dangling reference cleanup, message purity, and error-mapping split.

## 0.4.0

### Minor Changes

- 8285841af: App-server launcher survives the 3.12.x built-in provider config relocation: the wrapper rewrites `argv[1]` to the CLI path before import (upstream provider bootstrap anchors on it — without the rewrite the process exits at startup) and derives `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` from the v2 runtime provider directory when not explicitly provided (platform directory covers both Node `<plat>-<arch>` and Rust arch naming such as `darwin-aarch64`, newest semver wins); when no config is found the CLI's own error surfaces with recovery wording instead of failing silently. The session reader accepts tool-part state as an embedded JSON object (0.16.5+ host dbs) in addition to the older JSON-string form, degrading to `state=undefined` when neither parses. Engine behavior: an absent `task.model` no longer forces the fallback default — the create frame omits the model key so zcode's own default resolution (user `defaultModelSelection`) applies, and credential precheck is skipped accordingly; `sandbox` is declared `emulated` (worktree isolation carried by the common worktree manager; the engine consumes `task.cwd` as the session workspacePath). Session-db path segments now import the SSOT constants from `@zhushanwen/subagent-engine-sdk` (`zcode-db-paths`).

## 0.3.2

### Patch Changes

- a59739edb: refactor: drop dead shells and share runtime/subagent primitives
