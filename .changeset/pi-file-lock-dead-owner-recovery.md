---
"@zhushanwen/pi-file-lock": patch
---

Stale locks now recover automatically instead of requiring manual deletion: every lock directory records its owner (pid + process start time), and a lock whose owner process is dead (gone, or pid reused with a different start time) is taken over in place by the next acquirer via a single rename CAS on the owner record — concurrent recoverers have exactly one winner and the rest still fail with ELOCKED. Locks with a live owner or an unreadable/corrupt owner record are never touched (conservative ELOCKED). Release now removes the whole lock directory including the owner record and takeover residue, and the ELOCKED error copy no longer tells you to delete the lock directory by hand.
