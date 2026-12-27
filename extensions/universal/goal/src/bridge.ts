/**
 * 包内 goal 桥（原 GOAL_INIT_SLOT_KEY 退役后的同包直调形态）。
 *
 * plan（同包 src/plan/）在 execute 档完成时经本桥初始化 goal：合包后 plan 与 goal
 * 共用同一工厂闭包，不再需要跨扩展 globalThis slot（槽键 `@zhushanwen/pi-goal.goalInit`
 * 随 W3 退役，包内直调 createGoal——与 goal_control create 走同一创建入口）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { buildPorts } from "./adapters/ports";
import { createGoal } from "./service";
import type { GoalSession } from "./session";

/** goal 桥初始化时的预算配置形状（全部 optional；缺省用默认值）。 */
export type GoalInitBudget = {
	tokenBudget?: number;
};

/**
 * goal 初始化函数签名（plan 完成执行时调用）：
 * @param objective 目标描述
 * @param budget 预算配置，传 undefined 用默认值
 * @param ctx **必填**——调用方的 ExtensionContext。省略返回 false
 * @param slug 可选短标识（仅 widget 标题 + history 用，不注入 prompt）
 * @param successCriteria 成功标准（plan 步骤派生的 ≤4 条）
 * @returns true 创建成功；false 已有 active goal 或 ctx 缺失
 */
export type GoalInitFn = (
	objective: string,
	budget: GoalInitBudget | undefined,
	ctx: ExtensionContext,
	slug?: string,
	successCriteria?: string[],
) => boolean;

/** 注入给 plan 子扩展的 goal 桥（单一方法 initFromPlan）。 */
export type GoalBridge = {
	initFromPlan: GoalInitFn;
};

/** 由 goal 工厂闭包（pi + GoalSession）构造包内 goal 桥。 */
export function createGoalBridge(pi: ExtensionAPI, session: GoalSession): GoalBridge {
	return {
		initFromPlan(objective, budget, ctx, slug, successCriteria) {
			if (!ctx) return false;
			return createGoal(session, objective, budget ?? {}, buildPorts(pi, ctx), slug, successCriteria);
		},
	};
}
