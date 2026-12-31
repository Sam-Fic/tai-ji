---
"@zhushanwen/pi-session": patch
---

session-manager tools: bridge-send idempotency keys are now derived stably from the call params (SHA-256, same params → same key) so a retried send reuses the deterministic delivery id and the delivery kernel dedupes it instead of creating a second message; marker-channel replies restore the legacy `{queued, willNotify}` shape while the bridge channel keeps `{messageId, accepted, willNotify}`.
