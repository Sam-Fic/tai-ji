---
"@zhushanwen/subagent-core": patch
"@zhushanwen/subagent-engine-sdk": patch
---

Retire time-window kills in subagent control transport (open/hello/close grace/overflow flush timeouts) and remove the deprecated `engine_open_timeout` transport error code; closing an engine channel now drains pending downstream frames and ends stdin (EOF) for event-driven engine self-shutdown, with turn-ended receipts written synchronously to record state.
