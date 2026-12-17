# subagent_manage list 组过滤的 100 取数窗口限制（多组并存极端形态）

状态：已知限制登记（conformance 终审轮 D20，2026-12-15）——不修，等真实需求再下沉。

锚点：`packages/subagent-core/src/execution/assembly/subagent-actions-core.ts` listHandler 注释自述「多组并存致非本组 record 挤爆 100 窗的极端形态由后续 store 层 groupId 过滤参数承接（当前不下沉）」。`subagent_manage {"action":"list","listParam":{"groupId":...}}` 绕过 running filter 并以 `MAX_LIST_LIMIT=100` 取数、组过滤后再截 `limit`（MF-4 语义：组过滤在截断前）。

残留风险：同 rootSession 派发者名下并存多组、非本组 record 总量 > 100 时，本组成员可能被挤在 100 窗外 → list 组查询漏员（返回部分成员或空）。正常形态（单组 ≤ 20 员、并发组数有限）不触发。

处置方向（需真实需求驱动再动）：collectRecords 增加 store 层 groupId 过滤参数（磁盘索引/头部读侧按下推过滤，窗口不再被非本组 record 占用）。测试侧现状：`list-handler-group-filter.test.ts` 的 crowd 用例只 10 条（窗口内形态），>100 挤窗形态无用例——下沉时同批补。

验收要点（若立项）：crowd > 100 且目标组成员在窗口尾部时，list 组查询仍返回全成员。
