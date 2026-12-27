// tool-execute.test.ts — U5-A2: each tool's execute calls ctx.ui.select with SESSION_MANAGER_MARKER + JSON payload

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	isNoAskActive,
	NO_ASK_INTERCEPT_GUIDANCE,
	NO_ASK_INTERCEPT_TEXT,
	NO_ASK_SLOT_KEY,
	SESSION_MANAGER_MARKER,
} from "@zhushanwen/extension-protocol";
import { TAIJI_GUI_HOST_ENV } from "@zhushanwen/pi-ext-kit/guards";
import registerExtension from "../index.ts";

/** Capture registered tools and provide a mock ctx.ui.select. */
function createHarness() {
	// W5 宿主门 env 腿（TAIJI_AGENT_EXT_LOG=1）——见 helpers/extension-harness.ts 同注
	vi.stubEnv(TAIJI_GUI_HOST_ENV, "1");
	const registered: Array<{ name: string; execute: Function }> = [];
	const selectMock = vi.fn().mockResolvedValue('{"ok":true}');
	const pi = {
		registerTool: (tool: { name: string; execute: Function }) => registered.push(tool),
		on: vi.fn(),
		getAllTools: vi.fn(() => []),
		setActiveTools: vi.fn(),
	};
	const ctx = {
		mode: "rpc" as const,
		hasUI: true,
		ui: { select: selectMock },
	};
	registerExtension(pi as never);
	return { registered, selectMock, ctx };
}

describe("U5-A2 tool-execute", () => {
	let harness: ReturnType<typeof createHarness>;

	beforeEach(() => {
		harness = createHarness();
	});

	it.each([
		["create_managed_session", "create", { cwd: "/tmp" }],
		["send_to_session", "send", { sessionId: "s1", prompt: "hello" }],
		["read_session_history", "history", { sessionId: "s1" }],
		["list_sessions", "list", {}],
		["get_session_status", "status", { sessionId: "s1" }],
		["abort_session", "abort", { sessionId: "s1" }],
	])('tool "%s" calls select with action="%s"', async (toolName, expectedAction, params) => {
		const tool = harness.registered.find((t) => t.name === toolName)!;
		harness.selectMock.mockClear();
		harness.selectMock.mockResolvedValue('{"ok":true}');

		await tool.execute("call-1", params, undefined, undefined, harness.ctx);

		expect(harness.selectMock).toHaveBeenCalledTimes(1);
		const [marker, options, opts] = harness.selectMock.mock.calls[0];
		// first arg = SESSION_MANAGER_MARKER
		expect(marker).toBe(SESSION_MANAGER_MARKER);
		// second arg = string array with JSON payload containing action
		expect(Array.isArray(options)).toBe(true);
		expect(options).toHaveLength(1);
		const payload = JSON.parse(options[0]);
		expect(payload.action).toBe(expectedAction);
		// third arg: timeout 不传（ADR-0122 无包内挂死兜底，全 action 无 timer 长挂）
		expect(opts).toHaveProperty("timeout", undefined);
	});

	it("create_managed_session includes cwd and label in payload.params", async () => {
		const tool = harness.registered.find((t) => t.name === "create_managed_session")!;
		harness.selectMock.mockResolvedValue('{"sessionId":"s1"}');
		await tool.execute("call-1", { cwd: "/work", label: "test" }, undefined, undefined, harness.ctx);
		const payload = JSON.parse(harness.selectMock.mock.calls[0][1][0]);
		expect(payload.params.cwd).toBe("/work");
		expect(payload.params.label).toBe("test");
	});

	it("send_to_session includes sessionId and prompt in payload.params", async () => {
		const tool = harness.registered.find((t) => t.name === "send_to_session")!;
		harness.selectMock.mockResolvedValue('{"queued":true}');
		await tool.execute("call-1", { sessionId: "s1", prompt: "hi" }, undefined, undefined, harness.ctx);
		const payload = JSON.parse(harness.selectMock.mock.calls[0][1][0]);
		expect(payload.params.sessionId).toBe("s1");
		expect(payload.params.prompt).toBe("hi");
	});

	it("read_session_history includes tailTurns in payload.params when provided", async () => {
		const tool = harness.registered.find((t) => t.name === "read_session_history")!;
		harness.selectMock.mockResolvedValue('{"messages":[]}');
		await tool.execute("call-1", { sessionId: "s1", tailTurns: 5 }, undefined, undefined, harness.ctx);
		const payload = JSON.parse(harness.selectMock.mock.calls[0][1][0]);
		expect(payload.params.tailTurns).toBe(5);
	});

	it("read_session_history omits tailTurns from payload.params when not provided", async () => {
		const tool = harness.registered.find((t) => t.name === "read_session_history")!;
		harness.selectMock.mockResolvedValue('{"messages":[]}');
		await tool.execute("call-1", { sessionId: "s1" }, undefined, undefined, harness.ctx);
		const payload = JSON.parse(harness.selectMock.mock.calls[0][1][0]);
		expect(payload.params.tailTurns).toBeUndefined();
	});

	it("select result is returned as text content", async () => {
		const tool = harness.registered.find((t) => t.name === "list_sessions")!;
		harness.selectMock.mockResolvedValue('{"sessions":[]}');
		const result = await tool.execute("call-1", {}, undefined, undefined, harness.ctx);
		expect(result.content).toHaveLength(1);
		expect(result.content[0].type).toBe("text");
		expect(result.content[0].text).toBe('{"sessions":[]}');
	});
});

// ── no-ask-intercept.test.ts 并入（test-growth files 并簇 2026-12-11）──
/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active);
}

afterEach(() => {
	vi.unstubAllEnvs();
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
});

const INTERCEPT_TEXT =
	`${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}\n` +
	"不可逆删除须由用户显式执行，全托管下不执行；如需收尾整理，改用可恢复的 archive_session。";

// ── ① 激活：delete_session 单点拦截 ────────────────────

describe("no-ask 激活：delete_session 拦截（E23/F20）", () => {
	it("激活 + delete_session → 固定文案正常返回（details.summary 置位），零 marker 通道触碰", async () => {
		setNoAsk(true);
		expect(isNoAskActive()).toBe(true);
		const { registered, selectMock, ctx } = createHarness();
		const tool = registered.find((t) => t.name === "delete_session")!;

		const res = await tool.execute("call-1", { sessionId: "s1" }, undefined, undefined, ctx);

		// 软拦截：正常返回（非 throw / 非 error——不进工具报错审计）
		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toBe(INTERCEPT_TEXT);
		expect(res.details).toEqual({ summary: NO_ASK_INTERCEPT_TEXT });
		// 拦截在 select 通道之前：机器 marker 应答通道零触碰（T21）
		expect(selectMock).not.toHaveBeenCalled();
	});
});

// ── ② 计划内不拦点：其余 7 工具不拦 ────────────────────

describe("no-ask 激活：其余 7 工具不拦（marker 应答通道零触碰例外）", () => {
	it.each([
		["create_managed_session", { cwd: "/tmp" }],
		["send_to_session", { sessionId: "s1", prompt: "hello" }],
		["read_session_history", { sessionId: "s1" }],
		["list_sessions", {}],
		["get_session_status", { sessionId: "s1" }],
		["abort_session", { sessionId: "s1" }],
		["archive_session", { sessionId: "s1" }],
	])('激活 + "%s" → 照常走 select 通道（非拦截形状）', async (toolName, params) => {
		setNoAsk(true);
		const { registered, selectMock, ctx } = createHarness();
		const tool = registered.find((t) => t.name === toolName)!;

		const res = await tool.execute("call-1", params, undefined, undefined, ctx);

		expect(res.content[0].text).not.toContain(NO_ASK_INTERCEPT_TEXT);
		expect(selectMock).toHaveBeenCalledTimes(1);
		const [marker, options] = selectMock.mock.calls[0];
		expect(marker).toBe(SESSION_MANAGER_MARKER);
		expect(JSON.parse(options[0]).action).not.toBe("delete");
	});
});

// ── ③ 非激活：delete_session 回落原 select 通道 ────────

describe("no-ask 非激活：delete_session 回落原路径（fail-open）", () => {
	it("slot 显式 false → delete_session 照常走 select 通道（payload action=delete）", async () => {
		setNoAsk(false);
		const { registered, selectMock, ctx } = createHarness();
		const tool = registered.find((t) => t.name === "delete_session")!;

		await tool.execute("call-1", { sessionId: "s1" }, undefined, undefined, ctx);

		expect(selectMock).toHaveBeenCalledTimes(1);
		const [marker, options] = selectMock.mock.calls[0];
		expect(marker).toBe(SESSION_MANAGER_MARKER);
		const payload = JSON.parse(options[0]);
		expect(payload.action).toBe("delete");
		expect(payload.params.sessionId).toBe("s1");
	});

	it("slot 缺席（goal 扩展被禁用）→ 同样 fail-open 走 select 通道", async () => {
		// 不注入 slot：isNoAskActive 读缺席 slot 且无 SUBAGENT env → false
		expect(isNoAskActive()).toBe(false);
		const { registered, selectMock, ctx } = createHarness();
		const tool = registered.find((t) => t.name === "delete_session")!;

		await tool.execute("call-1", { sessionId: "s1" }, undefined, undefined, ctx);

		expect(selectMock).toHaveBeenCalledTimes(1);
	});
});
