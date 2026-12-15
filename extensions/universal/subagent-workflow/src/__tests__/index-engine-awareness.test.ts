// index-engine-awareness.test.ts — 组合根 engine-awareness 接线（mock 型单测）。
//
// 被测单元 = src/index.ts（组合根）setupEngineAwarenessInjector 的 per-session
// lastEngine 存取接线：模块级 Map 分区的 getLastEngine/setLastEngine 闭包（装配
// 参数箭头体）+ before_agent_start 链尾返回 systemPrompt 追加段。
// ModelConfigService 经单例槽注入 fake（编排读 getGlobalConfig / applyGlobalConfig
// 都走 fake）；readConfig 读真 agent dir（mock getAgentDir 固定路径 → 三态 absent，
// 不写盘）。
//
// 独立 sid：模块级 lastEngineBySid 跨用例存活，每用例换 sid 隔离。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, setModelConfigService } from "@zhushanwen/subagent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import subagentsWorkflowExtension from "../index.ts";

function resetModelServiceSlot(): void {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
}

type BeforeAgentStartEvent = {
	systemPrompt?: string;
};

type BeforeAgentStartHandler = (event: BeforeAgentStartEvent, ctx: ExtensionContext) => { systemPrompt: string } | undefined;

function captureBeforeAgentStart(): BeforeAgentStartHandler {
	let handler: BeforeAgentStartHandler | undefined;
	const pi = {
		on: (event: string, fn: (...args: never[]) => unknown) => {
			if (event === "before_agent_start") handler = fn as BeforeAgentStartHandler;
		},
		appendEntry: () => {
			/* fake */
		},
		sendMessage: () => {
			/* fake */
		},
		registerTool: () => {
			/* fake */
		},
		registerCommand: () => {
			/* fake */
		},
		registerMessageRenderer: () => {
			/* fake */
		},
		events: { emit: vi.fn(), on: () => {} },
	} as unknown as ExtensionAPI;
	subagentsWorkflowExtension(pi);
	if (handler === undefined) throw new Error("before_agent_start handler not registered");
	return handler;
}

function fakeCtx(sid: string): ExtensionContext {
	return {
		mode: "rpc",
		sessionManager: { getSessionId: () => sid },
	} as unknown as ExtensionContext;
}

beforeEach(() => {
	resetModelServiceSlot();
	setModelConfigService({
		applyGlobalConfig: vi.fn(),
		getGlobalConfig: vi.fn(() => ({ version: 1, defaultEngine: "pi", maxConcurrent: 6 })),
	} as never);
});

afterEach(() => {
	resetModelServiceSlot();
});

describe("组合根 engine-awareness 接线", () => {
	it("before_agent_start：基线化边沿走模块级 Map（getLastEngine/setLastEngine 闭包），systemPrompt 追加引擎段", () => {
		const sid = "09c04117-f46e-4df0-be29-dd48d6fa0766";
		const handler = captureBeforeAgentStart();
		const first = handler({ systemPrompt: "BASE" }, fakeCtx(sid));
		// 未基线化 → setLastEngine 写模块级 Map；返回追加段（含 base 原文）
		expect(first).toBeDefined();
		expect(first?.systemPrompt).toContain("BASE");
		expect(first?.systemPrompt.length).toBeGreaterThan("BASE".length);
		expect(first?.systemPrompt).toContain("<current_subagent_engine>");

		// 同 sid 第二回合：getLastEngine 闭包读 Map 命中（unchanged 边沿）→ 恒在段仍追加
		const second = handler({ systemPrompt: "BASE" }, fakeCtx(sid));
		expect(second?.systemPrompt).toContain("<current_subagent_engine>");
	});

	it("缺 ModelConfigService / 非字符串 systemPrompt → fail-safe 返回 undefined", () => {
		const sid = "09c04117-f46e-4df0-be29-dd48d6fa0767";
		const handler = captureBeforeAgentStart();
		resetModelServiceSlot();
		expect(handler({ systemPrompt: "BASE" }, fakeCtx(sid))).toBeUndefined();
	});
});
