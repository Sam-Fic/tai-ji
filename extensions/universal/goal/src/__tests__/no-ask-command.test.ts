/**
 * no-ask-command.ts 测试 — /no-ask 三分支 on / off / bare
 *
 * 覆盖：
 * - bare / 未知参数 → 用法提示 warning，零状态变更（无 appendEntry / sendMessage）
 * - on 分支 1：active goal → 托管现有（noAsk 置 true + persist + followUp continuation）
 * - on 分支 2：paused / blocked → resume + 托管（status 回 active，复用 resume 核心序列）
 * - on 分支 2 预算耗尽 → resume 转 budget_limited 终态后落入新建分支
 * - on 分支 3：无 goal / 终态 → 新建（objective = 最近一条 user 消息；无消息则失败零状态）
 * - off：只清 noAsk（goal objective 不动），无 followUp
 * - slot：托管生效后 isNoAskActive 经 slot 读到 true；off 后 false（闭包读内存态）
 *
 * 用 fake pi + fake ctx（不 import Pi SDK 真实实现，形态同 command-adapter.test.ts）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { NO_ASK_SLOT_KEY, type NoAskSlotFn } from "@zhushanwen/extension-protocol";
import { handleGoalCommand } from "../adapters/command-adapter";
import { handleNoAskCommand } from "../adapters/no-ask-command";
import { checkBudgetOnTurnEnd } from "../engine/budget";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import type { SessionEntryLike } from "../ports";
import { createGoalSession } from "../session";

// ── Fake pi / ctx ────────────────────────────────────

interface RecordedCall { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	text?: string;
	level?: string;
	content?: string;
	deliverAs?: string;
	triggerTurn?: boolean;
	payload?: unknown;
}

interface FakeHarness { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	states: unknown[];
	calls: RecordedCall[];
}

function makeHarness(entries: SessionEntryLike[] = []): FakeHarness {
	const calls: RecordedCall[] = [];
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

function makeActiveState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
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

function notifyCalls(h: FakeHarness): RecordedCall[] {
	return h.calls.filter((c) => c.kind === "notify");
}

function sendContextCalls(h: FakeHarness): RecordedCall[] {
	return h.calls.filter((c) => c.kind === "sendContext");
}

afterEach(() => {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, undefined);
});

// ── bare / 未知参数 ──────────────────────────────────

describe("handleNoAskCommand — bare / 未知参数", () => {
	it("bare 调用（args 空串）→ 用法提示 warning，零状态变更", async () => {
		const h = makeHarness();
		await handleNoAskCommand(h.pi, createGoalSession(), "", h.ctx);
		expect(notifyCalls(h)).toHaveLength(1);
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(notifyCalls(h)[0]!.text).toContain("Usage: /no-ask on | /no-ask off");
		expect(h.states).toHaveLength(0);
		expect(sendContextCalls(h)).toHaveLength(0);
	});

	it("未知参数 → 用法提示 warning，零状态变更", async () => {
		const h = makeHarness();
		await handleNoAskCommand(h.pi, createGoalSession(), "maybe", h.ctx);
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(h.states).toHaveLength(0);
	});
});

// ── on 分支 1：active 托管现有 ─────────────────────────

describe("handleNoAskCommand — on（active 托管现有）", () => {
	it("active goal → noAsk 置 true + persist + followUp continuation + 回执", async () => {
		const session = createGoalSession();
		session.state = makeActiveState();
		const h = makeHarness();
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
		const sent = sendContextCalls(h)[0]!;
		expect(sent.deliverAs).toBe("followUp");
		expect(sent.triggerTurn).toBe(true);
		expect(sent.content).toContain("[GOAL]");
	});

	it("已开态重复 on → 幂等（仍 true，persist + continuation 照发）", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ noAsk: true });
		const h = makeHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);
		expect(session.state.noAsk).toBe(true);
		expect(h.states).toHaveLength(1);
		expect(sendContextCalls(h)).toHaveLength(1);
	});
});

// ── on 分支 2：paused/blocked resume + 托管 ─────────────

describe("handleNoAskCommand — on（paused/blocked resume）", () => {
	it("paused goal → resume 回 active + noAsk 置 true + continuation", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ status: "paused" });
		const h = makeHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		expect(sendContextCalls(h)).toHaveLength(1);
		expect(sendContextCalls(h)[0]!.deliverAs).toBe("followUp");
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
	});

	it("blocked goal → 同样 resume 回 active + 托管", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ status: "blocked", lastBlockerReason: "stuck" });
		const h = makeHarness();
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
	});

	it("resume 撞预算终态 → 落入新建分支（新 goal 托管，旧 goal 留终态 history）", async () => {
		const session = createGoalSession();
		// 构造耗尽预算：tokenBudget=100、已用 100、steering 已发 → resume 重检触发 budget_limited
		const exhausted = makeActiveState({ status: "paused", budgetLimitSteeringSent: true });
		exhausted.budget = { tokenBudget: 100 };
		exhausted.tokensUsed = 100;
		session.state = exhausted;
		const entries = [makeMessageEntry("user", "build the thing")];
		const h = makeHarness(entries);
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
		const paused = makeActiveState({ status: "paused" });
		session.state = paused;
		const h = makeHarness([makeMessageEntry("user", "keep going")]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);
		expect(session.state!.goalId).toBe(paused.goalId);
		expect(notifyCalls(h)[0]!.text).toContain("resumed goal");
		expect(session.state!.budget.tokenBudget).toBeUndefined();
	});
});

// ── on 分支 3：无 goal / 终态新建 ───────────────────────

describe("handleNoAskCommand — on（新建分支）", () => {
	it("无 goal + 最近 user 消息存在 → createGoal（objective = 消息文本）+ 托管 + continuation", async () => {
		const session = createGoalSession();
		const entries = [
			makeMessageEntry("user", "fix the login bug"),
			makeMessageEntry("assistant", [{ type: "text", text: "ok" }]),
			makeMessageEntry("user", [{ type: "text", text: "then write\ndocs" }]),
		];
		const h = makeHarness(entries);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state).not.toBeNull();
		expect(session.state!.objective).toBe("then write docs"); // 最近一条 + 单行归一
		expect(session.state!.status).toBe("active");
		expect(session.state!.noAsk).toBe(true);
		// P5 单写：分支 3 落盘 = 含 noAsk 的单条首快照（双写已合并，半写回退无中间快照可落）
		expect(h.states).toHaveLength(1);
		expect((h.states[0] as { noAsk?: boolean }).noAsk).toBe(true);
		expect(notifyCalls(h)[0]!.text).toContain("new goal created");
		expect(sendContextCalls(h)).toHaveLength(1);
	});

	it("终态 goal + user 消息存在 → 新建（不复活旧 goal，预算继承旧 goal 字段）", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ status: "complete" });
		session.state.budget = { tokenBudget: 5000 };
		const oldGoalId = session.state.goalId;
		const h = makeHarness([makeMessageEntry("user", "next task")]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state!.goalId).not.toBe(oldGoalId);
		expect(session.state!.objective).toBe("next task");
		expect(session.state!.noAsk).toBe(true);
		expect(session.state!.budget.tokenBudget).toBe(5000);
	});

	it("无 goal 且无 user 消息 → 失败 warning，零状态变更", async () => {
		const session = createGoalSession();
		const h = makeHarness([]);
		await handleNoAskCommand(h.pi, session, "on", h.ctx);

		expect(session.state).toBeNull();
		expect(notifyCalls(h)[0]!.level).toBe("warning");
		expect(sendContextCalls(h)).toHaveLength(0);
	});
});

// ── off ─────────────────────────────────────────────

describe("handleNoAskCommand — off", () => {
	it("开态 off → 只清 noAsk（objective/goalId 不动），无 followUp", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ noAsk: true });
		const h = makeHarness();
		await handleNoAskCommand(h.pi, session, "off", h.ctx);

		expect(session.state!.noAsk).toBe(false);
		expect(session.state!.objective).toBe("test objective");
		expect(h.states).toHaveLength(1);
		expect(sendContextCalls(h)).toHaveLength(0);
		expect(notifyCalls(h)[0]!.text).toContain("No-ask OFF");
	});

	it("无 goal off → info 提示，零状态变更", async () => {
		const session = createGoalSession();
		const h = makeHarness();
		await handleNoAskCommand(h.pi, session, "off", h.ctx);
		expect(notifyCalls(h)[0]!.level).toBe("info");
		expect(h.states).toHaveLength(0);
	});
});

// ── /goal status No-ask 行（F3）──────────────────────

describe("handleGoalCommand status — No-ask 行", () => {
	it("托管生效 → 回执含 No-ask: on；未托管 → No-ask: off", async () => {
		const onSession = createGoalSession();
		onSession.state = makeActiveState({ noAsk: true });
		const onH = makeHarness();
		await handleGoalCommand(onH.pi, onSession, "status", onH.ctx);
		expect(notifyCalls(onH)[0]!.text).toContain("No-ask: on");

		const offSession = createGoalSession();
		offSession.state = makeActiveState();
		const offH = makeHarness();
		await handleGoalCommand(offH.pi, offSession, "status", offH.ctx);
		expect(notifyCalls(offH)[0]!.text).toContain("No-ask: off");
	});

	it("paused + noAsk=true → No-ask: off（生效谓词口径，非字段值）", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ status: "paused", noAsk: true });
		const h = makeHarness();
		await handleGoalCommand(h.pi, session, "status", h.ctx);
		expect(notifyCalls(h)[0]!.text).toContain("No-ask: off");
	});
});

// ── slot 联动（闭包读内存态等价验证）────────────────────

describe("noAsk slot（command 侧联动验证）", () => {
	it("托管态经谓词式推导为 true；off 后 false（与 index.ts slot 闭包同构）", async () => {
		const session = createGoalSession();
		session.state = makeActiveState({ status: "paused" });
		const h = makeHarness();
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
		const exhausted = makeActiveState({ budgetLimitSteeringSent: true });
		exhausted.budget = { tokenBudget: 100 };
		exhausted.tokensUsed = 100;
		expect(checkBudgetOnTurnEnd(exhausted).terminal).not.toBeNull();
	});
});
