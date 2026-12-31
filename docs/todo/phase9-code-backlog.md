# 阶段 9 桶③代码收敛 backlog（14 条，未实装）

状态：未修复，登记持久化——来源 = 领域模型落地阶段 9 包业务域对齐的四桶移交清单（`<workspace>/.tmp/domain-model-rollout/reflections/phase-9-session.md` §4，2026-12-29 阶段 10 落幕落盘入 git）。模型侧锚点 = 各条「目标」列，现状事实已登记 `docs/domain-model.md`「模型小注登记」节；实现优先级 P0 两项先行。

## P0（notify，能力契约与实现相反）

1. **notify·discarded 全链**：PendingClaim 第 8 态（fold 哨兵阻断 / 显式 discard 动作 / ACK 写点 / outcome 优先序 collected>discarded>delivered）全未实装，8 态机缺第 8 态。目标 = PendingClaim 8 态 + DeliveryItem 4 outcome 全集。量级 M+L。
2. **notify·collect 世代匹配**：现状 recordedAt 最新 + 单 id 全局 Map 回填，与 MVP §3.5.3 硬契约（按条目位置 p_gen 分世过滤 outbox/ack/回填）相反。量级 L（P0 代码债）。

## M 级收敛

3. **notify·四窄端口 + 直连清零**：外部 13 处直连 import + 2 处直写 pending entry → DeliveryDeliverPort / DeliveryReconcileQuery / PendingCountPort / PendingWriterPort 四端口（A4 完整形态）。量级 M。
4. **provider·抛错计数合并**：按 MVP 08:257 实现「抛错路径先合并 failureIncrements 再抛」（模型已定义，代码未按模型实现）。量级 M。
5. **provider·recoveredProviders**：守望恢复跨聚合清 burnt 零实现 → ObserveInput.recoveredProviders；通道裁决建议 pi custom entry 重导（与 burnt 幂等重导同路）。量级 L。
6. **subagentwf·读侧收敛（D1+D2）**：runtime 三份投影并存（arbiter/extractor/store-rebuild，缺省口径 ??0 vs undefined 分歧）→ core 建 subagent-projection.ts 单源（缺省值裁决：undefined 口径，0 是伪造统计）。量级 M（必做收敛）。
7. **provider·K5 UI 副本**：`evaluateRouteAt`（ui route-preview.ts）与 agg/router 双实现 → 抽协议单源或差分测试锁双实现口径。量级 M/XS。

## S 级

8. **provider·J1 谓词单源**：`collectQuotaBoundProviderIds` 与路由额度判定抽 extension-protocol 单源谓词两侧 import。
9. **provider·I6 resolveEgress 抽函数**：分流序内联 fetch-wrapper → 四值纯函数（含 direct-ipv4-only）。
10. **provider·G1 QuotaWatch 组装类型**：state/result 两 DTO 分离 → 读侧组装类型 QuotaWatch = WatchStateFile + outcome。
11. **subagentwf·D4 model-override 尾读回落**：尾窗未命中回落整文件 fold（现状把漏读当无覆盖）。
12. **subagentwf·B4 core resolveSubagentLastTurn 补 settledAt/stderrTeePath 透传**：事件已携带、runtime 产出漏映射。
13. **subagentwf·B8 engineStopReason 类型收窄**：事件类型收窄三态（stop/error/aborted），解析层容忍历史宽值；磁盘采样待办（采样 ext-sessions `<sid>/subagents/` `.events` JSONL 的 turn-ended 事件行，宽值命中即证实解析层放行必要性）。
14. **goal·PendingCountPort 窄端口**：goal agent-end 对 countActiveFromEntries 的包级 import 改窄端口（随第 3 条一并）。

## 附带（行为裁决待确认）

- **smart-context·S5/S7/S8 余项**：policyFingerprint 行为变更（配置指纹变化清零双计数 = 配置热改即新尝试周期）待用户确认后实装；lastFailure 观测字段；seedFiredThresholds 已过 filterActivePath（阶段 9 已落）。
