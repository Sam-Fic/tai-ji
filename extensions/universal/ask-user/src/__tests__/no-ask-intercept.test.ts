// src/__tests__/no-ask-intercept.test.ts
//
// no-ask 全托管拦截（F7/E13）SDK 契约单测：execute 校验后的单点拦截——激活时固定文案
// 正常返回（软拦截：非 throw / 非 error，不进工具报错审计），非激活回落原路径。
//
// mock 型逻辑测试（TEST-STRATEGY 单测层）：slot 注入控制 isNoAskActive（globalThis
// Symbol slot，trunk no-ask-core 谓词通道；注入形态同 permission no-ask-gate.test.ts），
// 不触碰 fs/network。锁三件事：
//  ① 激活 → 固定文案 Result（details: questions 空 / answers 空 / cancelled:false /
//     summary = NO_ASK_INTERCEPT_TEXT），零交互挂起（ui.custom 不被触达）；
//  ② 非激活（slot 显式 false / slot 缺席 fail-open）→ 原 headless 分支照常 throw +
//     disableAskUser 收尾，零变化；
//  ③ 拦截点位于参数校验之后（激活 + 非法参数仍走校验 throw——锁定插点次序，防上移吞校验）。
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	isNoAskActive,
	NO_ASK_INTERCEPT_GUIDANCE,
	NO_ASK_INTERCEPT_TEXT,
	NO_ASK_SLOT_KEY,
} from "@zhushanwen/extension-protocol";

import factory from "../index";

/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active);
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
});

// ── Mock pi / ctx（同 index.test.ts 形态）────────────────

type TestMode = "tui" | "rpc" | "json" | "print";

interface RegisteredTool { // oe-exempt:20261211:test:测试 harness 契约——断言面引用其字段类型，非抽象接口（同 index.test.ts 先例）
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: {
			mode: TestMode;
			hasUI: boolean;
			ui: {
				custom: (factory: (...args: unknown[]) => unknown) => Promise<unknown>;
				select?: () => Promise<string | undefined>;
			};
		},
	) => Promise<{ isError?: boolean; content: { type: string; text: string }[]; details: unknown }>;
}

function getTool() {
	let tool: RegisteredTool | undefined;
	const setActiveTools = vi.fn();
	const pi = {
		registerTool(t: RegisteredTool) {
			tool = t;
		},
		on() {},
		registerCommand() {},
		getAllTools() {
			return [{ name: "ask_user" }, { name: "other_tool" }];
		},
		getActiveTools() {
			return ["ask_user", "other_tool"];
		},
		setActiveTools,
	};
	factory(pi as never);
	if (!tool) throw new Error("factory did not register a tool");
	return { tool: tool!, setActiveTools };
}

/** ui.custom spy 化的 TUI ctx：拦截缺失时会流入交互分支，custom 被调用即红灯证据。 */
function makeTuiCtx() {
	return {
		mode: "tui" as const,
		hasUI: true,
		ui: { custom: vi.fn(() => Promise.resolve(null)) },
	};
}

/** 真 headless ctx：mode='print'（hasUI=false），原路径 = throw + disableAskUser。 */
function makeHeadlessCtx() {
	return {
		mode: "print" as const,
		hasUI: false,
		ui: {},
	};
}

const validParams = {
	questions: [
		{
			question: "Which DB?",
			options: [{ label: "Postgres" }, { label: "SQLite" }],
		},
	],
};

const INTERCEPT_TEXT = `${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}`;

// ── ① 激活：软拦截形状 ─────────────────────────────────

describe("no-ask 激活拦截（F7/E13）", () => {
	it("激活 → 固定文案正常返回，details 四字段软拦截形状，零交互挂起", async () => {
		setNoAsk(true);
		expect(isNoAskActive()).toBe(true);
		const { tool } = getTool();
		const ctx = makeTuiCtx();

		const res = await tool.execute("tc0", validParams, undefined, undefined, ctx);

		// 软拦截：正常返回（非 throw / 非 error 结果——不进工具报错审计）
		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toBe(INTERCEPT_TEXT);
		expect(res.details).toEqual({
			questions: [],
			answers: {},
			cancelled: false,
			summary: NO_ASK_INTERCEPT_TEXT,
		});
		// 拦截在交互之前：ui.custom 不被触达（审批/表单不挂起）
		expect(ctx.ui.custom).not.toHaveBeenCalled();
	});

	it("激活 + 非法参数仍走校验 throw（拦截点位于校验之后，不吞参数校验）", async () => {
		setNoAsk(true);
		const { tool } = getTool();

		await expect(
			tool.execute(
				"tc0",
				{
					questions: [
						{ question: "Same", options: [{ label: "A" }, { label: "B" }] },
						{ question: "Same", options: [{ label: "C" }, { label: "D" }] },
					],
				},
				undefined,
				undefined,
				makeTuiCtx(),
			),
		).rejects.toThrow("Duplicate");
	});
});

// ── ② 非激活：零变化（回落原路径）──────────────────────

describe("no-ask 非激活回落（fail-open）", () => {
	it("slot 显式 false → 原 headless 分支照常 throw + disableAskUser 收尾", async () => {
		setNoAsk(false);
		const { tool, setActiveTools } = getTool();

		await expect(
			tool.execute("tc0", validParams, undefined, undefined, makeHeadlessCtx()),
		).rejects.toThrow("interactive session");
		// 原路径的禁用收尾未变（防 LLM 反复重试）
		expect(setActiveTools).toHaveBeenCalledWith(["other_tool"]);
	});

	it("slot 缺席（goal 扩展被禁用）→ 同样 fail-open 走原路径", async () => {
		// 不注入 slot：isNoAskActive 读缺席 slot 且无 SUBAGENT env → false
		expect(isNoAskActive()).toBe(false);
		const { tool } = getTool();

		await expect(
			tool.execute("tc0", validParams, undefined, undefined, makeHeadlessCtx()),
		).rejects.toThrow("interactive session");
	});
});
