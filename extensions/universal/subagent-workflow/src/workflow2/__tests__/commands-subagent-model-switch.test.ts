// commands-subagent-model-switch.test.ts — /subagent-model runId 域成功链路补支（mock 型单测）。
//
// commands-subagent-model.test.ts 已锁错误信封两分支；本文件补齐剩余分支：
// setModel 成功 → workflow-run scope 信封 + 派发侧 override 登记 / override 登记
// 抛错的留痕臂 / ui 通知通道缺席的兜底臂 / 畸形 JSON 分流 delegate。
// 引擎边界经装配槽注入 fake；双 Service 经 setModelConfigService 注入。
//
// 独立 sid：同 worker 并行文件用不同 sid（测试间无共享状态纪律）。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentModelSwitchResultsDir, GLOBAL_SLOT_KEYS, setModelConfigService } from "@zhushanwen/subagent-core";

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { registerWorkflow2Commands } from "../commands.ts";

const ROOT_SESSION_ID = "05e60dd3-b02a-4b9c-a3e5-9904f2c6d133";
const RUN_ID = "wf2-1797174961944-a1b2c3d4e5f6";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** 重置模型 Service 单例槽（setter 不接受 null，测试清理用 Symbol 直写）。 */
function resetModelServiceSlot(): void {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
}

function captureHandler(): CommandHandler {
	const commands = new Map<string, CommandHandler>();
	const pi = {
		registerCommand: (name: string, opts: { handler?: CommandHandler }) => {
			commands.set(name, opts.handler as CommandHandler);
		},
	} as unknown as ExtensionAPI;
	processSlot().assembly = {
		engine: { setModel: vi.fn(async () => {}) } as never,
		rootSessionId: ROOT_SESSION_ID,
	};
	registerWorkflow2Commands(pi);
	const handler = commands.get("subagent-model");
	if (handler === undefined) throw new Error("subagent-model handler not registered");
	return handler;
}

function fakeCtx(notify: (text: string, type: string) => void): ExtensionCommandContext {
	return {
		mode: "rpc",
		ui: { notify },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
}

function resultsDir(): string {
	return getSubagentModelSwitchResultsDir(ROOT_SESSION_ID);
}

function readEnvelope(requestId: string): Record<string, unknown> | undefined {
	const path = join(resultsDir(), `${requestId}.json`);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	resetModelServiceSlot();
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	resetModelServiceSlot();
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("/subagent-model runId 域成功链路", () => {
	it("setModel 成功：workflow-run scope 信封 + notify ok 回执 + 引擎 5 参调用", async () => {
		const handler = captureHandler();
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-1", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			fakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);

		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).toHaveBeenCalledWith(ROOT_SESSION_ID, RUN_ID, "p1", "m1", undefined);

		const envelope = readEnvelope("req-model-1");
		expect(envelope?.scope).toBe("workflow-run");
		const aggregate = envelope?.aggregate as {
			members: Array<{ runId: string; state: string; effectiveModel: { provider: string; modelId: string } }>;
			failures: unknown[];
			summary: string;
		};
		expect(aggregate.members).toHaveLength(1);
		expect(aggregate.members[0]).toMatchObject({
			runId: RUN_ID,
			state: "switched",
			effectiveModel: { provider: "p1", modelId: "m1" },
		});
		expect(aggregate.failures).toEqual([]);
		expect(aggregate.summary).toContain("workflow run");
		expect(notifies).toEqual([`info:Model switch applied (request req-model-1).`]);
	});

	it("thinkingLevel 透传：引擎第 5 参 + 信封 effectiveThinkingLevel", async () => {
		const handler = captureHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-2", runId: RUN_ID, provider: "p1", modelId: "m1", thinkingLevel: "high" }),
			fakeCtx(() => {}),
		);
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).toHaveBeenCalledWith(ROOT_SESSION_ID, RUN_ID, "p1", "m1", "high");
		const aggregate = (readEnvelope("req-model-2")?.aggregate ?? {}) as {
			members: Array<{ effectiveThinkingLevel?: string }>;
		};
		expect(aggregate.members[0]?.effectiveThinkingLevel).toBe("high");
	});

	it("派发侧 override 登记：ModelConfigService.setModelOverride 收到覆盖值", async () => {
		const handler = captureHandler();
		const setModelOverride = vi.fn();
		setModelConfigService({ setModelOverride } as never);
		await handler(
			JSON.stringify({ requestId: "req-model-3", runId: RUN_ID, provider: "p1", modelId: "m1", thinkingLevel: "low" }),
			fakeCtx(() => {}),
		);
		expect(setModelOverride).toHaveBeenCalledTimes(1);
		const [runId, override] = setModelOverride.mock.calls[0] as [string, Record<string, unknown>];
		expect(runId).toBe(RUN_ID);
		expect(override.ref).toEqual({ provider: "p1", modelId: "m1" });
		expect(override.thinkingLevel).toBe("low");
		expect(typeof override.setAt).toBe("number");
	});

	it("override 登记抛错 → 留痕不冒泡（切换已记录，信封仍是成功域）", async () => {
		const handler = captureHandler();
		const setModelOverride = vi.fn(() => {
			throw new Error("override registry busy");
		});
		setModelConfigService({ setModelOverride } as never);
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-4", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			fakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);
		expect(readEnvelope("req-model-4")?.scope).toBe("workflow-run");
		expect(notifies).toEqual(["info:Model switch applied (request req-model-4)."]);
	});

	it("ui 通知通道缺席（notify 抛错）→ 信封已落盘，留痕不冒泡", async () => {
		const handler = captureHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-5", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			fakeCtx(() => {
				throw new Error("ui channel gone");
			}),
		);
		expect(readEnvelope("req-model-5")?.scope).toBe("workflow-run");
	});

	it("runId 形态非法 → invalid_params 错误信封（runId 域入口校验，引擎零触碰）", async () => {
		const handler = captureHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-7", runId: "not-a-wf2-id", provider: "p1", modelId: "m1" }),
			fakeCtx(() => {}),
		);
		const envelope = readEnvelope("req-model-7");
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("invalid_params");
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
	});

	it("provider/modelId 缺失 → delegate 分流（record 域单实现自验并落错误信封，引擎零触碰）", async () => {
		const handler = captureHandler();
		await handler(
			JSON.stringify({ requestId: "req-model-8", runId: RUN_ID }),
			fakeCtx(() => {}),
		);
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
		// delegate 通道的 record 域单实现按自身协议校验（缺 provider → invalid_payload），
		// 信封键同用 requestId——runId 域未介入
		const envelope = readEnvelope("req-model-8");
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("invalid_payload");
	});

	it("信箱目录被文件占据 → 信封写失败留痕不冒泡，回执照发", async () => {
		const handler = captureHandler();
		mkdirSync(dirname(resultsDir()), { recursive: true });
		writeFileSync(resultsDir(), "occupied");
		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-model-9", runId: RUN_ID, provider: "p1", modelId: "m1" }),
			fakeCtx((text, type) => notifies.push(`${type}:${text}`)),
		);
		expect(notifies).toEqual(["info:Model switch applied (request req-model-9)."]);
		expect(existsSync(join(resultsDir(), "req-model-9.json"))).toBe(false);
	});

	it("畸形 JSON 载荷 → delegate 分流（不进 runId 域，引擎零触碰）", async () => {
		const handler = captureHandler();
		await handler("{oops-not-json", fakeCtx(() => {}));
		// delegate 通道消费畸形载荷（record 域单实现 own 校验）；runId 域未介入：
		// 引擎 setModel 未被调，模型切换信箱也不落 runId 域信封。
		const engine = processSlot().assembly?.engine as { setModel: ReturnType<typeof vi.fn> };
		expect(engine.setModel).not.toHaveBeenCalled();
		expect(readEnvelope(RUN_ID)).toBeUndefined();
	});
});
