/**
 * FR-5/FR-7.3: deserializeState — 严格解析（必填缺失 throw；旧格式容忍面见 persistence.ts 各迁移点注释）
 *
 * round-trip property 覆盖全字段 serialize→deserialize 双向一致性，替代手写还原用例。
 * 保留：throw 路径（缺必填）+ 向后兼容（缺 optional）+ 旧 tasks / 预算族字段忽略。
 *
 * persistence-no-progress-turns.test.ts 已并入本文件（test-growth files 并簇，2026-12-11）；
 * 其 it 用例经本文件 @fast-check/vitest 的 it 透传（普通用例行为与 vitest it 等价）。
 */
import { describe, expect } from "vitest";
import { it, fc } from "@fast-check/vitest";

import { NO_PROGRESS_HARD_LIMIT } from "@zhushanwen/extension-protocol";
import { deserializeState, serializeState } from "../persistence";
import { isTerminalStatus } from "../engine/goal";
import type { GoalRuntimeState, GoalStatus } from "../engine/types";

const STATUS_VALUES: GoalStatus[] = ["active", "paused", "blocked", "complete", "cancelled"];

// GoalRuntimeState 全字段生成器（optional 字段用 fc.option 覆盖有/无两态）。
// successCriteria 生成域对齐 schema 语义（review nit 11）：元素非空且不含换行、
// 数组长度 1~8——避免 property 生成 schema 层非法数据掩盖 round-trip 语义漂移。
const goalStateArb = fc.record({
	goalId: fc.uuid(),
	objective: fc.string({ minLength: 1 }),
	successCriteria: fc.option(
		fc.array(
			fc.string({ minLength: 1 }).filter((s) => !/\r|\n/.test(s)),
			{ minLength: 1, maxLength: 8 },
		),
		{ nil: undefined },
	),
	slug: fc.option(fc.string({ minLength: 1 })),
	status: fc.constantFrom(...STATUS_VALUES),
	lastBlockerReason: fc.option(fc.string(), { nil: null }), // string | null
	currentTurnIndex: fc.nat(),
	// defer 通知去重锚：round-trip 双向一致性覆盖
	lastDeferredPendingIds: fc.array(fc.string()),
	// noAsk 托管位：round-trip 双向一致性覆盖（true/false/undefined 三态）
	noAsk: fc.option(fc.boolean(), { nil: undefined }),
}) as unknown as fc.Arbitrary<GoalRuntimeState>;

// 新格式完整数据（含旧 tasks 字段，验证向后兼容忽略）
const FULL_DATA: Record<string, unknown> = {
	goalId: "g1",
	objective: "test",
	status: "active",
	tasks: [{ id: 1, description: "task 1", status: "completed", lastUpdatedTurn: 5 }],
	lastBlockerReason: null,
	currentTurnIndex: 0,
};

// D50 退役的预算族键全集（旧 entry wire 兼容验收 fixture 用）：
// 序列化侧已不输出；deserialize 侧白名单忽略（含 budget_limited status 映射 cancelled）。
const RETIRED_BUDGET_KEYS: Record<string, unknown> = {
	tokensUsed: 1234,
	timeStartedAt: 1000,
	timeUsedSeconds: 42,
	budget: { tokenBudget: 10000 },
	budgetLimitSteeringSent: true,
	tokenWarning70Sent: true,
	tokenWarning90Sent: true,
	lastTurnTokensUsed: 555,
};

describe("deserializeState — wire 兼容验收（D50：旧 entry 不丢 Goal）", () => {
	it("旧 entry（budget_limited status + 全部预算键）→ status=cancelled、不 throw、字段不丢", () => {
		const legacy = {
			...FULL_DATA,
			...RETIRED_BUDGET_KEYS,
			status: "budget_limited",
			lastBlockerReason: "ran out of budget",
			currentTurnIndex: 7,
			lastDeferredPendingIds: ["p1", "p2"],
		};
		const state = deserializeState(legacy);
		expect(state.status).toBe("cancelled");
		expect(state.goalId).toBe("g1");
		expect(state.objective).toBe("test");
		expect(state.lastBlockerReason).toBe("ran out of budget");
		expect(state.currentTurnIndex).toBe(7);
		expect(state.lastDeferredPendingIds).toEqual(["p1", "p2"]);
	});

	it("旧 entry 缺 lastBlockerReason/currentTurnIndex/lastDeferredPendingIds → 默认值，不 throw", () => {
		const state = deserializeState({ goalId: "g1", objective: "test", status: "active" });
		expect(state.lastBlockerReason).toBeNull();
		expect(state.currentTurnIndex).toBe(0);
		expect(state.lastDeferredPendingIds).toEqual([]);
	});

	it("新序列化输出不含任何预算键", () => {
		const state = deserializeState({ ...FULL_DATA, ...RETIRED_BUDGET_KEYS });
		const out = serializeState(state) as unknown as Record<string, unknown>;
		for (const key of Object.keys(RETIRED_BUDGET_KEYS)) {
			expect(out).not.toHaveProperty(key);
		}
	});
});

describe("deserializeState — round-trip", () => {
	// ⭐ serialize→deserialize 深相等：覆盖全字段双向一致性（含 optional 有/无两态）
	it.prop([goalStateArb])("deserializeState(serializeState(s)) 深相等 s", (s) => {
		const rt = deserializeState(serializeState(s) as unknown as Record<string, unknown>);
		expect(rt).toEqual(s);
	});
});

describe("deserializeState — 旧 string 迁移 property（U15 第二路）", () => {
	// ⭐ 任意 string（旧格式）迁移后恒为规范形态：undefined（空态归一）或
	// every(trim 非空、无换行) 的 string[]——锁死按行拆分 + trim + 去空行语义
	it.prop([fc.string()])("任意 string → undefined 或 every(trim 非空、无换行) 的数组", (s) => {
		const rt = deserializeState({ ...FULL_DATA, successCriteria: s });
		if (rt.successCriteria === undefined) return;
		expect(Array.isArray(rt.successCriteria)).toBe(true);
		expect(
			rt.successCriteria.every(
				(item) => typeof item === "string" && item === item.trim() && item.length > 0 && !/[\r\n]/.test(item),
			),
		).toBe(true);
	});
});

describe("deserializeState — 严格解析（缺必填 throw）", () => {
	it("完整数据（含旧 tasks 字段）→ 正确还原，tasks 被忽略", () => {
		const state = deserializeState(FULL_DATA);
		expect(state.status).toBe("active");
		expect(state.objective).toBe("test");
		expect((state as unknown as { tasks?: unknown }).tasks).toBeUndefined();
	});
	it.each(["goalId", "objective", "status"])("缺必填 %s → throw", (key) => {
		const data = { ...FULL_DATA };
		delete data[key];
		expect(() => deserializeState(data)).toThrow();
	});
});

describe("deserializeState — noAsk 可选解析（向后兼容）", () => {
	it("旧 entry 无 noAsk → undefined（按未托管处理，不 throw）", () => {
		const state = deserializeState(FULL_DATA);
		expect(state.noAsk).toBeUndefined();
	});

	it("noAsk true/false 原样还原；非 boolean 脏值防御性丢弃为 undefined", () => {
		expect(deserializeState({ ...FULL_DATA, noAsk: true }).noAsk).toBe(true);
		expect(deserializeState({ ...FULL_DATA, noAsk: false }).noAsk).toBe(false);
		expect(deserializeState({ ...FULL_DATA, noAsk: "yes" }).noAsk).toBeUndefined();
	});
});

describe("deserializeState — legacy entry 含已删字段（P-m14-1，D2 白名单兼容）", () => {
	// ext-simplify-03 D2：lastProgressTurn/objectiveUpdatedAt 已从 GoalRuntimeState 一步删除。
	// 0.13.0 形状 entry 仍携带这两个字段——deserializeState 是白名单模式（只对已知 key 逐个
	// req()/可选解析，从不遍历 entry 全部 key，与 tasks 字段先例同一机制），entry 多出的
	// 字段天然被忽略：不 throw、state 完整重建（G3：旧数据加载兼容）。
	// D50 后同机制覆盖预算族键（RETIRED_BUDGET_KEYS）。
	const LEGACY_0_13: Record<string, unknown> = {
		...FULL_DATA,
		...RETIRED_BUDGET_KEYS,
		lastProgressTurn: 3,
		objectiveUpdatedAt: 2000,
	};

	it("0.13.0 形状 entry（含已删两字段 + 预算族键）→ 不 throw，返回完整 state", () => {
		const state = deserializeState(LEGACY_0_13);
		expect(state.goalId).toBe("g1");
		expect(state.objective).toBe("test");
		expect(state.status).toBe("active");
	});

	it("已删字段被白名单忽略：返回对象不含 lastProgressTurn/objectiveUpdatedAt 与预算族键", () => {
		const state = deserializeState(LEGACY_0_13);
		expect(state).not.toHaveProperty("lastProgressTurn");
		expect(state).not.toHaveProperty("objectiveUpdatedAt");
		for (const key of Object.keys(RETIRED_BUDGET_KEYS)) {
			expect(state).not.toHaveProperty(key);
		}
	});
});

describe("deserializeState — optional 字段向后兼容（GAP-4 旧数据）", () => {
	it("缺 slug → undefined", () => {
		expect(deserializeState(FULL_DATA).slug).toBeUndefined();
	});
	it("缺 successCriteria → undefined", () => {
		expect(deserializeState(FULL_DATA).successCriteria).toBeUndefined();
	});
	// 旧持久化数据（defer 去重锚引入前）缺该字段 → 空集
	it("缺 lastDeferredPendingIds → 空集合", () => {
		expect(deserializeState(FULL_DATA).lastDeferredPendingIds).toEqual([]);
	});
	it("lastDeferredPendingIds 为脏值（非数组/脏元素）→ 空集（防御性默认）", () => {
		const state = deserializeState({
			...FULL_DATA,
			lastDeferredPendingIds: [1, null] as unknown as string[],
		});
		expect(state.lastDeferredPendingIds).toEqual([]);
	});
	// 已删除的熔断/自动清理字段（W5 / completedAtTurnIndex）：白名单模式天然忽略，
	// 旧 entry 不 throw、state 完整重建
	it("已删字段（continuationsSent / completedAtTurnIndex）被白名单忽略", () => {
		const state = deserializeState({
			...FULL_DATA,
			continuationsSent: 42,
			completedAtTurnIndex: 7,
		});
		expect(state).not.toHaveProperty("continuationsSent");
		expect(state).not.toHaveProperty("completedAtTurnIndex");
	});

	// noProgressTurns 可选解析（thresholds 枝，与 noAsk 同款惯例）：旧 entry 缺字段
	// → undefined（按 0 处理，保守方向不误停）；脏值防御性丢弃不 throw
	it("缺 noProgressTurns → undefined（按 0 处理）", () => {
		expect(deserializeState(FULL_DATA).noProgressTurns).toBeUndefined();
	});

	it("noProgressTurns 为有限数字 → 原样保留", () => {
		expect(deserializeState({ ...FULL_DATA, noProgressTurns: 2 }).noProgressTurns).toBe(2);
		expect(deserializeState({ ...FULL_DATA, noProgressTurns: 0 }).noProgressTurns).toBe(0);
	});

	it.each(["2", null, true])('noProgressTurns 脏值（%p）→ undefined（防御性丢弃）', (dirty) => {
		expect(
			deserializeState({ ...FULL_DATA, noProgressTurns: dirty }).noProgressTurns,
		).toBeUndefined();
	});
});

describe("deserializeState — legacy status 读侧映射（time_limited/budget_limited → cancelled，MF-1 + D50）", () => {
	// npm pi-goal 0.7.x 持久化格式：status=time_limited + timeWarning* 遗留字段（时间预算维度已移除）
	const LEGACY_TIME: Record<string, unknown> = {
		...FULL_DATA,
		status: "time_limited",
		timeWarning70Sent: true,
		timeWarning90Sent: true,
	};

	it("旧 entry status=time_limited → 映射 cancelled，遗留字段被忽略", () => {
		const state = deserializeState(LEGACY_TIME);
		expect(state.status).toBe("cancelled");
		expect((state as unknown as { timeWarning70Sent?: unknown }).timeWarning70Sent).toBeUndefined();
		expect((state as unknown as { timeWarning90Sent?: unknown }).timeWarning90Sent).toBeUndefined();
	});

	it("旧 entry status=budget_limited → 映射 cancelled（D50）", () => {
		expect(deserializeState({ ...FULL_DATA, status: "budget_limited" }).status).toBe("cancelled");
	});

	it("归一化后是合法终态：/goal clear 检查（!isTerminalStatus）跳过 transitionStatus，不 throw", () => {
		const state = deserializeState(LEGACY_TIME);
		// handleClear（command-adapter.ts）的检查：!isTerminalStatus 为 false → 直接 clearSession，
		// 不再走 finalizeAndPersist("cancelled") 的 transitionStatus 查表（旧值会 throw）。
		expect(isTerminalStatus(state.status)).toBe(true);
	});

	it("新格式 status 不受影响（五态原样透传）", () => {
		for (const status of STATUS_VALUES) {
			expect(deserializeState({ ...FULL_DATA, status }).status).toBe(status);
		}
	});
});

// ═══════════════════════════════════════════════════════
// 以下并入自 persistence-no-progress-turns.test.ts（test-growth files 并簇，2026-12-11）
// fixture 与上方 FULL_DATA 形态不同（successCriteria 参数化、无 tasks 废弃字段），
// 签名与语义不一致故加后缀共存；it 经上方 @fast-check/vitest 的 it 透传
// ═══════════════════════════════════════════════════════

/**
 * noProgressTurns 反序列化范围夹紧测试（g2-card-05-P3 修复回归锚）。
 *
 * noProgressTurns 是无进展双阈值（C4）的判定基准：软阈值换升级文案、硬阈值自动
 * 停止。手改 session 文件可写入越界值——不夹紧则一次脏读即跳过升级文案直触自动停。
 * 有限整数夹紧 [0, NO_PROGRESS_HARD_LIMIT]；负值归 0、超上限归硬阈值、非整数归 0、
 * 非有限数字（NaN/Infinity/非 number）维持既有防御性丢弃 → undefined（按 0 处理）。
 */

/** 构造必填字段齐全的持久化数据（fixture 与 criteria-array.test.ts 同形，独立不跨 Wave 共享）。 */
function makeNoProgressLegacyData(successCriteria: unknown): Record<string, unknown> {
	return {
		goalId: "g1",
		objective: "test",
		status: "active",
		successCriteria,
		lastBlockerReason: null,
		currentTurnIndex: 0,
	};
}

function deserializeWithNoProgressTurns(value: unknown): number | undefined {
	return deserializeState({ ...makeNoProgressLegacyData(["c1"]), noProgressTurns: value }).noProgressTurns;
}

describe("deserializeState — noProgressTurns 夹紧 [0, NO_PROGRESS_HARD_LIMIT]", () => {
	it("合法计数（0 / 硬阈值内）原样保留", () => {
		expect(deserializeWithNoProgressTurns(0)).toBe(0);
		expect(deserializeWithNoProgressTurns(2)).toBe(2);
		expect(deserializeWithNoProgressTurns(NO_PROGRESS_HARD_LIMIT)).toBe(NO_PROGRESS_HARD_LIMIT);
	});

	it("负值归 0", () => {
		expect(deserializeWithNoProgressTurns(-1)).toBe(0);
	});

	it("超上限夹紧到硬阈值", () => {
		expect(deserializeWithNoProgressTurns(1e9)).toBe(NO_PROGRESS_HARD_LIMIT);
	});

	it("非整数归 0", () => {
		expect(deserializeWithNoProgressTurns(2.5)).toBe(0);
	});

	it("非有限数字 / 非 number 维持防御性丢弃 → undefined（按 0 处理）", () => {
		expect(deserializeWithNoProgressTurns(Number.NaN)).toBeUndefined();
		expect(deserializeWithNoProgressTurns(Number.POSITIVE_INFINITY)).toBeUndefined();
		expect(deserializeWithNoProgressTurns("3")).toBeUndefined();
	});

	it("字段缺席 → undefined（旧持久化数据按 0 处理）", () => {
		expect(deserializeState(makeNoProgressLegacyData(["c1"])).noProgressTurns).toBeUndefined();
	});
});
