/**
 * Host Bridge `plan.abort` 延迟方法测试（runtime 桥接直调的 pi 侧提供者）。
 *
 * 契约 = 与 `/plan abort` 命令 abort 分支共用同一执行体（runPlanAbort——exit 链单入口
 * D-B1-1 + ExitResult notify 映射，禁止第二套逻辑）；params = {}（无参数）；ctx 来源 =
 * 最近一次 session_start（延迟 handler 无 ctx 入参）；首个 session_start 前到达 =
 * method_unavailable 明确失败。同执行体断言形态：同一布景下命令路与桥接路的
 * notify 调用序列逐项一致（文案 + 级别）。
 */
import { describe, expect, it, vi } from "vitest";

// 共享 mock 布景（widget 桩 + pi-ai / exec-skills 桩）：先于被 mock 模块加载
import "./test-setup-mocks";

// exitPlanMode 走真实现（同执行体断言的被测本体）；registerPlanTool 桩（本文件不测工具面）
vi.mock("../tool.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../tool.js")>();
	return { ...actual, registerPlanTool: vi.fn() };
});

import { installDeferredMethods } from "@zhushanwen/extension-protocol/host-bridge";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import planExtension from "../index.js";

type DeferredHandler = (params: unknown, signal: AbortSignal) => unknown;

/** 活跃 plan 态 entry（planning 格——reconstructPlanState 直读 isActive/state）。 */
function activePlanEntry(): Record<string, unknown> {
	return {
		type: "custom",
		customType: "plan-state",
		data: {
			isActive: true,
			state: "planning",
			planFilePath: "/p/plan.md",
			requirement: "r",
			templateName: "",
			skills: [],
			docs: [],
		},
	};
}

/**
 * 装配生产组合根（planExtension）：捕获 session_start hook 与 /plan 命令注册。
 * 命令路（同执行体对拍基准）直接驱动捕获到的 handler。
 */
function setup(entries: unknown[]) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const pi = {
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => {
			handlers.set(event, handler);
		}),
		registerCommand: vi.fn((name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
			commands.set(name, def);
		}),
		sendMessage: vi.fn(),
		setActiveTools: vi.fn(),
		getActiveTools: vi.fn(() => ["read", "bash", "grep"]),
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI;

	planExtension(pi);
	return {
		sessionStart: handlers.get("session_start")!,
		planCommand: commands.get("plan")!,
		appendEntry: pi.appendEntry as ReturnType<typeof vi.fn>,
		setActiveTools: pi.setActiveTools as ReturnType<typeof vi.fn>,
	};
}

function makeCtx(entries: unknown[]): ExtensionContext {
	return {
		sessionManager: {
			getSessionId: () => "test-session",
			getLeafId: () => null,
			getEntries: () => entries,
		},
		ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn(), theme: { fg: (_t: string, text: string) => text } },
	} as unknown as ExtensionContext;
}

/** 从 fake channel 取出延迟 handler（host-bridge installDeferredMethods 同款消费面）。 */
function flushDeferred(method: string): { owner: string; handler: DeferredHandler } {
	const registerMethod = vi.fn(() => () => {});
	installDeferredMethods({ registerMethod } as never);
	const call = registerMethod.mock.calls.find((entry) => entry[1] === method);
	expect(call, `${method} deferred method must be registered`).toBeDefined();
	return { owner: call?.[0] as string, handler: call?.[2] as DeferredHandler };
}

describe("plan.abort deferred method（Host Bridge provider，与 /plan abort 命令同执行体）", () => {
	it("注册在 goal 名下；首个 session_start 前到达 → method_unavailable 明确失败（不静默吞）", () => {
		setup([]); // 全新工厂调用：latestAbortCtx 尚为 undefined（session_start 未跑）
		const { owner, handler } = flushDeferred("plan.abort");
		expect(owner).toBe("goal");
		expect(() => handler({}, new AbortController().signal)).toThrowError(
			expect.objectContaining({ code: "method_unavailable" }),
		);
	});

	it("idle 格：桥接与命令路 notify 序列逐项一致（同文案同级别）+ 幂等退出无副作用", async () => {
		// 命令路基准
		const a = setup([]);
		const ctxA = makeCtx([]);
		await a.planCommand.handler("abort", ctxA);
		// 桥接路（session_start 注入 ctx 后直调延迟 handler）
		const b = setup([]);
		const ctxB = makeCtx([]);
		await b.sessionStart({ type: "session_start" }, ctxB);
		const { handler } = flushDeferred("plan.abort");

		expect(handler({}, new AbortController().signal)).toEqual({ aborted: true });
		expect(ctxB.ui.notify).toHaveBeenCalledWith("No active plan mode.", "warning");
		expect((ctxB.ui.notify as ReturnType<typeof vi.fn>).mock.calls).toEqual(
			(ctxA.ui.notify as ReturnType<typeof vi.fn>).mock.calls,
		);
		// idle 格幂等退出（D-B1-1 检查极性）：不落盘、无快照不动工具集——与命令路同款
		expect(b.appendEntry).not.toHaveBeenCalled();
		expect(b.setActiveTools).not.toHaveBeenCalled();
	});

	it("活跃格：桥接退出成功（'Plan mode aborted.' info + 转移落盘），notify 序列与命令路一致", async () => {
		const entries = [activePlanEntry()];
		const a = setup(entries);
		const ctxA = makeCtx(entries);
		await a.planCommand.handler("abort", ctxA);

		const b = setup(entries);
		const ctxB = makeCtx(entries);
		await b.sessionStart({ type: "session_start" }, ctxB);
		const { handler } = flushDeferred("plan.abort");

		expect(handler({}, new AbortController().signal)).toEqual({ aborted: true });
		expect(ctxB.ui.notify).toHaveBeenCalledWith("Plan mode aborted.", "info");
		expect((ctxB.ui.notify as ReturnType<typeof vi.fn>).mock.calls).toEqual(
			(ctxA.ui.notify as ReturnType<typeof vi.fn>).mock.calls,
		);
		// exit 链动作清单照命令路执行：转移落盘（resetPlanState persist）
		expect(b.appendEntry).toHaveBeenCalled();
	});
});
