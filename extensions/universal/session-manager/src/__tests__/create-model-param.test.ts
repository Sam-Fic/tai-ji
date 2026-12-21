// create-model-param.test.ts — model 参数接线家族（create_managed_session + set_session_model）
//
// 两个工具共用四象限模型/档位解析（AGENTS 约定同族），接线测试同居一文件：
// ① create_managed_session：协议载荷透传（payload.params.model）+ 前置校验在 select
//    通道往返**之前**拦掉未命中模型（不产生 runtime 调用、不创建会话）+ 校验数据源
//    是 ctx.modelRegistry（含聚合路由条目）+ details.summary 折叠态带模型；
// ② set_session_model：四象限解析产物进 wire（provider/modelId 拆分 + 档位餡制）/
//    sessionId 缺省 = 发起会话自己 / 目录全等校验零 runtime 往返 / 回包摘要读回生效值。
// 两工具 ctx 消费面不同，各自保留本地 harness（合桶会改 create 无 model 时的继承语义）。

import { describe, it, expect, vi } from "vitest";
import { SESSION_MANAGER_MARKER } from "@zhushanwen/extension-protocol";
import registerExtension from "../index.ts";

const CATALOG = [
	{ provider: "deepseek", id: "deepseek-v4-pro" },
	{ provider: "aggregation", id: "route-3" },
];

/** 带 modelRegistry 的 harness（ctx 最小面 = registerSessionTool execute 实际消费的成员）。 */
function createHarness() {
	const registered: Array<{ name: string; execute: Function }> = [];
	const selectMock = vi.fn().mockResolvedValue('{"sessionId":"s1","modelId":"deepseek/deepseek-v4-pro"}');
	const pi = {
		registerTool: (tool: { name: string; execute: Function }) => registered.push(tool),
		on: vi.fn(),
		getAllTools: vi.fn(() => []),
		setActiveTools: vi.fn(),
	};
	registerExtension(pi as never);
	const ctx = {
		mode: "rpc" as const,
		hasUI: true,
		ui: { select: selectMock },
		modelRegistry: { getAvailable: () => CATALOG },
	};
	return { registered, selectMock, ctx };
}

function createTool(harness: ReturnType<typeof createHarness>) {
	const tool = harness.registered.find((t) => t.name === "create_managed_session");
	if (!tool) throw new Error("create_managed_session not registered");
	return tool;
}

describe("create_managed_session model 参数", () => {
	it("model 进 payload.params（协议 additive 字段透传）", async () => {
		const h = createHarness();
		await createTool(h).execute(
			"call-1",
			{ cwd: "/work", model: "deepseek/deepseek-v4-pro" },
			undefined,
			undefined,
			h.ctx,
		);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.action).toBe("create");
		expect(payload.params.model).toBe("deepseek/deepseek-v4-pro");
		expect(payload.params.cwd).toBe("/work");
		// marker 通道语义不变（validate 前置不改变传输面）
		expect(h.selectMock.mock.calls[0][0]).toBe(SESSION_MANAGER_MARKER);
	});

	it("不传 model → payload.params.model 缺省（旧行为逐字节一致）", async () => {
		const h = createHarness();
		await createTool(h).execute("call-1", { cwd: "/work" }, undefined, undefined, h.ctx);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.params.model).toBeUndefined();
		expect("model" in payload.params).toBe(false);
	});

	it("聚合路由条目放行（ctx.modelRegistry 含 registerVirtualModel 条目）", async () => {
		const h = createHarness();
		await createTool(h).execute(
			"call-1",
			{ cwd: "/work", model: "aggregation/route-3" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(h.selectMock).toHaveBeenCalledTimes(1);
	});

	it("未命中模型 → throw 且零 runtime 往返（创建前拦截，不建会话）", async () => {
		const h = createHarness();
		await expect(
			createTool(h).execute(
				"call-1",
				{ cwd: "/work", model: "deepseek/ds-pro" },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow(/is not an available model/);
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("大小写不符 → throw（不放行 pi 模糊引擎可解析的歧义值）", async () => {
		const h = createHarness();
		await expect(
			createTool(h).execute(
				"call-1",
				{ cwd: "/work", model: "DeepSeek/deepseek-v4-pro" },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow(/is not an available model/);
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("ctx 无 modelRegistry（旧 harness / 宿主未提供）→ fail-open 不阻断创建", async () => {
		const h = createHarness();
		const bareCtx = { mode: "rpc" as const, hasUI: true, ui: { select: h.selectMock } };
		await createTool(h).execute(
			"call-1",
			{ cwd: "/work", model: "deepseek/ds-pro" },
			undefined,
			undefined,
			bareCtx as never,
		);
		expect(h.selectMock).toHaveBeenCalledTimes(1);
	});

	it("details.summary 折叠态带模型（GUI 对话流与 pi TUI 同源消费）", async () => {
		const h = createHarness();
		const result = await createTool(h).execute(
			"call-1",
			{ cwd: "/work", label: "research", model: "deepseek/deepseek-v4-pro" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(result.details?.summary).toBe('Created session "research" · deepseek/deepseek-v4-pro');
	});

	it("无 model 时 summary 形态不变（回归锚）", async () => {
		const h = createHarness();
		const result = await createTool(h).execute("call-1", { cwd: "/work" }, undefined, undefined, h.ctx);
		expect(result.details?.summary).toBe("Created session s1");
	});
});

// ── set_session_model（自 set-session-model.test.ts 并入，2026-12 同族收口）──────

const SET_MODEL_CATALOG = [
	{ provider: "deepseek", id: "deepseek-v4-pro", reasoning: true, thinkingLevelMap: { low: 1, high: 2 } },
	{ provider: "anthropic", id: "claude-sonnet-5", reasoning: true },
	{ provider: "plain", id: "no-reasoning", reasoning: false },
	{ provider: "aggregation", id: "route-3", reasoning: true, thinkingLevelMap: { max: "max" } },
];

function setModelHarness(reply = '{"sessionId":"parent-1","model":"deepseek/deepseek-v4-pro","thinkingLevel":"high"}') {
	const registered: Array<{ name: string; execute: Function }> = [];
	const selectMock = vi.fn().mockResolvedValue(reply);
	const pi = {
		registerTool: (tool: { name: string; execute: Function }) => registered.push(tool),
		on: vi.fn(),
		getAllTools: vi.fn(() => []),
		setActiveTools: vi.fn(),
	};
	registerExtension(pi as never);
	const ctx = {
		mode: "rpc" as const,
		hasUI: true,
		ui: { select: selectMock },
		modelRegistry: { getAvailable: () => SET_MODEL_CATALOG },
		model: SET_MODEL_CATALOG[0],
		thinkingLevel: "low",
		sessionManager: { getSessionId: () => "parent-1" },
	};
	return { registered, selectMock, ctx };
}

function setModelTool(h: ReturnType<typeof setModelHarness>) {
	const tool = h.registered.find((t) => t.name === "set_session_model");
	if (!tool) throw new Error("set_session_model not registered");
	return tool;
}

describe("set_session_model", () => {
	it("sessionId 缺省 = 发起会话自己；model 拆成 provider/modelId；缺省档位 = 该模型最高可用档", async () => {
		const h = setModelHarness();
		await setModelTool(h).execute("call-1", { model: "deepseek/deepseek-v4-pro" }, undefined, undefined, h.ctx);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.action).toBe("setModel");
		expect(payload.params).toEqual({
			sessionId: "parent-1",
			provider: "deepseek",
			modelId: "deepseek-v4-pro",
			// map 存在但只声明 low/high → off..high 全支持，最高 = high
			thinkingLevel: "high",
		});
	});

	it("显式 sessionId → 原样进 wire", async () => {
		const h = setModelHarness();
		await setModelTool(h).execute(
			"call-1",
			{ sessionId: "s-target", model: "anthropic/claude-sonnet-5", thinkingLevel: "medium" },
			undefined,
			undefined,
			h.ctx,
		);
		const params = JSON.parse(h.selectMock.mock.calls[0][1][0]).params;
		expect(params.sessionId).toBe("s-target");
		expect(params.provider).toBe("anthropic");
		expect(params.thinkingLevel).toBe("medium");
	});

	it("不可用档位 → 餡到该模型最高可用档（不报错、不换模型）", async () => {
		const h = setModelHarness();
		await setModelTool(h).execute(
			"call-1",
			{ model: "deepseek/deepseek-v4-pro", thinkingLevel: "max" },
			undefined,
			undefined,
			h.ctx,
		);
		const params = JSON.parse(h.selectMock.mock.calls[0][1][0]).params;
		expect(params.modelId).toBe("deepseek-v4-pro");
		expect(params.thinkingLevel).toBe("high");
	});

	it("非 reasoning 模型 → 档位恒 off", async () => {
		const h = setModelHarness();
		await setModelTool(h).execute(
			"call-1",
			{ model: "plain/no-reasoning", thinkingLevel: "high" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(JSON.parse(h.selectMock.mock.calls[0][1][0]).params.thinkingLevel).toBe("off");
	});

	it("聚合路由条目（provider id 含 '/' 也不切片）→ 按目录条目拆字段", async () => {
		const h = setModelHarness();
		await setModelTool(h).execute("call-1", { model: "aggregation/route-3" }, undefined, undefined, h.ctx);
		const params = JSON.parse(h.selectMock.mock.calls[0][1][0]).params;
		expect(params.provider).toBe("aggregation");
		expect(params.modelId).toBe("route-3");
		expect(params.thinkingLevel).toBe("max");
	});

	it("未知模型 → throw 且零 runtime 往返（写操作不产生半态）", async () => {
		const h = setModelHarness();
		await expect(
			setModelTool(h).execute("call-1", { model: "deepseek/ds-pro" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/is not an available model/);
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("details.summary 读回生效值（不拿请求值冒充）", async () => {
		const h = setModelHarness('{"sessionId":"s2","model":"deepseek/deepseek-v4-pro","thinkingLevel":"high"}');
		const result = await setModelTool(h).execute(
			"call-1",
			{ sessionId: "s2", model: "deepseek/deepseek-v4-pro" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(result.details?.summary).toContain("deepseek/deepseek-v4-pro");
		expect(result.details?.summary).toContain("thinking high");
	});
});
