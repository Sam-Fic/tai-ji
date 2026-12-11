/**
 * no-ask 提醒注入测试（E25/E26，R4 goal 同路）
 *
 * - contextInjectionPrompt：托管生效时含 no-ask 小节（总则 / 必停清单派生自
 *   NO_ASK_DENY_RULES description / user-only 工具 / 技能判据 / 问用户不是替代方案 /
 *   受管会话声明）；未托管（noAsk 缺席、paused/blocked/终态）零小节
 * - continuationPrompt：托管生效时含 no-ask 短提醒；未托管零提醒
 */
import { describe, expect, it } from "vitest";

import { NO_ASK_DENY_RULES } from "@zhushanwen/extension-protocol";

import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import { contextInjectionPrompt, continuationPrompt } from "../projection/prompts";

function makeState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("ship the feature"),
		timeStartedAt: 0,
		...overrides,
	};
}

describe("contextInjectionPrompt — no-ask 小节（E25）", () => {
	it("托管生效（active + noAsk）→ 注入含六件文案", () => {
		const prompt = contextInjectionPrompt(makeState({ noAsk: true }));
		// 总则（不等待用户）
		expect(prompt).toContain("the user is away");
		expect(prompt).toContain("Do NOT wait for user answers");
		// 必停清单（description 单源派生：逐条 description 都在注入中）
		for (const rule of NO_ASK_DENY_RULES) {
			expect(prompt).toContain(rule.description);
		}
		// user-only 工具点名
		expect(prompt).toContain("delete_session");
		expect(prompt).toContain("schedule");
		// 技能判据
		expect(prompt).toContain("Skills that require asking the user");
		// 问用户不是替代方案
		expect(prompt).toContain("Asking the user is not a fallback");
		// 受管会话不自动继承声明
		expect(prompt).toContain("do not inherit no-ask automatically");
	});

	it("未托管（noAsk 缺席）→ 注入不含 no-ask 小节", () => {
		expect(contextInjectionPrompt(makeState())).not.toContain("No-ask mode");
	});

	it.each(["paused", "blocked", "complete", "cancelled", "budget_limited"] as const)(
		"%s + noAsk → 零小节（谓词熄灭，G4）",
		(status) => {
			expect(contextInjectionPrompt(makeState({ status, noAsk: true }))).not.toContain(
				"No-ask mode",
			);
		},
	);
});

describe("continuationPrompt — no-ask 短提醒（E26）", () => {
	it("托管生效 → 提醒段在场", () => {
		const prompt = continuationPrompt(makeState({ noAsk: true }));
		expect(prompt).toContain("No-ask mode");
		expect(prompt).toContain("decide and continue on your own");
	});

	it("未托管 → 零提醒", () => {
		expect(continuationPrompt(makeState())).not.toContain("No-ask mode");
		expect(continuationPrompt(makeState({ noAsk: true, status: "paused" }))).not.toContain(
			"No-ask mode",
		);
	});
});

describe("continuationPrompt — 无进展升级文案（thresholds 枝，C4 软阈值）", () => {
	const ESCALATION_MARKERS = [
		"No-ask mode escalation",
		"consecutive turns produced no tool calls",
		"The only exit from this loop",
		"goal_control report_blocked",
		"Act now with tools",
	] as const;

	it("counter 超软阈值（=2）→ 升级文案替换常规提醒，含 report_blocked 唯一出口与可行动作", () => {
		const prompt = continuationPrompt(makeState({ noAsk: true, noProgressTurns: 2 }));
		for (const marker of ESCALATION_MARKERS) {
			expect(prompt).toContain(marker);
		}
		expect(prompt).not.toContain("decide and continue on your own");
	});

	it.each([undefined, 0, 1])("counter=%s（未超软阈值）→ 常规提醒，零升级文案", (counter) => {
		const prompt = continuationPrompt(makeState({ noAsk: true, noProgressTurns: counter }));
		expect(prompt).toContain("decide and continue on your own");
		for (const marker of ESCALATION_MARKERS) {
			expect(prompt).not.toContain(marker);
		}
	});

	it("counter 超阈值但 status 非 active → 谓词熄灭，零提醒零升级", () => {
		const prompt = continuationPrompt(makeState({ noAsk: true, status: "blocked", noProgressTurns: 2 }));
		expect(prompt).not.toContain("No-ask mode");
	});
});
