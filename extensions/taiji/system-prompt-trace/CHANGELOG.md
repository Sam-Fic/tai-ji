# @zhushanwen/pi-system-prompt-trace

## 0.2.11

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0)

## 0.2.10

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.2.9

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.2.8

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.5.1 → @zhushanwen/pi-ext-guards@0.6.0)

## 0.2.7

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.2.6

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0)

## 0.2.5

### Patch Changes

- d2b945a20: 删除无消费方的 diff 模块（`summarizePromptDiff` 导出及配套类型），trace 采集与落盘行为不变。

## 0.2.4

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0)

## 0.2.3

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4)

## 0.2.2

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 and refresh pi implementation anchors in comments; no behavior change.

## 0.2.1

### Patch Changes

- 50f31a73c: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.1 → @zhushanwen/pi-ext-guards@0.4.2)

## 0.2.0

### Minor Changes

- 8285841af: Trace entries can now carry a `presetFallback` record (from/to model ids) injected via environment keys, so a runtime-side preset fallback is visible in the system-prompt trace instead of being silent. No fallback injected means the field is absent — no false disclosure.

## 0.1.8

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
