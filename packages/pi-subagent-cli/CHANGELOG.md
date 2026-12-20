# @zhushanwen/pi-subagent-cli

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
