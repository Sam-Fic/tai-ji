---
"@zhushanwen/subagent-core": minor
"@zhushanwen/extension-protocol": minor
"@zhushanwen/pi-subagent-workflow": minor
"@zhushanwen/pi-subagent-cli": minor
"@zhushanwen/zcode-subagent-cli": minor
"@zhushanwen/pi-subagent-engine-sdk": minor
"@zhushanwen/pi-ext-guards": minor
"@zhushanwen/pi-scheduler": minor
"@zhushanwen/pi-session-reader": minor
"@zhushanwen/pi-structured-output": minor
---

Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

- Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
- Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
- Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.
