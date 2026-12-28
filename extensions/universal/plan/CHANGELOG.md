# @zhushanwen/pi-plan

## 1.4.6

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1, @zhushanwen/pi-goal@0.18.6 → @zhushanwen/pi-goal@0.18.7)

## 1.4.5

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0, @zhushanwen/pi-goal@0.18.5 → @zhushanwen/pi-goal@0.18.6)

## 1.4.4

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-exec-skills@0.2.6 → @zhushanwen/pi-exec-skills@0.2.7, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0, @zhushanwen/pi-llm-shared@1.0.2 → @zhushanwen/pi-llm-shared@1.0.3, @zhushanwen/pi-goal@0.18.4 → @zhushanwen/pi-goal@0.18.5)

## 1.4.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 1.4.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 1.4.1

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0, @zhushanwen/pi-ext-guards@0.5.1 → @zhushanwen/pi-ext-guards@0.6.0, @zhushanwen/pi-llm-shared@0.13.2 → @zhushanwen/pi-llm-shared@1.0.0, @zhushanwen/pi-goal@0.18.0 → @zhushanwen/pi-goal@0.18.1)

## 1.4.0

### Minor Changes

- ff2ac33ae: Add the no-ask fully-managed mode: a per-session mode in which the agent stops asking the user and self-decides, carried entirely by the goal extension (ADR-0215 rationale: hosting attaches to the goal state).

  - `extension-protocol`: new shared `extensions/no-ask.ts` single-source module — globalThis slot key `@zhushanwen/pi-goal.noAsk`, grandchild env key `TAIJI_AGENT_NO_ASK`, the effective predicate (`goal active` AND `noAsk`) with slot-first / subagent-env-fallback / fail-open read path, the `NO_ASK_DENY_RULES` machine gate data (nine git-destructive patterns with descriptions that also derive the reminder text), fixed intercept text and guidance, and the no-progress soft (1) / hard (3) thresholds. The deny verdict itself is git command normalization in `no-ask-git.ts`: it unwraps interpreter-wrapped forms (`bash -c` / `sh -c` / `eval` / `node -e`), skips global-option insertion, and seals the `GIT_CONFIG_*` env alias-injection channel; per-rule honest deny verdicts accompany the shared reason template. The goal-state contract gains optional `noAsk` and `noProgressTurns` fields (additive, explicitly not migrated: old readers strip them, new readers treat absence as off), and a new `skill-notice` contract registers the skill-guidance payload used by the goal injection segment.
  - `pi-goal`: `/no-ask on|off` user commands (three-branch entry — host active goal, resume paused/blocked, or create new from the latest user message, inheriting the previous goal's budget when the resume hits the budget limit and persisting the first snapshot already managed — then fire one continuation turn), tray badge + stats line + `/goal status` row + notify receipts, the no-ask reminder segment in the context injection prompt and the continuation prompt (with escalated wording past the soft threshold), and the no-progress accounting in the agent_end handler — consecutive zero-toolCall turns increment the counter; at the hard limit the goal transitions to blocked via the report_blocked sequence with the stop reason in `lastBlockerReason` and continuation stops until `/goal resume`. Turn counting is event-driven fact counting, not wall-clock.
  - `pi-ask-user`: intercept branch returns the fixed non-error reminder instead of a form, in-process and (via env snapshot) in grandchild processes.
  - `pi-permission`: the deny-rules gate runs at the top of `checkPermission` before the mode branches (strict/approve/auto) and again in the `processToolCall` fast path before yolo/disabled shortcut, so the must-stop list holds in all four permission modes; the approval exit auto-approves while the mode is active; the built-in force-push danger rule (bd-005) is excluded only while no-ask is active.
  - `pi-plan`: submit-review auto-approves straight to complete, and the completion execution step passes straight through to execute with a `pickedBy: "no-ask"` marker surfaced in the result text.
  - `pi-scheduler` / `pi-session-manager` / `pi-canvas`: schedule creation, `delete_session`, and all canvas tools return the fixed reminder while the mode is active (machine-marker channels untouched).
  - `subagent-engine-sdk` / `subagent-core` / `pi-subagent-cli`: the run context carries `ctx.noAsk` (dispatch-time snapshot, never rewritten back to in-flight runs); the pi engine writes `TAIJI_AGENT_NO_ASK=1` into the task child env after the outbound deny pass (ambient same-name values stripped first), so grandchild processes fall back to the same predicate via env.

## 1.3.5

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 1.3.4

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0, @zhushanwen/pi-goal@0.17.2 → @zhushanwen/pi-goal@0.17.3)

## 1.3.3

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 1.3.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0, @zhushanwen/pi-goal@0.17.1 → @zhushanwen/pi-goal@0.17.2)

## 1.3.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0, @zhushanwen/pi-goal@0.17.0 → @zhushanwen/pi-goal@0.17.1)

## 1.3.0

### Minor Changes

- ada38ebfc: i18n 层改用 `@zhushanwen/pi-llm-shared` 的 `./ui-dictionary` 词典模板渲染机制（经 `createUiDictionary` 消费），自身只持有词典数据；locale 回落链（当前 locale → en-US → 键名）与 env 缺失/文件损坏降级口径不变。

## 1.2.7

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0, @zhushanwen/pi-goal@0.16.5 → @zhushanwen/pi-goal@0.16.6)

## 1.2.6

### Patch Changes

- d2b945a20: Documentation-only alignment: internal decision-record references updated to the renumbered registry. No behavior change.

## 1.2.5

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0, @zhushanwen/pi-goal@0.16.3 → @zhushanwen/pi-goal@0.16.4)

## 1.2.4

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0, @zhushanwen/pi-goal@0.16.2 → @zhushanwen/pi-goal@0.16.3)

## 1.2.3

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0, @zhushanwen/pi-goal@0.16.1 → @zhushanwen/pi-goal@0.16.2)

## 1.2.2

### Patch Changes

- 318994f4a: The `plan` tool is now always declared to the model (resident) instead of being activated only through tool_search.

## 1.2.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/pi-llm-shared@0.11.3 → @zhushanwen/pi-llm-shared@0.12.0, @zhushanwen/pi-goal@0.15.0 → @zhushanwen/pi-goal@0.16.0)

## 1.2.0

### Minor Changes

- 796f01b29: plan 工具六个主路径 action 的结果 details 新增 summary 收起态一行摘要，TUI 折叠态渲染摘要行；边缘/失败出口不携带，历史条目回退原全量渲染。

## 1.1.4

### Patch Changes

- 7babdefa7: Consolidate the taiji host predicates (isTaijiHost / isTaijiGuiHost) to the shared single source in @zhushanwen/pi-ext-guards: the local duplicated implementations are replaced by a re-export, keeping the exported names and semantics identical (env signal + rpc-mode check driving the three submit-review / complete / resume host branches). No behavior change; published so the tarball matches the consolidated dependency graph.

## 1.1.3

### Patch Changes

- 993ee907f: Slim the plan tool declaration (action semantics move into the action field description, the end-to-end workflow prose is left to the plan-mode prompt injected on enter) and mark it exposure:deferred — it activates on a tool_search hit instead of staying in the resident tool list.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 1.1.2

### Patch Changes

- 0c4bec66e: plan enter 的计划目录创建改为原子独占：目标目录已被占用时自动递增为 `<slug>-2`/`<slug>-3`，修复并发进入计划模式时两轮计划互覆 plan.md 的问题；纯中文需求（slug 折叠为空）不再把 plan.md 直落 `.tmp/plans` 骨架目录，改落 `untitled/`。

## 1.1.1

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0, @zhushanwen/pi-goal@0.14.11 → @zhushanwen/pi-goal@0.14.12)

## 1.1.0

### Minor Changes

- 802af968f: The `/plan` command now shows visible notifications for entering plan mode, for existing plan files found in `.tmp/plans`, and for fail-fast errors (unknown skills, template problems) — these were previously injected into the model context only and invisible to you (requires pi 1.0.0).

## 1.0.0

### Major Changes

- 0d36077d4: State reconstruction now follows the session tree's active path after a rewind (message revoke via `__taiji_nav__`, or a manual tree jump), so rewinded-away content no longer leaks back into the agent:

  - `pi-goal`: new `session_tree` handler rebuilds goal state and refreshes the widget immediately; the reconstruction input is clipped to the active path, so revoked goals are no longer injected round after round via `before_agent_start` and no longer linger in the widget when revoked before goal creation
  - `pi-plan`: same `session_tree` handler closes the stale `getPlanState` cache window after a rewind; plan-state replay is clipped to the active path, so revoked requirements no longer surface in compaction summaries or the plan widget
  - `pi-scheduler`: task folding is clipped to the active path and re-folded when the tree is rewound (new optional `SchedulerBackend.onSessionTree` hook), so revoked tasks no longer come back as pending and no longer fire a real turn when due
  - `pi-todo`: todo-state replay is clipped to the active path, so revoked todo snapshots no longer ride into model context via `<todo_context>`

  The rewind handlers are pure rebuilds — no messages sent, no entries appended — preserving the "revoked content never happened" semantics. Legacy linear session files without tree info keep the previous whole-file replay behavior; the scheduler interface additions are optional so custom backends and test doubles are unaffected.

- 0d36077d4: Adds the `@zhushanwen/pi-exec-skills` dependency: execution-mode selection now discovers plan-exec skills through the exec-skills registry (`detectExecSkills`) and builds the exec-mode options from them; when no skills are registered the plan completes with the default execute mode directly, without the exec-mode form.

  Further public-surface changes in this release:

  - Removes the `isolation` parameter from the `plan` tool schema (the compact|direct two-tier dispatch is gone; a single direct-delivery path remains).
  - `submit-review` now hard-requires a non-empty `selfReview` (agent self-review conclusions, no exemption — including re-submissions after revisions): missing input gets a corrective error instead of an open review, and re-submitting changed documents with a byte-identical selfReview is rejected as stale.
  - Review decisions gain a third key `dismiss` (non-destructive shelve: plan mode stays active, no state lost, the shelved approval does not come back) alongside approve / revise.
  - `complete` is now gated on user approval as a structural guarantee: calling it without a pending approval (e.g. straight from planning state) fails with `out-of-order` and is steered back to `submit-review`.
  - The `plan-state` session entry writes the unified `state` field (eight-value lifecycle) plus `selfReview` / `resumeHint`; the legacy `reviewState` / `reviewStateSource` fields are no longer written (read-side mapping keeps old sessions readable).
  - `/plan abort` on an already-inactive plan now answers with a corrective warning instead of a silent no-op.

## 0.5.2

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.15.0 → @zhushanwen/extension-protocol@0.16.0, @zhushanwen/pi-goal@0.14.8 → @zhushanwen/pi-goal@0.14.9)

## 0.5.1

### Patch Changes

- 43a50ae2e: Consolidates the duplicated `readUiLocale` implementation (mtime+size cached read of `<dataDir>/ui-preferences.json` with en-US fallback) that existed verbatim in both the plan and scheduler extensions into a single shared implementation in `@zhushanwen/pi-llm-shared`, exported from the new `./ui-locale` subpath (`readUiLocale`, `DEFAULT_UI_LOCALE`, `UiLocale`). The subpath entry keeps the locale reader free of the `@earendil-works/pi-ai` imports carried by the main barrel, so consumers without an LLM runtime resolve it cleanly. plan and scheduler now import the shared reader; behavior (locale values, cache semantics, fallback chain, `@data-owner #39` annotation) is unchanged. Also in `@zhushanwen/pi-llm-shared`: the `callLLM` success result now carries an optional terminal `stopReason` (additive, present only when reported), letting callers distinguish `length` budget truncation from a normally empty completion on `stop`.

## 0.5.0

### Minor Changes

- 8285841af: Plan review mode: agents can present plan documents for human review before implementation. Adds a `--skills` extension workflow with review actions (approve / revise / cancel), a submit-review result channel whose cancelled and inactive outcomes are explicitly worded as "not an approval" (so the agent never mistakes a cancellation for a go-ahead), a resubmission guard that warns when reviewed docs are unchanged, and an E8 text-channel result that always carries the revision-loop instructions.

  **Dependency requirement change**: the pi peer dependency is tightened from `>=0.73.0` to `^0.84.4` (plus a new optional `pi-tui` peer at the same range) — installs alongside pi 0.73–0.84.3 will fail peer resolution. Taiji's bundled distribution is unaffected (built-in extensions bypass npm peer resolution).

- 8285841af: Consolidates the duplicated `readUiLocale` implementation (mtime+size cached read of `<dataDir>/ui-preferences.json` with en-US fallback) that existed verbatim in both the plan and scheduler extensions into a single shared implementation in `@zhushanwen/pi-llm-shared`, exported from the new `./ui-locale` subpath (`readUiLocale`, `DEFAULT_UI_LOCALE`, `UiLocale`). The subpath entry keeps the locale reader free of the `@earendil-works/pi-ai` imports carried by the main barrel, so consumers without an LLM runtime resolve it cleanly. plan and scheduler now import the shared reader; behavior (locale values, cache semantics, fallback chain, `@data-owner #39` annotation) is unchanged.

## 0.4.9

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
