/**
 * card-07 回归锚：/subagent-model 组合根注册面 + model_select 挂点行为。
 *
 * - A2 注册面（原 reg-subagent-model-single.test.ts）：pi loader 对同名命令是
 *   `extension.commands.set(name, …)` 后写覆盖。组合根曾同时调用
 *   registerSubagentModelCommand 与 workflow 域的注册，结果后写的 workflow 版把 subagentId
 *   分支挤掉。用例直接驱动生产组合根（default export），按 loader 的覆盖语义取生效
 *   handler，断言两点：注册恰好一次；生效 handler 能处理 subagentId 载荷并落结果文件。
 * - A1 行为面（原 model-select-hook.test.ts 并入，test-growth files 棘轮）：主 agent
 *   切模型时刷新 ModelConfigService 主模型缓存，供未显式传 model 的后续派发继承；
 *   该挂点曾随旧 workflow 域退役变成零 importer 死代码。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentModelSwitchResultsDir, GLOBAL_SLOT_KEYS, setModelConfigService } from "@zhushanwen/subagent-core";
import { installDeferredMethods } from "@zhushanwen/extension-protocol/host-bridge";

import { setupModelEvents } from "../model-events.ts";
import { _resetWorkflowNextAssemblyForTest } from "../workflow/assembly-slot.ts";
import subagentsExtension from "../index.ts";

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => "/home/user/.pi/agent",
}));

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

type Registration = { name: string; handler: CommandHandler };

function createMockPi(): { pi: ExtensionAPI; registrations: Registration[]; events: string[] } {
	const registrations: Registration[] = [];
	const events: string[] = [];
	const noop = (): void => {
		/* no-op */
	};
	const pi = {
		on: (event: string) => {
			events.push(event);
		},
		registerTool: noop,
		registerCommand: (name: string, opts: { handler: CommandHandler }) => {
			registrations.push({ name, handler: opts.handler });
		},
		registerMessageRenderer: noop,
		appendEntry: noop,
		sendMessage: noop,
		events: { emit: noop, on: noop },
	} as unknown as ExtensionAPI;
	return { pi, registrations, events };
}

function fakeCtx(): ExtensionCommandContext {
	return {
		mode: "rpc",
		ui: { notify: () => {} },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
}

// 数据根 per-file 私有（唯一 tmp 目录 + env 注入）：本文件与 commands-subagent-model 等
// 兄弟文件共用缺省 TAIJI_AGENT_DATA_DIR 根时，并发 worker 对同一信箱目录的
// beforeEach/afterEach 递归删会与本用例「写 → existsSync 断言」窗口竞速（目录被
// 旁路清走 → 假红；getEngineDataDir 每次调用重读 env，stub 即全链生效）。
// 唯一名经 mkdirSync 而非 mkdtemp：本用例是组合根注册面的 mock 型单测（信封写入经
// 生产 writeAtomicFileSync 落私有 tmp，无真文件系统协作场景），保持默认档收集。
let root: string;

beforeEach(() => {
	root = mkdirSync(join(tmpdir(), `reg-subagent-model-${randomUUID()}`), { recursive: true });
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", root);
	_resetWorkflowNextAssemblyForTest();
});

afterEach(() => {
	_resetWorkflowNextAssemblyForTest();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	// A1 行为面槽位清理由此统一承载（原 model-select-hook.test.ts 的顶层 afterEach 并入）。
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
});

describe("组合根 /subagent-model 注册面", () => {
	it("只注册一次，且生效 handler 处理 subagentId（聊天域）载荷", async () => {
		const { pi, registrations, events } = createMockPi();
		subagentsExtension(pi);

		const modelCommands = registrations.filter((r) => r.name === "subagent-model");
		expect(modelCommands).toHaveLength(1);

		// card-07-A1：主 agent 切模型的缓存刷新挂点必须有一次且仅一次注册。
		expect(events.filter((e) => e === "model_select")).toHaveLength(1);

		// loader 语义：同名后写覆盖——生效 handler 即最后一次注册。
		const effective = modelCommands[modelCommands.length - 1].handler;
		await effective(
			JSON.stringify({ requestId: "req-entry-1", subagentId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx(),
		);

		const envelopePath = join(getSubagentModelSwitchResultsDir(ROOT_SESSION_ID), "req-entry-1.json");
		expect(existsSync(envelopePath)).toBe(true);
		const envelope = JSON.parse(readFileSync(envelopePath, "utf8")) as {
			scope?: string;
			error?: { code?: string };
		};
		expect(envelope.scope).toBe("error");
		// 未装配 Service → 子代理域单实现的 fail-closed 回执。
		expect(envelope.error?.code).toBe("subagent_runtime_not_ready");
	});
});

// ── Host Bridge `subagent.model_set` 延迟方法（与命令同一执行体）──────────────
// 契约：桥接 params 直传解码后对象（同一 parsePayloadObject 解析面）；结果不落信箱
// 文件，直接作为桥接回执返回；域内失败（含校验型）落 scope:error envelope 随回执返回
//（真实 code 与命令路结果文件同形）；仅 requestId 缺失按 invalid_params 协议级失败抛出。
describe("Host Bridge subagent.model_set 延迟方法（与 /subagent-model 命令同执行体）", () => {
	/** 装配生产组合根并取出延迟 handler（host-bridge installDeferredMethods 同款消费面）。 */
	function flushDeferred(): (params: unknown, signal: AbortSignal) => Promise<unknown> {
		const { pi } = createMockPi();
		subagentsExtension(pi);
		const registerMethod = vi.fn(() => () => {});
		installDeferredMethods({ registerMethod } as never);
		const call = registerMethod.mock.calls.find((entry) => entry[1] === "subagent.model_set");
		expect(call, "subagent.model_set deferred method must be registered").toBeDefined();
		expect(call?.[0]).toBe("subagent-workflow");
		return call?.[2] as (params: unknown, signal: AbortSignal) => Promise<unknown>;
	}

	function bridgePayload(overrides?: Record<string, unknown>): Record<string, unknown> {
		return {
			requestId: "req-bridge-1",
			subagentId: "rec-1",
			provider: "p",
			modelId: "m",
			...overrides,
		};
	}

	it("注册在 subagent-workflow 名下；service 未装配 → subagent_runtime_not_ready envelope 直返（与命令路结果文件同 code），零文件", async () => {
		const handler = flushDeferred();

		const result = (await handler(bridgePayload(), new AbortController().signal)) as {
			scope?: string;
			error?: { code?: string };
		};
		expect(result.scope).toBe("error");
		// 与命令路 fail-closed 回执同一分型（service 未装配；见上方注册面用例的结果文件断言）
		expect(result.error?.code).toBe("subagent_runtime_not_ready");
		// 桥接路跳过结果文件（信箱目录零写入）
		expect(existsSync(join(getSubagentModelSwitchResultsDir(ROOT_SESSION_ID), "req-bridge-1.json"))).toBe(false);
	});

	it("字段校验失败（缺 subagentId）：invalid_payload envelope 直返（真实 code 透传，零文件）", async () => {
		const handler = flushDeferred();

		const result = (await handler(
			bridgePayload({ subagentId: undefined }),
			new AbortController().signal,
		)) as { scope?: string; error?: { code?: string; message?: string } };
		expect(result.scope).toBe("error");
		expect(result.error?.code).toBe("invalid_payload");
		expect(result.error?.message).toContain("subagentId");
		expect(existsSync(join(getSubagentModelSwitchResultsDir(ROOT_SESSION_ID), "req-bridge-1.json"))).toBe(false);
	});

	it("requestId 缺失（runtime 恒生成，缺 = 协议集成损坏）→ invalid_params 协议级失败", async () => {
		const handler = flushDeferred();

		await expect(handler({ subagentId: "rec-1", provider: "p", modelId: "m" }, new AbortController().signal)).rejects.toThrowError(
			expect.objectContaining({ code: "invalid_params" }),
		);
	});
});

type ModelSelectHandler = (event: { model: unknown }) => void;

function captureModelSelect(): { pi: ExtensionAPI; handlers: ModelSelectHandler[] } {
	const handlers: ModelSelectHandler[] = [];
	const pi = {
		on: (event: string, handler: ModelSelectHandler) => {
			if (event === "model_select") handlers.push(handler);
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

// ── card-07-A1：model_select 挂点行为（原 model-select-hook.test.ts 并入）──────

describe("model_select 挂点", () => {
	it("切模型事件刷新 ModelConfigService 主模型缓存", () => {
		const setCtxModel = vi.fn();
		setModelConfigService({ setCtxModel } as never);

		const { pi, handlers } = captureModelSelect();
		setupModelEvents(pi);
		expect(handlers).toHaveLength(1);

		const model = { provider: "p", id: "m" };
		handlers[0]({ model });
		expect(setCtxModel).toHaveBeenCalledTimes(1);
		expect(setCtxModel).toHaveBeenCalledWith(model);
	});

	it("service 未装配时降级为日志（不抛错，事件不阻断主流程）", () => {
		const { pi, handlers } = captureModelSelect();
		setupModelEvents(pi);
		expect(() => handlers[0]({ model: { provider: "p", id: "m" } })).not.toThrow();
	});
});
