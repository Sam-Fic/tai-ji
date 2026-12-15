/**
 * engine/liveness.ts 纯函数 + agent-end stale-check 辅助测试（test-growth 文件数并簇）
 *
 * 覆盖：pending 集合变化判定（defer 去重判定单元）；makeStaleChecker 的快照语义
 *（state=null 时 snapshot=undefined，后续任何新 goal 均视为 stale，TC-3）。行为级
 * defer 去重（经 handleAgentEnd）见 event-adapter.test.ts。
 *
 * 来源：
 *   - src/__tests__/liveness.test.ts（宿主）
 *   - src/__tests__/stale-checker.test.ts（makeStaleChecker）
 */
import { describe, expect, it } from "vitest";

import { pendingSetChanged } from "../engine/liveness";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import { makeStaleChecker } from "../adapters/event-handlers/agent-end";
import { createGoalSession } from "../session";

// ── pending 集合变化 ─────────────────────────────────

describe("pendingSetChanged", () => {
	it("集合相同（含顺序不同）→ 无变化", () => {
		expect(pendingSetChanged(["a", "b"], ["b", "a"])).toBe(false);
		expect(pendingSetChanged([], [])).toBe(false);
	});

	it("首次进入 defer（last 为空）或有增删 → 变化", () => {
		expect(pendingSetChanged(["a"], [])).toBe(true);
		expect(pendingSetChanged(["a"], ["a", "b"])).toBe(true);
		expect(pendingSetChanged(["a", "c"], ["a", "b"])).toBe(true);
	});
});

// ── createGoalState 初始化 ───────────────────────────

describe("createGoalState — defer 去重锚初始化", () => {
	it("新 goal 的 defer 去重锚从空集开始", () => {
		const state = createGoalState("obj");
		expect(state.lastDeferredPendingIds).toEqual([]);
	});
});

// ═══════════ 来源节：stale-checker.test.ts（makeStaleChecker 快照语义，TC-3） ═══════════

describe("makeStaleChecker", () => {
	it("snapshot 时 state=null → 后续新 goal 视为 stale", () => {
		const session = createGoalSession();
		// state 为 null 时 snapshot goalId = undefined
		const checkStale = makeStaleChecker(session);
		// 后续出现新 goal（goalId 有值）
		session.state = createGoalState("new goal");
		expect(checkStale()).toBe(true); // undefined !== "goal-xxx" → stale
	});

	it("snapshot 时有 goal → 同 goalId 返回 false（未 stale）", () => {
		const session = createGoalSession();
		session.state = createGoalState("current");
		const snapshotId = session.state.goalId;
		const checkStale = makeStaleChecker(session);
		// 后续 mutate 但 goalId 不变
		session.state.currentTurnIndex = 99;
		expect(checkStale()).toBe(false);
		expect(session.state.goalId).toBe(snapshotId); // 确认 goalId 未变
	});

	it.each<[string, () => GoalRuntimeState | null]>([
		["goalId 变更（被新 goal 覆盖）", () => createGoalState("new goal overwrote")],
		["state 清空（clearGoalSession）", () => null],
	])("snapshot 后 state 变化（%s）→ 视为 stale", (_label, nextState) => {
		const session = createGoalSession();
		session.state = createGoalState("snapshot goal");
		const checkStale = makeStaleChecker(session);
		expect(checkStale()).toBe(false);
		session.state = nextState();
		expect(checkStale()).toBe(true);
	});
});
