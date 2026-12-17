---
"@zhushanwen/extension-protocol": minor
---

Background task protocol adds a runtime vocabulary and a string narrowing guard: `BACKGROUND_TASK_STATES` (single-source export of the four task states) and `isBackgroundTaskState` (unknown state strings narrow to false), so boundary consumers like the sleep-poll guard no longer hand-copy the state literals.
