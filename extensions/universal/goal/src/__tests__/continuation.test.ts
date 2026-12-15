/**
 * goal continuation 行为测试（agent_end 自动续发，验收 §4 A10 的单测）
 *
 * [行为锁定 2026-11-04] 轮次活性熔断（连发 50 次封顶 + 无进展退避 + setTimeout
 * 延迟续发）已删除。当前锁定的发送决策面：
 * a. 有产出（tokenDelta>0）的非 defer 轮 → agent_end 立即发 followUp continuation；
 * b. 空 turn（tokenDelta≤0）→ 不发（去抖仍生效）；
 * c. defer 通知：pending 集合不变的连续 defer 轮中通知条数不增长。
 *
 * fake pi/ctx（不 import Pi SDK 真实实现，harness 对齐 __tests__/event-adapter.test.ts）。
 *
 * no-progress-thresholds.test.ts 已并入本文件（test-growth files 并簇，2026-12-11）；
 * liveness.test.ts（defer 通知去重判定纯函数）已并入（test-growth cpuSeconds 棘轮，2026-12-14）。
 */
import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import {
	NO_PROGRESS_HARD_LIMIT,
	NO_PROGRESS_SOFT_LIMIT,
} from "@zhushanwen/extension-protocol";
import { resumeToActiveState } from "../adapters/command-adapter";
import { handleAgentEnd, makeStaleChecker } from "../adapters/event-handlers/agent-end";
import { createGoalState } from "../engine/goal";
import { pendingSetChanged } from "../engine/liveness";
import type { GoalRuntimeState } from "../engine/types";
import { continuationPrompt } from "../projection/prompts";
import { createGoalSession, type GoalSession } from "../session";

// ── Fake pi / ctx（entries 数组可变，模拟 append-only 会话流）──

interface RecordedCall { // oe-exempt:20261105:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	payload?: unknown;
	text?: string;
	level?: string;
	content?: unknown;
	customType?: unknown;
	display?: unknown;
}

interface FakeHarness { // oe-exempt:20261105:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	entries: unknown[];
	piCalls: RecordedCall[];
	ctxCalls: RecordedCall[];
}

function makeHarness(): FakeHarness {
	const piCalls: RecordedCall[] = [];
	const ctxCalls: RecordedCall[] = [];
	const entries: unknown[] = [];

	const pi = {
		appendEntry(customType: string, data?: unknown): void {
			piCalls.push({ kind: customType === "goal-history" ? "appendHistory" : "appendState", payload: data });
		},
		sendMessage(message: unknown, options?: unknown): void {
			const msg = message as { content?: unknown; customType?: unknown; display?: unknown };
			piCalls.push({ kind: "sendContext", content: msg.content, customType: msg.customType, display: msg.display, payload: options });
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
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => undefined,
			// W4 读侧过滤①消费口（agent-end countActiveFromEntries 传基准）
			getSessionId: () => "test-session",
		},
	} as unknown as ExtensionContext;

	return { pi, ctx, entries, piCalls, ctxCalls };
}

// ── 辅助 ─────────────────────────────────────────────

function makeRunningState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("test objective"),
		timeStartedAt: 0, // 关闭时间累计口径（本文件不断言耗时）
		...overrides,
	};
}

/** pending:register custom entry（对齐 countActiveFromEntries 读取契约） */
function pendingRegisterEntry(id: string): unknown {
	return { type: "custom", customType: "pending:register", data: { id, type: "subagent", name: "worker" } };
}

/** 实际发出的 continuation（followUp custom message）计数 */
function followUpSends(h: FakeHarness): RecordedCall[] {
	return h.piCalls.filter(
		(c) => c.kind === "sendContext" && (c.payload as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
	);
}

function notifyTexts(h: FakeHarness, level?: string): string[] {
	return h.ctxCalls.filter((c) => c.kind === "notify" && (!level || c.level === level)).map((c) => c.text!);
}

/** 模拟一个 turn 结束：tokenDelta 注入 + agent_end */
async function runTurn(
	h: FakeHarness,
	session: GoalSession,
	opts: { tokenDelta: number },
): Promise<void> {
	const state = session.state!;
	state.tokensUsed += opts.tokenDelta;
	await handleAgentEnd(h.pi, session, h.ctx);
}

// ── 断言 a：有产出的轮立即续发（无退避、无封顶）────────

describe("continuation 立即续发（无退避定时器、无封顶停发）", () => {
	it("连续有产出（tokenDelta>0）的轮 → 每轮立即发 followUp，无延迟无上限", async () => {
		vi.useFakeTimers();
		try {
			const h = makeHarness();
			const session = createGoalSession();
			session.state = makeRunningState();

			for (let i = 0; i < 60; i++) {
				await runTurn(h, session, { tokenDelta: 200 });
			}
			// 删除后语义：连发不封顶（原 50 次熔断已删），每轮 agent_end 即发
			expect(followUpSends(h)).toHaveLength(60);
			// 无 setTimeout 延迟路径：fake timers 推进不产生额外发送
			vi.advanceTimersByTime(700_000);
			expect(followUpSends(h)).toHaveLength(60);
		} finally {
			vi.useRealTimers();
		}
	});
});

// ── 断言 b：空 turn 去抖 ─────────────────────────────

describe("空 turn 去抖", () => {
	it("tokenDelta≤0 的轮 → 不发 continuation（循环自然停止点）", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeRunningState();

		await runTurn(h, session, { tokenDelta: 0 });
		await runTurn(h, session, { tokenDelta: 0 });
		expect(followUpSends(h)).toHaveLength(0);
	});
});

// ── 断言 d：复活登记（reviveEpoch）重新计入活跃 ───────────
//
// [事故回归 2026-12] 终态翻活续跑的 record / run 用同一 id 重新登记（冷查复活 /
// workflow 同名成员复用）。若差集对「同 id 的第二次 register」判已注销（全局抵消），
// 复活后的运行期在 pending 面结构性缺席 → goal 判定「无活跃任务」→ 发 continuation →
// 「有空闲就催、催了又停不下来」的死循环。本组锁住：申报 reviveEpoch 的登记条目
// 必须在旧注销之后重新计入活跃。

describe("复活登记重新计入活跃（reviveEpoch 申报）", () => {
	/**
	 * 首世登记 → 轮终注销 → 复活登记（终态翻活续跑的同一 id 第二世）的完整现场。
	 * 两条用例共用同一现场构造，差异只在后续追加（该世收尾注销 vs 不再注销）。
	 */
	function makeRevivedHarness(id = "sa-1"): { h: FakeHarness; session: GoalSession } {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeRunningState();
		h.entries.push(pendingRegisterEntry(id));
		h.entries.push({ type: "custom", customType: "pending:unregister", data: { id, reason: "completed" } });
		h.entries.push({ type: "custom", customType: "pending:register", data: { id, type: "subagent", name: "worker", reviveEpoch: true } });
		return { h, session };
	}

/** 该世收尾：登记世之后落一条注销（抵消复活的第二世）。 */
	function pushSettle(h: FakeHarness, id = "sa-1"): void {
		h.entries.push({ type: "custom", customType: "pending:unregister", data: { id, reason: "completed" } });
	}

	it("复活登记（register → unregister → register(reviveEpoch)）→ defer，不发 continuation", async () => {
		const { h, session } = makeRevivedHarness();

		await runTurn(h, session, { tokenDelta: 200 });
		expect(followUpSends(h)).toHaveLength(0); // 复活后在跑 → defer
		expect(notifyTexts(h).filter((t) => t.includes("waiting"))).toHaveLength(1);
	});

	it("复活登记所在世收尾注销后 → 差集归零，continuation 恢复发送", async () => {
		const { h, session } = makeRevivedHarness();

		await runTurn(h, session, { tokenDelta: 200 });
		expect(followUpSends(h)).toHaveLength(0); // 在跑 → defer

		pushSettle(h);
		await runTurn(h, session, { tokenDelta: 200 });
		expect(followUpSends(h)).toHaveLength(1); // 该世收尾 → 差集空 → 续发
	});
});

// ── 断言 c：defer 通知去重 ───────────────────────────

describe("defer 通知去重", () => {
	it("pending 集合不变的连续 defer 轮中通知条数不增长；集合变化才再发", async () => {
		const h = makeHarness();
		const session = createGoalSession();
		session.state = makeRunningState();
		h.entries.push(pendingRegisterEntry("bg-1"));

		for (let i = 0; i < 3; i++) {
			await runTurn(h, session, { tokenDelta: 200 });
		}
		expect(followUpSends(h)).toHaveLength(0); // defer 轮不发 continuation
		const waitNotifies = () => notifyTexts(h).filter((t) => t.includes("waiting"));
		expect(waitNotifies()).toHaveLength(1); // 集合不变 → 3 轮只通知 1 次
		expect(waitNotifies()[0]).toContain("1 background task");

		// 集合变化（新增 bg-2）→ 再通知一次（含新计数）
		h.entries.push(pendingRegisterEntry("bg-2"));
		await runTurn(h, session, { tokenDelta: 200 });
		expect(waitNotifies()).toHaveLength(2);
		expect(waitNotifies()[1]).toContain("2 background task");

		// 集合再次不变 → 不增长
		await runTurn(h, session, { tokenDelta: 200 });
		expect(waitNotifies()).toHaveLength(2);
	});
});

// ═══════════════════════════════════════════════════════
// 以下并入自 no-progress-thresholds.test.ts（test-growth files 并簇，2026-12-11）
// harness 独立保留（NoProgress 前缀）——单一 calls 数组 + runTurn 注入 AgentEndEvent，
// 与上方 piCalls/ctxCalls 分离形态存在实质差异，按差异共存；pendingRegisterEntry 与
// 上方实现逐字相同，复用上方定义
// ═══════════════════════════════════════════════════════

// ── 无进展双阈值（thresholds 枝，F29/E27/E28，C4）────────
//
// 锁定的事实计数语义（判据 = 本轮 assistant 消息零 toolCall 内容块，非墙钟）：
// a. 计数仅 no-ask 生效时参与——普通会话零影响（计数不被触碰）
// b. 有 toolCall 的轮 → 计数重置 0；首个零 toolCall 轮 → 0→1，仍走常规提醒
//    （升级判据读累计前存量：counter=1 不升级）
// c. counter=2 → continuation 换升级文案（report_blocked 唯一出口 + 可行动作）
// d. counter 达 NO_PROGRESS_HARD_LIMIT(3) → 复用 report_blocked 序列转 blocked
//    （lastBlockerReason + notify + widget），停发 continuation
// e. defer 轮与空 turn（tokenDelta≤0）不计入（两套停发判据独立，不互相代偿）
// f. resume / 进入托管重置计数（新一轮计数 episode）

// ── Fake pi / ctx（无进展双阈值专用；单一 calls 数组形态）────────

interface NoProgressRecordedCall { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	kind: "appendState" | "appendHistory" | "notify" | "sendContext";
	text?: string;
	level?: string;
	content?: unknown;
	customType?: unknown;
	display?: unknown;
	payload?: unknown;
}

interface NoProgressFakeHarness { // oe-exempt:20261210:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	entries: unknown[];
	calls: NoProgressRecordedCall[];
}

function makeNoProgressHarness(): NoProgressFakeHarness {
	const calls: NoProgressRecordedCall[] = [];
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

async function runNoProgressTurn(
	h: NoProgressFakeHarness,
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

function noProgressFollowUpSends(h: NoProgressFakeHarness): NoProgressRecordedCall[] {
	return h.calls.filter(
		(c) => c.kind === "sendContext" && (c.payload as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
	);
}

function followUpTexts(h: NoProgressFakeHarness): string[] {
	return noProgressFollowUpSends(h).map((c) => String(c.content ?? ""));
}

function noProgressNotifyTexts(h: NoProgressFakeHarness, level?: string): string[] {
	return h.calls.filter((c) => c.kind === "notify" && (!level || c.level === level)).map((c) => c.text!);
}

// ── a. 普通会话零影响 ────────────────────────────

describe("普通会话零影响（no-ask 未生效不参与计数）", () => {
	it("连续零 toolCall 轮（noAsk 缺席）→ 计数不被触碰，continuation 照常发送", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState(); // noAsk 缺席

		for (let i = 0; i < 5; i++) {
			await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		expect(session.state.noProgressTurns).toBeUndefined();
		expect(noProgressFollowUpSends(h)).toHaveLength(5);
		expect(followUpTexts(h).every((t) => !t.includes("No-ask mode"))).toBe(true);
	});

	it("noAsk=true 但 status 非 active（paused）→ 计数不被触碰", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, status: "paused" });

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBeUndefined();
	});
});

// ── b. 计数方向与常规提醒窗口 ────────────────────────

describe("计数方向（toolCall 重置 / 零 toolCall 递增）", () => {
	it("toolCall 轮 → 计数保持 0 且发常规提醒（前后对比 0→0）", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 0 });

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: true });
		expect(session.state.noProgressTurns).toBe(0);
		const texts = followUpTexts(h);
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("decide and continue on your own");
		expect(texts[0]).not.toContain("escalation");
	});

	it("首个零 toolCall 轮 → 计数 0→1，仍走常规提醒（升级不出现）", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 0 });

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: true });
		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(1);
		const texts = followUpTexts(h);
		expect(texts).toHaveLength(2);
		expect(texts[1]).toContain("decide and continue on your own");
		expect(texts[1]).not.toContain("escalation");
	});

	it("零 toolCall 轮内混有 toolCall 轮 → 重置（连续性被打断）", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(2);
		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: true });
		expect(session.state.noProgressTurns).toBe(0);
	});

	it("event.messages 缺席（畸形形态）→ 按零 toolCall 计入", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });
		session.state.tokensUsed += 200;

		await handleAgentEnd(h.pi, session, h.ctx);
		expect(session.state.noProgressTurns).toBe(1);
	});
});

// ── c. 软阈值升级文案 ────────────────────────────

describe("软阈值升级文案（NO_PROGRESS_SOFT_LIMIT=1）", () => {
	it(`counter 达 ${NO_PROGRESS_SOFT_LIMIT + 1} → continuation 换升级文案（report_blocked 唯一出口 + 可行动作）`, async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false }); // counter 1，常规
		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false }); // counter 2，升级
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

// ── d. 硬阈值自动停止 ────────────────────────────

describe(`硬阈值自动停止（NO_PROGRESS_HARD_LIMIT=${NO_PROGRESS_HARD_LIMIT}）`, () => {
	it("连续零 toolCall 达硬阈值 → blocked + lastBlockerReason + notify，停发 continuation", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		for (let i = 0; i < NO_PROGRESS_HARD_LIMIT; i++) {
			await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		// 状态转移：blocked（复用 report_blocked 同款：lastBlockerReason + transition + persist）
		expect(session.state.status).toBe("blocked");
		expect(session.state.noProgressTurns).toBe(NO_PROGRESS_HARD_LIMIT);
		expect(session.state.lastBlockerReason).toContain("no tool calls in 3 consecutive turns");
		// 回执：warning notify 明示自动停止与恢复入口
		const warnings = noProgressNotifyTexts(h, "warning");
		expect(warnings.some((t) => t.includes("Goal auto-stopped") && t.includes("/goal resume"))).toBe(true);
		// 停发 continuation：前两轮各发一条（counter 1/2），达硬阈值轮零发送
		expect(noProgressFollowUpSends(h)).toHaveLength(NO_PROGRESS_HARD_LIMIT - 1);
		// 计数快照随 persist 落盘（appendState 数据含 noProgressTurns=3）
		const lastState = h.calls.filter((c) => c.kind === "appendState").at(-1)?.payload as GoalRuntimeState;
		expect(lastState.status).toBe("blocked");
		expect(lastState.noProgressTurns).toBe(NO_PROGRESS_HARD_LIMIT);
	});

	it("达硬阈值后 goal 保持 blocked（无第 4 轮 continuation，状态不再翻转）", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });

		for (let i = 0; i < NO_PROGRESS_HARD_LIMIT; i++) {
			await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		}
		const sendsAfterStop = noProgressFollowUpSends(h).length;
		// blocked 后 agent_end 走终态分支：无新 continuation、无状态翻转
		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(noProgressFollowUpSends(h)).toHaveLength(sendsAfterStop);
		expect(session.state.status).toBe("blocked");
	});
});

// ── e. defer / 空 turn 不计入 ────────────────────────

describe("defer 轮与空 turn 不计入无进展", () => {
	it("pending 活跃（defer 轮）→ 零 toolCall 不计数、不发 continuation", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true });
		h.entries.push(pendingRegisterEntry("bg-1"));

		await runNoProgressTurn(h, session, { tokenDelta: 200, withToolCall: false });
		expect(session.state.noProgressTurns).toBeUndefined();
		expect(noProgressFollowUpSends(h)).toHaveLength(0);
	});

	it("空 turn（tokenDelta≤0）→ 不计数、不发 continuation（既有去抖独立）", async () => {
		const h = makeNoProgressHarness();
		const session = createGoalSession();
		session.state = makeState({ noAsk: true, noProgressTurns: 2 });

		await runNoProgressTurn(h, session, { tokenDelta: 0, withToolCall: false });
		expect(session.state.noProgressTurns).toBe(2); // 未被触碰
		expect(noProgressFollowUpSends(h)).toHaveLength(0);
	});
});

// ── f. resume / 进入托管重置 ─────────────────────────

/** 最小 ServicePorts（resumeToActiveState 无预算时仅可能触 persistence） */
function makePorts(h: NoProgressFakeHarness): unknown {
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
		const h = makeNoProgressHarness();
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

// ═══════════════════════════════════════════════════════
// 并入自 liveness.test.ts（test-growth cpuSeconds 棘轮，2026-12-14）
// engine/liveness.ts 纯函数：defer 通知去重判定。行为级 defer 去重（经 handleAgentEnd）
// 的覆盖在上方 continuation 段落。
// ═══════════════════════════════════════════════════════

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

describe("createGoalState — defer 去重锚初始化", () => {
	it("新 goal 的 defer 去重锚从空集开始", () => {
		const state = createGoalState("obj");
		expect(state.lastDeferredPendingIds).toEqual([]);
	});
});

// ═══════════════════════════════════════════════════════
// 并入自 stale-checker.test.ts（test-growth 文件数并簇，2026-12-15）
// agent-end stale-check 辅助函数（TC-3）：makeStaleChecker 快照语义。
// ═══════════════════════════════════════════════════════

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
