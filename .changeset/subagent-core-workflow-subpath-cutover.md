---
"@zhushanwen/subagent-core": major
---

破坏性子路径与导出面变更（workflow 域重做切流）：已发布的 `./workflow2` 子路径改名为 `./workflow`（旧子路径不再提供）；同时退役 4 个旧编排聚合导出类型（`RunModelSwitchAggregateInput`、`RunSwitchAggregateResult`、`RunSwitchMemberFailure`、`RunSwitchMemberState`）。消费方须按 `./workflow` 新契约面迁移。
