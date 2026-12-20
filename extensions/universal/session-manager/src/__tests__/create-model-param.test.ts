// create-model-param.test.ts — create_managed_session 的 `model` 参数接线 + 档位展开钩子
//
// 覆盖四层：① 协议载荷透传（payload.params.model）；② 前置校验在 select 通道往返
// **之前**拦掉未命中模型（不产生 runtime 调用、不创建会话）；③ 校验的数据源是
// ctx.modelRegistry（含聚合路由条目）；④ details.summary 折叠态带模型。
//
// 档位展开钩子（E14，原 tier-param.test.ts 并簇入本文件——同族最小 ctx harness）：
//   - create_managed_session：档位名在 validate 之前展开——validate（目录全等）与
//     toParams（resolveCreateLaunch / 协议 payload）读到的都是展开后串 + thinkingLevel
//     缺省（显式优先）；
//   - set_session_model：同钩子覆盖（provider/modelId 拆分入 payload）；
//   - 未定义档位名 → 档位门不终审透传 validate 否决（错误前置档位语境行）：零
//     select 调用、不创建会话（B21 断言形态保持）；
//   - 含 "/" 具体模型串透传（零行为变化回归锚）。
//
// 档位解析器经进程级槽注入假 resolver（session-manager 不依赖 subagent-core——生产形态
// 槽闭包由 subagent-core session_start 注册；快照语义由槽提供方测试锚定）。

import { afterEach, describe, it, expect, vi } from "vitest";
import { SESSION_MANAGER_MARKER } from "@zhushanwen/extension-protocol";
import { registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";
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

// ── 档位展开钩子（E14）harness ───────────────────────────────────────────────

const TIER_CATALOG = [
	{ provider: "mockllm", id: "mock-fast", reasoning: true },
	{ provider: "mockllm", id: "mock-deep", reasoning: true },
];

const TIERS = [
	{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
	{ id: "deep", model: "mockllm/mock-deep", thinkingLevel: "high" },
];

function createTierHarness() {
	const registered: Array<{ name: string; execute: Function }> = [];
	const selectMock = vi.fn().mockResolvedValue('{"sessionId":"s-new","modelId":"mockllm/mock-fast"}');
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
		modelRegistry: { getAvailable: () => TIER_CATALOG },
		sessionManager: { getSessionId: () => "caller-session-id" },
	};
	const tool = (name: string) => {
		const hit = registered.find((t) => t.name === name);
		if (!hit) throw new Error(`${name} not registered`);
		return hit;
	};
	return { selectMock, ctx, tool };
}

/** 进程级槽注入假 resolver：table 内命中返回 tier，否则 tier_not_found。 */
function registerTierResolverOver(table = TIERS) {
	registerModelTierResolver((raw) => {
		const hit = table.find((t) => t.id === raw);
		return hit === undefined
			? { kind: "error", code: "tier_not_found", message: "nope", availableTierIds: [] }
			: { kind: "tier", id: hit.id, model: hit.model, thinkingLevel: hit.thinkingLevel };
	});
}

afterEach(() => {
	// 进程级槽拆除（防跨文件泄漏；槽是 Symbol.for 全局单例）
	registerModelTierResolver(undefined);
});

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

describe("managed session 档位展开钩子（E14，validate 前单一钩子）", () => {
	it("create：档位名展开入 payload（model = provider/modelId + thinkingLevel 缺省）", async () => {
		registerTierResolverOver();
		const h = createTierHarness();
		await h.tool("create_managed_session").execute(
			"call-1",
			{ cwd: "/work", model: "fast" },
			undefined,
			undefined,
			h.ctx,
		);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.params.model).toBe("mockllm/mock-fast");
		expect(payload.params.thinkingLevel).toBe("medium");
	});

	it("create：调用方显式 thinkingLevel 优先于档位自带值", async () => {
		registerTierResolverOver();
		const h = createTierHarness();
		await h.tool("create_managed_session").execute(
			"call-1",
			{ cwd: "/work", model: "fast", thinkingLevel: "low" },
			undefined,
			undefined,
			h.ctx,
		);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.params.thinkingLevel).toBe("low");
	});

	it("set_session_model：档位名展开 → payload provider/modelId 拆分按展开值", async () => {
		registerTierResolverOver();
		const h = createTierHarness();
		h.selectMock.mockResolvedValue('{"model":"mock-deep","thinkingLevel":"high"}');
		await h.tool("set_session_model").execute(
			"call-2",
			{ model: "deep" },
			undefined,
			undefined,
			h.ctx,
		);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.params.provider).toBe("mockllm");
		expect(payload.params.modelId).toBe("mock-deep");
		expect(payload.params.thinkingLevel).toBe("high");
	});

	it("未定义档位名 → 档位门不终审透传 validate 否决：前置档位语境行 + available 清单，零通道往返（B21）", async () => {
		// miss 态 params 零改动，validate（assertModelAvailable 目录全等）终审否决；
		// 错误前置 tierMissHintLine 语境行——仍先于通道往返（零 select 调用，不创建会话）。
		registerModelTierResolver((raw) => {
			const hit = TIERS.find((t) => t.id === raw);
			return hit === undefined
				? {
					kind: "error",
					code: "tier_not_found",
					message: 'model "nope" is not a model tier of this session. Available tiers: deep, fast.',
					availableTierIds: ["deep", "fast"],
				}
				: { kind: "tier", id: hit.id, model: hit.model, thinkingLevel: hit.thinkingLevel };
		});
		const h = createTierHarness();
		let message = "";
		try {
			await h.tool("create_managed_session").execute(
				"call-3",
				{ cwd: "/work", model: "nope" },
				undefined,
				undefined,
				h.ctx,
			);
			expect.unreachable("expected execute to reject");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message.startsWith('model-tiers: "nope" is not a tier of this session')).toBe(true);
		expect(message).toContain("Available tiers: deep, fast");
		expect(message).toContain("is not an available model");
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("含 \"/\" 具体模型串透传（钩子零介入，回归锚）", async () => {
		registerModelTierResolver(() => {
			throw new Error("resolver must not be consulted for concrete refs");
		});
		const h = createTierHarness();
		await h.tool("create_managed_session").execute(
			"call-4",
			{ cwd: "/work", model: "mockllm/mock-deep" },
			undefined,
			undefined,
			h.ctx,
		);
		const payload = JSON.parse(h.selectMock.mock.calls[0][1][0]);
		expect(payload.params.model).toBe("mockllm/mock-deep");
	});

	it("展开后串不在目录 → validate 失败错误前置溯源行（C-P1：tier 名钉回错误头部）", async () => {
		// 档位表展开到目录外模型（mock-ghost）：validate（assertModelAvailable 全等）失败，
		// 修后错误首行为 `tier "ghost" → "mockllm/mock-ghost"`，归因链闭合。
		registerModelTierResolver((raw) =>
			raw === "ghost"
				? { kind: "tier" as const, id: "ghost", model: "mockllm/mock-ghost", thinkingLevel: "low" }
				: { kind: "error" as const, code: "tier_not_found" as const, message: "nope", availableTierIds: [] },
		);
		const h = createTierHarness();
		let message = "";
		try {
			await h.tool("create_managed_session").execute(
				"call-5",
				{ cwd: "/work", model: "ghost" },
				undefined,
				undefined,
				h.ctx,
			);
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message.startsWith('tier "ghost" → "mockllm/mock-ghost"')).toBe(true);
		expect(message).toContain("is not an available model");
		expect(h.selectMock).not.toHaveBeenCalled();
	});
});
