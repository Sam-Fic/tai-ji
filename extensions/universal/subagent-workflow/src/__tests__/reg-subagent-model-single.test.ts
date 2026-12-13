/**
 * 组合根注册面：/subagent-model 单注册（card-07-A2 回归锚）。
 *
 * pi loader 对同名命令是 `extension.commands.set(name, …)` 后写覆盖。组合根曾同时调用
 * registerSubagentModelCommand 与 workflow2 的注册，结果后写的 workflow2 版把 recordId
 * 分支挤掉。本用例直接驱动生产组合根（default export），按 loader 的覆盖语义取生效
 * handler，断言两点：注册恰好一次；生效 handler 能处理 recordId 载荷并落结果文件。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentModelSwitchResultsDir } from "@zhushanwen/subagent-core";

import { _resetWorkflow2AssemblyForTest } from "../workflow2/engine-assembly.ts";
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
