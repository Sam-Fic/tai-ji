# @zhushanwen/pi-canvas

## 0.5.8

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.5.7

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.5.6

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0, @zhushanwen/subagent-core@5.0.0 → @zhushanwen/subagent-core@6.0.0)

## 0.5.5

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@1.0.2 → @zhushanwen/extension-protocol@2.0.0, @zhushanwen/subagent-core@4.0.3 → @zhushanwen/subagent-core@5.0.0)

## 0.5.4

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.5.3

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.5.2

### Patch Changes

- d4d02f9b5: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@4.0.0 → @zhushanwen/subagent-core@4.0.1)

## 0.5.1

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0, @zhushanwen/pi-ext-guards@0.5.1 → @zhushanwen/pi-ext-guards@0.6.0, @zhushanwen/subagent-core@3.0.0 → @zhushanwen/subagent-core@4.0.0)

## 0.5.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

## 0.4.16

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0, @zhushanwen/subagent-core@2.5.0 → @zhushanwen/subagent-core@2.6.0)

## 0.4.15

### Patch Changes

- 68771ad47: Add an explicit error return for out-of-vocabulary canvas edit actions (defensive branch; the contract gate and pi schema validation already reject such requests upstream).

## 0.4.14

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0, @zhushanwen/subagent-core@2.4.1 → @zhushanwen/subagent-core@2.4.2)

## 0.4.13

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.4.12

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0, @zhushanwen/subagent-core@2.3.2 → @zhushanwen/subagent-core@2.4.0)

## 0.4.11

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.4.10

### Patch Changes

- 20e2d850c: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@2.3.0 → @zhushanwen/subagent-core@2.3.1)

## 0.4.9

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.28.0 → @zhushanwen/extension-protocol@0.29.0, @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0, @zhushanwen/subagent-core@2.2.1 → @zhushanwen/subagent-core@2.3.0)

## 0.4.8

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.4.7

### Patch Changes

- d2b945a20: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.26.0 → @zhushanwen/extension-protocol@0.27.0, @zhushanwen/pi-ext-guards@0.5.0 → @zhushanwen/pi-ext-guards@0.5.1, @zhushanwen/subagent-core@2.1.2 → @zhushanwen/subagent-core@2.2.0)

## 0.4.6

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0, @zhushanwen/subagent-core@2.1.1 → @zhushanwen/subagent-core@2.1.2)

## 0.4.5

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0, @zhushanwen/subagent-core@2.1.0 → @zhushanwen/subagent-core@2.1.1)

## 0.4.4

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0, @zhushanwen/subagent-core@2.0.1 → @zhushanwen/subagent-core@2.1.0)

## 0.4.3

### Patch Changes

- 318994f4a: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@2.0.0 → @zhushanwen/subagent-core@2.0.1)

## 0.4.2

### Patch Changes

- e37e7e659: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@1.6.1 → @zhushanwen/subagent-core@2.0.0)

## 0.4.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/subagent-core@1.6.0 → @zhushanwen/subagent-core@1.6.1)

## 0.4.0

### Minor Changes

- 58a70ebc9: Canvases are now session-scoped: `canvas_list` only returns canvases created by the current session, and opening another session's canvas with `canvas_enter` is rejected with `forbidden` asking the user to switch to the owning session.

## 0.3.0

### Minor Changes

- 796f01b29: 六个 canvas 工具结果新增 details.summary 收起态一行摘要（GUI 对话流收起态与 pi TUI 折叠态共用同源文本），展开态仍显示完整回包。

## 0.2.0

### Minor Changes

- 7babdefa7: 新增 pi-canvas 扩展：注册 canvas_enter / canvas_edit / canvas_read / canvas_review / canvas_export / canvas_list 六个 deferred 画布工具，agent 经 CANVAS_MARKER 通道与 taiji 画布服务桥接，支持在问题解决画布上生长论证图（论据条目可声明素材性 fact/claim；fact 论据创建即未核实，agent 不自证核实，核实经 canvas_edit patch 翻转后该论据才可作为 passed 依据）、接受 must-fix 审查回推并导出需求卡；仅在 taiji GUI 宿主（rpc 模式）下启用。
