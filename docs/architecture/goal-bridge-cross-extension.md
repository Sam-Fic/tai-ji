# goal 桥（W3 合包后：包内直调）

## 现状

`plan` 与 `goal` 已于 W3 合并为同一扩展包 `@zhushanwen/pi-goal`（目录 `extensions/universal/goal/`）。
原跨扩展 `globalThis` slot（`GOAL_INIT_SLOT_KEY`，`Symbol.for("@zhushanwen/pi-goal.goalInit")`）已退役：

- 合并根工厂 `extensions/universal/goal/index.ts` 创建 goal 工厂闭包的 `GoalSession`，经
  `createGoalBridge(pi, session)`（`src/bridge.ts`）构造包内桥 `{ initFromPlan }`，与
  `isNoAskActive`（直读 `GoalSession.state`）一并注入 `planExtension(pi, deps)`。
- `plan` 的 `execution-notice.ts` 在 execute 档完成时直接调 `goalBridge.initFromPlan(...)`
  （内部调 `service.createGoal`，与 `goal_control create` 同一创建入口）；失败原因四出口：
  `plan-unreadable` / `no-steps` / `init-refused` / `internal-error`（同包不可达的
  `goal-unavailable` 已删）。
- `NO_ASK_SLOT_KEY`（`@zhushanwen/pi-goal.noAsk`）保留：合并包外的 permission / ask-user /
  session-manager / canvas 仍经 `extension-protocol` 的 `isNoAskActive()` 读该 slot；同包内
  scheduler 也经该谓词读同一 slot，plan 改为直读 `GoalSession` 状态（`planCtx.isNoAskActive`）。
- 槽键 / customType / 命令字面量（`goal-state`、`goal-history`、`goal:log`、`goal-context`、
  `plan-state`、`plan-context`、`todo-context`、`pi-scheduler:dispatched`、`/goal`、`/no-ask`、
  `/plan`、`/todos`、`/schedule`）逐字不变，回放兼容不受合包影响。

## 历史设计档案

原「跨扩展 slot」设计（`GOAL_INIT_SLOT_KEY` 挂载与消费）已随 W3 合包退役；如需追溯设计过程，
查看 git 历史（本文件旧版本）与 `docs/adr/decisions.md`。
