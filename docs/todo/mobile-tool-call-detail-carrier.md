# 移动端的过程卡看不到工具调用详情（已解决）

状态：已解决（P0 toolDetail Sheet）。成员行点击打开底部工具详情 Sheet（概览 / 参数 / 输出三段），tool-detail 载体缺口关闭。

## 问题是什么

桌面端：过程卡（对话流里的工具步骤汇总块，组件 `ProcessAggregateBlock`）的成员行点击后，右侧抽屉打开「工具调用」标签页，显示该次工具调用的完整内容（`packages/renderer/src/components/panel/ToolCallDetailPanel.vue`）。

移动端（手机窄窗口；项目里称「移动壳」，代码在 `packages/mobile-renderer`）：复用桌面端同一套组件链（`ChatView` → `Turn` → `ProcessAggregateBlock`），但没有右侧抽屉，也没有标签页注册机制。原来承载详情的是一个 420px 浮动抽屉（`AggregateToolDetailDrawer`，窗口 ≤620px 时全屏），已随桌面端的改造裁决删除，移动端随之失去了唯一能显示详情的地方（`views/MobileMessageStream.vue` 里 `openDrawer` 注入的是一个空函数）。

## 落定案（mobile-v3 P0，2026-12-05）

「待裁决：手机上在哪里显示详情」按候选 1 的变体落定：移动端在壳内实现 `openDrawer` 路由（不复用已无使用方的 `ToolDetailDrawer` 组件壳——其外壳形态是桌面右抽屉语义，移动端载体重做）：

- **载体 = 底部工具详情 Sheet**（`packages/mobile-renderer/src/features/ToolDetailSheet.vue`）：概览 / 参数 / 输出三标签 + 兄弟步进 + 「查看差异」（write/edit 且 input.path 非空）+ 复制参数（仅 `navigator.clipboard` 存在时渲染，反馈以写入成功为准——ui `useCopy` 修复 R-①-2）
- **接线**：`MobileMessageStream.vue` 置 `supportsToolDetail: true` + `openDrawer('toolCall')` → `openSheet('toolDetail', { sessionId, toolCallId, toolCallSiblingIds })`（`shell/sheet-manager.ts` 判别联合槽位）；成员行恢复可点经 ui `AggregateExpandedBody` 既有 openDrawer 通路（ui 共享组件零改动）
- **数据面**：按 id 现查（`features/tool-call-lookup.ts` → core `findToolCallOwner`），同桌面同上限，不做全文补读
- **纯函数提升**：`tool-call-detail-target.ts` 从 renderer 提升到 ui（`@taiji/ui/features/chat/tool-call-detail-target` 子路径），renderer 旧路径留 re-export shim
- **四状态词表**：running / completed / error / end_not_received（第四态渲染由单测承载，真机中止臂不可达性登记见 verify-taiji `mobile-tool-detail-a11y` notProvable）

## 验收

- 已达成：成员行可点（无 `aria-disabled` / 无禁用 title）；点行打开 toolDetail Sheet 三段可读、参数可复制（localhost）；四状态呈现；「查看差异」同槽替换；真机证据 = verify-taiji `mobile-tool-detail-sheet`（44 断言 pass，--strict）与 `mobile-tool-detail-a11y`（40 断言 pass，--strict），登记见 `capabilities/P0-P1-COVERAGE.md` §四
- 静态门 = `scripts/acceptance/mobile-p0-static.mjs` 的 `tool-output-readonly` / `tool-detail-status-vocabulary` / `tool-detail-plain-render` / `tool-detail-named-tests` 四检（D2 / D3-1..3）
- 桌面端不受影响：桌面渲染路径一字节未变，同文件内的对照用例锁定该行为（`process-aggregate-drawer.test.ts` 既有禁用态契约用例保留，锁 ui 层「宿主声明 false」的通用语义）
- 现状保留：`command` Sheet 与「更多」按钮保持现状（下线时点 = 替代物落地：`/` 候选 P1、runSettings P2，design G13）
