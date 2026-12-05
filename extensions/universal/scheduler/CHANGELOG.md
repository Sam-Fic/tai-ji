# @zhushanwen/pi-scheduler

## 0.14.5

### Patch Changes

- 68771ad47: Comment-only maintenance: update internal test carrier references. No runtime behavior change.

## 0.14.4

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0, @zhushanwen/pi-delivery-port@0.4.4 → @zhushanwen/pi-delivery-port@0.4.5)

## 0.14.3

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 0.14.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0, @zhushanwen/pi-delivery-port@0.4.3 → @zhushanwen/pi-delivery-port@0.4.4)

## 0.14.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0, @zhushanwen/pi-delivery-port@0.4.2 → @zhushanwen/pi-delivery-port@0.4.3)

## 0.14.0

### Minor Changes

- ada38ebfc: i18n 层改用 `@zhushanwen/pi-llm-shared` 的 `./ui-dictionary` 词典模板渲染机制（经 `createUiDictionary` 消费），自身只持有词典数据；locale 回落链（当前 locale → en-US → 键名）与 env 缺失/文件损坏降级口径不变。

## 0.13.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0, @zhushanwen/pi-delivery-port@0.4.0 → @zhushanwen/pi-delivery-port@0.4.1)

## 0.13.0

### Minor Changes

- d2b945a20: 任务存储重写为独立 JSON 快照任务库（`<agentDir>/scheduler/` 下按会话分片，经 extension-protocol 的 scheduler-store 出口读写），不再挂靠会话 JSONL：旧会话内存量任务不迁移（已裁决无存量）；`--no-session` 模式任务照常持久化并跨重启恢复；任务创建确认从合成 assistant 应答轮改为 UI 通知与面板即时刷新，不再制造模型轮。

## 0.12.2

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.12.1

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0, @zhushanwen/pi-delivery-port@0.3.0 → @zhushanwen/pi-delivery-port@0.3.1)

## 0.12.0

### Minor Changes

- da658a786: Due-task dispatch now routes through the unified delivery port instead of calling `pi.sendMessage` directly: each tick uses an idempotency key (`taskId:epoch`, unique per round), handles the three receipt branches of the port acceptance contract, and falls back to direct send when the port is absent. Dispatch failures are no longer silent — failed attempts are recorded as failed entries and retried on the next tick through the single retry channel.

## 0.11.2

### Patch Changes

- 318994f4a: The `schedule` and `schedule_control` tools are now always declared to the model (resident) instead of being activated only through tool_search.

## 0.11.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/pi-llm-shared@0.11.3 → @zhushanwen/pi-llm-shared@0.12.0)

## 0.11.0

### Minor Changes

- 796f01b29: schedule / schedule_control 结果 details 新增 summary 收起态一行摘要，并新增 TUI 折叠态渲染。

## 0.10.4

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0, @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0, @zhushanwen/pi-llm-shared@0.11.2 → @zhushanwen/pi-llm-shared@0.11.3)

## 0.10.3

### Patch Changes

- 993ee907f: Mark schedule and schedule_control exposure:deferred (they activate on a tool_search hit instead of the resident tool list) and single-source their guidance — parameter semantics now live only in schema field descriptions, guidelines keep just call discipline.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.10.2

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.19.0 → @zhushanwen/extension-protocol@0.20.0, @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4, @zhushanwen/pi-llm-shared@0.11.1 → @zhushanwen/pi-llm-shared@0.11.2)

## 0.10.1

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0)

## 0.10.0

### Minor Changes

- 802af968f: The scheduler widget stops pushing redundant keepalive frames while the task list is unchanged, and pending model switches restore via a direct idle-state query instead of tick counting, so recovery tracks actual agent state (requires pi 1.0.0).

## 0.9.3

### Patch Changes

- 0d36077d4: State reconstruction now follows the session tree's active path after a rewind (message revoke via `__taiji_nav__`, or a manual tree jump), so rewinded-away content no longer leaks back into the agent:

  - `pi-goal`: new `session_tree` handler rebuilds goal state and refreshes the widget immediately; the reconstruction input is clipped to the active path, so revoked goals are no longer injected round after round via `before_agent_start` and no longer linger in the widget when revoked before goal creation
  - `pi-plan`: same `session_tree` handler closes the stale `getPlanState` cache window after a rewind; plan-state replay is clipped to the active path, so revoked requirements no longer surface in compaction summaries or the plan widget
  - `pi-scheduler`: task folding is clipped to the active path and re-folded when the tree is rewound (new optional `SchedulerBackend.onSessionTree` hook), so revoked tasks no longer come back as pending and no longer fire a real turn when due
  - `pi-todo`: todo-state replay is clipped to the active path, so revoked todo snapshots no longer ride into model context via `<todo_context>`

  The rewind handlers are pure rebuilds — no messages sent, no entries appended — preserving the "revoked content never happened" semantics. Legacy linear session files without tree info keep the previous whole-file replay behavior; the scheduler interface additions are optional so custom backends and test doubles are unaffected.

## 0.9.2

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.15.0 → @zhushanwen/extension-protocol@0.16.0)

## 0.9.1

### Patch Changes

- 43a50ae2e: Consolidates the duplicated `readUiLocale` implementation (mtime+size cached read of `<dataDir>/ui-preferences.json` with en-US fallback) that existed verbatim in both the plan and scheduler extensions into a single shared implementation in `@zhushanwen/pi-llm-shared`, exported from the new `./ui-locale` subpath (`readUiLocale`, `DEFAULT_UI_LOCALE`, `UiLocale`). The subpath entry keeps the locale reader free of the `@earendil-works/pi-ai` imports carried by the main barrel, so consumers without an LLM runtime resolve it cleanly. plan and scheduler now import the shared reader; behavior (locale values, cache semantics, fallback chain, `@data-owner #39` annotation) is unchanged. Also in `@zhushanwen/pi-llm-shared`: the `callLLM` success result now carries an optional terminal `stopReason` (additive, present only when reported), letting callers distinguish `length` budget truncation from a normally empty completion on `stop`.

## 0.9.0

### Minor Changes

- 8285841af: Scheduler direct-create + per-task execution model. The `schedule` tool now creates tasks immediately in every session mode — headless and interactive alike, with no confirmation gate and no headless annotation; an aborted create returns a cancelled notice and nothing is created. Humans create tasks through the `/schedule` command, which opens a form (GUI overlay with time chips/datetime, execution-model picker, prompt preview, live cron preview; TUI five-tab form). Tasks may pin a `model` field — at fire time the runtime switches to it, restores the previous model afterwards, with mutex retry and reconciliation fallback.

- 8285841af: Consolidates the duplicated `readUiLocale` implementation (mtime+size cached read of `<dataDir>/ui-preferences.json` with en-US fallback) that existed verbatim in both the plan and scheduler extensions into a single shared implementation in `@zhushanwen/pi-llm-shared`, exported from the new `./ui-locale` subpath (`readUiLocale`, `DEFAULT_UI_LOCALE`, `UiLocale`). The subpath entry keeps the locale reader free of the `@earendil-works/pi-ai` imports carried by the main barrel, so consumers without an LLM runtime resolve it cleanly. plan and scheduler now import the shared reader; behavior (locale values, cache semantics, fallback chain, `@data-owner #39` annotation) is unchanged.

## 0.8.1

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
