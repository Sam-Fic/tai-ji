# @zhushanwen/pi-goal

## 0.18.7

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.18.6

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.18.5

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0, @zhushanwen/pi-pending-notifications@0.12.10 → @zhushanwen/pi-pending-notifications@0.13.0)

## 0.18.4

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@1.0.2 → @zhushanwen/extension-protocol@2.0.0, @zhushanwen/pi-pending-notifications@0.12.9 → @zhushanwen/pi-pending-notifications@0.12.10)

## 0.18.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.18.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.18.1

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0)

## 0.18.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

## 0.17.5

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0, @zhushanwen/pi-pending-notifications@0.12.4 → @zhushanwen/pi-pending-notifications@0.12.5)

## 0.17.4

### Patch Changes

- 68771ad47: Comment-only maintenance: update internal test carrier references. No runtime behavior change.

## 0.17.3

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.17.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 0.17.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.17.0

### Minor Changes

- ada38ebfc: goal 自动续跑的时间/计数机制退役：continuation 连发封顶、无进展指数退避定时器、终态 2 轮自动清理与 session_shutdown 清理钩子全部移除——continuation 仅在 agent_end 时刻立即发送（空 turn 与 pending defer 轮不发，循环由此自然停止），终态 goal 保留到用户显式 /goal clear，`PI_GOAL_*` 系列环境变量失效，持久化状态中的熔断计数字段不再读取。

## 0.16.6

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.16.5

### Patch Changes

- d2b945a20: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.26.0 → @zhushanwen/extension-protocol@0.27.0, @zhushanwen/pi-session-path@0.1.0 → @zhushanwen/pi-session-path@0.1.1, @zhushanwen/state-machine@0.2.0 → @zhushanwen/state-machine@0.2.1)

## 0.16.4

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.16.3

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.16.2

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0, @zhushanwen/pi-pending-notifications@0.10.1 → @zhushanwen/pi-pending-notifications@0.11.0)

## 0.16.1

### Patch Changes

- 318994f4a: The `goal_control` tool is now always declared to the model (resident) instead of being activated only through tool_search, so goal tracking works without a discovery step.

## 0.16.0

### Minor Changes

- df839883b: The goal engine's status machine is now declared via `@zhushanwen/state-machine` instead of the hand-written adjacency table. **Breaking for direct importers: the exported `VALID_TRANSITIONS` constant was removed from the goal engine — the state machine declaration is the single source of truth for legal transitions.** The public `transitionStatus` wrapper keeps its signature and behavior: identical legal transitions, identical throw (same message) on out-of-table transitions. Users interacting only through the `/goal` command see no change.

## 0.15.0

### Minor Changes

- 796f01b29: goal_control 结果 details 新增 summary 收起态一行摘要；TUI 展开态改为显示 content 全文，折叠态显示摘要行，历史条目回退原 ◆ 状态行。

## 0.14.15

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0)

## 0.14.14

### Patch Changes

- 993ee907f: Slim the goal_control declaration (per-action semantics and budget policy single-sourced into schema field descriptions and guidelines instead of three redundant layers) and mark it exposure:deferred — it activates on a tool_search hit instead of staying in the resident tool list.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.14.13

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.19.0 → @zhushanwen/extension-protocol@0.20.0)

## 0.14.12

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0)

## 0.14.11

### Patch Changes

- 802af968f: message_end handling now consumes only user/assistant messages, so pi 1.0.0's frequent system-message writes (tool-set changes) and malformed message shapes no longer pollute goal token accounting. Also pins the pi peer dependency range to ^1.0.0.

## 0.14.10

### Patch Changes

- 0d36077d4: State reconstruction now follows the session tree's active path after a rewind (message revoke via `__taiji_nav__`, or a manual tree jump), so rewinded-away content no longer leaks back into the agent:

  - `pi-goal`: new `session_tree` handler rebuilds goal state and refreshes the widget immediately; the reconstruction input is clipped to the active path, so revoked goals are no longer injected round after round via `before_agent_start` and no longer linger in the widget when revoked before goal creation
  - `pi-plan`: same `session_tree` handler closes the stale `getPlanState` cache window after a rewind; plan-state replay is clipped to the active path, so revoked requirements no longer surface in compaction summaries or the plan widget
  - `pi-scheduler`: task folding is clipped to the active path and re-folded when the tree is rewound (new optional `SchedulerBackend.onSessionTree` hook), so revoked tasks no longer come back as pending and no longer fire a real turn when due
  - `pi-todo`: todo-state replay is clipped to the active path, so revoked todo snapshots no longer ride into model context via `<todo_context>`

  The rewind handlers are pure rebuilds — no messages sent, no entries appended — preserving the "revoked content never happened" semantics. Legacy linear session files without tree info keep the previous whole-file replay behavior; the scheduler interface additions are optional so custom backends and test doubles are unaffected.

## 0.14.9

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.15.0 → @zhushanwen/extension-protocol@0.16.0, @zhushanwen/pi-pending-notifications@0.7.7 → @zhushanwen/pi-pending-notifications@0.8.0)

## 0.14.8

### Patch Changes

- 50f31a73c: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.14.0 → @zhushanwen/extension-protocol@0.15.0)

## 0.14.7

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.13.0 → @zhushanwen/extension-protocol@0.14.0)

## 0.14.6

### Patch Changes

- 8285841af: Route resume/set prompts through the sendContextMessage port: injected steering prompts now go out as custom messages instead of user messages, so the conversation stream no longer fabricates user bubbles. LLM-visible content is unchanged.

## 0.14.5

### Patch Changes

- a59739edb: Goal widget meta now pushes an explicit tray icon (`icon: "target"`, the

  lucide key the host maps `goal` to by default). The icon no longer relies on
  the host's built-in widgetKey fallback map, so host-side mapping changes
  cannot silently swap the goal icon. No `badge` is pushed: the tray derives
  the budget percentage from the existing `progress.label` (e.g. "42%"), so the
  percentage format keeps a single source of truth.
