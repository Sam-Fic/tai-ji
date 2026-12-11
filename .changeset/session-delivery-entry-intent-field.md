---
"@zhushanwen/session-delivery": minor
---

`DeliveryEntry` now carries a resolved `intent` field (fixed at enqueue time as `msg.intent ?? config.intent`, same resolution as `DeliveryStoreRecord.intent`) that is persisted and surfaced in store records and delivery views, so consumers such as the UI timing badge read the true delivery intent instead of deriving it from the `lane` field.
