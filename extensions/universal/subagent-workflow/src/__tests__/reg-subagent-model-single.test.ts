/**
 * model 域组合根测试（card-07，原 model-select-hook.test.ts 并簇，test-growth file
 * ratchet——断言逐字保留仅搬运）：
 * - 注册面（A2 回归锚）：/subagent-model 单注册。pi loader 对同名命令是
 *   `extension.commands.set(name, …)` 后写覆盖。组合根曾同时调用
 *   registerSubagentModelCommand 与 workflow2 的注册，结果后写的 workflow2 版把
 *   recordId 分支挤掉。本用例直接驱动生产组合根（default export），按 loader 的
 *   覆盖语义取生效 handler，断言两点：注册恰好一次；生效 handler 能处理 recordId
 *   载荷并落结果文件。
 * - 挂点行为面（A1）：model_select 挂点切模型刷新 ModelConfigService 主模型缓存。
 *   api.md 声明：主 agent 切模型时刷新缓存，供未显式传 model 的后续派发继承。该
 *   挂点曾随旧 workflow 域退役变成零 importer 死代码——本段锁行为面（事件 →
 *   setCtxModel），注册面（组合根恰好注册一次）由上方 A2 用例锁定。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, getSubagentModelSwitchResultsDir, setModelConfigService } from "@zhushanwen/subagent-core";

import { _resetWorkflow2AssemblyForTest } from "../workflow2/engine-assembly.ts";
import { setupModelEvents } from "../model-events.ts";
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

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	rmSync(getSubagentModelSwitchResultsDir(ROOT_SESSION_ID), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

// ═══ model_select 挂点行为面（原 model-select-hook.test.ts 并簇）═══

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

afterEach(() => {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
});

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

describe("组合根 /subagent-model 注册面", () => {
	it("只注册一次，且生效 handler 处理 recordId（聊天域）载荷", async () => {
		const { pi, registrations, events } = createMockPi();
		subagentsExtension(pi);

		const modelCommands = registrations.filter((r) => r.name === "subagent-model");
		expect(modelCommands).toHaveLength(1);

		// card-07-A1：主 agent 切模型的缓存刷新挂点必须有一次且仅一次注册。
		expect(events.filter((e) => e === "model_select")).toHaveLength(1);

		// loader 语义：同名后写覆盖——生效 handler 即最后一次注册。
		const effective = modelCommands[modelCommands.length - 1].handler;
		await effective(
			JSON.stringify({ requestId: "req-entry-1", recordId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx(),
		);

		const envelopePath = join(getSubagentModelSwitchResultsDir(ROOT_SESSION_ID), "req-entry-1.json");
		expect(existsSync(envelopePath)).toBe(true);
		const envelope = JSON.parse(readFileSync(envelopePath, "utf8")) as {
			scope?: string;
			error?: { code?: string };
		};
		expect(envelope.scope).toBe("error");
		// 未装配 Service → record 域单实现的 fail-closed 回执。
		expect(envelope.error?.code).toBe("subagent_runtime_not_ready");
	});
});
