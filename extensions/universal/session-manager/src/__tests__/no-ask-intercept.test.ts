// no-ask-intercept.test.ts — no-ask 全托管 delete_session 单点拦截（E23/F20）SDK 契约单测
//
// 不可逆删除的 USER-INITIATED ONLY 约束在无人值守下失去执行主体——激活时仅
// delete_session 被拦（固定中文文案正常返回：非 throw / 非 error，软拦截不进工具报错
// 审计），其余 7 工具不拦（机器 marker 应答通道零触碰，T21）；非激活回落原 select 通道。
//
// mock 型逻辑测试（TEST-STRATEGY 单测层）：slot 注入控制 isNoAskActive（globalThis
// Symbol slot；注入形态同 permission no-ask-gate.test.ts），marker select 全 mock，
// 不触碰 fs/network。

import { describe, expect, it, vi, afterEach } from "vitest";
import {
	isNoAskActive,
	NO_ASK_INTERCEPT_GUIDANCE,
	NO_ASK_INTERCEPT_TEXT,
	NO_ASK_SLOT_KEY,
	SESSION_MANAGER_MARKER,
} from "@zhushanwen/extension-protocol";
import registerExtension from "../index.ts";

/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active);
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
});

/** Capture registered tools and provide a mock ctx.ui.select（同 tool-execute.test.ts 布景）。 */
function createHarness() {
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
		["list_my_sessions", {}],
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
