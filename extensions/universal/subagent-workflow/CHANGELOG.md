# @zhushanwen/pi-subagent-workflow

## 13.0.2

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1, @zhushanwen/pi-delivery-port@0.7.1 → @zhushanwen/pi-delivery-port@0.7.2, @zhushanwen/pi-subagent-cli@0.15.2 → @zhushanwen/pi-subagent-cli@0.15.3, @zhushanwen/pi-pending-notifications@0.13.1 → @zhushanwen/pi-pending-notifications@0.13.2, @zhushanwen/pi-structured-output@6.5.4 → @zhushanwen/pi-structured-output@6.5.5)

## 13.0.1

### Patch Changes

- e606d75e52: fix: composer tray subagent icon never showing — tray widget pusher lifecycle wiring lost in workflow-next cutover; re-attach on session_start/shutdown with a wiring guard test

## 13.0.0

### Major Changes

- a4ddf23092: Fix subagent ask_user silent hang and add observability:

  - host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
  - pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
  - `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
  - `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
  - Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

  Minor bump for `@zhushanwen/subagent-engine-sdk`, `@zhushanwen/pi-extension-logger`, and `@zhushanwen/subagent-core` (barrel re-exports `LogLevel` / `CoreLogger`): `CoreLogger` and `ExtensionLogger` gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`.

## 12.0.0

### Major Changes

- a5be546086: 跟随子代理协议术语统一（journal→run log、rootSessionId→mainSessionId），breaking：旧导出移除、不保留别名。

  导出改名：
  - `JournalReporter`→`LogReporter`、`JournalReporterOpts`→`LogReporterOpts`、`createJournalReporter`→`createLogReporter`
  - `JournalViewBuffer`→`RunLogViewBuffer`、`BufferedJournalEvent`→`BufferedRunLogEvent`、`Workflow2JournalSubscriber`→`Workflow2RunLogSubscriber`、`subscribeWorkflow2JournalEvents`→`subscribeWorkflow2RunLogEvents`
  - `resolveRootSessionId`→`resolveMainSessionId`、`requireRootSessionId`→`requireMainSessionId`、`bindRootSessionId`→`bindMainSessionId`、`unbindRootSessionId`→`unbindMainSessionId`

- a5be546086: Dispatch tools accept model tier ids: `workflow_run`, `workflow_control(resume)` and subagent model params expand `<available_model_tiers>` tier ids to the configured model + thinking level; each run injects an `available_model_tiers` system-prompt segment listing the session's effective tier table.

## 11.0.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 11.0.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 11.0.1

### Patch Changes

- d4d02f9b5: Fix workflow2 regressions introduced by the legacy cleanup: restore subagent tray widget and journal push wiring, session shutdown cleanup, and lastEngine baseline seeding; add run-domain journal append notifications and wf2-aware run journal reads/writes (model override, terminal check, member reuse bindings, pending sweep evidence).

## 11.0.0

### Major Changes

- 31bf5fee3: Model and thinking-level resolution now follows one rule table across session creation, subagent dispatch, and the two new model-switch tools; two tools change visibility.

  - Rule table: model + thinkingLevel → both applied (an unknown model fails before anything starts, an unsupported thinking level falls back to that model's highest available level); thinkingLevel alone → rejected (a level with no explicit model has no model to belong to; an agent `.md` frontmatter model counts as explicit); model alone → that model's highest available level; neither → inherit the calling session's model AND thinking level (session creation) or the main agent's current model and level (subagent dispatch).
  - `create_managed_session` gains a `thinkingLevel` parameter and no longer falls back to the global default model when neither parameter is given — it inherits the calling session's model and thinking level.
  - New tool `set_session_model` (session-manager): changes the model and thinking level of a session (the calling session by default). A session that is not running is activated first. The result carries the values read back from the engine.
  - New tool `subagent_set_model` (subagent-workflow): changes a subagent record's or a whole workflow run's model and thinking depth. Running subagents switch the model immediately while the thinking level is recorded for the next run; the reply states which case applies.
  - Exposure: `send_to_session`, `read_session_history` and `subagent_message` are now declared to the model on every request (no tool search needed), alongside the two new tools.

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

- 31bf5fee3: workflow 域重写为 workflow2 引擎：旧 LauncherDeps 编排域 48 个文件删除（workflow-events / jsonl-run-store / tool-workflow / tool-workflow-script / orchestration worker-message-pump 等），对模型面收敛为三个工具 workflow_run / subagent_batch / workflow_control 加 `/workflows` 命令；运行状态持久化改 journal 直写（`<sessionId>/workflow/runs/<runId>.jsonl` 单写者 + seq 链），session 替换/恢复非破坏语义与引擎装配 reload 幂等由锚点测试锁定。

## 10.9.0

### Minor Changes

- ff2ac33ae: 投递语义统一（v13.1）：subagent-core 结果重建单点 rebuildResult + record 事件 status 投影一致性 + ExecutionRecord 聚合拆解（record-round-* 事件改名 record-execution-*，读侧兼容旧名）；subagent-workflow 新增 message_manage 撤回/编辑工具面（pending/landed 两层，显式忙拒语义）；pi-subagent-cli 输出重建规则与 core 单点对齐（镜像注释）。投递端口（delivery-port 禁改豁免适配）扩 loadAll/markOk 两方法供重放与送达凭据落盘。行为面由 tree-plant 交付流程全量门禁覆盖（41 条机器变异锚 + 真机 case）。

  **subagent-core breaking（外部消费方迁移）**：
  - 删 `isResumable` 值导出（无兼容别名）：「可续聊」不再是指针谓词——续聊准入改读 record `status` + 存活判据（hasLiveProcessHandle），语义见 lifecycle-predicates D1c 退役注。
  - `ExecutionRecord` 类型改名 `RecordExecutionState`（无兼容别名）：外部消费方 import 同步改名，字段结构不变。
  - type 最终由 merge 阶段人工确认，此处先按 breaking 事实标 major。

- ff2ac33ae: workflow DAG 可视化事实化重设计（ADR-0213）。公共导出面新增：WorkflowDagFindingSummary / WorkflowDagPhaseCertainty 两个类型导出；parseWorkflowDag 语义扩展（phaseCertainty sound-or-multi 四态、unsupported 错误臂、新节点 kind）。引擎侧：worker 原生链式签名 agent(name, persona).ask()（PRE 模块级 registerAskSchemas 注册表 + __invalidAsk 契约）、帧名过滤适配 Bun blob: 形态、batch/fan-out 内核反转为纯数据（buildMemberCalls/settleMembers）；方言分析单源 = 包内 analyzeWorkflowScript（lintScript / parseWorkflowDag 消费，不在公共导出面；lintScript 为基线已有导出）。pi-subagent-workflow 扩展的工具面随引擎签名与方言门禁同步（generate/run 拒绝越方言脚本）。

## 10.8.1

### Patch Changes

- 32780386e: Workflow run completion notifications are validated against the workflow-result producer schema before delivery; invalid payloads fail fast at the source instead of reaching consumers.

## 10.8.0

### Minor Changes

- 68771ad47: 子代理托盘行改显示 agent 短名，完整路径经 `fullLabel` 支持悬停与复制（workflow 行同理携带脚本路径）；孙进程剔除名单新增 session-manager，managed session 工具不再进入子代理进程。

## 10.7.3

### Patch Changes

- df5ae796f: Subagent engine-change notice restored to the chat flow and rebuilt as a registry user row: the visible line collapses from the old three-line English message to the bounded phrase `Subagent engine changed: <from> → <to>`, with the facts (`source: "engine-change"`, `from`, `to`) moved into structured details. Visibility is now decided by the extension-protocol system-notice registry (the notice was previously mis-registered as an invisible agent row and never reached the chat flow). The model-list guidance the old body carried is not lost — the same handler already renders the `<current_subagent_engine>` / `<available_<engine>_models>` sections into the system prompt.

## 10.7.2

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0, @zhushanwen/pi-delivery-port@0.4.4 → @zhushanwen/pi-delivery-port@0.4.5, @zhushanwen/pi-pending-notifications@0.12.2 → @zhushanwen/pi-pending-notifications@0.12.3, @zhushanwen/pi-structured-output@6.3.2 → @zhushanwen/pi-structured-output@6.3.3)

## 10.7.1

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 10.7.0

### Minor Changes

- 81bf59ceb: subagent_batch 工具切换专用执行体模板 `batch`：批量派发不再走通用 `fan-out` 模板，改为专用的「N 个独立任务并行派发 + 全量收集」模板——**去掉 aggregate 归约节点**，成员结果原样全量返回（`outcome.results`），归约由主 agent 自行完成（批量契约 = 把事实收齐，不替主 agent 下结论）。收集内核（成员对象校验 / 派发 / allSettled 降级 / deliverables 产物契约谓词 / 通知体积保序截断 / partial 收尾）收敛为 `workflows/_shared/batch-collect.cjs` 单实现，`batch` 与 `fan-out` 两模板共用，通用 `fan-out` 模板的可选 `aggregate` 归约段保留供直跑场景按需使用。

## 10.6.2

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0, @zhushanwen/pi-delivery-port@0.4.2 → @zhushanwen/pi-delivery-port@0.4.3, @zhushanwen/pi-pending-notifications@0.12.0 → @zhushanwen/pi-pending-notifications@0.12.1, @zhushanwen/pi-structured-output@6.3.0 → @zhushanwen/pi-structured-output@6.3.1)

## 10.6.1

### Patch Changes

- 20e2d850c: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@2.3.0 → @zhushanwen/subagent-core@2.3.1)

## 10.6.0

### Minor Changes

- ada38ebfc: subagent start 工具移除 `idleTimeoutMs` 参数（空闲计时器退役）；workflow run / resume / control 的 `time` 预算不再有硬上界 fail-fast 校验（超 `MAX_TIMER_DELAY_MS` 即拒绝的入口检查移除），对应参数描述同步更新。

- ada38ebfc: 托盘面板行升级为富行：`@zhushanwen/extension-protocol` 的 tree item 新增可选字段 `subLabel`（主名下方副文本）、`statusLabel`（状态文字覆盖，如「已中断（可续跑）」）与 `actions`（行尾内联操作按钮，与 action-bar 条目同形；三个字段均为可选，不认识它们的旧宿主按字段忽略、退回旧行为）。`@zhushanwen/pi-subagent-workflow` 的托盘 widget 随之迁移：slug 与失败分类从行名拼接迁入 `subLabel` 副文本，取消/重试/中止/续跑按钮收进行尾 `actions` 槽，进行中计数为 0 时不再推送角标（修复红色「0」角标常驻）。

## 10.5.0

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

## 10.4.0

### Minor Changes

- d2b945a20: 被派发的子进程改为精简装配：只写 subagent identity entry，不再注册派发工具 / 命令 / 模型清单注入器 / workflow 域事件族与引擎注册，嵌套派发从能力上不存在，宿主进程的全量装配不变。

- d2b945a20: 孤儿 run 对账的存活引用集与 jsonl-run-store 的发现通道只解析 v2 注册条目，v1 全量快照与旧 workflow-state-link 指针条目按不存在处理（2026-10-30 裁决：无 v1/link 存量数据）。

- d2b945a20: `<available_provider_models>` 注入段按 scoped-models 白名单过滤（白名单非空时只列出清单内模型），resume 与 run 级模型覆盖校验同步加白名单断言，与派发校验同一清单同一归一化口径。

- d2b945a20: 退役进程级 shutdown 收割兜底（SIGTERM / SIGINT / beforeExit 时调 `markAllSpawnedChildrenDead` 的镜像记账 no-op，及测试钩子导出 `_resetProcessShutdownGuardForTest`）：子进程真实回收链（stdin-EOF 自灭 + dispose）不变，session_shutdown 优雅链照常执行。

## 10.3.0

### Minor Changes

- 701143b67: subagent / workflow 工具 RPC 模式 execute 附加 `details.__gui__` GUI 组件树（经 tool-shared.ts 的 withGuiAttach 单点构造，workflow / subagent_batch 均消费；TUI 模式不构造）；新增 `buildWorkflowGui` / `buildBatchGui` 导出（工具结果的 GUI 组件构造器）；新增 subagent / workflow 托盘 widget 推送器（tray-widget.ts / workflow-tray-widget.ts，经 setWidgetDual 双模推送——RPC 模式推 widget 树到宿主托盘 widget 区，TUI 模式推原生文本行，对外部 pi 宿主可见）。

## 10.2.1

### Patch Changes

- 3107549df: Follow the snake_case tool rename (`workflow_script`) in the tool definition and model-facing prompt cross-references.

## 10.2.0

### Minor Changes

- da658a786: TUI 运行详情与导出格式新增 cancelled（已取消）中性状态档：run 终局收尾的在途成员不再显示为 failed，与执行 trace 七态对齐（「未交付且非失败」中性灰）。

- da658a786: workflow 完成通知携带成员级结算明细（失败成员原因与部分交付缺失清单，`details` 新增 `failedMembers`/`partialMembers`）；TUI 运行徽标新增 partial（部分成功）独立档，导出 trace 的 Status 行附带终局原因，运行重建时恢复 agent 声明入参供预算展示。

## 10.1.0

### Minor Changes

- 318994f4a: The batch dispatch tool `subagents` is renamed to `subagent_batch` (no old-name alias), and tool exposure is rebalanced: `subagent_manage`, `subagent_message`, and `workflow_control` are now deferred behind tool_search while `workflow-script` is always declared.

## 10.0.0

### Major Changes

- e37e7e659: Enforce a runId shape whitelist on workflow record path joins. `workflow_control` `status`/`resume` called with a malformed runId (path separators, `..`) is now handled as an unknown run without touching the filesystem, blocking path traversal and file-existence probing through the "settled-evicted vs not found" error split. The run store additionally fails fast if asked to build a record path that would escape the runs directory.

- e37e7e659: Breaking: `subagents` tool batch params — `tasks` now takes member objects instead of strings, and the `agents` / `aggregate` params are removed.

  - `tasks: [{ task, agent?, model?, thinkingLevel? }]` (min 1) — each member can set its own executor, model, and thinking level (e.g. use a healthy provider for one member while others inherit the run-level default). Run-level `agent` / `model` / `thinkingLevel` act as defaults for members that omit them.
  - `agents` (comma-separated path string) is replaced by per-member `agent` or the run-level `agent` param; `aggregate` is removed — reduce results yourself after the batch returns. Calls carrying either old param fail fast with a `Correct:` shape.
  - `subagents` is now always declared to the model (no longer deferred), so the member-object schema is visible from the first turn.

## 9.8.0

### Minor Changes

- e2e908e60: Subagent task processes now inherit only managed extensions — `--extension` values inside the managed roots (packaged app resources, dev repo staged/source trees, dataDir `extensions/` and `npm/`), minus the interactive and scheduler packages. Third-party extensions discovered from the pi CLI's own extensions directory no longer flow into task processes by default; previously an unregistered discovery stub could rewrite requests there and break LLM connectivity on every call.

## 9.7.2

### Patch Changes

- a89eb7208: fix: grandchild pi inherits main-process extensions minus an exclusion list

  The previous whitelist (structured-output only) stripped network-reachability
  and utility extensions from grandchild pi processes. LLM requests then ran on
  flaky paths — observed as batch `Request timed out.` / `Connection error.`
  results with 10.5s connect-timeout signatures (IPv6-first happy-eyeballs
  exhausting the connect budget). Grandchildren are full agents and also lost
  commonly needed tools (session_read, collect_results, compact_context).

  Grandchildren now inherit the main process extension set except packages that
  need a human or the host session lifecycle: plan, canvas, goal, scheduler.
  Both npm staged (`@zhushanwen/pi-*`) and dev source (`<group>/<pkg>`) path
  aliases are registered per package.

## 9.7.1

### Patch Changes

- df839883b: pi 1.0.0 agent-loop 锚点注释修正（catch 位置 :581-588）与 return-isError 语义补记，无运行时行为改动

## 9.7.0

### Minor Changes

- 58a70ebc9: workflow-script 各 action 结果 details 新增 summary 一行摘要（原纯文本出口 details 由 undefined 改为 summary-only 形态），TUI 折叠态渲染摘要行，历史条目回退原文渲染。随 relay 通道退役，发布白名单中的 relay/ 代理脚本资产（relay.mjs）删除——relay 形态不再随包分发。

- 58a70ebc9: workflow 完成通知改经统一投递端口提交并按 runId 申报收取键：可被 collect_results 批量收取；原通知记录（notify ledger）链路移除。

## 9.6.0

### Minor Changes

- 796f01b29: workflow-script 各 action 结果 details 新增 summary 一行摘要（原纯文本出口 details 由 undefined 改为 summary-only 形态），TUI 折叠态渲染摘要行，历史条目回退原文渲染。

## 9.5.2

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0, @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0, @zhushanwen/pi-notify-ledger-host@0.3.3 → @zhushanwen/pi-notify-ledger-host@0.3.4, @zhushanwen/subagent-core@1.5.1 → @zhushanwen/subagent-core@1.5.2, @zhushanwen/pi-pending-notifications@0.8.5 → @zhushanwen/pi-pending-notifications@0.8.6, @zhushanwen/pi-structured-output@6.1.2 → @zhushanwen/pi-structured-output@6.1.3)

## 9.5.1

### Patch Changes

- f6248708b: chore: refresh dependency range (triggered by @zhushanwen/zcode-subagent-cli@0.8.0 → @zhushanwen/zcode-subagent-cli@0.8.1)

## 9.5.0

### Minor Changes

- 993ee907f: Split the subagent tool into subagent_start / subagent_manage / subagent_message and the workflow tool into workflow_run / workflow_control — legacy tool names are removed without aliases (permission rules pinned to old names are migrated in place by pi-permission), subagent_start now enforces task/slug as real required fields, and cross-tool dispatch discipline (no busy-waiting, budget/model defaults) is injected once via the subagent list instead of repeated in every tool declaration. The subagents and workflow-script tools are marked exposure:deferred (they activate on a tool_search hit instead of the resident tool list).

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 9.4.1

### Patch Changes

- 0c4bec66e: 进程级维护从「扫描清理过期子代理会话文件」改为「引擎 journal 30 天 TTL 回收定时器」（接线扫一次 + 每 24 小时复扫）；子代理会话文件不再被本扩展独立清理，改随删除主会话级联回收。

## 9.4.0

### Minor Changes

- 32854b942: Workflow runs now support runtime model switching: `/workflows resume <runId> [model]` and the workflow tool's resume action accept an optional model ("provider/modelId") that is recorded as the run's user override, drives all re-dispatched steps, and persists for later resumes. A new internal `/subagent-model` RPC command (taiji GUI channel; non-RPC invocations get a pointer notice) applies panel model switches to chat records and workflow runs, and the restored run status now folds in the effective model override.

## 9.3.0

### Minor Changes

- 802af968f: Journal entries now stream to the host runtime over an ack-confirmed push channel as they are written (grouped per file), keeping live run and record views current without polling; the in-flight reporter's bounded retry loop is replaced by event-driven re-push (requires pi 1.0.0).

## 9.2.1

### Patch Changes

- 492e02447: Fix built-in workflows and agents not being discovered in bundled/packaged builds: the resolver now falls back to the staged scope root when `require.resolve` fails in self-contained bundles, so the `subagents` batch tool no longer reports "Built-in workflow fan-out is not available".

## 9.2.0

### Minor Changes

- b44f1316b: The subagent/subagents/workflow tools accept any valid absolute path as the target ref, not only `<location>` values from the injected lists — the file must exist and parse as an agent definition (`.md`) or a `@pi-meta` workflow script (`.js`); bare names and relative paths stay rejected. Display layering lands across rendering surfaces: compact tool lines and tray rows show basename short names (`worker`, `batch`), expanded/detail views keep the full ref, and workflow runs now project `scriptPath` so the GUI header shows the script's absolute path (older runs without the field fall back to `scriptName`).

## 9.1.1

### Patch Changes

- a9b6a9fc7: chore: refresh dependency range (triggered by @zhushanwen/pi-notify-ledger-host@0.2.1 → @zhushanwen/pi-notify-ledger-host@0.2.2, @zhushanwen/subagent-core@1.0.0 → @zhushanwen/subagent-core@1.1.0)

## 9.1.0

### Minor Changes

- 0d36077d4: run 恢复重建与会话替换可靠性增强：record 流折叠重建现在恢复生效预算（budgetTimeMs/budgetTokens 按 run-resumed > run-created 三档回落）、真实 token 会计与 errorLogs 诊断日志（此前重建产物为空/零值）；终局事实随重建注入 core 终局记录注册表。会话替换（switchSession / reload）时作废 core pi 读侧绑定，避免旧失效句柄上的 assertActive 抛错打断在途 run 的轮终收尾。历史格式条目（v1 快照 / 旧指针）不再识别、从读侧消失；record 锚点字段与常量对齐 subagent-core 改名（journalPath → recordPath、RUN_EVENT_JOURNAL_SUFFIX → RUN_EVENTS_SUFFIX），跨包 slot key 收敛到 core `GLOBAL_SLOT_KEYS`。

## 9.0.1

### Patch Changes

- 8aa4b40e8: Notify-ledger host assembly (five-port wiring + stale-ctx guarded delivery) now comes from the shared `@zhushanwen/pi-notify-ledger-host` factory instead of an inline literal. Delivery semantics are unchanged: single `{ triggerTurn: true }` wake-up channel, silent downgrade on stale context, abandon display messages stay non-waking; guard labels keep the `subagent-workflow:` prefix and warnings stay attributed to this package's logger.

## 9.0.0

### Major Changes

- 50f31a73c: Symmetrize the abort check across the three tools: the workflow-script tool now honors an aborted AbortSignal at the execute entry for all five actions (previously only generate checked it — lint/save/delete/list ran anyway), with the in-action check removed from actionGenerate (which no longer takes a signal). Also converged the six required-parameter rejection messages onto one template — `<subject> requires '<param>' parameter. Correct: <minimal call example>` — so weaker models can self-correct from a consistent shape: run (dropped the optional args from the example), abort (reordered to match the template), lint/save/delete (gained a Correct example), and subagents tasks (subject now named). New black-box tests lock the five early-exit paths (zero side effects) and the updated copy; the run-finality evidence read order across the three disk channels is now declared once in subagent-core's run-events.ts header, with the four scattered comment sites reduced to pointers.

- 50f31a73c: Make the available-workflow list item template single-sourced: core's formatAvailableWorkflowRefs gains two boolean options (includeLocation, includeSource — defaults keep the run-rejection format byte-identical) and the two hand-rolled forks in the workflow-script tool now consume it. Deliberate LLM-visible changes: the lint not-found suggestions list now includes the location line (aligned with the run-rejection self-recovery guidance), and the actionList items switch from "[source] name — desc" to "- [source] name: desc" (separator unified to ":"). actionList's LLM-visible output goes from zero coverage to black-box tested (full text, empty state, details/GUI projection), and the formatter itself gains table-driven direct tests over both option axes plus the available filter.

- 50f31a73c: Converge the pi-host sessionDir layout (cwd slug + existsSync probe) into a single source of truth: `resolvePiSessionScopedDir` is now exported from the subagent-core barrel, and the shell extension's `resolveSessionDir` became a thin consumer that injects the live pi SDK `getAgentDir()` via `opts.agentDir`. The previously duplicated slug rule (shell + core copies cross-referenced only by comments, with drift surfacing as runtime failures such as the reconcile sweep wrongly unregistering active runs) is gone; `resolvePiWorkflowStateDir` is now a pure workflow-state suffix derivation over the shared resolver with byte-identical behavior.

- 50f31a73c: Single-source the notify-channel custom_message customType vocabulary in the protocol package (new exports: WORKFLOW_RESULT_CUSTOM_TYPE, SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, SUBAGENT_DIRECTIVE_CUSTOM_TYPE — values unchanged, byte-identical). Producers and consumers now import the same constants instead of mirrored string literals that had zero cross-side anchoring: the shell's completion-notify sender, messageRenderer registration, and directive-entry writer; subagent-core's NOTIFY_CUSTOM_TYPE (compat alias) and the abandoned-notification recovery-hint channel check; the shared COMPLETE_NOTIFY_CUSTOM_TYPES set is now assembled from the constants (with SUBAGENT_DIRECTIVE_CUSTOM_TYPE re-exported), and runtime's event-interpreter / subagent-extractor plus core's notify-summary compare against them. A conformance test in the shell locks the three values and forbids local re-definitions at the producer sites. Also folded into the shell: the fourth GUI attach point now goes through the shared withGuiAttach helper (returns a new object instead of in-place mutation, byte-equivalent payloads), and the in-flight reporter creation plus setInFlightListener wiring moved from the factory root into setupWorkflowDomain (index.ts passes no wiring; behavior unchanged).

- 50f31a73c: New `relay-frames` module exports the relay channel frame vocabulary as the single source: `RELAY_FRAME_KINDS` (handshake/accept/reject/data/exit), `RELAY_FRAME_DIRS` (down/up/up-stderr), and `RELAY_REJECT_REASONS` (version/identity/duplicate/malformed), plus derived union types. The runtime relay registry previously spelled these sixteen frame literals inline at construction and comparison sites — the runtime side now imports the constants, and the zero-dependency relay.mjs proxy keeps its embedded literals but gains conformance assertions locking every protocol point (frame construction, negotiation comparison, pump direction, exit) to the SSOT values, closing the gap where the env-constant family had a static lock while the frame vocabulary relied only on end-to-end behavioral tests.

- 50f31a73c: **@zhushanwen/subagent-core**: exports `conventionRootDirs` — the ordered convention-root path set (`~/.agents/<kind>`, `<workspaceRoot>/.pi/<kind>`, `<workspaceRoot>/.pi/<kind>/.tmp` when `includeTmp`, `<workspaceRoot>/.agents/<kind>`) derived from the same single-source helpers that `buildScanTargets` consumes for its hardcoded slots.

  **@zhushanwen/pi-subagent-workflow**: the empty-state discovery-roots hint (`(none discovered; roots: ...)`) now projects the core `conventionRootDirs` derivation instead of duplicating the four convention-root joins — convention-root changes land in core only. Injector tests also hardcode the LIST_GUIDE texts as expectations, so guide copy rewrites now fail tests instead of passing silently.

- 50f31a73c: Subagent crash kill-chain hardening (from the 2026-09-24 kill-chain forensics: every "crash" that day was a host-side SIGTERM, and 41 of 64 kill-on-disconnect log lines were normal post-settled reaping). Exit-code folding for signal-killed children is now POSIX 128+signo (SIGTERM reads 143, matching the runtime-side view; bare 128 misled triage). The relay proxy sends a goodbye frame before exiting on host SIGTERM, so runtime logs distinguish normal teardown (info) from abnormal disconnects (warn + kill decision) — kill behavior is unchanged. The orphan sweep tiers disposal by activity: idle orphans are reaped immediately, still-productive ones are marked pending (persisted in the pid file), deferred with a 30-minute hard cap and a recheck timer, ending the restart-storm oscillation where a just-recovered subagent was reaped by the next runtime generation; re-registering a recordId also reaps the superseded live pid instead of orphaning its ledger entry. Shutdown now waits for in-flight kill chains before the runtime exits (unref timers previously died with the process, leaving SIGTERMed-but-alive children). Failure notices to the main agent carry a recovery tail that warns to check action:'list' before manually taking over (parallel recovery rounds duplicated work in the incident), and dispose-time killAll logs which still-active children it is about to kill — the previously missing first-scene evidence for host-side disconnects.

- 50f31a73c: Move the state-retention cap env parsing into subagent-core: resolveStateMaxRuns and STATE_MAX_RUNS_ENV are now exported from the core barrel, replacing the shell's identical local implementation. The shell's JsonlRunStore also declares `implements RunStore` against the core port type (signature drift is now caught at compile time) and its class doc gains an index of its five interface facets.

- 50f31a73c: Consolidate the workflow-record entry vocabulary and v1 guard into subagent-core as the single source: new exports WORKFLOW_RECORD_CUSTOM_TYPE, WORKFLOW_RECORD_ENTRY_VERSION, and classifyWorkflowRecordEntryData (pure classification, logging policy stays with callers). The pi shell store and the runtime extractors now consume the core barrel instead of holding their own copies, and the duplicated constant in @taiji/shared is removed.

- 50f31a73c: Refactor: converge the duplicated tool-interface plumbing in `src/interface/` — the RPC-mode `__gui__` attach (now the single `withGuiAttach` helper in `tool-shared.ts`), the prefixed catch re-throw (`throwPrefixed`), and the expanded/compact render branches (non-list expanded output now reuses `buildCompactLines` byte-for-byte). The `workflow-script` tool result now uses the shared `WorkflowToolResult` base instead of a local `TextContent` interface, and `AdapterInput` is exported for type-only test imports. Within this refactor there is no user-visible behavior change: error messages, rendered output, and GUI payloads are byte-identical. User-script API removals shipped on the same branch (worker `workflow()` global, `pipeline()` Cartesian form, `pi.__workflowRun`) are breaking and covered separately in `workflow-nested-orchestration-api-retired.md`.

- 50f31a73c: BREAKING CHANGE: the nested `workflow()` orchestration API family is removed (workflow capability audit verdicts C-1/C-2 + A-1, commit 6960477cf).

  - Worker-script `workflow(name, args)` global no longer exists. Scripts saved in `.pi/workflows/` / `~/.pi/agent/workflows/` that call `workflow()` now fail at run start with a ReferenceError — this is not caught by script lint, so existing scripts only break when run. Migration: inline the sub-workflow's steps as direct `agent()` calls, or split the composition into separate `workflow run` invocations. The built-in orchestration workflows (chain / parallel / fan-out / scatter-gather / map-reduce / review-fix-loop in the `workflows/` directory of `@zhushanwen/subagent-core`) remain available; they compose via `agent()` directly.
  - `pipeline()` only accepts the single-array form `pipeline([stage1, stage2, ...])`; the multi-argument Cartesian form `pipeline([items], stage1, stage2, ...)` is removed. Migration: map items through the stages manually, e.g. `await parallel(items.map((item) => stage1(item).then(stage2)))` or an explicit for-loop.
  - `pi.__workflowRun` cross-extension programming API is removed from the extension registration surface. No migration needed: the channel was already unreachable at runtime under pi 0.84.4 per-extension API isolation and had zero consumers.

- 50f31a73c: New `isTerminalDoneReason(reason)` predicate exports the DoneReason terminality verdict (exhaustive switch, no default — adding a DoneReason member forces an explicit classification here at compile time). The shell's anti-laziness wrap-up directive in run-completion notifications now consumes this core predicate instead of a local `TERMINAL_REASONS` string-set mirror, which had already drifted: it contained a ghost member `circular` that core's vocabulary never produces. The shell module is also renamed from `interface/helpers.ts` to `src/workflow-notify.ts` (its content was always workflow-domain notification production, single production consumer `workflow-events.ts`) — internal move, no public surface change.

## 8.14.7

### Patch Changes

- 43a50ae2e: Test hardening: pin git locale and strip ambient relay env in baseline suites so suite results no longer depend on host locale/relay state.

## 8.14.6

### Patch Changes

- 8285841af: Workflow runs finalize their pending-notification unregister by writing the entry directly instead of relying on the event bus, closing the reload window where the emitted unregister could be lost and the entry never recorded.

## 8.14.5

### Patch Changes

- 10bde2f26: Fix README inaccuracies found in a fact-check pass: correct trigger conditions, config keys, and feature descriptions against current source behavior.

## 8.14.4

### Patch Changes

- a59739edb: The `/subagents` and `/workflows` noop hints now point to the composer task

  tray instead of the retired sidebar Agents/Flows tabs, and tool guidance now
  explicitly forbids `bash sleep` busy-waiting while a subagent or workflow run
  completes in the background (completion is auto-delivered).
