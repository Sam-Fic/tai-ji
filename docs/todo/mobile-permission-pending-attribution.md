# 移动端 permission pending 无 session 归属：行 pill 按 activeSessionId 推断归属（已裁决接受）

状态：已裁决接受（族 E 推断形态，非缺陷待修）。permission 审批请求协议性无会话归属，三处消费中会话行 pill 以「当前打开的会话」推断归属；本文件是该项归属语义取舍的唯一登记处。发现于 mobile-v3 P0 收尾盘点（2026-12-05 branch-review must-fix M3——源码注释此前声称「已登记」但 docs/todo 无登记，本文件补齐）。

## 现象

permissionPending 单一来源 = `packages/mobile-renderer/src/shell/companion-bridge.ts:530` `permissionController.state.pending`（ui 包 permission-request-controller 的全局布尔，无 session 归属字段）。三处消费：

1. **ChatScreen 审批条**（`packages/mobile-renderer/src/screens/ChatScreen.vue:223` `v-if="permissionPending"`）：当前屏全局呈现。当前屏即当前会话，无跨会话归属语义。
2. **BottomNav 导航徽标**（`packages/mobile-renderer/src/features/pending-todos.ts:118` `global.permissionCount`）：全局计数（true 计 1），无归属语义（设计内）。
3. **会话行 pill**（`packages/mobile-renderer/src/shell/sessions-runtime.ts` `mobileRowStatusOf` → `deps.hasBlockingOverlay(s.id)` → `'waiting'`）：permission 分量的读口为 `companion-bridge.ts:549` `permissionController.state.pending && sid === activeSessionId.value`——按 activeSessionId 推断归属（族 E 推断形态）。显式取舍：后台会话的权限请求不在其行上显 waiting（与审批条行为一致；桌面同源 crossSession 分区对后台会话也显 waiting，双壳差异即源于此）。

## 根因

permissionRequest 广播缺 sessionId：runtime 侧 `packages/runtime/src/services/plugin-service/plugin-service.ts:260` `onPermissionRequest` 回调直发 `broadcastOrBroker('plugin:permissionRequest', ...)`，payload 协议性无 sessionId（ui 包 `packages/ui/src/extension-host/permission-request-controller.ts` 头注释同款登记「runtime permissionRequest 广播 payload 协议性无 sessionId，审批弹窗全局单例 session 无关」）。无归属键 ⇒ 消费侧只能推断。

## 裁决

接受推断形态（族 E）：审批弹窗全局单例一次一个（不做队列），审批条与导航徽标全局呈现与单例语义一致；行 pill 的 activeSessionId 推断与审批条同读一个 reactive 布尔、同帧翻转（条与 pill 不可能出现一显一隐的归属分叉）。推断的已知边界 = 极端时序下「切走会话后行 pill 随 activeSessionId 消失、审批条仍在」为同源布尔下的合法呈现，不视为缺陷。

**退出条件**：permissionRequest 广播补 sessionId 后，三处消费改读归属键（审批条/徽标按归属会话呈现、行 pill 读归属键替代 activeSessionId 推断），本登记关闭并回写状态行。

## 关联

- mobile-v3 P0 design.md §11.3（待办聚合三处同源读口设计）
- `packages/ui/src/extension-host/permission-request-controller.ts`（全局单例状态机本体，头注释 sessionId 语义段）
