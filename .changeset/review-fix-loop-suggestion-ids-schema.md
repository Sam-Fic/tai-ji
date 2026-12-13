---
"@zhushanwen/subagent-core": patch
---

修复内置 workflow `review-fix-loop` 的聚合器 schema 缺陷：`suggestion_ids` 只在 `freshState()` 中声明而未进入 `aggregatorSchema.properties`，导致结构化输出拒绝该字段、任何含 suggestion 的轮次必然以 `aggregator-failure` 终止。现已在 schema 内声明该字段并移除 `freshState()` 中的无效副本，重建 pi / zcode 双平台产物。
