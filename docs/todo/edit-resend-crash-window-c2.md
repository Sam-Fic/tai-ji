# 编辑重发崩溃窗 c2「outbox 先行」重排（A-02-02 裁决产物）

状态：c2 主体已落地（受理先行 + revoking hold 挂起出站 + 失败 finally 撤销，commit 3a1ddb244，编排头注与 B5/B7/B9 时序哨兵即现行实现）；余项 = 复核前重取 pi 句柄附带修（撤回编排同形，是否同步应用触及 R1 行为面，待裁决）

来源：fix-edit-resend-context 修剪轮发现 A-02-02（sev2）+ 崩溃窗穷举分析（2026-12-01，`.run/tree-plant/edit-resend/crash-window-analysis/analysis.md`）。

要点：
- c2 已落地形态 = `sendMessage` 前移到 nav 之前，出站由 revoking hold 挂起，nav/复核失败则 `registry.cancel`。落探后：不可恢复窗消失，最坏崩溃形态 = 编辑稿退化为追发落在旧 leaf 下（零数据丢失、界面如实）。
- c2 残余形态（已知，已登记 design.md）：崩溃落在 outbox record 与 label 锚之间 → 重启后编辑稿作为追发落在旧 leaf 下。
- 附带一行修（待裁决）：复核前重取 pi 句柄（消除 pi 单独死亡后复核读旧句柄的假阴性 nav-failed；撤回编排同形）。

验收锚（已随交付全绿，23 案例含真机 T1/T2）：CW-1 S1 场景（label 落盘后强杀）重启后编辑稿以原 id 补发到锚下；CW-4 16 断言；R1 撤回回归。
