/**
 * noProgressTurns 反序列化范围夹紧测试（g2-card-05-P3 修复回归锚）。
 *
 * noProgressTurns 是无进展双阈值（C4）的判定基准：软阈值换升级文案、硬阈值自动
 * 停止。手改 session 文件可写入越界值——不夹紧则一次脏读即跳过升级文案直触自动停。
 * 有限整数夹紧 [0, NO_PROGRESS_HARD_LIMIT]；负值归 0、超上限归硬阈值、非整数归 0、
 * 非有限数字（NaN/Infinity/非 number）维持既有防御性丢弃 → undefined（按 0 处理）。
 */
import { describe, expect, it } from "vitest";

import { NO_PROGRESS_HARD_LIMIT } from "@zhushanwen/extension-protocol";

import { deserializeState } from "../persistence";

/** 构造必填字段齐全的持久化数据（fixture 与 criteria-array-migration.test.ts 同形，本文件独立不跨 Wave 共享）。 */
function makeLegacyData(successCriteria: unknown): Record<string, unknown> {
	return {
		goalId: "g1",
		objective: "test",
		status: "active",
		successCriteria,
		tokensUsed: 0,
		timeStartedAt: 1000,
		timeUsedSeconds: 0,
		budget: {},
		budgetLimitSteeringSent: false,
		lastBlockerReason: null,
		tokenWarning70Sent: false,
		tokenWarning90Sent: false,
		lastTurnTokensUsed: 0,
		currentTurnIndex: 0,
	};
}

function deserializeWithNoProgressTurns(value: unknown): number | undefined {
	return deserializeState({ ...makeLegacyData(["c1"]), noProgressTurns: value }).noProgressTurns;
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
		expect(deserializeState(makeLegacyData(["c1"])).noProgressTurns).toBeUndefined();
	});
});
