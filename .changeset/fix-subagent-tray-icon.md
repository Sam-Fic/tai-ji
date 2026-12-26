---
"@zhushanwen/pi-subagent-workflow": patch
---

fix: composer tray subagent icon never showing — tray widget pusher lifecycle wiring lost in workflow-next cutover; re-attach on session_start/shutdown with a wiring guard test
