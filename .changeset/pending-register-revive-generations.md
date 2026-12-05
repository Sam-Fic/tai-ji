---
"@zhushanwen/extension-protocol": patch
"@zhushanwen/pi-pending-notifications": patch
"@zhushanwen/pi-delivery-port": patch
"@zhushanwen/subagent-core": patch
---

Pending registrations are now generation-aware so re-entering the running state keeps a running entity in the active diff. A resumed subagent record, a reused workflow member and a resumed workflow run all keep the same id; the registry used to ignore such re-registrations, so their earlier cancellations kept cancelling the id and the diff reported "nothing running" while work was in flight. Register events take an optional `reviveEpoch` declaration (persisted, undeclared entries keep the previous global-cancellation semantics verbatim), a cancellation covers a registration only when its recorded generation bound reaches it, and the work-running revival seams (chat round start, workflow member reuse, run resume) now re-register with the declaration while close / model-switch cold lookups stay silent. `countActiveFromEntries` / `applyPendingDiff` results are unchanged for existing session files; `delivery-port`'s "cancelled but no payload" state now defers to the live active set, so a declared revival collects as waiting instead of settled.
