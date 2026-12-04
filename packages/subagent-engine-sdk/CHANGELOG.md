# @zhushanwen/subagent-engine-sdk

## 0.14.1

### Patch Changes

- 68771ad47: Comment-only maintenance: update wire-field-locks references. No runtime behavior change.

## 0.14.0

### Minor Changes

- ada38ebfc: 引擎杀链从「SIGTERM → 优雅窗等待 → SIGKILL 升级」改为 SIGTERM+SIGKILL 背靠背直发：`killChain` 改为同步返回，`KillChainOptions.graceMs` / `PidChainOptions.graceMs` / `DEFAULT_KILL_GRACE_MS` / `DEFAULT_NATIVE_INTERRUPT_GRACE_MS` 与宿主超时合成终态（`HOST_TIMEOUT_ABORT_REASON` / `synthesizeTimeoutOutcome` / `engineTimeoutDetail`）移除，引擎进程探测不再设超时。

## 0.13.0

### Minor Changes

- d2b945a20: Removed the never-wired env-based nested-spawn rejection API (`assertNotNestedSpawn`, `NestedSpawnRejectedError`) as part of retiring nested dispatch: child processes are assembled without dispatch tools, so env detection was dead code. The env marking and native-marker stripping primitives (`NESTED_SPAWN_ENV`, `buildNestedSpawnEnv`, `ExecutionNestingContext`) are unchanged.

## 0.12.1

### Patch Changes

- 701143b67: Strip `TAIJI_RUNTIME_ID` from the environment of processes spawned by the subagent engine: the runtime instance marker issued by the supervisor per spawn is now on the engine env deny list, so descendant processes no longer inherit a stale instance id from an already-exited runtime and present it as their own.

## 0.12.0

### Minor Changes

- da658a786: AgentOutcome gains additive promptDisposition and observations fields.

## 0.11.0

### Minor Changes

- 58a70ebc9: Relay 通道退役、control 通道上位的公共面变更（relay-spawn-transport M3，ADR-0145）：

  - 删除 `relay-env` 与 `relay-frames` 模块及其 re-export——`TAIJI_SUBAGENT_RELAY_*` env 键与 relay 帧词表（kind / dir / reject reason）不再从 SDK 导出；
  - 新增 `control-env` 模块：control 通道 env 键（`TAIJI_SUBAGENT_CONTROL_SOCKET` / `TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID`）与 transport 选择谓词 `isControlEnvActive` 的单源；
  - `protocol` 面新增 control 协议词表（control 帧 / 方法）与 `ENGINE_TRANSPORT_ERROR_CODES` 族。

  迁移：relay env / 帧常量的导入改指 control 面；托管态判定一律经 `isControlEnvActive`（禁各处自读 env）。0.x 版本线按 pre-1.0 惯例以 minor 记录本次破坏性表面变更（removed exports）。

## 0.10.1

### Patch Changes

- 0c4bec66e: Unify zcode synced provider config path segments behind the SDK path helpers so the CLI and runtime resolve the same locations; kill-chain inherits the shared errno predicate.

## 0.10.0

### Minor Changes

- 32854b942: Add a runtime model-switch (setModel) protocol across the subagent engine stack. subagent-engine-sdk grows the engine contract: a `setModel` forward method, an optional `capabilities.setModel` flag ("native" | "unsupported"), a dedicated error-code vocabulary (`engine_model_not_in_snapshot`, `engine_credential_missing`, `engine_state_readback_failed`) plus the `engine_run_not_active` not-active code. pi-rpc adds `buildSetModelCommandFrame` for the pi `set_model` RPC command; pi-subagent-cli implements the pi-side control channel (control responses, engine setModel path, stdin writer). zcode-subagent-cli wires the same method through its app-server launcher. subagent-core orchestrates per-record and run-level switches (chat + workflow re-dispatch, override persistence and aggregate replies) and exports the new switch services and types from its barrel.

## 0.9.0

### Minor Changes

- 802af968f: pi 1.0.0 adaptation batch: extension-protocol adds the subagent journal push-channel wire types (marker/report/ack); pi-rpc, subagent-core, session-delivery and zcode-subagent-cli retire the defensive timeout/backoff/retry timer families (finality is now event-driven per ADR-0112/ADR-0122, and session-delivery drops the dead sendAttempts field); pi-subagent-cli passes images and output text through to the subagent drawer projection; subagent-engine-sdk removes the crash-rebuild backoff defense from its surface; session-core accepts pi 1.0.0's four-value message roles so system messages are no longer silently dropped.

## 0.8.0

### Minor Changes

- 0d36077d4: 修复 npm 发布形态 `./server` 导出入口断裂：publishConfig.exports['./server'] 的 import/default 条件此前误指 TS 源码（src/server/index.ts），而 files 白名单不含 src，npm 消费者经 ESM/default 条件解析必报 MODULE_NOT_FOUND；现全部条件改指 dist 产物，对齐 './' 与 './protocol' 出口形态。

## 0.7.1

### Patch Changes

- 8aa4b40e8: Source-only annotation pass: oe-exempt framework markers added to protocol contract type exports (ReconciledMarkerData / ModelCatalogEntry); no behavior change.

## 0.7.0

### Minor Changes

- 50f31a73c: New `relay-frames` module exports the relay channel frame vocabulary as the single source: `RELAY_FRAME_KINDS` (handshake/accept/reject/data/exit), `RELAY_FRAME_DIRS` (down/up/up-stderr), and `RELAY_REJECT_REASONS` (version/identity/duplicate/malformed), plus derived union types. The runtime relay registry previously spelled these sixteen frame literals inline at construction and comparison sites — the runtime side now imports the constants, and the zero-dependency relay.mjs proxy keeps its embedded literals but gains conformance assertions locking every protocol point (frame construction, negotiation comparison, pump direction, exit) to the SSOT values, closing the gap where the env-constant family had a static lock while the frame vocabulary relied only on end-to-end behavioral tests.

- 50f31a73c: Subagent crash kill-chain hardening (from the 2026-09-24 kill-chain forensics: every "crash" that day was a host-side SIGTERM, and 41 of 64 kill-on-disconnect log lines were normal post-settled reaping). Exit-code folding for signal-killed children is now POSIX 128+signo (SIGTERM reads 143, matching the runtime-side view; bare 128 misled triage). The relay proxy sends a goodbye frame before exiting on host SIGTERM, so runtime logs distinguish normal teardown (info) from abnormal disconnects (warn + kill decision) — kill behavior is unchanged. The orphan sweep tiers disposal by activity: idle orphans are reaped immediately, still-productive ones are marked pending (persisted in the pid file), deferred with a 30-minute hard cap and a recheck timer, ending the restart-storm oscillation where a just-recovered subagent was reaped by the next runtime generation; re-registering a recordId also reaps the superseded live pid instead of orphaning its ledger entry. Shutdown now waits for in-flight kill chains before the runtime exits (unref timers previously died with the process, leaving SIGTERMed-but-alive children). Failure notices to the main agent carry a recovery tail that warns to check action:'list' before manually taking over (parallel recovery rounds duplicated work in the incident), and dispose-time killAll logs which still-active children it is about to kill — the previously missing first-scene evidence for host-side disconnects.

## 0.6.1

### Patch Changes

- 43a50ae2e: Design-code-sync round 1: fixes dangling references, tightens message purity, and splits the error-mapping path.

## 0.6.0

### Minor Changes

- 8285841af: Protocol surface hardening plus a shared zcode path module. `RunContextParams.cwd` is now optional — absent means the engine falls back to its own process cwd (additive wire semantics; worktree-isolated runs still carry the worktree path). Tolerant semantics for unknown members are codified: engines must answer unknown forward methods with the registered `engine_method_unsupported` passthrough error code (never hang or crash), and hosts answer unknown `host/*` reverse channels with `{unsupported:true}` so the sending engine takes its own degradation path. The AgentEvent vocabulary is compile-locked (per-member `EventName` constraint, SSOT constant, noop-safe markers for unknown-event tolerance), and the field-attribution criteria and evolution policy are codified as the protocol constitution headers (ADR-0071). New `zcode-db-paths` module exports `ZCODE_HOST_DB_SUFFIX` / `ZCODE_ISOLATED_DB_SEGMENTS` as the single source of the zcode session-db path contract shared by the engine write side and the host read side. The engine env deny list additionally strips `TAIJI_PRESET_FALLBACK_FROM` / `TAIJI_PRESET_FALLBACK_TO` (per-run facts that would false-disclose when inherited one hop into sub-agents).

## 0.5.1

### Patch Changes

- a59739edb: refactor: drop dead shells and share runtime/subagent primitives
