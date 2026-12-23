---
"@zhushanwen/pi-subagent-workflow": major
---

Dispatch tools accept model tier ids: `workflow_run`, `workflow_control setModel` and the subagent model params expand `<available_model_tiers>` tier ids to the configured model + thinking level; each run injects an `available_model_tiers` system-prompt segment listing the session's effective tier table.

Breaking — published tool/command surface narrowed:

- `subagent_set_model`: `runId` (whole-run switch) is removed; `subagentId` (chat subagents) is now the required target. Switch a workflow run's model with `workflow_control { action: "setModel" }` or `/workflows model <runId> <provider/modelId|tierId>`.
- `/subagent-model` RPC payload: accepts `subagentId` only (chat domain); a `runId` payload returns a pointer notice instead of switching. Use `workflow_control setModel`.
- `/workflows` command: the `abort` verb is renamed to `stop` (old `abort` returns a migration notice); `resume` takes only `<runId>` — a third model argument is rejected with `invalid_params`, switch models with `/workflows model <runId> <provider/modelId|tierId>`.
