---
"@zhushanwen/extension-protocol": minor
"@zhushanwen/pi-rpc": minor
---

host-bridge: add the taiji host bridge contract module (`@zhushanwen/extension-protocol/host-bridge` subpath export): NDJSON frames, method contract map with direction and feature policies, `ChannelRpcError` with outcome separation, bootstrap args, child-ready helper, deferred-method registry for cross-extension pi-side providers. Session-manager `send` result contract changes to `{messageId, accepted: true, willNotify}` (replaces `{queued: true}` — breaking for external clients reading `queued`); delivery persist failures now carry the `delivery_persist_failed` code. pi-rpc exports the child host bridge bootstrap stdin writers.
