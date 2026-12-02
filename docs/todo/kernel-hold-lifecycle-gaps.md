# 内核 revoking hold 生命周期缺口（A-03-01 / 边界 D）

状态：待立项（A-02-03 等待者清理已随 edit-resend 分支落地；余项 = A-03-01 属主令牌化与边界 D 闸位后移，均涉内核 API 变更，需立项解禁）

来源：fix-edit-resend-context 修剪轮 + 通道/hold 生命周期架构分析（2026-12-01，`.run/tree-plant/edit-resend/chan-analysis/analysis.md`）。

要点：
- A-02-03（已落地）：`notifyWaiters` 已为「快照 → `clear()` → 逐个唤醒」，`dispose` 同清（`session-delivery-registry.ts:815-819`，标注 [A-02-03 wave-2.5]）。落地 commit 397551a3c + 6d7a7ef66，唤醒即清空生命周期由单测钉住（99514675c）。
- A-03-01：`endRevokeHold`（`session-delivery-registry.ts:2120-2125`）无属主校验，可跨编排释放互斥（`attack-probes/a5` 实证）。理想 = hold 升级为「树回退事务」独立原语（显式状态机 `idle → rewinding → verified → released/aborted`，表外转移 fail-fast），属主 = 令牌对象身份比对；当前生产不可达（begin/finally 恒成对）。
- 边界 D：内核闸（`session-delivery-registry.ts:1032`）到 prompt（`:1045`）之间隔多个 await（waitDeliverable / ensureActive / inject），已过闸条目在 hold 期仍出站（`probes/e06-revoking-hold.out.txt` D 场景实证）。理想 = 闸位后移到 prompt 边界。终态分裂语义已登记（design.md 论据 E-06 行）。
- 架构分析推荐：属主令牌化与闸位后移归 roadmap 波次（内核 API 变更）。

验收要点（若立项）：a5 探针翻转（跨属主释放被拒）；边界 D 场景出站被闸。
