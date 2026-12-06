# 桌面真机剧本基线破损：chat-flow-agg-review / p1-tool-call-render 在 0.13.8 桌面线上失败（未解决）

状态：未解决。两个桌面真机剧本在 main @7eea59818（dev-0.13.8 发布线，无任何 mobile-v3 P0 提交）上失败，失败形态与 P0 分支上完全一致——破损先于 mobile-v3 P0 存在。发现于 mobile-v3 P0 trunk 门禁首跑（2026-12-05）。

## 失败形态

- `chat-flow-agg-review`：faux 回合正常收尾（末轮正文在场），但过程卡聚合摘要行 `agg-summary-row` 渲染 0 行（期望 3：thinking 首段 + ls/read 段 + bash 段），后续摘要行点击超时。
- `p1-tool-call-render`：桌面会话列表 `.session-item` 不可见（30s 超时）——失败时 DOM 尾部可见 hover 形态 `session-detail-card`（显示「0 条消息」，该会话实际有完整回合）。

## 证据（runId）

- main 基线（无 P0 提交）：20261205-131600（T4）、20261205-131649（T5）
- feat-mobile-optimize（P0 HEAD）：20261205-130503（trunk T4）、20261205-131142 / 20261205-131226（standalone）
- 剧本文件经 refs/skills-snapshot 对照当日零改动——破损非剧本编辑引入，指向 0.13.8 桌面渲染/装配行为与剧本假设的适配断裂（聚合分段检测或流式入口形态变化、会话列表可见性/分组形态变化）。

## 为什么现在不修

桌面零回归（mobile-v3 P0 G17）已由快照逐字测试（含冻结 fixture）、探针 shared-unchanged / chat-view-deps-frozen、renderer 全量单测三线承载且全绿；真机剧本修复涉及 0.13.8 桌面行为的重新对账（聚合分段链与会话列表装配），超出 mobile-v3 P0 范围，P1 渲染路径改造时一并处理。

## 重审触发

- 修复后两剧本恢复 green 时，将 T4/T5 行加回 acceptance.md（trunk 关联）并跑通一轮。
- P1 渲染路径改造（markdown 链接化帧序、fileChanges 持久化裁决）落地时。
