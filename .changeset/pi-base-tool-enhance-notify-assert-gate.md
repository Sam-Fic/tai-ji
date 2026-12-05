---
"@zhushanwen/pi-base-tool-enhance": patch
---

Background task notification details and pending unregister entries are now validated against their producer schemas at the single construction/write points; payload contract violations fail fast (or surface through the existing reconcile warn-and-retry channel) instead of being silently written to the transcript.
