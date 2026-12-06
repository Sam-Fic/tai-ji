# @zhushanwen/pi-permission

## 1.6.17

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0)

## 1.6.16

### Patch Changes

- 68771ad47: Fix rule-editor rendering corruption with pi-tui >= 1.6.0: `Container.render()` now returns a shared cached array, and the focus-indicator injection mutated it in place, polluting subsequent renders — the render lines are copied before mutation.

## 1.6.15

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 1.6.14

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 1.6.13

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 1.6.12

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 1.6.11

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.28.0 → @zhushanwen/extension-protocol@0.29.0, @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0, @zhushanwen/pi-llm-shared@0.12.1 → @zhushanwen/pi-llm-shared@0.13.0)

## 1.6.10

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 1.6.9

### Patch Changes

- d2b945a20: Simplified the LLM permission classifier's race wrapper: the deadline racer is resolve-only by construction, so the redundant outer catch around it was removed. Behavior equivalent.

## 1.6.8

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 1.6.7

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 1.6.6

### Patch Changes

- da658a786: Single-source the approval card title from extension-protocol's PERMISSION_APPROVAL_TITLE constant (identical value, no behavior change).

## 1.6.5

### Patch Changes

- 318994f4a: Permission rules written against the old batch tool name `subagents` now migrate to the renamed `subagent_batch`, keeping existing rules enforcing after the tool rename.

## 1.6.4

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.11.3 → @zhushanwen/pi-llm-shared@0.12.0)

## 1.6.3

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0, @zhushanwen/pi-llm-shared@0.11.2 → @zhushanwen/pi-llm-shared@0.11.3)

## 1.6.2

### Patch Changes

- 993ee907f: User permission rules pinned to the legacy subagent/workflow tool names now expand in place to the split names (subagent_start/manage/message, workflow_run/control) on config load — order-preserving, fresh ids, idempotent, and read-only on disk, so deny rules no longer silently fall back to ask after the tool split.

## 1.6.1

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4, @zhushanwen/pi-llm-shared@0.11.1 → @zhushanwen/pi-llm-shared@0.11.2)

## 1.6.0

### Minor Changes

- 802af968f: Waiting for your approval no longer fails closed after 5 minutes — the dialog stays open until you decide. The AI risk classifier's built-in 90-second timeout default is also retired: classification runs unbounded unless you configure `classifier.timeout` explicitly (requires pi 1.0.0).

## 1.5.0

### Minor Changes

- 0d36077d4: classifier thinkingLevel 配置契约放宽并数据驱动：配置归一不再做七值白名单校验（非空字符串即采信，`ClassifierConfig.thinkingLevel` 类型放宽为 string）；LLM 分类调用时档位按该模型 supportedLevels 判定（pi-ai `getSupportedThinkingLevels`），模型不支持的档位按「不传 reasoning」处理并 warn 留痕，不再静默换档。

## 1.4.9

### Patch Changes

- 50f31a73c: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.1 → @zhushanwen/pi-ext-guards@0.4.2, @zhushanwen/pi-llm-shared@0.10.0 → @zhushanwen/pi-llm-shared@0.10.1)

## 1.4.8

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.9.0 → @zhushanwen/pi-llm-shared@0.10.0)

## 1.4.7

### Patch Changes

- 8285841af: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.8.1 → @zhushanwen/pi-llm-shared@0.9.0)

## 1.4.6

### Patch Changes

- 10bde2f26: Fix README inaccuracies found in a fact-check pass: correct trigger conditions, config keys, and feature descriptions against current source behavior.

## 1.4.5

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
