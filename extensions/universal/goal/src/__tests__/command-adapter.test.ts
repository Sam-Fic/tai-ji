/**
 * command-adapter.ts 测试 — /goal 子命令（FR-3 pause/resume 对称；#1 删除 abort + task CRUD）
 *
 * 覆盖：
 * - FR-3: pause（active→paused tick 前置）+ resume（paused/blocked→active 对称 + budget 重检）
 * - MF-3 回归：clear/set-overwrite 转 cancelled 前 tick 累加时间
 * - MF-6 覆盖：命令分发 + 各 FR 分支（G-R2-008/G-014/G-002）
 *
 * 用 fake pi + fake ctx（不 import Pi SDK 真实实现）。
 * handleGoalCommand(pi, session, args, ctx) → Promise<void>。
 *
 * no-ask-command.test.ts / secret-mask.test.ts / no-ask-prompts.test.ts 已并入本文件（test-growth files 并簇，2026-12-11）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import {
	NO_ASK_DENY_RULES,
	NO_ASK_SLOT_KEY,
	type NoAskSlotFn,
} from "@zhushanwen/extension-protocol";
import { handleGoalCommand } from "../adapters/command-adapter";
import { handleNoAskCommand } from "../adapters/no-ask-command";
import {
	MAX_HISTORY_ENTRIES,
	OBJECTIVE_DISPLAY_LIMIT,
	OBJECTIVE_TRUNCATE_KEEP,
} from "../constants";
import { parseGoalArgs } from "../commands";
import { checkBudgetOnTurnEnd } from "../engine/budget";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import type { GoalHistoryEntry, SessionEntryLike } from "../ports";
import { contextInjectionPrompt, continuationPrompt } from "../projection/prompts";
import { maskSecrets } from "../secret-mask";
import { createGoalSession } from "../session";

// ── Fake pi / ctx ────────────────────────────────────

interface RecordedCall { // oe-exempt:20261105:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	text?: string;
	level?: string;
	content?: string;
	customType?: string;
	display?: boolean;
	deliverAs?: string;
	triggerTurn?: boolean;
	payload?: unknown;
}

interface FakeHarness { // oe-exempt:20261105:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	states: unknown[];
	history: unknown[];
	piCalls: RecordedCall[];
	ctxCalls: RecordedCall[];
}

function makeHarness(entries: SessionEntryLike[] = []): FakeHarness {
	const piCalls: RecordedCall[] = [];
	const ctxCalls: RecordedCall[] = [];
	const states: unknown[] = [];
	const history: unknown[] = [];

	const pi = {
		appendEntry(customType: string, data?: unknown): void {
			if (customType === "goal-history") history.push(data);
			else states.push(data);
			piCalls.push({
				kind: customType === "goal-history" ? "appendHistory" : "appendState",
				payload: data,
			});
		},
		sendMessage(message: unknown, options?: unknown): void {
			const msg = message as { customType?: string; content?: string; display?: boolean };
			const opts = (options ?? {}) as { deliverAs?: string; triggerTurn?: boolean };
			piCalls.push({
				kind: "sendContext",
				content: msg.content,
				customType: msg.customType,
				display: msg.display,
				deliverAs: opts.deliverAs,
				triggerTurn: opts.triggerTurn,
			});
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: true,
		signal: { aborted: false } as AbortSignal,
		getContextUsage: () => null,
		ui: {
			notify: (text: string, level: string) => ctxCalls.push({ kind: "notify", text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getEntries: () => entries, getBranch: () => undefined },
	} as unknown as ExtensionContext;

	return { pi, ctx, states, history, piCalls, ctxCalls };
}

// ── 辅助 ─────────────────────────────────────────────

function makeActiveState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("test objective"),
		status: "active",
		timeStartedAt: 0, // 默认关闭时间累计
		...overrides,
	};
}

// 构造 goal-history custom entry（模拟 Pi sessionManager.getEntries 返回的 append-only 历史）
function makeHistoryEntries(...overrides: Partial<GoalHistoryEntry>[]): SessionEntryLike[] {
	return overrides.map((o, i) => {
		const data: GoalHistoryEntry = {
			goalId: `g${i}`,
			objective: `objective ${i}`,
			status: "complete",
			elapsedSeconds: 60,
			timestamp: 1000 + i,
			...o,
		};
		return { type: "custom", customType: "goal-history", data };
	});
}

function allCalls(h: FakeHarness): RecordedCall[] {
	return [...h.piCalls, ...h.ctxCalls];
}

function notifyText(h: FakeHarness): string[] {
	return allCalls(h)
		.filter((c) => c.kind === "notify")
		.map((c) => c.text ?? "");
}

/** 发出的 custom message 调用（经 ports.messaging.sendContextMessage → pi.sendMessage） */
function sendContextCalls(h: FakeHarness): RecordedCall[] {
	return h.piCalls.filter((c) => c.kind === "sendContext");
}

// ── /goal status ─────────────────────────────────────

describe("handleGoalCommand — status", () => {
	it("无 active goal → 提示未激活", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		await handleGoalCommand(h.pi, session, "status", h.ctx);
		expect(notifyText(h)[0]).toContain("not active");
	});

	it("有 active goal → 显示 status 面板", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState();
		await handleGoalCommand(h.pi, session, "status", h.ctx);
		const text = notifyText(h).join("\n");
		expect(text).toContain("test objective");
		expect(text).toContain("Status: active");
	});

	it("U23: successCriteria 逐条编号多行显示（不再 join(\"; \") 内联）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ successCriteria: ["s1", "s2"] });
		await handleGoalCommand(h.pi, session, "status", h.ctx);
		const text = notifyText(h).join("\n");
		expect(text).toContain("Success criteria:");
		expect(text).toContain("1. s1");
		expect(text).toContain("2. s2");
		// 旧形态（分号拼接内联一行）不再出现
		expect(text).not.toContain("s1; s2");
	});
});

// ── /goal pause（FR-3 用户暂停 active→paused）──

describe("handleGoalCommand — pause (FR-3 active→paused)", () => {
	it("active → paused：tick 前置累加 + persist + notify", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		const past = Date.now() - 4000;
		session.state = makeActiveState({ timeStartedAt: past, timeUsedSeconds: 6 });
		await handleGoalCommand(h.pi, session, "pause", h.ctx);
		expect(session.state!.status).toBe("paused");
		// tick 前置：转 paused 前累加当前运行段（6 + ~4s）
		expect(session.state!.timeUsedSeconds).toBeGreaterThanOrEqual(9);
		expect(h.states).toHaveLength(1); // persist 恰好 1 次
		expect(notifyText(h).join("\n")).toContain("paused");
		expect(notifyText(h).join("\n")).toContain("resume");
	});

	it("非 active（blocked）→ 拒绝 pause", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ status: "blocked" });
		await handleGoalCommand(h.pi, session, "pause", h.ctx);
		expect(session.state!.status).toBe("blocked"); // 未变
		expect(notifyText(h)[0]).toContain("not active");
	});

	it("无 active goal → 提示未激活", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		await handleGoalCommand(h.pi, session, "pause", h.ctx);
		expect(notifyText(h)[0]).toContain("not active");
	});
});

// ── /goal resume（FR-3：paused/blocked→active 对称 + G-014 预算重检）──

describe("handleGoalCommand — resume (FR-3 paused/blocked→active + G-014)", () => {
	const RESUME_STATUSES: GoalRuntimeState["status"][] = ["blocked", "paused"];
	it.each(RESUME_STATUSES)("resume %s → active：成功 + persist + 触发 AI（FR-3 对称）", async (status) => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ status });
		await handleGoalCommand(h.pi, session, "resume", h.ctx);
		expect(session.state!.status).toBe("active");
		expect(h.states).toHaveLength(1); // persist 恰好 1 次
		// FR-8.12: resume 后触发 AI（custom message 四要素：customType/display/deliverAs/triggerTurn）
		const sends = sendContextCalls(h);
		expect(sends).toHaveLength(1);
		expect(sends[0]?.customType).toBe("goal-context");
		expect(sends[0]?.display).toBe(false);
		expect(sends[0]?.deliverAs).toBe("followUp");
		expect(sends[0]?.triggerTurn).toBe(true);
		expect(sends[0]?.content).toContain("Goal resumed");
	});

	it("resume 重置 timeStartedAt=now（FR-3.2 重启计时器）", async () => {
		// T2.3 显式断言：resume 时 timeStartedAt 必须重置为当前时刻（command-adapter.ts:144）
		const h = makeHarness();
		const session = createGoalSession();
		const staleTimeStartedAt = Date.now() - 100_000; // 旧值，远早于现在
		session.state = makeActiveState({ status: "paused", timeStartedAt: staleTimeStartedAt });
		const before = Date.now();
		await handleGoalCommand(h.pi, session, "resume", h.ctx);
		const after = Date.now();
		expect(session.state!.status).toBe("active");
		// timeStartedAt 已重置为 resume 调用时刻（落在 [before, after] 窗口内）
		expect(session.state!.timeStartedAt).toBeGreaterThanOrEqual(before);
		expect(session.state!.timeStartedAt).toBeLessThanOrEqual(after);
		expect(session.state!.timeStartedAt).not.toBe(staleTimeStartedAt); // 旧值已废弃
	});

	it("token 预算耗尽 → resume 转 budget_limited（G-014）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			status: "blocked",
			budget: {
				tokenBudget: 1000,
			},
			tokensUsed: 1200, // 已超 tokenBudget
		});
		await handleGoalCommand(h.pi, session, "resume", h.ctx);
		expect(session.state!.status).toBe("budget_limited");
		expect(notifyText(h)[0]).toContain("Token budget exhausted");
	});

	it("非 paused/blocked 状态（active）→ 无需 resume", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ status: "active" });
		await handleGoalCommand(h.pi, session, "resume", h.ctx);
		expect(notifyText(h)[0]).toContain("not paused or blocked");
	});
});

// ── /goal clear（FR-6.3 强制清）──

describe("handleGoalCommand — clear (FR-6.3)", () => {
	it("clear：强制清，写 cancelled history + clearSession", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState();
		await handleGoalCommand(h.pi, session, "clear", h.ctx);
		expect(session.state).toBeNull(); // clearGoalSession 清空
		expect(h.history.length).toBe(1); // 写 cancelled history
		expect(notifyText(h)[0]).toContain("cleared");
	});

	it("clear：MF-3 tick — active goal 转 cancelled 前累加时间", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		const past = Date.now() - 3000;
		session.state = makeActiveState({ timeStartedAt: past, timeUsedSeconds: 5 });
		await handleGoalCommand(h.pi, session, "clear", h.ctx);
		// history 里的 elapsedSeconds 应 ≈ 8（5 + 3）
		const histEntry = h.history[0] as { elapsedSeconds?: number } | undefined;
		expect(histEntry?.elapsedSeconds).toBeGreaterThanOrEqual(7);
	});
});

// ── /goal update（FR-8.4 G-002 重塑）──────────────

describe("handleGoalCommand — update (FR-8.4 G-002)", () => {
	it("重塑：重置 objective/flags/slug，保留 goalId", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		const originalGoalId = "goal-original-123";
		session.state = makeActiveState({
			goalId: originalGoalId,
			objective: "old objective",
			currentTurnIndex: 8,
			slug: "old-slug",
		});
		await handleGoalCommand(h.pi, session, "update brand new objective", h.ctx);

		expect(session.state!.objective).toBe("brand new objective");
		expect(session.state!.goalId).toBe(originalGoalId); // 保留
		expect(session.state!.currentTurnIndex).toBe(0);
		expect(session.state!.budgetLimitSteeringSent).toBe(false);
		expect(session.state!.slug).toBeUndefined(); // GAP-6: update 重置 slug
		expect(h.states).toHaveLength(1); // persist
	});

	it("无参数 → usage 提示", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState();
		await handleGoalCommand(h.pi, session, "update", h.ctx);
		expect(notifyText(h)[0]).toContain("Usage");
	});

	it("带 --criteria → 替换 successCriteria", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			successCriteria: ["old criteria"],
		});
		await handleGoalCommand(h.pi, session, "update new obj --criteria new criteria text", h.ctx);

		expect(session.state!.objective).toBe("new obj");
		// /goal update --criteria 按分号拆分为 string[]
		expect(session.state!.successCriteria).toEqual(["new criteria text"]);
	});

	it("U22: --criteria 多条（分号分隔）→ 数组直赋值替换", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			successCriteria: ["old criteria"],
		});
		await handleGoalCommand(h.pi, session, "update new obj --criteria new a; new b", h.ctx);

		expect(session.state!.successCriteria).toEqual(["new a", "new b"]);
	});

	it("U22 决策④: --criteria 拆分后全空（;;）→ 保留旧值（不写入 [\";;\"] 等非法数组）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			successCriteria: ["old criteria"],
		});
		await handleGoalCommand(h.pi, session, "update new obj --criteria ;;", h.ctx);

		expect(session.state!.objective).toBe("new obj");
		expect(session.state!.successCriteria).toEqual(["old criteria"]);
	});

	it("U22 决策④: --criteria 值拆分后全空（空格分号）→ 保留旧值", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			successCriteria: ["old criteria"],
		});
		// 注：纯尾随空白（`--criteria  `）在 parse 层被 trim 后 flag 不匹配、
		// 并入 objective（既有语义）；此处用「分隔符后仅空白+分号」构造拆分后全空
		await handleGoalCommand(h.pi, session, "update new obj --criteria  ;", h.ctx);

		expect(session.state!.objective).toBe("new obj");
		expect(session.state!.successCriteria).toEqual(["old criteria"]);
	});

	it("U22: 条目含换行 → throw 带 Correct: 正例，且 state 重塑字段不动（校验前置）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			slug: "old-slug",
			successCriteria: ["old criteria"],
		});
		// 单段内含换行（无分号）→ parse 拆为一条含 \n 的条目，handleUpdate 校验拒绝
		await expect(
			handleGoalCommand(h.pi, session, "update new obj --criteria line1\nline2", h.ctx),
		).rejects.toThrow(/single-line[\s\S]*Correct:/);

		expect(session.state!.objective).toBe("old objective");
		expect(session.state!.slug).toBe("old-slug");
		expect(session.state!.successCriteria).toEqual(["old criteria"]);
		expect(h.states).toHaveLength(0); // 未 persist
	});

	it("不带 --criteria → 保留旧 successCriteria（不静默丢失验证标准）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({
			objective: "old objective",
			successCriteria: ["old criteria"],
		});
		await handleGoalCommand(h.pi, session, "update new obj", h.ctx);

		expect(session.state!.objective).toBe("new obj");
		expect(session.state!.successCriteria).toEqual(["old criteria"]);
	});

	it("active 状态重塑 → 注入 objectiveUpdated steering", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ objective: "old" });
		await handleGoalCommand(h.pi, session, "update new obj", h.ctx);
		// FR-8.4: active 时发送 steering
		expect(h.piCalls.filter((c) => c.kind === "sendContext")).toHaveLength(1);
	});
});

// ── parseGoalArgs — --criteria 分号拆分（U20/U21）──

describe("parseGoalArgs — --criteria 分号拆分（U20/U21）", () => {
	it("U20: 分号多段 → 逐段 trim + 去空段（\"a; b; c\" → [\"a\",\"b\",\"c\"]）", () => {
		const parsed = parseGoalArgs("update new obj --criteria a; b; c");
		expect(parsed.action).toBe("update");
		expect(parsed.objective).toBe("new obj");
		expect(parsed.criteria).toEqual(["a", "b", "c"]);
	});

	it("U20: 单段 → 单元素数组（\"single\" → [\"single\"]）", () => {
		const parsed = parseGoalArgs("update new obj --criteria single");
		expect(parsed.criteria).toEqual(["single"]);
	});

	it("U21: 连续分号 → 空段被过滤（\"a;;b\" → [\"a\",\"b\"]）", () => {
		const parsed = parseGoalArgs("update new obj --criteria a;;b");
		expect(parsed.criteria).toEqual(["a", "b"]);
	});

	it("U21 决策④: 拆分后全空（\";;\"）→ criteria undefined（不产出空数组）", () => {
		const parsed = parseGoalArgs("update new obj --criteria ;;");
		expect(parsed.criteria).toBeUndefined();
	});
});

// ── parseGoalArgs — 子命令路由（表驱动 + update/set 分支）──

describe("parseGoalArgs — 子命令路由", () => {
	it("空串 / status → status", () => {
		expect(parseGoalArgs("")).toEqual({ action: "status" });
		expect(parseGoalArgs("   ")).toEqual({ action: "status" });
		expect(parseGoalArgs("STATUS")).toEqual({ action: "status" });
	});

	it.each(["resume", "pause", "clear", "history"] as const)(
		"%s（含大小写混写）→ 对应 action",
		(action) => {
			expect(parseGoalArgs(action)).toEqual({ action });
			expect(parseGoalArgs(`  ${action.toUpperCase()} `)).toEqual({ action });
		},
	);

	it("update 无参 → { action: update }（无 objective，上层报错）", () => {
		expect(parseGoalArgs("update")).toEqual({ action: "update" });
		expect(parseGoalArgs("UPDATE")).toEqual({ action: "update" });
	});

	it("update 带 objective（无 --criteria）→ objective 全量保留", () => {
		expect(parseGoalArgs("update ship v2 --draft")).toEqual({
			action: "update",
			objective: "ship v2 --draft",
		});
	});

	it("update 仅接 --criteria（分隔标记要求前导空白）→ 整体作 objective（锚定现状）", () => {
		const parsed = parseGoalArgs("update --criteria a;b");
		expect(parsed.action).toBe("update");
		expect(parsed.objective).toBe("--criteria a;b");
		expect(parsed.criteria).toBeUndefined();
	});

	it("未知文本 → set 路径：objective 剥 --tokens flag + budget 透传", () => {
		expect(parseGoalArgs("write docs --tokens 3000")).toEqual({
			action: "set",
			objective: "write docs",
			budget: { tokenBudget: 3000 },
		});
		expect(parseGoalArgs("write docs")).toEqual({
			action: "set",
			objective: "write docs",
			budget: {},
		});
	});

	it("仅 --tokens（剥空 objective）→ status（非 set）", () => {
		expect(parseGoalArgs("--tokens 500")).toEqual({ action: "status" });
	});

	it("原型链键名（constructor 等）不命中路由表 → set 路径", () => {
		const parsed = parseGoalArgs("constructor");
		expect(parsed.action).toBe("set");
		expect(parsed.objective).toBe("constructor");
	});
});

// ── /goal set（提示词触发器：custom message 让 AI 调 goal_control create）──

describe("handleGoalCommand — set (提示词触发器 + #11/D25 拒绝非终态)", () => {
	it("无旧 goal → 发触发消息（不直接创建 state）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		await handleGoalCommand(h.pi, session, "my objective", h.ctx);
		// 提示词触发器：不直接 createGoal，state 仍为 null（由 AI 后续 toolcall 创建）
		expect(session.state).toBeNull();
		expect(h.states).toHaveLength(0); // 不写 state
		// 发 custom message 引导 AI 调 create（四要素 + content 含 objective 与工具名）
		const sends = sendContextCalls(h);
		expect(sends).toHaveLength(1);
		expect(sends[0]?.customType).toBe("goal-context");
		expect(sends[0]?.display).toBe(false);
		expect(sends[0]?.deliverAs).toBe("followUp");
		expect(sends[0]?.triggerTurn).toBe(true);
		expect(sends[0]?.content).toContain("my objective");
		expect(sends[0]?.content).toContain("goal_control");
	});

	const SET_REJECT_STATUSES: GoalRuntimeState["status"][] = ["active", "paused"];
	it.each(SET_REJECT_STATUSES)(
		"非终态旧 goal（%s）→ 拒绝 + 提示，不发触发消息（#11/D25）",
		async (status) => {
			const h = makeHarness();
			const session = createGoalSession();
			session.state = makeActiveState({ status, objective: `old ${status} goal` });
			const historyBefore = h.history.length;
			await handleGoalCommand(h.pi, session, "new objective", h.ctx);
			// #11: 拒绝，不写 history，不覆盖旧 goal，不发触发消息
			expect(h.history.length).toBe(historyBefore); // 不写 history
			expect(notifyText(h).join("\n")).toContain("Goal already active");
			expect(notifyText(h).join("\n")).toContain("resume");
			expect(notifyText(h).join("\n")).toContain("clear");
			expect(session.state!.status).toBe(status); // 状态不变
			expect(session.state!.objective).toBe(`old ${status} goal`); // 旧 goal 保留
			expect(sendContextCalls(h)).toHaveLength(0); // 不触发 AI
		},
	);

	it("终态旧 goal → 发触发消息（AI 会覆盖终态 goal）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeActiveState({ status: "complete", objective: "old done" });
		const historyBefore = h.history.length;
		await handleGoalCommand(h.pi, session, "new objective", h.ctx);
		expect(h.history.length).toBe(historyBefore); // 不写 history（触发器不直接创建）
		// 终态旧 goal 不挡触发器，发消息让 AI 创建
		expect(sendContextCalls(h)).toHaveLength(1);
	});

	it("空 objective → usage 提示", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		// parseGoalArgs("") → { action: "status" }，空字符串走 status 路径
		await handleGoalCommand(h.pi, session, "", h.ctx);
		// 空字符串在 parseGoalArgs 里被识别为 status，不是 set；status 路径提示 "not active"
		expect(notifyText(h)[0]).toContain("not active");
	});

	it("--tokens 0 → parseGoalArgs 过滤（val > 0 校验），发触发消息", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		// parseGoalArgs 对 --tokens 0 的 val>0 校验失败，budget.tokenBudget 不设置
		// handleSet 收到 budgetOverrides=undefined（无 tokenBudget），发触发消息（objective 去掉了 flag）
		await handleGoalCommand(h.pi, session, "obj --tokens 0", h.ctx);
		// 提示词触发器不直接创建 state
		expect(session.state).toBeNull();
		const sends = sendContextCalls(h);
		expect(sends).toHaveLength(1);
		expect(sends[0]?.content).toContain("obj");
	});

	it("--tokens N → 触发消息含 budget 值", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		await handleGoalCommand(h.pi, session, "obj --tokens 5000", h.ctx);
		const sends = sendContextCalls(h);
		expect(sends).toHaveLength(1);
		expect(sends[0]?.content).toContain("5000");
	});
});

// ── /goal history ────────────────────────────────────

describe("handleGoalCommand — history", () => {
	it("无 history → 提示 No goal history", async () => {
		const h = makeHarness();
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		expect(notifyText(h).some((t) => t.includes("No goal history"))).toBe(true);
	});

	// icon 映射 + duration + status 三件套（核心渲染分支，原零覆盖）
	it.each([
		["complete → ✓", "complete", "✓"],
		["cancelled → ✗", "cancelled", "✗"],
		["budget_limited → ⊗", "budget_limited", "⊗"],
		["未知 status → ?", "active", "?"],
	])("有 history → notify 含 icon + duration + status（%s）", async (_name, status, icon) => {
		const entries = makeHistoryEntries({
			status,
			objective: `${status} goal`,
			elapsedSeconds: 90,
		});
		const h = makeHarness(entries);
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		const text = notifyText(h).join("\n");
		expect(text).toContain(icon);
		expect(text).toContain(`| ${status}`);
		expect(text).toContain("1m30s"); // formatDuration(90) = 始终带秒
	});

	it("有 slug → 标题用 slug（不显示 objective）", async () => {
		const entries = makeHistoryEntries({
			slug: "my-slug",
			objective: "ignored long objective text",
		});
		const h = makeHarness(entries);
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		const text = notifyText(h).join("\n");
		expect(text).toContain("my-slug");
		expect(text).not.toContain("ignored long objective text");
	});

	it("无 slug + 长 objective → 截断到 OBJECTIVE_TRUNCATE_KEEP + ...", async () => {
		const long = "x".repeat(OBJECTIVE_DISPLAY_LIMIT + 10);
		const entries = makeHistoryEntries({ objective: long, slug: undefined });
		const h = makeHarness(entries);
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		const text = notifyText(h).join("\n");
		expect(text).toContain(`${"x".repeat(OBJECTIVE_TRUNCATE_KEEP)}...`);
	});

	it("多条 history → 倒序渲染（最近在前）+ 序号 1..N", async () => {
		const entries = makeHistoryEntries({ slug: "first" }, { slug: "second" }, { slug: "third" });
		const h = makeHarness(entries);
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		const text = notifyText(h).join("\n");
		// reverse: third（最后插入=最近）排第一
		expect(text.indexOf("third")).toBeLessThan(text.indexOf("first"));
		expect(text).toContain("1. "); // 序号格式
	});

	it("超过 MAX_HISTORY_ENTRIES → 只显示最近 N 条（最旧被截断）", async () => {
		const entries = makeHistoryEntries(
			...Array.from({ length: MAX_HISTORY_ENTRIES + 5 }, (_, i) => ({ slug: `slug-${i}` })),
		);
		const h = makeHarness(entries);
		await handleGoalCommand(h.pi, createGoalSession(), "history", h.ctx);
		const text = notifyText(h).join("\n");
		// slice(-MAX) 后 reverse：最近一条（slug-24）排第一，第 5 条（slug-5）是保留的最旧一条
		expect(text).toContain("slug-24");
		expect(text).toContain("slug-5");
		// 最旧 5 条（slug-0..slug-4）被截断
		expect(text).not.toContain("slug-0");
		expect(text).not.toContain("slug-4");
	});
});

// ═══════════════════════════════════════════════════════
// 以下并入自 no-ask-command.test.ts（test-growth files 并簇，2026-12-11）
// harness 独立保留（NoAsk 前缀）——单一 calls 数组形态，与上方 piCalls/ctxCalls 分离形态并存
// ═══════════════════════════════════════════════════════

// ── Fake pi / ctx ────────────────────────────────

interface NoAskRecordedCall { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	text?: string;
	level?: string;
	content?: string;
	deliverAs?: string;
	triggerTurn?: boolean;
	payload?: unknown;
}

interface NoAskFakeHarness { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	states: unknown[];
	calls: NoAskRecordedCall[];
}

function makeNoAskHarness(entries: SessionEntryLike[] = []): NoAskFakeHarness {
	const calls: NoAskRecordedCall[] = [];
	const states: unknown[] = [];

	const pi = {
		appendEntry(customType: string, data?: unknown): void {
			if (customType === "goal-history") calls.push({ kind: "appendHistory", payload: data });
			else {
				states.push(data);
				calls.push({ kind: "appendState", payload: data });
			}
		},
		sendMessage(message: unknown, options?: unknown): void {
			const msg = message as { content?: string };
			const opts = (options ?? {}) as { deliverAs?: string; triggerTurn?: boolean };
			calls.push({
				kind: "sendContext",
				content: msg.content,
				deliverAs: opts.deliverAs,
				triggerTurn: opts.triggerTurn,
			});
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: true,
		signal: { aborted: false } as AbortSignal,
		getContextUsage: () => null,
		ui: {
			notify: (text: string, level: string) => calls.push({ kind: "notify", text, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getEntries: () => entries, getBranch: () => undefined },
	} as unknown as ExtensionContext;

	return { pi, ctx, states, calls };
}

function makeNoAskState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("test objective"),
		status: "active",
		timeStartedAt: 0, // 默认关闭时间累计
		...overrides,
	};
}

function makeMessageEntry(role: string, content: unknown): SessionEntryLike {
	return { type: "message", data: undefined, message: { role, content } } as unknown as SessionEntryLike;
}

function notifyCalls(h: NoAskFakeHarness): NoAskRecordedCall[] {
	return h.calls.filter((c) => c.kind === "notify");
}

function sendNoAskContextCalls(h: NoAskFakeHarness): NoAskRecordedCall[] {
	return h.calls.filter((c) => c.kind === "sendContext");
}

afterEach(() => {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, undefined);
});

// ── bare / 未知参数 ──────────────────────────────

describe("handleNoAskCommand — bare / 未知参数", () => {
	it("bare 调用（args 空串）→ 用法提示 warning，零状态变更", async () => {
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, createGoalSession(), "", h.ctx);
		expect(notifyCalls(h)).toHaveLength(1);
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(notifyCalls(h)[0]!.text).toContain("Usage: /no-ask on | /no-ask off");
		expect(h.states).toHaveLength(0);
		expect(sendNoAskContextCalls(h)).toHaveLength(0);
	});

	it("未知参数 → 用法提示 warning，零状态变更", async () => {
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, createGoalSession(), "maybe", h.ctx);
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(h.states).toHaveLength(0);
	});
});

// ── on 分支 1：active 托管现有 ─────────────────────

describe("handleNoAskCommand — on（active 托管现有）", () => {
	it("active goal → noAsk 置 true + persist + followUp continuation + 回执", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState();
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state.noAsk).toBe(true);
		// createGoal 分支外：一次 persist（置位快照）
		expect(h.states).toHaveLength(1);
		expect((h.states[0] as { noAsk?: boolean }).noAsk).toBe(true);
		// 回执 info + goal 摘要
		const receipt = notifyCalls(h)[0]!;
		expect(receipt.level).toBe("info");
		expect(receipt.text).toContain("No-ask ON");
		expect(receipt.text).toContain("test objective");
		// followUp continuation（continuationPrompt 通道）
		const sent = sendNoAskContextCalls(h)[0]!;
		expect(sent.deliverAs).toBe("followUp");
		expect(sent.triggerTurn).toBe(true);
		expect(sent.content).toContain("[GOAL]");
	});

	it("已开态重复 on → 幂等（仍 true，persist + continuation 照发）", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ noAsk: true });
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);
		expect(session.state.noAsk).toBe(true);
		expect(h.states).toHaveLength(1);
		expect(sendNoAskContextCalls(h)).toHaveLength(1);
	});
});

// ── on 分支 2：paused/blocked resume + 托管 ─────────

describe("handleNoAskCommand — on（paused/blocked resume）", () => {
	it("paused goal → resume 回 active + noAsk 置 true + continuation", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ status: "paused" });
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		expect(sendNoAskContextCalls(h)).toHaveLength(1);
		expect(sendNoAskContextCalls(h)[0]!.deliverAs).toBe("followUp");
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
	});

	it("blocked goal → 同样 resume 回 active + 托管", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ status: "blocked", lastBlockerReason: "stuck" });
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
	});

	it("resume 撞预算终态 → 落入新建分支（新 goal 托管，旧 goal 留终态 history）", async () => {
		const session = createGoalSession();
		// 构造耗尽预算：tokenBudget=100、已用 100、steering 已发 → resume 重检触发 budget_limited
		const exhausted = makeNoAskState({ status: "paused", budgetLimitSteeringSent: true });
		exhausted.budget = { tokenBudget: 100 };
		exhausted.tokensUsed = 100;
		session.state = exhausted;
		const entries = [makeMessageEntry("user", "build the thing")];
		const h = makeNoAskHarness(entries);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		// 新建 goal：新 goalId、objective 取最近 user 消息、托管生效；预算继承被撞 goal（C5）
		expect(session.state!.goalId).not.toBe(exhausted.goalId);
		expect(session.state!.objective).toBe("build the thing");
		expect(session.state!.noAsk).toBe(true);
		expect(session.state!.budget.tokenBudget).toBe(100);
		expect(session.state!.tokensUsed).toBe(0); // tokensUsed 从零重计，预算字段保留
		// P5 单写：新 goal 的落盘序列 = 含 noAsk 的单条首快照（无 noAsk 缺席中间快照）
		const newGoalStates = h.states.filter((s) => (s as { goalId: string }).goalId === session.state!.goalId);
		expect(newGoalStates).toHaveLength(1);
		expect((newGoalStates[0] as { noAsk?: boolean }).noAsk).toBe(true);
		expect(notifyCalls(h)[0]!.text).toContain("new goal created");
	});

	it("paused 无预算 goal → 正常 resume 托管（不撞预算不经新建，缺省仍不设预算）", async () => {
		const session = createGoalSession();
		const paused = makeNoAskState({ status: "paused" });
		session.state = paused;
		const h = makeNoAskHarness([makeMessageEntry("user", "keep going")]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);
		expect(session.state!.goalId).toBe(paused.goalId);
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
		expect(session.state!.budget.tokenBudget).toBeUndefined();
	});
});

// ── on 分支 3：无 goal / 终态新建 ───────────────────

describe("handleNoAskCommand — on（新建分支）", () => {
	it("无 goal + 最近 user 消息存在 → createGoal（objective = 消息文本）+ 托管 + continuation", async () => {
		const session = createGoalSession();
		const entries = [
			makeMessageEntry("user", "fix the login bug"),
			makeMessageEntry("assistant", [{ type: "text", text: "ok" }]),
			makeMessageEntry("user", [{ type: "text", text: "then write\ndocs" }]),
		];
		const h = makeNoAskHarness(entries);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state).not.toBeNull();
		expect(session.state!.objective).toBe("then write docs"); // 最近一条 + 单行归一
		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		// P5 单写：分支 3 落盘 = 含 noAsk 的单条首快照（双写已合并，半写回退无中间快照可落）
		expect(h.states).toHaveLength(1);
		expect((h.states[0] as { noAsk?: boolean }).noAsk).toBe(true);
		expect(notifyCalls(h)[0]!.text).toContain("new goal created");
		expect(sendNoAskContextCalls(h)).toHaveLength(1);
	});

	it("终态 goal + user 消息存在 → 新建（不复活旧 goal，预算继承旧 goal 字段）", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ status: "complete" });
		session.state.budget = { tokenBudget: 5000 };
		const oldGoalId = session.state.goalId;
		const h = makeNoAskHarness([makeMessageEntry("user", "next task")]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.goalId).not.toBe(oldGoalId);
		expect(session.state!.objective).toBe("next task");
		expect(session.state!.noAsk).toBe(true);
		expect(session.state!.budget.tokenBudget).toBe(5000);
	});

	it("无 goal 且无 user 消息 → 失败 warning，零状态变更", async () => {
		const session = createGoalSession();
		const h = makeNoAskHarness([]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state).toBeNull();
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(sendNoAskContextCalls(h)).toHaveLength(0);
	});
});

// ── off ─────────────────────────────────────────

describe("handleNoAskCommand — off", () => {
	it("开态 off → 只清 noAsk（objective/goalId 不动），无 followUp", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ noAsk: true });
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "off", h.ctx);

		expect(session.state!.noAsk).toBe(false);
		expect(session.state!.objective).toBe("test objective");
		expect(h.states).toHaveLength(1);
		expect(sendNoAskContextCalls(h)).toHaveLength(0);
		expect(notifyCalls(h)[0]!.text).toContain("No-ask OFF");
	});

	it("无 goal off → info 提示，零状态变更", async () => {
		const session = createGoalSession();
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "off", h.ctx);
		expect(notifyCalls(h)[0]!.level).toBe("info");
		expect(h.states).toHaveLength(0);
	});
});

// ── /goal status No-ask 行（F3）──────────────────

describe("handleGoalCommand status — No-ask 行", () => {
	it("托管生效 → 回执含 No-ask: on；未托管 → No-ask: off", async () => {
		const onSession = createGoalSession();
		onSession.state = makeNoAskState({ noAsk: true });
		const onH = makeNoAskHarness();
		await handleGoalCommand(onH.pi, onSession, "status", onH.ctx);
		expect(notifyCalls(onH)[0]!.text).toContain("No-ask: on");

		const offSession = createGoalSession();
		offSession.state = makeNoAskState();
		const offH = makeNoAskHarness();
		await handleGoalCommand(offH.pi, offSession, "status", offH.ctx);
		expect(notifyCalls(offH)[0]!.text).toContain("No-ask: off");
	});

	it("paused + noAsk=true → No-ask: off（生效谓词口径，非字段值）", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ status: "paused", noAsk: true });
		const h = makeNoAskHarness();
		await handleGoalCommand(h.pi, session, "status", h.ctx);
		expect(notifyCalls(h)[0]!.text).toContain("No-ask: off");
	});
});

// ── slot 联动（闭包读内存态等价验证）────────────────

describe("noAsk slot（command 侧联动验证）", () => {
	it("托管态经谓词式推导为 true；off 后 false（与 index.ts slot 闭包同构）", async () => {
		const session = createGoalSession();
		session.state = makeNoAskState({ status: "paused" });
		const h = makeNoAskHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		// index.ts 的 slot 函数即此形状（闭包读 session 内存态）；此处以同构函数验证
		// 状态转移后无需显式同步即可读到最新值
		const noAskSlotFn: NoAskSlotFn = () =>
			session.state?.status === "active" && session.state?.noAsk === true;
		Reflect.set(globalThis, NO_ASK_SLOT_KEY, noAskSlotFn);
		expect(noAskSlotFn()).toBe(true);

		await handleNoAskCommand(h.pi, session, "off", h.ctx);
		expect(noAskSlotFn()).toBe(false);
	});
});

// checkBudgetOnTurnEnd import 防漂移（resume 撞预算用例的同一预算口径，间接锚定
// exhausted 构造确实会触发终态——若 budget 判定语义变化，此处显式红）
describe("budget 口径锚", () => {
	it("exhausted 构造（100/100 + steering 已发）经 checkBudgetOnTurnEnd 判终态", () => {
		const exhausted = makeNoAskState({ budgetLimitSteeringSent: true });
		exhausted.budget = { tokenBudget: 100 };
		exhausted.tokensUsed = 100;
		expect(checkBudgetOnTurnEnd(exhausted).terminal).not.toBeNull();
	});
});

// ═══════════════════════════════════════════════════════
// 以下并入自 secret-mask.test.ts（test-growth files 并簇，2026-12-11）
// ═══════════════════════════════════════════════════════

/**
 * 高置信密钥遮蔽纯函数测试（表驱动；g3-card-09-P1 修复回归锚）。
 *
 * 验收基准：遮蔽后文本不含完整密钥形态（原文任何命中都不得整体出现），
 * 含遮蔽形（首尾各 4 字符 + ***）；非密钥文本零改动（低置信误遮蔽 = 篡改语义）。
 */
describe("maskSecrets — 高置信密钥词形（表驱动）", () => {
	it.each([
		[
			"openai sk- 形态",
			"use this key sk-abc123XYZdef-456ghi to call the api",
			"sk-a***6ghi",
		],
		[
			"github ghp_ 形态",
			"ghp_0123456789abcdefghijklmnopqrstuvwxyzAB",
			"ghp_***yzAB",
		],
		[
			"github fine-grained github_pat_ 形态",
			"github_pat_11AAAAA0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			"gith***bbbb",
		],
		[
			"aws AKIA 形态",
			"AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE and the secret",
			"AKIA***MPLE",
		],
		[
			"slack xox 形态",
			// 拼接构造：整串字面量形似真实 Slack token，会触发 GitHub push protection 拦截推送
			["xoxb", "123456789012", "abcdefghijklmn"].join("-"),
			"xoxb***klmn",
		],
		[
			"PEM 私钥块（含 END）",
			"paste:\n-----BEGIN RSA PRIVATE KEY-----\nMIICdWIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----\ndone",
			"----***----",
		],
		[
			"PEM 私钥块 END 缺失（粘贴截断，吞到串尾）",
			"-----BEGIN PRIVATE KEY-----MIICdWIBADANBgkqhkiG9w0BAQEFAASC",
			"----***AASC",
		],
		[
			"单行化 PEM（换行已变空格仍整块命中）",
			"-----BEGIN PRIVATE KEY----- MIICdWIBADANBgkq ----END PRIVATE KEY-----",
			"----***----",
		],
		[
			"同串多密钥逐个遮蔽",
			"sk-aaaaaaaaaaaaaaaaaaaa then xoxp-aaaaaaaaaaaaaaaaaaaa",
			"sk-a***aaaa then xoxp***aaaa",
		],
	])("%s → 含遮蔽形、不含完整原文", (_name, input, masked) => {
		const out = maskSecrets(input);
		expect(out).toContain(masked);
		expect(out).not.toContain(input);
	});

	it("原文中任何密钥命中都不得整体出现（验收基准：无原文有遮蔽形）", () => {
		const secret = "sk-prod-abcdef0123456789abcdef";
		const out = maskSecrets(`deploy with ${secret} tonight`);
		expect(out).not.toContain(secret);
		expect(out).toBe("deploy with sk-p***cdef tonight");
	});
});

describe("maskSecrets — 低置信形态零误伤（遮蔽是止损不是内容审查）", () => {
	it.each([
		["sk- 前缀过短（<10 尾段）", "short key sk-abc123 kept", "short key sk-abc123 kept"],
		["AKIA 长度不足 16", "AKIA12345 kept", "AKIA12345 kept"],
		["AKIA 小写不命中", "akiaIOSFODNN7EXAMPLE kept", "akiaIOSFODNN7EXAMPLE kept"],
		["xox 缺家族字母", "xoxz-123456789012 kept", "xoxz-123456789012 kept"],
		["普通文本", "fix the login bug in module A", "fix the login bug in module A"],
		["sk- 出现在普通词形中（no- 前缀不满足 sk-）", "task sk- repair", "task sk- repair"],
	])("%s → 原样返回", (_name, input, expected) => {
		expect(maskSecrets(input)).toBe(expected);
	});
});

// ═══════════════════════════════════════════════════════
// 以下并入自 no-ask-prompts.test.ts（test-growth files 并簇，2026-12-11）
// ── no-ask 提醒注入（E25/E26，R4 goal 同路）：
// - contextInjectionPrompt：托管生效时含 no-ask 小节（总则 / 必停清单派生自
//   NO_ASK_DENY_RULES description / user-only 工具 / 技能判据 / 问用户不是替代方案 /
//   受管会话声明）；未托管（noAsk 缺席、paused/blocked/终态）零小节
// - continuationPrompt：托管生效时含 no-ask 短提醒；未托管零提醒
// ═══════════════════════════════════════════════════════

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
