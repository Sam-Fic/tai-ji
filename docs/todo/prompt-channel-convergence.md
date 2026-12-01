# prompt 通道收敛与 leaf 比对兜底（A-01-02）

状态：roadmap 立项建议（通道架构分析 2026-12-01，`.run/tree-plant/edit-resend/chan-analysis/analysis.md`）

来源：fix-edit-resend-context 修剪轮发现 A-01-02（revoking hold 只闸投递内核通道）。

要点（分析结论订正了早期认知）：
- canvas 裁决回推不是 pi 扩展直发——调用点在 runtime transport 层 `packages/runtime/src/transport/canvas-message-handler.ts:307`，同进程改道即可。
- 进入模型上下文的通道四类：runtime RPC `prompt` 13 处（主通道 1 受 hold、进上下文旁路 3 = canvas 1 + handoff 2、命令轮 9 不进上下文）；pi 进程内扩展直发 `pi.sendMessage` 22 处（跨进程，runtime 闸不住）；hook 搭载注入 8 处；pi 内部 compaction。
- 推荐架构 = 双进程各自单出口 + 树回退事务令牌 + **leaf 比对兜底**：`navigateTree` 入口比对当前 leaf 与编排快照 leaf（任何旁路落树都推进 leaf，`session-manager.js:815-821`），比对不过 → 确定性 busy 零数据离链。真 pi 探针 `chan-01-leaf-cas` 证实可行（F1–F5）。
- 迁移波次：波 1 = leaf 比对（对全部发送方一次兜住）+ canvas/handoff 改道；波 2 = pi 进程内单出口（扩展侧）；hold 状态机令牌化（见 kernel-hold-lifecycle-gaps.md）。
- 顺带清理：三张「谁可以发」白名单互不一致（C-data-25 豁免 / `check_prompt_outposts.py` 白名单 / G4 白名单），`index.ts` 两条陈旧登记（stall steer 已随 ADR-0190 退役、BG_COMPACT 已改走 sendSystemCommand）。

验收要点（若立项）：hold 期旁路落树场景（chan-analysis 探针 3 形态）被 leaf 比对拒绝为 busy；canvas/handoff 改道后全量 prompt 调用点普查归一。
