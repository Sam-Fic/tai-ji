/**
 * index.ts 测试 — 工厂入口 + 包内 goal 桥（createGoalBridge；原 goalInit slot 已退役）
 *
 * 覆盖 T1.8 (NFR-AC-8)：goalInit 签名 (objective, ctx, slug?, successCriteria?)（D50：budget 参数退役），
 * 结构上无法接收 tasks（task CRUD 已删除，D-16/FR-4 双轨消除）。active 检查由 service.test.ts 覆盖。
 *
 * 用最小 fake pi + fake ctx 实例化 goalExtension 工厂，取返回的 GoalSession 构造包内桥
 * createGoalBridge（W3 合包后同包直调，原 globalThis slot 已退役）。
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { handleSessionStart } from "../adapters/event-handlers/session-start";
import { createGoalBridge, type GoalInitFn } from "../bridge";
import goalExtension from "../index";
import { contextInjectionPrompt } from "../projection/prompts";
import { createGoalSession } from "../session";

// ── Minimal fake pi / ctx ─────────────────────────────

interface FactoryFixture {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	states: unknown[];
	history: unknown[];
	commands: Record<string, CommandOpts>;
}

/** registerCommand 注册的完整 opts（handler / 补全函数入口测试需要） */
interface CommandOpts {
	description?: string;
	handler?: (args: string | undefined, ctx: ExtensionContext) => Promise<void>;
	getArgumentCompletions?: (prefix: string) => unknown;
}

/** 工厂所需的最小 pi：registerCommand/registerTool/on/registerMessageRenderer + appendEntry/sendMessage */
function makeFactoryFixture(): FactoryFixture {
	const states: unknown[] = [];
	const history: unknown[] = [];
	const commands: Record<string, CommandOpts> = {};
	const pi = {
		registerCommand: (name: string, opts: CommandOpts) => {
			commands[name] = opts;
		},
		registerTool: () => {},
		on: () => {},
		registerMessageRenderer: () => {},
		appendEntry(customType: string, data?: unknown): void {
			if (customType === "goal-history") history.push(data);
			else states.push(data);
		},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: true,
		signal: { aborted: false } as AbortSignal,
		getContextUsage: () => null,
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getEntries: () => [], getBranch: () => undefined },
	} as unknown as ExtensionContext;

	return { pi, ctx, states, history, commands };
}

// ── 包内 goal 桥（W3：GOAL_INIT_SLOT_KEY 退役，createGoalBridge 同包直调）────────

describe("包内 goal 桥 createGoalBridge（原 goalInit slot 退役）", () => {
	it("工厂返回 session + 桥正常调用 → 创建 goal（返回 true + 持久化 state）；globalThis 不再挂 goalInit slot", () => {
		const { pi, ctx, states } = makeFactoryFixture();
		const session = goalExtension(pi);
		// W3 硬约束：goalInit 槽键退役（不再向 globalThis 挂函数）
		expect(Reflect.get(globalThis, Symbol.for("@zhushanwen/pi-goal.goalInit"))).toBeUndefined();
		const goalInit = createGoalBridge(pi, session).initFromPlan;
		expect(typeof goalInit).toBe("function");
		const ok = goalInit("build feature X", ctx);
		expect(ok).toBe(true);
		expect(states).toHaveLength(1); // appendState 调用
		const persisted = states[0] as { objective?: string };
		expect(persisted.objective).toBe("build feature X");
	});

	it("U22b: 4 参签名（slug + successCriteria string[]）→ true 且 state.successCriteria 深等于入参", () => {
		const { pi, ctx, states } = makeFactoryFixture();
		const session = goalExtension(pi);
		const goalInit: GoalInitFn = createGoalBridge(pi, session).initFromPlan;
		// GoalInitFn 签名防漂移：successCriteria 为 string[]（数组入参，非旧 string）；
		// 旧 5 参形态（plan 槽）已随桥签名收窄退役——plan 域直传 objective/ctx/slug/criteria
		const ok = goalInit("objective", ctx, "slug", ["cond A", "cond B"]);
		expect(ok).toBe(true);
		// appendState 持久化的 state 深透传 successCriteria 数组
		const persisted = states[0] as { slug?: string; successCriteria?: string[] };
		expect(persisted.slug).toBe("slug");
		expect(persisted.successCriteria).toEqual(["cond A", "cond B"]);
	});

	it("ctx 缺失 → 返回 false（创建失败，不 throw）", () => {
		// FR-4.2/D-16: ctx 必填
		const { pi } = makeFactoryFixture();
		const session = goalExtension(pi);
		const init = createGoalBridge(pi, session).initFromPlan;
		expect(() => init("obj", undefined, undefined as unknown as ExtensionContext)).not.toThrow();
		expect(init("obj", undefined, undefined as unknown as ExtensionContext)).toBe(false);
	});
});

// ── /goal 命令注册（TC9）─────────────────────────

describe("/goal 命令注册（TC9）", () => {
	it("goal 命令已注册且有 description", () => {
		const { pi, commands } = makeFactoryFixture();
		goalExtension(pi);
		expect(commands["goal"]).toBeDefined();
		expect(commands["goal"]?.description?.length).toBeGreaterThan(0);
	});
});

// ── /no-ask 命令注册（F1 入口包装：handler 委托 + 补全过滤）──────────────────

describe("/no-ask 命令注册（F1 入口包装）", () => {
	it("no-ask 命令已注册且有 description；handler 可调（off 无 goal = 无状态变更收尾）", async () => {
		const { pi, ctx, commands, states } = makeFactoryFixture();
		goalExtension(pi);
		const cmd = commands["no-ask"];
		expect(cmd).toBeDefined();
		expect(cmd?.description?.length).toBeGreaterThan(0);
		expect(typeof cmd?.handler).toBe("function");

		// handler 委托 handleNoAskCommand（off 无 goal = 提示收尾，零状态变更不 throw）
		await expect(cmd!.handler!("off", ctx)).resolves.toBeUndefined();
		expect(states).toHaveLength(0);
	});

	it("getArgumentCompletions：空串双项、前缀过滤、多段返回 null", () => {
		const { pi, commands } = makeFactoryFixture();
		goalExtension(pi);
		const completions = commands["no-ask"]?.getArgumentCompletions;
		expect(typeof completions).toBe("function");

		const all = completions!("") as Array<{ label: string }>;
		expect(all.map((o) => o.label)).toEqual(["on", "off"]);
		// 前缀过滤：'o' 双项都在；'of' 只剩 off；'on' 只剩 on；未知前缀空表
		expect((completions!("o") as Array<{ label: string }>).map((o) => o.label)).toEqual(["on", "off"]);
		expect((completions!("of") as Array<{ label: string }>).map((o) => o.label)).toEqual(["off"]);
		expect((completions!("on") as Array<{ label: string }>).map((o) => o.label)).toEqual(["on"]);
		expect(completions!("zz")).toEqual([]);
		// 多段（已有参数词）→ null（pi 不再补全）
		expect(completions!("on extra")).toBeNull();
	});
});

// ── E1 全链路集成（goal-criteria-array/plan.md E1）─────

/** registerTool 捕获的最小 tool 形状（只需 name + execute） */
interface CapturedGoalTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<{
		content: Array<{ type: "text"; text: string }>;
		details: { action: string; goalId: string; status: string; slug?: string };
	}>;
}

/**
 * JSONL session 文件里的 entry 形状——对齐 pi session entry 契约
 * （session.ts isGoalStateEntry 读 type "custom" + customType 字段）。
 */
interface SessionFileEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * E1 fixture：在 makeFactoryFixture 模式上增加两点——
 * ① registerTool 捕获注册的 tool（execute 可直接调用）；
 * ② appendEntry 写真实 JSONL 临时文件（模拟 pi session 落盘：每 entry 一行 JSON）。
 *
 * @param sessionFile appendEntry 的落盘路径
 * @param entries sessionManager.getEntries 返回值（重载场景传入从文件读回的 entry）
 */
function makeE1Fixture(
	sessionFile: string,
	entries: SessionFileEntry[] = [],
): { pi: ExtensionAPI; ctx: ExtensionContext; tools: Record<string, CapturedGoalTool> } {
	const tools: Record<string, CapturedGoalTool> = {};
	const pi = {
		registerCommand: () => {},
		registerTool: (tool: CapturedGoalTool) => {
			tools[tool.name] = tool;
		},
		on: () => {},
		registerMessageRenderer: () => {},
		// 落盘语义对齐 pi：appendEntry(customType, data) → session 文件追加一行 {type:"custom",customType,data}
		appendEntry(customType: string, data?: unknown): void {
			appendFileSync(sessionFile, `${JSON.stringify({ type: "custom", customType, data })}\n`, "utf-8");
		},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: true,
		signal: { aborted: false } as AbortSignal,
		getContextUsage: () => null,
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getEntries: () => entries, getBranch: () => undefined },
	} as unknown as ExtensionContext;

	return { pi, ctx, tools };
}

/** 从 JSONL session 文件读回全部 entry（模拟进程重启后读盘） */
function readSessionEntries(sessionFile: string): SessionFileEntry[] {
	const lines = readFileSync(sessionFile, "utf-8").split("\n").filter(Boolean);
	expect(lines.length).toBeGreaterThan(0);
	return lines.map((line) => JSON.parse(line) as SessionFileEntry);
}

describe("E1 全链路集成：goal_control create 数组 → 落盘 → 重载 → prompt 注入", () => {
	it("create successCriteria string[] 经 JSONL 持久化后重载，仍深等于原数组并注入编号列表", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goal-e1-"));
		const sessionFile = join(dir, "session.jsonl");
		try {
			// 1. 工厂实例化 → goal_control tool 已注册
			const { pi, ctx, tools } = makeE1Fixture(sessionFile);
			goalExtension(pi);
			const tool = tools["goal_control"];
			expect(tool).toBeDefined();

			// 2. execute goal_control create（successCriteria 数组）→ 成功
			const result = await tool!.execute(
				"e2e-call-1",
				{
					action: "create",
					objective: "ship successCriteria array end to end",
					successCriteria: ["e2e cond a", "e2e cond b"],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(result.details.action).toBe("create");
			expect(result.details.status).toBe("active");

			// 3. 落盘 session 文件读回 → goal-state entry 的 successCriteria 为数组且深等于原值
			const entries = readSessionEntries(sessionFile);
			const stateEntries = entries.filter((e) => e.type === "custom" && e.customType === "goal-state");
			expect(stateEntries.length).toBeGreaterThan(0);
			const persisted = stateEntries[stateEntries.length - 1]!.data as Record<string, unknown>;
			expect(Array.isArray(persisted.successCriteria)).toBe(true);
			expect(persisted.successCriteria).toEqual(["e2e cond a", "e2e cond b"]);

			// 4. 新 session/persistence 上下文重载（生产 session_start 路径）→ 深等于原数组
			const reload = makeE1Fixture(join(dir, "reload-out.jsonl"), entries);
			const reloaded = createGoalSession();
			await handleSessionStart(reload.pi, reloaded, reload.ctx);
			expect(reloaded.state).not.toBeNull();
			expect(reloaded.state!.successCriteria).toEqual(["e2e cond a", "e2e cond b"]);

			// 5. contextInjectionPrompt → <successCriteria> 段含编号行（plan 需求 3：编号列表）
			const state = reloaded.state!;
			const prompt = contextInjectionPrompt(state);
			expect(prompt).toContain("<successCriteria>");
			expect(prompt).toContain("1. e2e cond a");
			expect(prompt).toContain("2. e2e cond b");
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		}
	});
});
