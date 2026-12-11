/**
 * 无进展双阈值行为测试（thresholds 枝，F29/E27/E28，C4）
 *
 * 锁定的事实计数语义（判据 = 本轮 assistant 消息零 toolCall 内容块，非墙钟）：
 * a. 计数仅 no-ask 生效时参与——普通会话零影响（计数不被触碰）
 * b. 有 toolCall 的轮 → 计数重置 0；首个零 toolCall 轮 → 0→1，仍走常规提醒
 *    （升级判据读累计前存量：counter=1 不升级）
 * c. counter=2 → continuation 换升级文案（report_blocked 唯一出口 + 可行动作）
 * d. counter 达 NO_PROGRESS_HARD_LIMIT(3) → 复用 report_blocked 序列转 blocked
 *    （lastBlockerReason + notify + widget），停发 continuation
 * e. defer 轮与空 turn（tokenDelta≤0）不计入（两套停发判据独立，不互相代偿）
 * f. resume / 进入托管重置计数（新一轮计数 episode）
 *
 * fake pi/ctx 形态对齐 continuation.test.ts（不 import Pi SDK 真实实现）。
 */
import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import {
	NO_PROGRESS_HARD_LIMIT,
	NO_PROGRESS_SOFT_LIMIT,
} from "@zhushanwen/extension-protocol";

import { handleAgentEnd } from "../adapters/event-handlers/agent-end";
import { resumeToActiveState } from "../adapters/command-adapter";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import { continuationPrompt } from "../projection/prompts";
import { createGoalSession, type GoalSession } from "../session";

// ── Fake pi / ctx（形态同 continuation.test.ts）────────

interface RecordedCall { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	text?: string;
	level?: string;
	content?: unknown;
	customType?: unknown;
	display?: unknown;
	payload?: unknown;
}

interface FakeHarness { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	entries: unknown[];
	calls: RecordedCall[];
}

function makeHarness(): FakeHarness {
	const calls: RecordedCall[] = [];
	const entries: unknown[] = [];

	const pi = {
		appendEntry(customType: string, data?: unknown): void {
			calls.push({ kind: customType === "goal-history" ? "appendHistory" : "appendState", payload: data });
		},
		sendMessage(message: unknown, options?: unknown): void {
			const msg = message as { content?: unknown; customType?: unknown };
			const opts = (options ?? {}) as { deliverAs?: string };
			calls.push({ kind: "sendContext", content: msg.content, customType: msg.customType, payload: opts });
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
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => undefined,
			getSessionId: () => "test-session",
		},
	} as unknown as ExtensionContext;

	return { pi, ctx, entries, calls };
}

// ── 辅助 ─────────────────────────────────────────────

function makeState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("test objective"),
		timeStartedAt: 0,
		...overrides,
	};
}

/** agent_end 事件消息形态：本轮 assistant 消息（toolCall 与否决定计数方向） */
function assistantTurn(withToolCall: boolean): AgentEndEvent["messages"] {
	return [
		{
			role: "assistant",
			content: withToolCall
				? [{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} }]
				: [{ type: "text", text: "thinking out loud, no tools" }],
		},
	] as unknown as AgentEndEvent["messages"];
}

/** pending:register custom entry（对齐 countActiveFromEntries 读取契约，defer 轮构造用） */
function pendingRegisterEntry(id: string): unknown {
	return { type: "custom", customType: "pending:register", data: { id, type: "subagent", name: "worker" } };
}

async function runTurn(
	h: FakeHarness,
	session: GoalSession,
	opts: { tokenDelta: number; withToolCall: boolean },
): Promise<void> {
	const state = session.state!;
	state.tokensUsed += opts.tokenDelta;
	await handleAgentEnd(h.pi, session, h.ctx, {
		type: "agent_end",
		messages: assistantTurn(opts.withToolCall),
	} as AgentEndEvent);
}

function followUpSends(h: FakeHarness): RecordedCall[] {
	return h.calls.filter(
		(c) => c.kind === "sendContext" && (c.payload as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
	);
}

function followUpTexts(h: FakeHarness): string[] {
	return followUpSends(h).map((c) => String(c.content ?? ""));
}

function notifyTexts(h: FakeHarness, level?: string): string[] {
	return h.calls.filter((c) => c.kind === "notify" && (!level || c.level === level)).map((c) => c.text!);
}

// ── a. 普通会话零影响 ────────────────────────────────

describe("普通会话零影响（no-ask 未生效不参与计数）", () => {
	it("连续零 toolCall 轮（noAsk 缺席）→ 计数不被触碰，continuation 照常发送", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState(); // noAsk 缺席

		for (let i = 0; i < 5; i++) {
			await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		expect(session.state.noProgressTurns).toBeUndefined();
		expect(followUpSends(h)).toHaveLength(5);
		expect(followUpTexts(h).every((t) => !t.includes("No-ask mode"))).toBe(true);
	});

	it("noAsk=true 但 status 非 active（paused）→ 计数不被触碰", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, status: "paused" });

		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBeUndefined();
	});
});

// ── b. 计数方向与常规提醒窗口 ────────────────────────

describe("计数方向（toolCall 重置 / 零 toolCall 递增）", () => {
	it("toolCall 轮 → 计数保持 0 且发常规提醒（前后对比 0→0）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 0 });

		await runTurn(h, session, { tokenDelta: 200, withToolCall: true });
		expect(session.state.noProgressTurns).toBe(0);
		const texts = followUpTexts(h);
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("decide and continue on your own");
		expect(texts[0]).not.toContain("escalation");
	});

	it("首个零 toolCall 轮 → 计数 0→1，仍走常规提醒（升级不出现）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 0 });

		await runTurn(h, session, { tokenDelta: 200, withToolCall: true });
		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(1);
		const texts = followUpTexts(h);
		expect(texts).toHaveLength(2);
		expect(texts[1]).toContain("decide and continue on your own");
		expect(texts[1]).not.toContain("escalation");
	});

	it("零 toolCall 轮内混有 toolCall 轮 → 重置（连续性被打断）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(2);
		await runTurn(h, session, { tokenDelta: 200, withToolCall: true });
		expect(session.state.noProgressTurns).toBe(0);
	});

	it("event.messages 缺席（畸形形态）→ 按零 toolCall 计入", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });
		session.state.tokensUsed += 200;

		await handleAgentEnd(h.pi, session, h.ctx);
		expect(session.state.noProgressTurns).toBe(1);
	});
});

// ── c. 软阈值升级文案 ────────────────────────────────

describe("软阈值升级文案（NO_PROGRESS_SOFT_LIMIT=1）", () => {
	it(`counter 达 ${NO_PROGRESS_SOFT_LIMIT + 1} → continuation 换升级文案（report_blocked 唯一出口 + 可行动作）`, async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		await runTurn(h, session, { tokenDelta: 200, withToolCall: false }); // counter 1，常规
		await runTurn(h, session, { tokenDelta: 200, withToolCall: false }); // counter 2，升级
		expect(session.state.noProgressTurns).toBe(NO_PROGRESS_SOFT_LIMIT + 1);

		const texts = followUpTexts(h);
		expect(texts[1]).toContain("No-ask mode escalation");
		expect(texts[1]).toContain("consecutive turns produced no tool calls");
		expect(texts[1]).toContain("goal_control report_blocked");
		expect(texts[1]).toContain("The only exit from this loop");
		expect(texts[1]).toContain("Act now with tools");
		expect(texts[1]).not.toContain("decide and continue on your own");
	});

	it("counter=1（达软阈值存量前的首轮）不发升级文案", () => {
		const state = makeState({ noAsk: true, noProgressTurns: NO_PROGRESS_SOFT_LIMIT });
		const prompt = continuationPrompt(state);
		expect(prompt).not.toContain("escalation");
		expect(prompt).toContain("decide and continue on your own");
	});
});

// ── d. 硬阈值自动停止 ────────────────────────────────

describe(`硬阈值自动停止（NO_PROGRESS_HARD_LIMIT=${NO_PROGRESS_HARD_LIMIT}）`, () => {
	it("连续零 toolCall 达硬阈值 → blocked + lastBlockerReason + notify，停发 continuation", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		for (let i = 0; i < NO_PROGRESS_HARD_LIMIT; i++) {
			await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		// 状态转移：blocked（复用 report_blocked 同款：lastBlockerReason + transition + persist）
		expect(session.state.status).toBe("blocked");
		expect(session.state.noProgressTurns).toBe(NO_PROGRESS_HARD_LIMIT);
		expect(session.state.lastBlockerReason).toContain("no tool calls in 3 consecutive turns");
		// 回执：warning notify 明示自动停止与恢复入口
		const warnings = notifyTexts(h, "warning");
		expect(warnings.some((t) => t.includes("Goal auto-stopped") && t.includes("/goal resume"))).toBe(true);
		// 停发 continuation：前两轮各发一条（counter 1/2），达硬阈值轮零发送
		expect(followUpSends(h)).toHaveLength(NO_PROGRESS_HARD_LIMIT - 1);
		// 计数快照随 persist 落盘（appendState 数据含 noProgressTurns=3）
		const lastState = h.calls.filter((c) => c.kind === "appendState").at(-1)?.payload as GoalRuntimeState;
		expect(lastState.status).toBe("blocked");
		expect(lastState.noProgressTurns).toBe(NO_PROGRESS_HARD_LIMIT);
	});

	it("达硬阈值后 goal 保持 blocked（无第 4 轮 continuation，状态不再翻转）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		for (let i = 0; i < NO_PROGRESS_HARD_LIMIT; i++) {
			await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		const sendsAfterStop = followUpSends(h).length;
		// blocked 后 agent_end 走终态分支：无新 continuation、无状态翻转
		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(followUpSends(h)).toHaveLength(sendsAfterStop);
		expect(session.state.status).toBe("blocked");
	});
});

// ── e. defer / 空 turn 不计入 ────────────────────────

describe("defer 轮与空 turn 不计入无进展", () => {
	it("pending 活跃（defer 轮）→ 零 toolCall 不计数、不发 continuation", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });
		h.entries.push(pendingRegisterEntry("bg-1"));

		await runTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBeUndefined();
		expect(followUpSends(h)).toHaveLength(0);
	});

	it("空 turn（tokenDelta≤0）→ 不计数、不发 continuation（既有去抖独立）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 2 });

		await runTurn(h, session, { tokenDelta: 0, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(2); // 未被触碰
		expect(followUpSends(h)).toHaveLength(0);
	});
});

// ── f. resume / 进入托管重置 ─────────────────────────

/** 最小 ServicePorts（resumeToActiveState 无预算时仅可能触 persistence） */
function makePorts(h: FakeHarness): unknown {
	return {
		persistence: {
			appendState: (s: unknown) => h.calls.push({ kind: "appendState", payload: s }),
			appendHistory: (e: unknown) => h.calls.push({ kind: "appendHistory", payload: e }),
		},
		ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		messaging: { sendContextMessage: () => {}, triggerTurn: () => {} },
		session: {},
	};
}

describe("计数 episode 重置", () => {
	it("resumeToActiveState（blocked，counter=3）→ 计数归零（resume 后至少再给一轮完整 continuation）", () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeState({
			noAsk: true,
			status: "blocked",
			noProgressTurns: NO_PROGRESS_HARD_LIMIT,
			lastBlockerReason: "auto-stopped",
		});

		expect(
			resumeToActiveState(session, makePorts(h) as Parameters<typeof resumeToActiveState>[1]),
		).toBe(true);
		expect(session.state!.status).toBe("active");
		expect(session.state!.noProgressTurns).toBe(0);
	});
});

