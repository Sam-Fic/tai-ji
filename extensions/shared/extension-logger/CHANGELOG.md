# @zhushanwen/pi-extension-logger

## 0.8.0

### Minor Changes

- a4ddf23092: Fix subagent ask_user silent hang and add observability:

  - host/askUser ack two-phase split by request class: only dialog requests (select/confirm/input/editor) get a first `{ack:true}` frame from the host reverse-router; fire-and-forget requests (notify/setStatus/setWidget/setTitle/set_editor_text) receive a single terminal result frame. The pi engine server records `twoPhaseAck` per pending reverse request and only treats `{ack:true}` as phase 1 for dialog requests — previously the fire-and-forget terminal `{ack:true}` was swallowed as phase 1, the pending never settled and the engine L1 queue head blocked forever.
  - pi engine L1 UI request queue only serializes dialog requests; fire-and-forget requests are dispatched without taking the serial head slot.
  - `isDialogMethod` / `DIALOG_METHODS` moved to `@zhushanwen/subagent-engine-sdk` as the single source (core `ui-interaction-model.ts` re-exports it).
  - `DialogGlobalQueue` reconciles against the spawned-children mirror at enqueue and head-start so dialogs of exited children settle `cancelled` instead of blocking the queue (unknown pid stays untouched, fail-open).
  - Observability: dialog queue lifecycle logs (enqueue / head start / settle with outcome and reason / reject child / reject all) raised to the managed `info` level; `CoreLogger`/`LogLevel`/`ExtensionLogger` gain `info`; engine `host/log` info frames route to the host logger; `handleInteractionRequest` warns when no host handler is bound; control-server warns once on dropped frames; engine UI request queue logs dialog arrival and response outcome shape (no payload content).

  Minor bump for `@zhushanwen/subagent-engine-sdk`, `@zhushanwen/pi-extension-logger`, and `@zhushanwen/subagent-core` (barrel re-exports `LogLevel` / `CoreLogger`): `CoreLogger` and `ExtensionLogger` gain a required `info(msg, data?)` method, and the `LogLevel` union plus `HostLogParams.level` are widened to include `"info"`. In-repo implementations are updated in this change, but out-of-repo classes that structurally implement these interfaces (or exhaustively switch on `LogLevel` with a `never` check) will fail to compile until they add `info`.

## 0.7.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.7.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.7.1

### Patch Changes

- 68771ad47: Internal test configuration alignment; no runtime behavior change.

## 0.7.0

### Minor Changes

- ada38ebfc: 扩展日志 warn/error 的 60 秒固定窗口限流退役：重复日志不再被抑制、也不再折叠成「[+N suppressed]」聚合摘要，全部直接写入会话日志（测试辅助导出 `clearRateLimiterState` 一并移除）。

## 0.6.2

### Patch Changes

- 802af968f: (no changeset body; patch version bump)

## 0.6.1

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
