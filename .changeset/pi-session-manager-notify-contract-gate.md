---
"@zhushanwen/pi-session-manager": patch
---

Managed session completion notifications are schema-validated at the producer gate before delivery; contract violations surface as errors instead of being converted into failed deliveries and retried, and notify detail fields are aligned with the shared contract types.
