# 编辑重发崩溃窗 c2「outbox 先行」重排（A-02-02 裁决产物）

状态：待裁决（用户已接受 A-02-02 登记并要求穷举分析；穷举已完成，c2 可行性探针 16/16，落地与否待用户拍板）

来源：fix-edit-resend-context 修剪轮发现 A-02-02（sev2）+ 崩溃窗穷举分析（2026-12-01，`.run/tree-plant/edit-resend/crash-window-analysis/analysis.md`）。

要点：
- 现状唯一不可自动恢复窗 =「label 锚已落盘、编辑稿未进内核 outbox」（应用级死亡），窗宽 = BeforeSend hook 时长（无 hook 0–1ms）。
- c2 = `sendMessage` 前移到 nav 之前，出站由 revoking hold 挂起，nav/复核失败则 `registry.cancel`。落探后：不可恢复窗消失，最坏崩溃形态 = 编辑稿退化为追发落在旧 leaf 下（零数据丢失、界面如实）。
- 附带一行修：复核前重取 pi 句柄（消除 pi 单独死亡后复核读旧句柄的假阴性 nav-failed；撤回编排同形，是否同步应用触及 R1 行为面，待裁决）。
- c2 残余形态：崩溃落在 outbox record 与 label 锚之间 → 重启后编辑稿作为追发落在旧 leaf 下。

验收要点（若立项）：CW-1 S1 场景（label 落盘后强杀）重启后编辑稿以原 id 补发到锚下；CW-4 16 断言保持绿；R1 撤回回归绿。
