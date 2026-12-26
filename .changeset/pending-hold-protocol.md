---
"@zhushanwen/extension-protocol": minor
---
pending-entries: add classifyPendingEntryEvent single-point primitive for event-stream consumers

New `classifyPendingEntryEvent(entry)` + `PendingEntryEventView` — per-entry classification (customType dispatch + id/type extraction) for incremental event-stream consumers (pi-subagent-cli harvest gate consumes it via stdout `entry_appended` events). CustomType literals stay in this protocol SSOT; consumers must not copy the mapping locally (same discipline as `scanPendingEntries`). Pure algorithm, zero deps.
