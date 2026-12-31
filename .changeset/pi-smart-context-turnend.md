---
"@zhushanwen/pi-smart-context": minor
---

smart-context: threshold reminders and auto-compaction both fire on `turn_end` with `outcome === "completed"` (fixes reminder starvation during goal followUp self-runs); auto-trigger yields to the pi native compaction line instead of double-generating a summary in the same turn; fired-tier rebuilds skip reverted-subtree entries.
