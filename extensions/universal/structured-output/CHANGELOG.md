# @zhushanwen/pi-structured-output

## 6.5.5

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 6.5.4

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 6.5.3

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0)

## 6.5.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 6.5.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 6.5.0

### Minor Changes

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

## 6.4.1

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0)

## 6.4.0

### Minor Changes

- 68771ad47: Workflow `structured_output` deliveries are now gated on background task facts: if the process still has active background tasks (running/killing) or ended tasks whose results were never collected (via notification, `bash_output`, or explicit `bash_kill` abandon), the delivery is rejected as an `isError` result with convergence guidance instead of allowing conclusions built on results the model never saw. The workflow tool declares `executionMode: "sequential"` so a same-batch background bash spawn cannot slip past the gate through the parallel scheduling window. When the base-tool-enhance slot is absent (independent installs), the gate passes through — no delivery is blocked without registered tasks.

## 6.3.4

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0)

## 6.3.3

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 6.3.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 6.3.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 6.3.0

### Minor Changes

- ada38ebfc: structured_output 循环门控的连续失败熔断（3 次签名折叠判重后终止）与错误签名归一化退役：失败只记账不熔断杀子进程，失败循环的终止交由 steer 重试上限与 workflow 层 maxTurns 兜底；`normalizeErrorSignature` / `MAX_CONSECUTIVE_FAILURES` / `SIGNATURE_MAX_CHARS` 等相关导出移除。

## 6.2.7

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 6.2.6

### Patch Changes

- d2b945a20: Trimmed the additional-properties loop gate: the uppercase ajv-form branch was removed because the gate is only assembled in workflow mode, where that error text can never occur; the lowercase pi-ai bullet form is unchanged. Tool-definition validation docs and tests updated to match.

## 6.2.5

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 6.2.4

### Patch Changes

- 3107549df: Register the structured-output tool under the snake_case name models actually emit (`structured_output`; `workflow_script` renamed likewise), so direct tool calls no longer miss. Nested codemode calls no longer mask a missed structured-output turn — the reminder now fires correctly. Session and journal replay still recognize the legacy hyphenated name.

## 6.2.3

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0)

## 6.2.2

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0)

## 6.2.1

### Patch Changes

- 58a70ebc9: Error rounds no longer masquerade as success: a failed structured-output round (for example a schema-validation rejection) used to render the fixed success summary "Final result reported (schema validated)" in the collapsed tool-result line. The render hook now receives the SDK render context and, when the round is flagged as an error, falls back to the first line of the returned content (the actual failure message). Successful rounds keep the fixed one-line summary; callers without the context argument behave as success rounds.

## 6.2.0

### Minor Changes

- 796f01b29: structured-output 两个注册变体新增 TUI renderResult：details 保持模型结构化产出本体不混入 summary，折叠态渲染固定摘要行。

## 6.1.3

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0)

## 6.1.2

### Patch Changes

- 993ee907f: Keep test files out of the npm package: the cross-package contract test now lives under `src/__tests__/`, so the publish surface excludes that directory (the shipped file imported vitest and resolved cross-package paths that do not exist in the published tarball).

## 6.1.1

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4)

## 6.1.0

### Minor Changes

- 802af968f: Gate terminal shutdown now relies solely on the graceful abort + shutdown sequence: the 15-second force-exit fallback timer is removed, along with the `TEARDOWN_FORCE_EXIT_MS` and `armForceExitTeardown` exports (requires pi 1.0.0).

## 6.0.0

### Major Changes

- 0d36077d4: Replaces the `LoopGate` / `RetryState` / `setupLoopGate` public exports with a single `WorkflowGate` export: the soft retry-steering gate and the hard termination gate now live on one state machine with one listener. Removed exports are breaking for direct importers — migrate to `WorkflowGate`.

## 5.1.9

### Patch Changes

- 8285841af: Send the structured-output retry reminder as a custom message (display:false) instead of a user message. The reminder stays fully visible to the LLM but no longer appears as a user bubble in the conversation stream.

## 5.1.8

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
