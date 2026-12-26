---
"@zhushanwen/pi-subagent-cli": patch
---

engine: hold round harvest while bash background tasks are pending (pending-hold)

The pi engine harvested (SIGKILL) the child process the moment the model settled a turn. A subagent that ended its turn with blocking background tasks still running lost their completion notifications forever — the in-process notification receiver was killed before the tasks finished, so the subagent never woke up to produce its final result and the parent only ever saw an intermediate "turn completed" notice (2026-12-25 W4 incident).

Harvest gate is now `agent_settled AND bash pending set empty`. The pending set is maintained by the stdout pump from `entry_appended(pending:register/unregister)` session events (pi RPC mode forwards all session events; bash-domain entries only — workflow/session debts never hold a round). While held, the completion steer wakes the next round; the settle after the set empties harvests normally. Fully event-driven, no timers. Abort/force-close paths unchanged (kill chain still converges a held round). Parent-visible contract: one final completion notification per round — intermediate turns no longer notify.
