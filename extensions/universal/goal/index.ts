/**
 * @zhushanwen/pi-goal 合并包根工厂（W3：goal + plan + todo + scheduler）。
 *
 * 子开关（mandatory-extensions.json features，默认全开）：
 * - plan / todo / scheduler：关闭 = 不调用对应子扩展工厂（不注册其工具/命令/hook，
 *   与旧整包禁用等价面）
 * - goal 本体恒开（持有 no-ask 槽与目标状态机；整包启停由 npm:@zhushanwen/pi-goal 控制）
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：GoalAutonomy / PlanApproval / TodoBoard /
 * ScheduledTask 仍是同包内 4 个独立子上下文（各自聚合与状态机不合并）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { deriveNoAskEffective } from "@zhushanwen/extension-protocol";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import goalExtension from "./src/index.ts";
import { createGoalBridge } from "./src/bridge.ts";
import planExtension from "./src/plan/index.ts";
import schedulerExtension from "./src/scheduler/index.ts";
import todoExtension from "./src/todo/index.ts";

export const PI_GOAL_PACKAGE_NAME = "@zhushanwen/pi-goal";

export default function piGoalExtension(pi: ExtensionAPI): void {
	const session = goalExtension(pi);
	const goalBridge = createGoalBridge(pi, session);
	const isNoAskActive = () =>
		deriveNoAskEffective(session.state?.status, session.state?.noAsk);

	if (isFeatureEnabled(PI_GOAL_PACKAGE_NAME, "plan", true)) {
		planExtension(pi, { isNoAskActive, goalBridge });
	}
	if (isFeatureEnabled(PI_GOAL_PACKAGE_NAME, "todo", true)) {
		todoExtension(pi);
	}
	if (isFeatureEnabled(PI_GOAL_PACKAGE_NAME, "scheduler", true)) {
		schedulerExtension(pi);
	}
}

// 包根保留 goal 桥类型导出（原跨扩展 slot 时代的编译兼容面；当前无外部 type 消费者）
export type { GoalInitBudget, GoalInitFn } from "./src/bridge.ts";
