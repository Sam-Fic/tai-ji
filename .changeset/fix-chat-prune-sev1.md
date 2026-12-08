---
'@zhushanwen/pi-host-internals': patch
'@zhushanwen/extension-protocol': minor
---

Prevent forged prompt markers from controlling durable user message identities.

**BREAKING（0.x 版本线按 pre-1.0 惯例以 minor 记录）**：`@zhushanwen/extension-protocol` 删除公共导出 `MODEL_SELECT_CUSTOM_TYPE` 及其 `src/extensions/model-select.ts` 模块；`@zhushanwen/pi-host-internals` 的 `model_select` 转发通道（`taiji:model-select` custom message）一并退役。迁移：模型切换改由 pi 落盘的 `model_change` entry 承载，runtime 经尾读确认（`buildSnapshotMessages`）与历史窗口（`liftHistoryToEntries`）两路喂 core `dispatchModelChangeEntry`，不再有 `taiji:model-select` custom message。
