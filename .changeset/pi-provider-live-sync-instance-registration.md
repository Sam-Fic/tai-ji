---
'@zhushanwen/pi-provider-live-sync': minor
---

Register taiji provider instances (provider-instances.json) as real pi providers at extension-factory time: same-id instances inherit the base dynamic model set (credential/endpoint override only), suffixed multi-account instances carry the base's current model set plus a refreshModels hook, session_start reconcile applies file diffs (add/remove/disable/rebuild), and corrupt-file/invalid-entry failures skip gracefully with visible logs.

Factory-time registrations are provisional: pi only queues them at load time, so the session-start reconcile confirms each one after bind and retries the ones pi rejected. Suffixed instances also carry the base's image/classifier models and its classify/generateImages implementations. An instance `baseUrl` gateway is applied per model (suffixed and taijiExtra instances rewrite their explicit model list; a same-id first instance rewrites the catalog-overlay list through the catalog bridge). Command-form (`!` prefix) credentials found in the file are refused on read: the instance is not registered and an error log names the fix.
