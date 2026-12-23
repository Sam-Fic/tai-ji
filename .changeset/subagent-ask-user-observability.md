---
"@zhushanwen/subagent-core": patch
"@zhushanwen/pi-subagent-cli": patch
"@zhushanwen/subagent-engine-sdk": patch
"@zhushanwen/pi-extension-logger": patch
"@zhushanwen/pi-subagent-workflow": patch
---

Fix subagent ask_user silent hang and add observability:

- host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
- pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
- `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
- `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
- Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

Breaking type surface for external implementers: `CoreLogger` (from `@zhushanwen/subagent-engine-sdk`) and `ExtensionLogger` (from `@zhushanwen/pi-extension-logger`) gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`. All packages are currently declared `patch`; the bump level for these two packages may warrant `minor` — flagged for maintainer review, not changed here.
