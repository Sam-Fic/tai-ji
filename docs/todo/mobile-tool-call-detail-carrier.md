# 过程卡工具步详情在移动壳无归宿（待裁决）

状态：未解决，待裁决——移动壳（`packages/mobile-renderer`）无右抽屉，`chatViewDeps.openDrawer` 注入为 no-op（`MobileMessageStream.vue` 内联 deps，`openDrawer: () => {}`）；桌面已裁决过程卡成员行点击进右抽屉 toolCall tab（2026-11-28，`AggregateExpandedBody` 经 dep 编排），该链路在移动壳点击后无任何反馈。原先的 420px 浮层抽屉（`AggregateToolDetailDrawer`，≤620px 全宽形态）已随裁决退役删除，移动壳失去了唯一可用的详情载体。

## 现状

- 桌面：过程卡（`ProcessAggregateBlock`）成员行点击 → `openDrawer('toolCall', { toolCallId, toolCallSiblingIds })` → 右抽屉「工具调用」tab（`packages/renderer/src/components/panel/ToolCallDetailPanel.vue`）。
- 移动壳复用 ui 包的 `ChatView` → `Turn` → `ProcessAggregateBlock` 同一组件链（`views/MobileMessageStream.vue`），但无 DrawerPanel、无 tab 注册制；点击成员行调用 no-op dep，零反馈。

## 候选方向（裁决时参考）

1. 移动壳实现自己的 `openDrawer` 注入：复用保留的 `ToolDetailDrawer` 原语（`packages/ui/src/primitives/dialog/ToolDetailDrawer.vue`，420px 右贴边模态、≤620px 全宽——原浮层壳，生产消费方现已为零）装载 toolCall 详情内容。
2. 移动壳引入一级 tab 容器的移动形态（成本高，现行移动壳无此容器）。
3. 移动壳过程卡成员行点击不做详情（显式降级，接受该缺口）。

## 验收

移动壳（窄窗）过程卡点成员行有明确反馈（详情可见或显式无入口），桌面链路回归不受影响。
