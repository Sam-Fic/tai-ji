---
"@zhushanwen/pi-subagent-workflow": patch
---

Workflow run completion notifications are validated against the workflow-result producer schema before delivery; invalid payloads fail fast at the source instead of reaching consumers.
