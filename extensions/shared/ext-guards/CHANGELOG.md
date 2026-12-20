# @zhushanwen/pi-ext-guards

## 0.6.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.6.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.6.0

### Minor Changes

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

## 0.5.1

### Patch Changes

- d2b945a20: Internal documentation wording cleanup in the stale-context guard comments and tests (dropped internal gate codenames). No behavior change.

## 0.5.0

### Minor Changes

- 7babdefa7: 新增 taiji GUI 宿主判定谓词共享导出：isTaijiHost（env 信号腿）、isTaijiGuiHost（env + rpc 模式完整谓词）、TAIJI_GUI_HOST_ENV（判定 env 键）与 GuiHostContextLike（宿主形态最小结构面）——plan / canvas 两扩展的原双实现收敛至本包单点（dmg-r1-7），一致性由构造保证。

## 0.4.4

### Patch Changes

- 0c4bec66e: Add `isErrnoWithCode(error, code)` shared predicate: a parameterized generalization of `isEnoentError` that matches Node system-call errors by any errno code, keeping the same zero-cast narrowing discipline (`"code" in error`, no type assertions). Extension packages adopt it instead of duplicated inline error-code checks.

## 0.4.3

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 (smart-context also pins typebox; stale pi implementation anchors in comments refreshed to 1.0.0). No behavior change.

## 0.4.2

### Patch Changes

- 50f31a73c: `oncePerProcess` no longer caches failures: a synchronous throw or a rejected Promise leaves no cached record, so the next call with the same key re-executes instead of replaying the old error. Successful results are still cached and replayed by reference exactly once. This lets process-level maintenance guards (crash recovery, config migration) retry on the next trigger after a transient failure instead of staying broken for the rest of the process; the retry cadence is up to the caller, and a failed operation may run twice across retries (by design, since only successes are memoized).

## 0.4.1

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
