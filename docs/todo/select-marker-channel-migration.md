# select marker 通道迁移 Host Bridge（select 归还纯选项交互）

状态：未修复，待排期——用户裁决 2026-12-30：`ctx.ui.select` 应归还给纯 select（选项交互语义），不再承担通用 pi→runtime 通路；本期不迁，先登记全部现存消费点与迁法。

## 0. 判定与目标态

- **裁决**：`ctx.ui.select`（`callMarkerRpc`，`packages/extension-protocol/src/core/select-rpc.ts`）只服务选项交互；一切借 `title=<MARKER>` 携带 JSON 载荷的通用 RPC 用法迁 Host Bridge（方法登记表 `packages/extension-protocol/src/core/host-bridge/methods.ts`：direction / allow / feature / idempotency；迁法先例 = `extensions/universal/subagent-workflow/src/interface/tool/message-manage-tool.ts` 的 `callHostBridgeOrFallback`——Bridge READY 且声明特性直发，否则 select 回退）。
- **目标态**：`callMarkerRpc` 调用点集合 = ∅；`select-rpc.ts` 仅余 ask-user 选项表单一类消费；runtime `event-adapter` 的 marker 路由项随最后一个消费点删除。
- **为什么迁**：select 这条路的三项结构性代价——请求带超时且首败整缓冲丢弃不重试（log-reporter `SELECT_TIMEOUT_MS = 2_000`）、与主 agent 的 LLM 事件流争同一条 RPC stdout、依赖主 pi 事件循环健康（主 agent 卡 = 子代理状态推送卡）。Bridge 三者皆无，且自带幂等键与 reload 代际。

## 1. 现存消费点（2026-12-30 盘点，`rg "callMarkerRpc\(|ui\.select\(" extensions/`）

### 1.1 通用通路用法（迁）

| 包 | 文件:行 | marker | 迁向 |
|---|---|---|---|
| subagent-workflow | `src/host/log-reporter.ts:155` | `SUBAGENT_LOG_MARKER` | 新 bridge 方法 `subagent.log_report`（pi-to-runtime / allow main / feature subagent-log / 幂等可选）→ runtime `method-router` → session-records `applyLogReport`（现由 event-adapter marker 路由进入） |
| subagent-workflow | `src/workflow/event-publisher.ts:158` | `SUBAGENT_LOG_MARKER`（domain=workflow-next） | 同上或独立 `workflow.event`，按 feature 边界定 |
| subagent-workflow | `src/interface/tool/message-manage-tool.ts:116` | `SESSION_MANAGER_MARKER` | 已 bridge-first；删 select 回退分支（runtime 全量升级后） |
| session | `src/manager/index.ts:166` | `SESSION_MANAGER_MARKER` | `session.*` 方法已在 bridge 登记；改 `callHostBridgeOrFallback` |
| canvas | `src/marker-channel.ts:132` | `CANVAS_MARKER` | `canvas.call` 已在 bridge 登记；改 bridge-first |
| host-bridge | `src/artifact/index.ts:38` | `ARTIFACT_MARKER` | `artifact.*` 已在 bridge 登记；本包即 bridge 本体，直接走 bridge 删回退 |
| goal | `src/plan/tool.ts:852` | `PLAN_REVIEW_MARKER` | 新 bridge 方法 `plan.review`（pi-to-runtime，带裁决回包） |

### 1.2 纯选项交互（保留）

`permission/src/approval.ts:150`（审批选项）、`permission/src/index.ts:100`（审批选项透传）、`permission/src/model-picker.ts:346,357`（provider/model 选择）、`goal/src/plan/tool.ts:1269`（执行期提问）、`session/src/reader/tui/session-command.ts:77`（session 引用选择）。

待判定：`permission/src/rule-editor.ts:97` 用 `ctx.ui.select(title, [ph])` 单选项模拟文本输入——是交互表单不是通路，但属 select 的非本义用法，迁 `ctx.ui.input` 类原语另议。

## 2. 迁法（每条同款）

1. `methods.ts` 登记方法（direction / allow / feature / idempotency），`feature` 与 runtime 侧 handler 一一对应。
2. 调用点改 `callHostBridgeOrFallback`，select 回退保留到 runtime 最低版本要求覆盖后删除。
3. runtime `infra/host-bridge/method-router.ts` 接到既有 handler（event-adapter marker 路由 → 直接方法路由），消费端逻辑不变。
4. 迁完后删 marker 常量（`@zhushanwen/extension-protocol` 各域模块）与 event-adapter 路由项；`check-*` 机检（如 marker 常量登记检查）同步。

## 3. 关联

- Host Bridge 现状：[docs/extensions/subagents/architecture.md](../extensions/subagents/architecture.md) 反向通道表；`docs/todo/host-bridge-delivery-contract-gaps.md`（bridge 自身两项契约缺口）。
- select 消费点盘点口径：`rg "callMarkerRpc\(|ui\.select\(" extensions/ --glob '!**/__tests__/**'`，排除测试。
