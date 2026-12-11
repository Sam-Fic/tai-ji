---
"@zhushanwen/session-delivery": minor
---

DeliveryEntry gains a required `intent` field; intent is now finalized at enqueue time (kernel-resolved when the entry is created instead of at send time, so re-enqueued rows replay their original timing), and the view/query frames pass `intent` through so queue rows show the user's chosen timing instead of the lane masquerading as timing. Introduced in commit a2d0eaf04.
