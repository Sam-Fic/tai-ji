# 内核 revoking hold 生命周期缺口（A-02-03 / A-03-01 / 边界 D）

状态：待裁决（A-02-03 修法已明确 2 行零行为变化；A-03-01 用户已裁决「谁置位谁复位应机制化」；根文件 `session-delivery-registry.ts` 在 edit-resend 交付禁改清单内，落地需立项解禁）

来源：fix-edit-resend-context 修剪轮 + 通道/hold 生命周期架构分析（2026-12-01，`.run/tree-plant/edit-resend/chan-analysis/analysis.md`）。

要点：
- A-02-03：`holdWaiters` 集合唤醒后不清理，引用随 runtime 寿命单调增长。修法 = `notifyWaiters` 改「快照 → `clear()` → 唤醒」（`session-delivery-registry.ts:810-812`），`dispose` 同清；2 行、零行为变化。
- A-03-01：`endRevokeHold`（`:2113-2118`）无属主校验，可跨编排释放互斥（`attack-probes/a5` 实证）。理想 = hold 升级为「树回退事务」独立原语（显式状态机 `idle → rewinding → verified → released/aborted`，表外转移 fail-fast），属主 = 令牌对象身份比对；当前生产不可达（begin/finally 恒成对）。
- 边界 D：内核闸（`:1026`）到 prompt（`:899`）之间隔两个 await，已过闸条目在 hold 期仍出站（`probes/e06-revoking-hold.out.txt` D 场景实证）。理想 = 闸位后移到 prompt 边界。终态分裂语义已登记（design.md 论据 E-06 行）。
- 架构分析推荐：属主令牌化与闸位后移归 roadmap 波次（内核 API 变更），等待者清理可随解禁后首个改动顺手做。

验收要点（若立项）：a5 探针翻转（跨属主释放被拒）；a9 探针翻转为「唤醒后集合归零」；边界 D 场景出站被闸。
