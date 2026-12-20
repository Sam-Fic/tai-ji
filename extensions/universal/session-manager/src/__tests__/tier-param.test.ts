// tier-param.test.ts — registerSessionTool execute 的档位展开单一钩子（E14）。
//
// 覆盖面（harness 沿 create-model-param.test.ts 同款最小 ctx）：
//   - create_managed_session：档位名在 validate 之前展开——validate（目录全等）与
//     toParams（resolveCreateLaunch / 协议 payload）读到的都是展开后串 + thinkingLevel
//     缺省（显式优先）；
//   - set_session_model：同钩子覆盖（provider/modelId 拆分入 payload）；
//   - 未定义档位名 → throw tier_not_found（先于 validate 与通道往返：零 select 调用、
//     不创建会话，B21 断言形态）；
//   - 含 "/" 具体模型串透传（零行为变化回归锚）。
//
// 解析器经进程级槽注入假 resolver（session-manager 不依赖 subagent-core——生产形态
// 槽闭包由 subagent-core session_start 注册；快照语义由槽提供方测试锚定）。

import { afterEach, describe, expect, it, vi } from "vitest";
import { registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";
import registerExtension from "../index.ts";

const CATALOG = [
	{ provider: "mockllm", id: "mock-fast", reasoning: true },
	{ provider: "mockllm", id: "mock-deep", reasoning: true },
];

const TIERS = [
	{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
	{ id: "deep", model: "mockllm/mock-deep", thinkingLevel: "high" },
];

const okRead = () => ({
	status: "ok" as const,
	source: "global" as const,
	table: { version: 1 as const, tiers: TIERS },
});

function createHarness() {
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
		modelRegistry: { getAvailable: () => CATALOG },
		sessionManager: { getSessionId: () => "caller-session-id" },
	};
	const tool = (name: string) => {
		const hit = registered.find((t) => t.name === name);
		if (!hit) throw new Error(`${name} not registered`);
		return hit;
	};
	return { selectMock, ctx, tool };
}

afterEach(() => {
	// 进程级槽拆除（防跨文件泄漏；槽是 Symbol.for 全局单例）
	registerModelTierResolver(undefined);
});

describe("managed session 档位展开钩子（E14，validate 前单一钩子）", () => {
	it("create：档位名展开入 payload（model = provider/modelId + thinkingLevel 缺省）", async () => {
		registerModelTierResolver((raw) => {
			const hit = TIERS.find((t) => t.id === raw);
			return hit === undefined
				? { kind: "error", code: "tier_not_found", message: "nope", availableTierIds: [] }
				: { kind: "tier", id: hit.id, model: hit.model, thinkingLevel: hit.thinkingLevel };
		});
		const h = createHarness();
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
		registerModelTierResolver((raw) => {
			const hit = TIERS.find((t) => t.id === raw);
			return hit === undefined
				? { kind: "error", code: "tier_not_found", message: "nope", availableTierIds: [] }
				: { kind: "tier", id: hit.id, model: hit.model, thinkingLevel: hit.thinkingLevel };
		});
		const h = createHarness();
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
		registerModelTierResolver((raw) => {
			const hit = TIERS.find((t) => t.id === raw);
			return hit === undefined
				? { kind: "error", code: "tier_not_found", message: "nope", availableTierIds: [] }
				: { kind: "tier", id: hit.id, model: hit.model, thinkingLevel: hit.thinkingLevel };
		});
		const h = createHarness();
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

	it("未定义档位名 → throw tier_not_found 且零通道往返（不创建会话，B21）", async () => {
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
		const h = createHarness();
		await expect(
			h.tool("create_managed_session").execute(
				"call-3",
				{ cwd: "/work", model: "nope" },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow(/^tier_not_found: /);
		expect(h.selectMock).not.toHaveBeenCalled();
	});

	it("含 \"/\" 具体模型串透传（钩子零介入，回归锚）", async () => {
		registerModelTierResolver(() => {
			throw new Error("resolver must not be consulted for concrete refs");
		});
		const h = createHarness();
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
		const h = createHarness();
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
