# @zhushanwen/pi-session-manager

## 0.11.3

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1, @zhushanwen/pi-delivery-port@0.7.1 → @zhushanwen/pi-delivery-port@0.7.2)

## 0.11.2

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0, @zhushanwen/pi-delivery-port@0.7.0 → @zhushanwen/pi-delivery-port@0.7.1)

## 0.11.1

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-delivery-port@0.6.0 → @zhushanwen/pi-delivery-port@0.7.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0)

## 0.11.0

### Minor Changes

- a5be546086: 投递日志（delivery log）术语统一，breaking（0.x 线 minor 为破坏信号），旧导出不保留别名：

  - `@zhushanwen/pi-delivery-port`：`JournalRecord`→`DeliveryLogRecord`、`JournalScan`→`DeliveryLogScan`、`createDeliveryPort`→`createPort`、`scanJournal`→`scanDeliveryLog`、`collectJournaledDeliveryIds`→`collectDeliveryLoggedIds`（判据字段 `skippedDeliveryLogged` 等随之改名），行为不变。
  - `@zhushanwen/pi-session-manager`：退役导出 `ManagedReconcileNotifyDetails`、`buildManagedReconcileBriefing`、`collectDeliveredDeathPairs`、`collectDeliveredManagedNotifyIds`、`collectUnregisterReasons`。
  - `@zhushanwen/pi-pending-notifications`：pending 登记复活申报键 `reviveEpoch` 改名 `resumed`，落盘旧键自动兼容读，向后兼容。

- a5be546086: `create_managed_session` and `set_session_model` accept model tier ids: a tier id listed in `<available_model_tiers>` is expanded to the configured model + thinking level before validation, with a `tier "<id>" → "<model>"` trail line prepended when the downstream step fails.

## 0.10.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.10.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.10.0

### Minor Changes

- 31bf5fee3: Model and thinking-level resolution now follows one rule table across session creation, subagent dispatch, and the two new model-switch tools; two tools change visibility.

  - Rule table: model + thinkingLevel → both applied (an unknown model fails before anything starts, an unsupported thinking level falls back to that model's highest available level); thinkingLevel alone → rejected (a level with no explicit model has no model to belong to; an agent `.md` frontmatter model counts as explicit); model alone → that model's highest available level; neither → inherit the calling session's model AND thinking level (session creation) or the main agent's current model and level (subagent dispatch).
  - `create_managed_session` gains a `thinkingLevel` parameter and no longer falls back to the global default model when neither parameter is given — it inherits the calling session's model and thinking level.
  - New tool `set_session_model` (session-manager): changes the model and thinking level of a session (the calling session by default). A session that is not running is activated first. The result carries the values read back from the engine.
  - New tool `subagent_set_model` (subagent-workflow): changes a subagent record's or a whole workflow run's model and thinking depth. Running subagents switch the model immediately while the thinking level is recorded for the next run; the reply states which case applies.
  - Exposure: `send_to_session`, `read_session_history` and `subagent_message` are now declared to the model on every request (no tool search needed), alongside the two new tools.

## 0.9.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

- ff2ac33ae: session-manager 工具跨会话互操作化：`list_my_sessions` 改名 `list_sessions` 并列出全部会话（最近活跃倒序、默认过滤归档可参数打开、search 子串检索、limit/offset 分页，回包 total/hasMore）；send/history/status/abort/delete/archive 对任意会话开放（运行时不再限定 agent 自己创建的子会话，不存在/已删除/已归档统一报 target session not found）；delete_session 保留 USER-INITIATED ONLY 文案约束。注意：调度模式预设 allowlist 已随改名同步；用户自定义预设里写的旧工具名 `list_my_sessions` 会失效，改名为 `list_sessions` 即恢复。

## 0.8.4

### Patch Changes

- 32780386e: Managed session completion notifications are schema-validated at the producer gate before delivery; contract violations surface as errors instead of being converted into failed deliveries and retried, and notify detail fields are aligned with the shared contract types.

## 0.8.3

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.8.2

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0, @zhushanwen/pi-delivery-port@0.4.5 → @zhushanwen/pi-delivery-port@0.4.6)

## 0.8.1

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0, @zhushanwen/pi-delivery-port@0.4.4 → @zhushanwen/pi-delivery-port@0.4.5)

## 0.8.0

### Minor Changes

- 81bf59ceb: `create_managed_session` 新增可选 `model` 参数（`"provider/modelId"`）：创建前按可用模型目录全等校验（大小写敏感，未命中即报错并列出可用模型，不创建会话），通过后由 runtime 以 `--model` 生效；缺省行为不变（全局默认模型）。

## 0.7.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0, @zhushanwen/pi-delivery-port@0.4.2 → @zhushanwen/pi-delivery-port@0.4.3)

## 0.7.0

### Minor Changes

- ada38ebfc: 托管会话完成/死亡通知的 50ms trailing 攒批窗退役：每笔 watch 应答到达即单独投递，通知不再延迟合并（单次 flush 内已到达的多笔仍按既有分拣规则合并）。

## 0.6.6

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0, @zhushanwen/pi-delivery-port@0.4.0 → @zhushanwen/pi-delivery-port@0.4.1)

## 0.6.5

### Patch Changes

- d2b945a20: Managed-session completion and death notifications are no longer silently lost: a notify-reconcile pass re-delivers pending notifications whose delivery was never acknowledged (host-rejected deliveries, or deliveries lost across a restart), running on session start, agent settle, and session switch-back. Reconcile criteria now read their facts (pending registers, delivery traces, delivery journal) from the persisted session file on disk instead of the in-memory entry list, so entries whose persistence failed can no longer make a notification look delivered and suppress re-delivery; sessions without persistence fall back to the in-memory ledger with a warning. A delivery rejected by the host is retried once immediately through the same delivery channel, with record-level dedup guarding against double delivery.

## 0.6.4

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.6.3

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0, @zhushanwen/pi-delivery-port@0.3.0 → @zhushanwen/pi-delivery-port@0.3.1)

## 0.6.2

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0, @zhushanwen/pi-delivery-port@0.2.1 → @zhushanwen/pi-delivery-port@0.3.0)

## 0.6.1

### Patch Changes

- 318994f4a: `create_managed_session` is now always declared to the model (resident); the other seven session tools remain deferred behind tool_search.

## 0.6.0

### Minor Changes

- df839883b: Adds two new session tools: archive_session tidies a finished session into the user-reversible archive area (safe to call on the agent's own initiative), and delete_session permanently removes a session with all its derived data (strictly user-initiated only); all tools also gain concise prompt snippets and richer descriptions with examples and stale-id recovery guidance.

## 0.5.0

### Minor Changes

- 58a70ebc9: managed session 通知改经统一投递端口提交，批量通知按批内全部会话键申报收取（collect_results 逐键展开收取）；pending:register 事件新增可选 kind 字段（"lifetime" 标记终身条目）。

## 0.4.0

### Minor Changes

- 796f01b29: 六个 session 管理工具结果 details 新增 summary 收起态一行摘要（经 toSummary 统一组装），并新增 TUI 折叠态渲染。

## 0.3.4

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0, @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0, @zhushanwen/pi-notify-ledger-host@0.3.3 → @zhushanwen/pi-notify-ledger-host@0.3.4, @zhushanwen/subagent-core@1.5.1 → @zhushanwen/subagent-core@1.5.2)

## 0.3.3

### Patch Changes

- 993ee907f: Mark the six managed-session tools exposure:deferred (they activate on a tool_search hit instead of the resident tool list) and tighten their descriptions, cutting standing prompt tokens for the session toolkit.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.3.2

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.19.0 → @zhushanwen/extension-protocol@0.20.0, @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4, @zhushanwen/pi-notify-ledger-host@0.3.1 → @zhushanwen/pi-notify-ledger-host@0.3.2, @zhushanwen/subagent-core@1.4.0 → @zhushanwen/subagent-core@1.5.0)

## 0.3.1

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0, @zhushanwen/pi-notify-ledger-host@0.3.0 → @zhushanwen/pi-notify-ledger-host@0.3.1, @zhushanwen/subagent-core@1.3.0 → @zhushanwen/subagent-core@1.4.0)

## 0.3.0

### Minor Changes

- 802af968f: Session management tools (`create`/`send`/`history`/`status`/`list`/`abort`) no longer time out after 30–60 seconds: a slow runtime response resolves whenever it arrives, and the transport-failure error text now reads "cancelled or channel error" (requires pi 1.0.0).

## 0.2.4

### Patch Changes

- 492e02447: chore: refresh dependency range (triggered by @zhushanwen/pi-notify-ledger-host@0.2.3 → @zhushanwen/pi-notify-ledger-host@0.2.4, @zhushanwen/subagent-core@1.2.0 → @zhushanwen/subagent-core@1.2.1)

## 0.2.3

### Patch Changes

- b44f1316b: chore: refresh dependency range (triggered by @zhushanwen/pi-notify-ledger-host@0.2.2 → @zhushanwen/pi-notify-ledger-host@0.2.3, @zhushanwen/subagent-core@1.1.0 → @zhushanwen/subagent-core@1.2.0)

## 0.2.2

### Patch Changes

- a9b6a9fc7: chore: refresh dependency range (triggered by @zhushanwen/pi-notify-ledger-host@0.2.1 → @zhushanwen/pi-notify-ledger-host@0.2.2, @zhushanwen/subagent-core@1.0.0 → @zhushanwen/subagent-core@1.1.0)

## 0.2.1

### Patch Changes

- 0d36077d4: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.16.0 → @zhushanwen/extension-protocol@0.17.0, @zhushanwen/pi-notify-ledger-host@0.2.0 → @zhushanwen/pi-notify-ledger-host@0.2.1, @zhushanwen/subagent-core@0.13.0 → @zhushanwen/subagent-core@1.0.0)

## 0.2.0

### Minor Changes

- 8aa4b40e8: Managed-session completion notifications now fire exactly once (notify-once claim ledger):

  - `extension-protocol`: the session-manager channel gains a `watch` action (single-key `notifyId` addressing, fire-and-forget respond payload) and maps the four new watch reasons (stopped / exited / deleted / orphaned) onto existing pending statuses
  - `session-delivery`: delivery messages accept an additive `meta` object (e.g. `notifyId`) that reaches per-message settled callbacks untouched, anchoring delivery receipts
  - `subagent-core`: the registry reconcile sweep explicitly skips `type=session` notification claims, so active claims are never reaped by workflow run-state checks
  - `pi-session-manager`: new watch-coordinator / notify-ledger / notify-content modules orchestrate watch requests with ledger discipline and session-start recovery; ships the `session-manager-ext-config` skill
  - `pi-pending-notifications`: the pending vocabulary gains the `session` type for managed-session notification claims (unknown types still normalize to workflow)

## 0.1.16

### Patch Changes

- 50f31a73c: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.14.0 → @zhushanwen/extension-protocol@0.15.0)

## 0.1.15

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.13.0 → @zhushanwen/extension-protocol@0.14.0)

## 0.1.14

### Patch Changes

- 8285841af: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.12.0 → @zhushanwen/extension-protocol@0.13.0)

## 0.1.13

### Patch Changes

- 10bde2f26: Fix README inaccuracies found in a fact-check pass: correct trigger conditions, config keys, and feature descriptions against current source behavior.

## 0.1.12

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
