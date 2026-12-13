/**
 * /subagent-model 单注册点的两域分流（card-07-A2）。
 *
 * 背景（缺陷形态）：生产入口曾把 /subagent-model 注册两次——pi loader 的 commands.set
 * 是后写覆盖，workflow2 版 handler 会把 recordId（聊天域）载荷当畸形丢弃，GUI 收不到
 * 结果文件只能等通道超时。现在唯一注册点在 workflow2/commands.ts：runId 分支本地处理
 * （引擎 setModel + 派发侧覆盖），recordId 与一切畸形载荷委托
 * interface/command/subagent-model.ts（record 域与错误 envelope 的单实现）。
 *
 * 断言面 = 通道对外可观察行为：结果文件（runtime 网关读侧契约）与 notify 回执。
 * 不断言内部分流函数——两分支的差异必须由「文件落在哪张 scope / 哪条 error code」证伪。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentModelSwitchResultsDir } from "@zhushanwen/subagent-core";

import {
	_resetWorkflow2AssemblyForTest,
	assembleWorkflow2,
	bindRootSessionId,
	bindWorkflow2Factory,
} from "../engine-assembly.ts";
import { registerWorkflow2Commands } from "../commands.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** 捕获 registerCommand 的 fake pi（loader 语义：同名后写覆盖，故 Map 即生效面）。 */
function captureCommands(): { pi: ExtensionAPI; commands: Map<string, CommandHandler> } {
	const commands = new Map<string, CommandHandler>();
	const pi = {
		registerCommand: (name: string, opts: { handler: CommandHandler }) => {
			commands.set(name, opts.handler);
		},
		on: () => {
			/* no-op */
		},
		appendEntry: () => {
			/* no-op */
		},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	return { pi, commands };
}

function fakeCtx(mode: "rpc" | "tui", notify: (text: string, type: string) => void): ExtensionCommandContext {
	return {
		mode,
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
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	rmSync(resultsDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("/subagent-model 单注册点两域分流", () => {
	it("recordId（聊天域）载荷委托 record 域单实现并落结果文件（不再被当畸形丢弃）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);
		const handler = commands.get("subagent-model");
		expect(handler).toBeDefined();

		const notifies: string[] = [];
		await handler!(
			JSON.stringify({ requestId: "req-record-1", recordId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx("rpc", (text, type) => notifies.push(`${type}:${text}`)),
		);

		const envelope = readEnvelope("req-record-1");
		expect(envelope).toBeDefined();
		// 未装配 Service → record 域单实现的 fail-closed 回执（而不是 invalid JSON 误判）。
		expect(envelope?.scope).toBe("error");
		expect((envelope?.error as { code?: string }).code).toBe("subagent_runtime_not_ready");

		// runId 分支未介入：没有 engine not assembled / root session id not bound 文案。
		const message = String((envelope?.error as { message?: string }).message ?? "");
		expect(message).not.toMatch(/root session id not bound/);
	});

	it("非 rpc 模式保持 GUI 通道守卫（TUI 手敲只给指引提示，不落回执）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);
		const handler = commands.get("subagent-model")!;

		const notifies: string[] = [];
		await handler(
			JSON.stringify({ requestId: "req-tui-1", recordId: "rec-1", provider: "p", modelId: "m" }),
			fakeCtx("tui", (text, type) => notifies.push(`${type}:${text}`)),
		);

		expect(notifies.some((n) => n.startsWith("warning:") && n.includes("internal taiji GUI channel"))).toBe(true);
		expect(readEnvelope("req-tui-1")).toBeUndefined();
	});

	it("runId 载荷在引擎装配前也写出错误信封（回执不依赖引擎可用性）", async () => {
		const { pi, commands } = captureCommands();
		registerWorkflow2Commands(pi);

		await commands.get("subagent-model")!(
			JSON.stringify({ requestId: "req-run-preassembly", runId: "wf2-1797174961944-bb57f5fb0c5c", provider: "p", modelId: "m" }),
			fakeCtx("rpc", () => {}),
		);

		const envelope = readEnvelope("req-run-preassembly");
		expect(envelope?.scope).toBe("error");
		// 注册即装配引擎，但 rootSessionId 要等 session_start——错误面来自引擎未就绪。
		expect(String((envelope?.error as { message?: string }).message ?? "")).toMatch(/root session id not bound|engine not assembled yet/);
	});

	it("runId 载荷由 workflow2 分支本地处理（错误 envelope 来自引擎，不落 record 域）", async () => {
		const { pi, commands } = captureCommands();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		bindRootSessionId(fakeCtx("rpc", () => {}));
		registerWorkflow2Commands(pi);

		const notifies: string[] = [];
		await commands.get("subagent-model")!(
			JSON.stringify({ requestId: "req-run-1", runId: "wf2-1797174961944-bb57f5fb0c5c", provider: "p", modelId: "m" }),
			fakeCtx("rpc", (text, type) => notifies.push(`${type}:${text}`)),
		);

		const envelope = readEnvelope("req-run-1");
		expect(envelope?.scope).toBe("error");
		const code = (envelope?.error as { code?: string }).code;
		// 引擎侧拒绝（未知名 run），而不是 record 域的 subagent_runtime_not_ready。
		expect(code).toBeDefined();
		expect(code).not.toBe("subagent_runtime_not_ready");
		expect(notifies.some((n) => n.startsWith("error:"))).toBe(true);
	});
});
