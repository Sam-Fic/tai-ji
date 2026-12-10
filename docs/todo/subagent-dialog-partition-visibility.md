# subagent dialog 上浮分区归属：弹框跟随派发宿主会话分区（待裁决）

状态：登记设计取舍，不改行为——AskUserOverhang 根治批（2026-12-11）核实结论；改渲染路由前需用户裁决。

## 现状

subagent（pi-subagent-workflow 派发的 pi child）的 dialog 帧（ask_user / ui_form）携带的 `sessionId` = **派发宿主 pi 会话 id**（`packages/runtime/src/services/session/session-lifecycle.ts` registerSession send 闭包：adapter 绑定主 session 翻译）。renderer 侧 `currentFormRequest`（`packages/renderer/src/composables/useExtensionUI.ts`）只读**当前活跃会话**的 store 分区（ADR-0049 per-session Map 分区范式）。

推论：当 subagent 由非当前可视会话派发（托管会话经 session-manager 唤醒、btw 线、后台多会话并行），dialog 落在该宿主会话的分区——用户正看主会话页面时**结构性看不到弹框**（不弹框、subagent 等待）；切到该会话才可见（快照 reconcile 也会补渲染）。

## 与 head 僵尸的关系

分区错位不产生僵尸（dialog 在 runtime pending 表正常登记、失效链正常终结）；它只产生「用户预期主会话必现弹框 vs 实际跟随派发宿主分区」的预期差。AskUserOverhang 根治批修复的是僵尸（先前失效 dialog 永占 L2 head → 全部后续 dialog 不转发）；本条是独立的可见性语义问题。

## 候选方向（需裁决，勿直接改）

1. **保持现状 + 文档语义登记**：subagent 弹框跟随派发宿主会话；多会话并行派发时用户自行切换查看。零改动，预期差靠文档消除。
2. **跨分区上浮**：帧携带 rootSessionId（或归属映射），FormOverlay 按「用户当前可视分区」上浮 + 原分区角标提示。改动面：runtime 帧扩展字段、renderer FormOverlay 归属路由、分区清理链——ADR-0049 分区范式之外的特例通道，需先定义「哪个分区可视」的裁决语义。
3. **角标聚合**：非活跃分区有挂起 dialog 时在会话列表/全局条显示角标，点击跳转。改动最小（只加派生视图），不破坏分区范式。

倾向：③（派生视图不加通道）或 ①；② 除非用户明确要求跨会话聚合裁决。

## 附：根治批变更锚点

- runtime 失效信令闭环：`packages/runtime/src/transport/server.ts` `deliverCancellationToHostPi`（invalidatePendingUiRequests 单一出口回投 cancelled 应答）。
- 行为锚测试：`packages/runtime/src/transport/__tests__/server-ui-invalidation.test.ts`；`packages/subagent-core/src/execution/__tests__/dialog-queue.test.ts` 失效信令闭环组。
- L2 可观测：`packages/subagent-core/src/execution/ui/dialog-queue.ts` enqueue/head start/settle/rejectChildDialogs/rejectAll debug 日志。
