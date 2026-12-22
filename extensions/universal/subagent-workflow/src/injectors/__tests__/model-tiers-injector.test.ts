// model-tiers-injector.test.ts —— 派发模型档位注入段（E15）壳侧行为锁。
//
// 渲染算法（排序/转义/空表空串）由 core injection-render 的 formatModelTierList 契约
// 测试单源（packages/subagent-core/.../model-tiers.test.ts），本文件只锁壳侧接线面：
// before_agent_start 现读 → 快照发布（C-P8 会话分键 / E4 同一份读结果）→ 注入三态
// （有表注入 / 空表省略 / invalid 省略且带摘要日志）/ 异常吞掉不阻断 turn。mock 相
// 容：单侧 mock @zhushanwen/pi-extension-logger 与 barrel 的 readEffectiveModelTiers /
// getModelConfigService 两个 IO/槽符号，formatModelTierList 走真实现（注入段格式即
// 生产渲染路径）。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelTierTable, ModelTierTableRead } from "@zhushanwen/extension-protocol/model-tiers";
import { setupModelTierListInjector } from "../model-tiers-injector.ts";
import { createMockPi, type CapturedHandlers } from "./helpers/injector-test-mocks.ts";

// ── 稳定 spy（vi.hoisted 保证 vi.mock 工厂惰性执行时引用就位）──
const spies = vi.hoisted(() => ({
	readTiers: vi.fn<() => ModelTierTableRead>(),
	getModelConfigService: vi.fn<() => unknown>(),
	logError: vi.fn<(message: string, data?: unknown) => void>(),
}));

vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => ({
		debug: () => {
			/* no-op */
		},
		info: () => {
			/* no-op */
		},
		warn: () => {
			/* no-op */
		},
		error: spies.logError,
	}),
}));

// barrel partial mock：只覆写注入器消费的两个 IO/槽符号，渲染函数保真。
vi.mock("@zhushanwen/subagent-core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/subagent-core")>();
	return {
		...actual,
		readEffectiveModelTiers: spies.readTiers as unknown as typeof actual.readEffectiveModelTiers,
		getModelConfigService:
			spies.getModelConfigService as unknown as typeof actual.getModelConfigService,
	};
});

const SID = "a1b2c3d4-0000-4000-8000-000000000001";

type Handler = (event: { systemPrompt: string }, ctx: unknown) => Promise<unknown>;

function callHandler(): Handler {
	const handlers: CapturedHandlers = {};
	setupModelTierListInjector(createMockPi(handlers) as unknown as Parameters<typeof setupModelTierListInjector>[0]);
	const handler = handlers.beforeAgentStart;
	if (!handler) throw new Error("before_agent_start handler not registered");
	return (event, ctx) => handler(event, ctx);
}

/** 会话 ctx（注入器只读 ctx.sessionManager.getSessionId()）。 */
function ctxFor(sid: string): unknown {
	return { sessionManager: { getSessionId: () => sid } };
}

const okRead = (tiers: ModelTierTable[]): ModelTierTableRead => ({
	status: "ok",
	source: "global",
	table: { version: 1, tiers },
});

beforeEach(() => {
	spies.readTiers.mockReset();
	spies.getModelConfigService.mockReset();
	spies.logError.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("setupModelTierListInjector（<available_model_tiers> 注入段）", () => {
	it("ok 表 → 注入段追加到 systemPrompt 尾部（段 tag + 条目模板 + guide 在场，码点序）", async () => {
		const read = okRead([
			{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
			{ id: "deep", model: "mockllm/mock-deep" },
		]);
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });

		const handler = callHandler();
		const result = (await handler({ systemPrompt: "BASE" }, ctxFor(SID))) as { systemPrompt: string };

		expect(result.systemPrompt.startsWith("BASE")).toBe(true);
		expect(result.systemPrompt).toContain("<available_model_tiers>");
		expect(result.systemPrompt).toContain("<tier><id>deep</id><model>mockllm/mock-deep</model></tier>");
		expect(result.systemPrompt).toContain(
			"<tier><id>fast</id><model>mockllm/mock-fast</model><thinkingLevel>medium</thinkingLevel></tier>",
		);
		// 段内条目按 id 码点序（渲染走 core 真实现的生产路径）
		expect(result.systemPrompt.indexOf("<id>deep</id>")).toBeLessThan(result.systemPrompt.indexOf("<id>fast</id>"));
		expect(result.systemPrompt).toContain("The following model tiers are defined for this session.");
	});

	it("现读参数 = (事件会话 id, getAgentDir())；快照发布同会话分键且为同一份读结果（C-P8 / E4）", async () => {
		const read = okRead([{ id: "fast", model: "mockllm/mock-fast" }]);
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });

		await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(spies.readTiers).toHaveBeenCalledWith(SID, getAgentDir());
		expect(setRunTierTable).toHaveBeenCalledTimes(1);
		expect(setRunTierTable).toHaveBeenCalledWith(SID, read);
		// E4 同源：发布的快照就是现读返回的同一引用（注入段与派发解析构造性一致）
		expect(setRunTierTable.mock.calls[0]?.[1]).toBe(read);
	});

	it("快照发布按事件会话分键：同进程切会话各发各的（C-P8）", async () => {
		const read = okRead([{ id: "fast", model: "mockllm/mock-fast" }]);
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });
		const handler = callHandler();

		await handler({ systemPrompt: "A" }, ctxFor(SID));
		const otherSid = "b2c3d4e5-0000-4000-8000-000000000002";
		await handler({ systemPrompt: "B" }, ctxFor(otherSid));

		expect(setRunTierTable).toHaveBeenNthCalledWith(1, SID, read);
		expect(setRunTierTable).toHaveBeenNthCalledWith(2, otherSid, read);
	});

	it("empty 三态 → 段省略（undefined），快照仍发布（快照空 = 合法形态，B22）", async () => {
		const read: ModelTierTableRead = { status: "empty", source: "none" };
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });

		const result = await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(result).toBeUndefined();
		expect(setRunTierTable).toHaveBeenCalledWith(SID, read);
	});

	it("ok 表 tiers 为空数组 → 同款省略 + 快照发布（空表 = 清空档位的合法保存态）", async () => {
		const read = okRead([]);
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });

		const result = await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(result).toBeUndefined();
		expect(setRunTierTable).toHaveBeenCalledWith(SID, read);
	});

	it("invalid → 段省略 + error 日志带损坏摘要 + invalid 快照发布（B9：解析侧见同一份损坏事实）", async () => {
		const read: ModelTierTableRead = {
			status: "invalid",
			source: "global",
			path: "/agent/dir/model-tiers.json",
			reason: 'tiers[0].model "foo" must be a "provider/modelId" ref',
		};
		spies.readTiers.mockReturnValue(read);
		const setRunTierTable = vi.fn();
		spies.getModelConfigService.mockReturnValue({ setRunTierTable });

		const result = await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(result).toBeUndefined();
		expect(setRunTierTable).toHaveBeenCalledWith(SID, read);
		expect(spies.logError).toHaveBeenCalledTimes(1);
		const [message, data] = spies.logError.mock.calls[0]!;
		expect(String(message)).toContain("tier table invalid");
		expect(data).toMatchObject({
			source: "global",
			path: "/agent/dir/model-tiers.json",
			// 摘要词形：`<字段路径>: rejected (valueLen=<N>) <尾串>`（C-P11 同构出口）；
			// valueLen = 解引号后的被拒值长度（3 = foo）
			reason: 'tiers[0].model: rejected (valueLen=3) must be a "provider/modelId" ref',
		});
	});

	it("invalid reason 非「被拒字段」词形 → 摘要原样透传（正则不命中不捏造）", async () => {
		const rawReason = "unexpected token at position 0";
		spies.readTiers.mockReturnValue({
			status: "invalid",
			source: "session",
			path: "/x/model-tiers.json",
			reason: rawReason,
		});

		await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(spies.logError.mock.calls[0]?.[1]).toMatchObject({ reason: rawReason });
	});

	it("invalid reason 字面量含非法转义 → valueLen 降级为字面量长度（rejectedValueLen catch 分支）", async () => {
		// 字面量 "bad\qesc"：JSON.parse 因非法转义 throw → 摘要取字面量本身长度（8 字符 + 2 引号 = 10）
		spies.readTiers.mockReturnValue({
			status: "invalid",
			source: "global",
			path: "/x/model-tiers.json",
			reason: 'tiers[0].model "bad\\qesc" must be a "provider/modelId" ref',
		});

		await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(spies.logError.mock.calls[0]?.[1]).toMatchObject({
			reason: 'tiers[0].model: rejected (valueLen=10) must be a "provider/modelId" ref',
		});
	});

	it("service 未装配（槽为 null）→ 注入照常（可选链短路，注入不依赖快照消费方在场）", async () => {
		spies.readTiers.mockReturnValue(okRead([{ id: "fast", model: "mockllm/mock-fast" }]));
		spies.getModelConfigService.mockReturnValue(null);

		const result = (await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID))) as { systemPrompt: string };

		expect(result.systemPrompt).toContain("<available_model_tiers>");
	});

	it("现读异常吞掉记日志，不阻断 agent turn（injector 范式契约）", async () => {
		spies.readTiers.mockImplementation(() => {
			throw new Error("tier read boom");
		});

		const result = await callHandler()({ systemPrompt: "BASE" }, ctxFor(SID));

		expect(result).toBeUndefined();
		expect(spies.logError).toHaveBeenCalledTimes(1);
		const [message, data] = spies.logError.mock.calls[0]!;
		expect(String(message)).toContain("before_agent_start failed");
		expect(data).toMatchObject({ reason: "tier read boom" });
	});
});
