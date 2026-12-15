// set-session-model.test.ts — set_session_model 工具接线（2026-12）
//
// 覆盖：① 四象限解析产物进 wire（provider/modelId 拆分 + 档位钳制）；
// ② sessionId 缺省 = 发起会话自己；③ 目录全等校验在通道往返之前（零 runtime 调用）；
// ④ 回包摘要读回生效值。

import { describe, it, expect, vi } from "vitest";
import registerExtension from "../index.ts";

const CATALOG = [
	{ provider: "deepseek", id: "deepseek-v4-pro", reasoning: true, thinkingLevelMap: { low: 1, high: 2 } },
	{ provider: "anthropic", id: "claude-sonnet-5", reasoning: true },
	{ provider: "plain", id: "no-reasoning", reasoning: false },
	{ provider: "aggregation", id: "route-3", reasoning: true, thinkingLevelMap: { max: "max" } },
];

function createHarness(reply = '{"sessionId":"parent-1","model":"deepseek/deepseek-v4-pro","thinkingLevel":"high"}') {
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
		modelRegistry: { getAvailable: () => CATALOG },
		model: CATALOG[0],
		thinkingLevel: "low",
		sessionManager: { getSessionId: () => "parent-1" },
	};
	return { registered, selectMock, ctx };
}

function setModelTool(h: ReturnType<typeof createHarness>) {
	const tool = h.registered.find((t) => t.name === "set_session_model");
	if (!tool) throw new Error("set_session_model not registered");
	return tool;
}

describe("set_session_model", () => {
	it("sessionId 缺省 = 发起会话自己；model 拆成 provider/modelId；缺省档位 = 该模型最高可用档", async () => {
		const h = createHarness();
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
		const h = createHarness();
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

	it("不可用档位 → 钳到该模型最高可用档（不报错、不换模型）", async () => {
		const h = createHarness();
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
		const h = createHarness();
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
		const h = createHarness();
		await setModelTool(h).execute("call-1", { model: "aggregation/route-3" }, undefined, undefined, h.ctx);
		const params = JSON.parse(h.selectMock.mock.calls[0][1][0]).params;
		expect(params.provider).toBe("aggregation");
		expect(params.modelId).toBe("route-3");
		expect(params.thinkingLevel).toBe("max");
	});

	it("未知模型 → throw 且零 runtime 往返（写操作不产生半态）", async () => {
		const h = createHarness();
		await expect(
			setModelTool(h).execute("call-1", { model: "deepseek/ds-pro" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/is not an available model/);
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("details.summary 读回生效值（不拿请求值冒充）", async () => {
		const h = createHarness('{"sessionId":"s2","model":"deepseek/deepseek-v4-pro","thinkingLevel":"high"}');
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
