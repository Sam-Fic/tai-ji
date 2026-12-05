---
"@zhushanwen/subagent-core": minor
---

Engine transport drops its local time-window options (connect/hello/open/close) and closes channels purely event-driven — timeouts are now solely the runtime's responsibility — and background notifications are validated against the producer schema before sending.
