# 移动端的过程卡看不到工具调用详情（待裁决）

状态：部分解决。已修：点击成员行不再没有反应（保守做法，未等裁决）。未决：手机上用什么组件显示详情本身。

## 问题是什么

桌面端：过程卡（对话流里的工具步骤汇总块，组件 `ProcessAggregateBlock`）的成员行点击后，右侧抽屉打开「工具调用」标签页，显示该次工具调用的完整内容（`packages/renderer/src/components/panel/ToolCallDetailPanel.vue`）。

移动端（手机窄窗口；项目里称「移动壳」，代码在 `packages/mobile-renderer`）：复用桌面端同一套组件链（`ChatView` → `Turn` → `ProcessAggregateBlock`），但没有右侧抽屉，也没有标签页注册机制。原来承载详情的是一个 420px 浮动抽屉（`AggregateToolDetailDrawer`，窗口 ≤620px 时全屏），已随桌面端的改造裁决删除，移动端随之失去了唯一能显示详情的地方（`views/MobileMessageStream.vue` 里 `openDrawer` 注入的是一个空函数）。

## 已修（未等裁决的保守部分）

- 移动端经 `ChatViewDeps.supportsToolDetail: false` 明确声明自己没有详情容器
- `SegmentToolRow` 据此渲染禁用样式：禁用光标 + 提示文字「移动端暂无详情入口」+ `aria-disabled`，且不再发出打开详情的事件，点击不再静默无反馈
- 桌面端不声明该字段（缺省视为有能力），桌面渲染路径一字节未变

## 待裁决：手机上在哪里显示详情

1. 移动端自己实现 `openDrawer`：复用仍保留的 `ToolDetailDrawer` 组件（`packages/ui/src/primitives/dialog/ToolDetailDrawer.vue`，420px 右侧贴边弹出、≤620px 时全屏，即原浮动抽屉的外壳；该组件目前没有任何生产使用方）来装载 toolCall 详情内容
2. 移动端做一套一级标签页容器的移动形态（成本高，现行移动端没有这个容器）
3. 移动端就是不显示详情（主动接受这个缺口）

## 验收

- 已达成：移动端点击成员行有明确反馈（禁用样式 + 提示文字）。测试断言见 `packages/ui/src/features/chat/__tests__/process-aggregate-drawer.test.ts` 中对应本次修复的两条用例（dev-merge 审查编号 MF-12）
- 未达成：详情在移动端可见（待上方候选方向裁决）
- 桌面端不受影响：桌面渲染路径一字节未变，同文件内的对照用例锁定该行为
