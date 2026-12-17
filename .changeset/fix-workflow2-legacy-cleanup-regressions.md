---
"@zhushanwen/subagent-core": patch
"@zhushanwen/pi-subagent-workflow": patch
---

Fix workflow2 regressions introduced by the legacy cleanup: restore subagent tray widget and journal push wiring, session shutdown cleanup, and lastEngine baseline seeding; add run-domain journal append notifications and wf2-aware run journal reads/writes (model override, terminal check, member reuse bindings, pending sweep evidence).
