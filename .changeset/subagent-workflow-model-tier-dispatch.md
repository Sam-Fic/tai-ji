---
"@zhushanwen/pi-subagent-workflow": minor
---

Dispatch tools accept model tier ids: `workflow_run`, `workflow_control(resume)` and subagent model params expand `<available_model_tiers>` tier ids to the configured model + thinking level; each run injects an `available_model_tiers` system-prompt segment listing the session's effective tier table.
