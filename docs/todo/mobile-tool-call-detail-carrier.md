# 过程卡工具步详情在移动壳无归宿（待裁决）

状态：部分解决——「点击零反馈」已修（保守档，不等裁决）：移动壳经 `ChatViewDeps.supportsToolDetail: false` 显式声明自己没有详情载体，`SegmentToolRow` 据此渲染禁用态（禁用光标 + title「移动端暂无详情入口」+ `aria-disabled`）且不再发 `open-detail`，点击不再静默无反馈；桌面壳不声明该字段（缺省 = 有能力），渲染路径字节不变。**仍待裁决**的是「详情可见」的载体本身：移动壳（`packages/mobile-renderer`）无右抽屉，`chatViewDeps.openDrawer` 注入为 no-op（`MobileMessageStream.vue` 内联 deps，`openDrawer: () => {}`）；原先的 420px 浮层抽屉（`AggregateToolDetailDrawer`，≤620px 全宽形态）已随桌面裁决退役删除，移动壳失去了唯一可用的详情载体。

## 现状

- 桌面：过程卡（`ProcessAggregateBlock`）成员行点击 → `openDrawer('toolCall', { toolCallId, toolCallSiblingIds })` → 右抽屉「工具调用」tab（`packages/renderer/src/components/panel/ToolCallDetailPanel.vue`）。
- 移动壳复用 ui 包的 `ChatView` → `Turn` → `ProcessAggregateBlock` 同一组件链（`views/MobileMessageStream.vue`），但无 DrawerPanel、无 tab 注册制；点击成员行不再调 no-op dep（`supportsToolDetail: false` 下行内即拦），改为显式禁用态。

## 候选方向（裁决时参考）

1. 移动壳实现自己的 `openDrawer` 注入：复用保留的 `ToolDetailDrawer` 原语（`packages/ui/src/primitives/dialog/ToolDetailDrawer.vue`，420px 右贴边模态、≤620px 全宽——原浮层壳，生产消费方现已为零）装载 toolCall 详情内容。
2. 移动壳引入一级 tab 容器的移动形态（成本高，现行移动壳无此容器）。
3. 移动壳过程卡成员行点击不做详情（显式降级，接受该缺口）。

## 验收

移动壳（窄窗）过程卡点成员行有明确反馈——「显式无入口」已达成（禁用态 + title，机器断言见 `packages/ui/src/features/chat/__tests__/process-aggregate-drawer.test.ts` 的 MF-12 两条）；「详情可见」待上方候选方向裁决后达成。桌面链路回归不受影响（桌面路径字节不变，同文件对照用例锁定）。
