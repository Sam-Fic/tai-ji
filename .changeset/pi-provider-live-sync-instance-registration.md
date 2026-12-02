---
'@zhushanwen/pi-provider-live-sync': minor
---

Register taiji provider instances (provider-instances.json) as real pi providers at extension-factory time: same-id instances inherit the base dynamic model set (credential/endpoint override only), suffixed multi-account instances carry the base's current model set plus a refreshModels hook, session_start reconcile applies file diffs (add/remove/disable/rebuild), and corrupt-file/invalid-entry failures skip gracefully with visible logs.
