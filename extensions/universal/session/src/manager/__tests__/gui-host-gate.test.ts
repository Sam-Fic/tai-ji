/**
 * 9 个宿主编排工具的 GUI 宿主门测试（W5 case-session-gui-host-gate-01）：
 * - 非 GUI 宿主（env TAIJI_AGENT_EXT_LOG 未置位 或 ctx.mode !== 'rpc'）：9 工具 execute 一律
 *   明确报「requires the taiji GUI host」，且不发起任何 marker select 通道调用（不挂起、
 *   不回显假回包）
 * - GUI 宿主（env=1 + mode='rpc'）：放行（select 通道照常调用）
 * - session_start 重启收尾（watch 重开经 marker 通道）：非 GUI 宿主跳过（不发起通道调用）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_MANAGER_MARKER } from "@zhushanwen/extension-protocol";
import { TAIJI_GUI_HOST_ENV } from "@zhushanwen/pi-ext-kit/guards";

import registerExtension from "../index.ts";

const NINE_TOOLS: Array<[string, Record<string, unknown>]> = [
	["create_managed_session", { cwd: "/tmp" }],
	["set_session_model", { model: "deepseek/deepseek-v4-pro" }],
	["send_to_session", { sessionId: "s1", prompt: "hi" }],
	["read_session_history", { sessionId: "s1" }],
	["list_sessions", {}],
	["get_session_status", { sessionId: "s1" }],
	["abort_session", { sessionId: "s1" }],
	["archive_session", { sessionId: "s1" }],
	["delete_session", { sessionId: "s1" }],
];

type GateHarness = {
	registered: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
	handlers: Record<string, (event: unknown, ctx: unknown) => unknown>;
	selectMock: ReturnType<typeof vi.fn>;
	ctx: Record<string, unknown>;
};

function createHarness(ctxPatch: Record<string, unknown>): GateHarness {
	const registered: GateHarness["registered"] = [];
	const handlers: GateHarness["handlers"] = {};
	const selectMock = vi.fn().mockResolvedValue('{"ok":true}');
	registerExtension({
		registerTool: (t: GateHarness["registered"][number]) => registered.push(t),
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers[event] = handler;
		},
		events: { emit: () => {} },
		appendEntry: () => {},
		getAllTools: vi.fn(() => []),
		setActiveTools: vi.fn(),
	} as never);
	const ctx: Record<string, unknown> = {
		mode: "rpc",
		hasUI: true,
		ui: { select: selectMock },
		sessionManager: { getEntries: () => [], getSessionId: () => "parent-1" },
		...ctxPatch,
	};
	return { registered, handlers, selectMock, ctx };
}

function toolOf(h: GateHarness, name: string): { name: string; execute: (...args: unknown[]) => Promise<unknown> } {
	const t = h.registered.find((x) => x.name === name);
	if (!t) throw new Error(`tool not registered: ${name}`);
	return t;
}

describe("9 个宿主编排工具的 GUI 宿主门（W5）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("非 GUI 宿主（env 未置位 + mode=rpc）：9 工具全部明确报错，零通道调用", async () => {
		vi.stubEnv(TAIJI_GUI_HOST_ENV, "");
		const h = createHarness({ mode: "rpc" });
		for (const [name, params] of NINE_TOOLS) {
			const tool = toolOf(h, name);
			await expect(tool.execute("call-1", params, undefined, undefined, h.ctx)).rejects.toThrow(
				`${name} requires the taiji GUI host (runtime marker channel unavailable; standalone pi has no marker responder)`,
			);
		}
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("非 GUI 宿主（env=1 但 mode=tui）：独立 pi TUI 同样被门拦（env 单腿不足）", async () => {
		vi.stubEnv(TAIJI_GUI_HOST_ENV, "1");
		const h = createHarness({ mode: "tui" });
		for (const [name, params] of NINE_TOOLS) {
			const tool = toolOf(h, name);
			await expect(tool.execute("call-1", params, undefined, undefined, h.ctx)).rejects.toThrow(
				/requires the taiji GUI host/,
			);
		}
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("GUI 宿主（env=1 + mode=rpc）：门放行，select 通道照常调用（SESSION_MANAGER_MARKER）", async () => {
		vi.stubEnv(TAIJI_GUI_HOST_ENV, "1");
		const h = createHarness({ mode: "rpc" });
		const tool = toolOf(h, "list_sessions");
		const result = (await tool.execute("call-1", {}, undefined, undefined, h.ctx)) as {
			content: Array<{ text: string }>;
		};
		expect(result.content[0].text).toBe('{"ok":true}');
		expect(h.selectMock).toHaveBeenCalledTimes(1);
		expect(h.selectMock.mock.calls[0][0]).toBe(SESSION_MANAGER_MARKER);
	});

	it("session_start 重启收尾（watch 重开）：非 GUI 宿主跳过，零 marker 通道调用", () => {
		vi.stubEnv(TAIJI_GUI_HOST_ENV, "");
		const entries = [
			{
				type: "custom",
				customType: "pending:register",
				data: { id: "sm-aaaaaaaa-0000-4000-8000-000000000001", type: "session", name: "Alpha", registeredAt: 1, sessionId: "parent-1" },
			},
		];
		const h = createHarness({
			mode: "tui",
			sessionManager: { getEntries: () => entries, getSessionId: () => "parent-1" },
		});
		const handler = h.handlers["session_start"];
		expect(typeof handler).toBe("function");
		handler?.({}, h.ctx);
		expect(h.selectMock).not.toHaveBeenCalled();
	});
});
