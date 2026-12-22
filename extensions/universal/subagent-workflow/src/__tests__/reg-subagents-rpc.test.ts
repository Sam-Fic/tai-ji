/**
 * /subagents RPC 命令面（interface/command/subagents.ts）：taiji GUI 经 client.prompt
 * 短路扩展命令（不经主 agent LLM），handler 在 ctx.mode === "rpc" 分支按 action 分发。
 *
 * 覆盖面（recordId→subagentId 改名 + resolveRootSessionId→resolveMainSessionId 迁移
 * 波次的行为锚）：
 * - service 未就绪 → error notify 且零分发。
 * - cancel 三路：命中（scope:ok 回执 + info notify）/ 未命中（subagent_cancel_not_found
 *   回执 + warning notify）/ service 抛错（subagent_cancel_failed 回执，异常不上抛——
 *   prompt 通道不携带命令异常，renderer 依赖 rejection 回滚乐观翻边）。
 * - message 两路：成功（定向留痕 sendMessage + scope:ok 回执）/ 失败
 *   （subagent_message_failed 回执，零留痕——GUI 按 toast 错误重发）。
 * - start：成功留痕；missing-args / noop 的 usage 与兜底文案。
 * - getArgumentCompletions：cancel 第二级补全 + service 缺席 / 无记录 / 抛错降级。
 *
 * 替身策略：@zhushanwen/subagent-core 部分 mock——getSubagentMessageResultsDir /
 * writeAtomicFileSync 保留真实实现（回执文件断言走生产写路径）；getSubagentService /
 * messageHandler / startHandler 换替身（service 深依赖面 chatActions / execute / queries
 * 不在本文件被测面内）。数据根 per-file 私有（mkdirSync 唯一名 + env 注入，mock 型单测
 * 保持默认档收集，同 reg-subagent-model-single.test.ts 的并发隔离理由）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSubagentMessageResultsDir } from "@zhushanwen/subagent-core";
import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";

import { registerSubagentsCommand } from "../interface/command/subagents.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

/** 替身集中地（vi.hoisted：vi.mock 工厂提升后仍可引用）。 */
const mocks = vi.hoisted(() => {
	const state: { service: Record<string, unknown> | null } = { service: null };
	return {
		state,
		cancel: vi.fn((): boolean => true),
		collectRecords: vi.fn((): Array<Record<string, unknown>> => []),
		messageHandler: vi.fn(),
		startHandler: vi.fn(),
	};
});

vi.mock("@zhushanwen/subagent-core", async (importActual) => {
	const actual = await importActual<Record<string, unknown>>();
	return {
		...actual,
		getSubagentService: (): Record<string, unknown> | null => mocks.state.service,
		messageHandler: mocks.messageHandler,
		startHandler: mocks.startHandler,
	};
});

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
type CompletionsFn = (prefix: string) => unknown;

function createMockPi(): {
	pi: ExtensionAPI;
	handler: CommandHandler;
	completions: CompletionsFn;
	sendMessage: ReturnType<typeof vi.fn>;
} {
	const registrations: Array<{
		name: string;
		handler: CommandHandler;
		completions: CompletionsFn | undefined;
	}> = [];
	const sendMessage = vi.fn();
	const pi = {
		on: () => {},
		registerTool: () => {},
		registerCommand: (
			name: string,
			opts: { handler: CommandHandler; getArgumentCompletions?: CompletionsFn },
		) => {
			registrations.push({ name, handler: opts.handler, completions: opts.getArgumentCompletions });
		},
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage,
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	registerSubagentsCommand(pi);
	const cmd = registrations.find((r) => r.name === "subagents");
	if (!cmd) throw new Error("subagents command not registered");
	return { pi, handler: cmd.handler, completions: cmd.completions!, sendMessage };
}

/** notify 捕获 ctx（mode 缺省 rpc；isIdle 缺省 true = 留痕走立即 append 形态）。 */
function fakeCtx(opts: { mode?: string; notify?: ReturnType<typeof vi.fn> } = {}): ExtensionCommandContext {
	return {
		mode: opts.mode ?? "rpc",
		ui: { notify: opts.notify ?? vi.fn() },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
		isIdle: () => true,
	} as unknown as ExtensionCommandContext;
}

function envelopePath(requestId: string): string {
	return join(getSubagentMessageResultsDir(ROOT_SESSION_ID), `${requestId}.json`);
}

function readEnvelope(requestId: string): Record<string, unknown> {
	return JSON.parse(readFileSync(envelopePath(requestId), "utf8")) as Record<string, unknown>;
}

let root: string;

beforeEach(() => {
	root = mkdirSync(join(tmpdir(), `reg-subagents-${randomUUID()}`), { recursive: true });
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", root);
	mocks.cancel.mockReset().mockReturnValue(true);
	mocks.collectRecords.mockReset().mockReturnValue([]);
	mocks.messageHandler.mockReset().mockResolvedValue({ kind: "message", subagentId: "sub-2", slug: "coder" });
	mocks.startHandler.mockReset().mockResolvedValue({ kind: "bg", subagentId: "sub-3", slug: "writer" });
	mocks.state.service = { cancel: mocks.cancel, queries: { collectRecords: mocks.collectRecords } };
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("/subagents RPC 命令面", () => {
	it("service 未就绪 → error notify 且零 action 分发", async () => {
		mocks.state.service = null;
		const { handler } = createMockPi();
		const notify = vi.fn();
		await handler("cancel sub-1", fakeCtx({ notify }));
		expect(notify).toHaveBeenCalledWith("subagents execution runtime not ready (session not started)", "error");
		expect(mocks.cancel).not.toHaveBeenCalled();
	});

	it("cancel 命中：info notify + scope:ok 回执文件（成功也写回执，消费侧判回执缺失）", async () => {
		const { handler } = createMockPi();
		const notify = vi.fn();
		await handler("cancel sub-1 --req=req-ok-1", fakeCtx({ notify }));
		expect(mocks.cancel).toHaveBeenCalledWith("sub-1");
		expect(notify).toHaveBeenCalledWith("Cancelled subagent sub-1", "info");
		expect(existsSync(envelopePath("req-ok-1"))).toBe(true);
		expect(readEnvelope("req-ok-1")).toEqual({ scope: "ok" });
	});

	it("cancel 未命中：warning notify + subagent_cancel_not_found 回执（renderer 乐观翻边回滚依据）", async () => {
		mocks.cancel.mockReturnValue(false);
		const { handler } = createMockPi();
		const notify = vi.fn();
		await handler("cancel sub-404 --req=req-miss-1", fakeCtx({ notify }));
		expect(notify).toHaveBeenCalledWith("Subagent sub-404 not found or already finished", "warning");
		const envelope = readEnvelope("req-miss-1") as { scope: string; error: { code: string; message: string } };
		expect(envelope.scope).toBe("error");
		expect(envelope.error.code).toBe("subagent_cancel_not_found");
		expect(envelope.error.message).toContain("sub-404");
	});

	it("cancel 抛错（session_shutdown dispose 竞态）：subagent_cancel_failed 回执，异常不上抛", async () => {
		mocks.cancel.mockImplementation(() => {
			throw new Error("service disposed");
		});
		const { handler } = createMockPi();
		const notify = vi.fn();
		await expect(handler("cancel sub-1 --req=req-err-1", fakeCtx({ notify }))).resolves.toBeUndefined();
		const envelope = readEnvelope("req-err-1") as { scope: string; error: { code: string; message: string } };
		expect(envelope.scope).toBe("error");
		expect(envelope.error.code).toBe("subagent_cancel_failed");
		expect(envelope.error.message).toContain("service disposed");
	});

	it("message 成功：定向留痕 sendMessage（idle → 立即留痕形态）+ scope:ok 回执 + info notify", async () => {
		const { handler, sendMessage } = createMockPi();
		const notify = vi.fn();
		await handler("message sub-2 --req=req-msg-1 hello world", fakeCtx({ notify }));
		expect(mocks.messageHandler).toHaveBeenCalledTimes(1);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [payload, options] = sendMessage.mock.calls[0] as [Record<string, unknown>, unknown];
		expect(payload.customType).toBe(SUBAGENT_DIRECTIVE_CUSTOM_TYPE);
		expect(payload.content).toBe("hello world");
		expect(payload.display).toBe(false);
		expect(payload.details).toEqual({ subagentId: "sub-2", slug: "coder", direction: "user" });
		// idle → 不传 options（sendMessage 的 nextTurn 分流只在 streaming 时启用）
		expect(options).toBeUndefined();
		const envelope = readEnvelope("req-msg-1") as { scope: string; subagentId: string; slug: string };
		expect(envelope.scope).toBe("ok");
		expect(envelope.subagentId).toBe("sub-2");
		expect(envelope.slug).toBe("coder");
		expect(notify).toHaveBeenCalledWith("Message accepted to subagent coder (sub-2)", "info");
	});

	it("message 失败：subagent_message_failed 回执 + 零留痕（成功才留痕）", async () => {
		mocks.messageHandler.mockRejectedValue(new Error("not continuable"));
		const { handler, sendMessage } = createMockPi();
		const notify = vi.fn();
		await expect(handler("message sub-2 --req=req-msg-err-1 hello", fakeCtx({ notify }))).resolves.toBeUndefined();
		const envelope = readEnvelope("req-msg-err-1") as { scope: string; error: { code: string; message: string } };
		expect(envelope.scope).toBe("error");
		expect(envelope.error.code).toBe("subagent_message_failed");
		expect(envelope.error.message).toContain("not continuable");
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("start 成功：定向留痕 + info notify（detached 后台语义，无回执面）", async () => {
		const { handler, sendMessage } = createMockPi();
		const notify = vi.fn();
		await handler("start writer do the thing", fakeCtx({ notify }));
		expect(mocks.startHandler).toHaveBeenCalledTimes(1);
		const [service, input, signal] = mocks.startHandler.mock.calls[0] as unknown[];
		expect(service).toBe(mocks.state.service);
		expect(input).toEqual({ slug: "writer", task: "do the thing" });
		// RPC 命令无外层 AbortSignal（GUI 请求生命周期不映射到 subagent 取消）
		expect(signal).toBeUndefined();
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [payload] = sendMessage.mock.calls[0] as [Record<string, unknown>];
		expect(payload.details).toEqual({ subagentId: "sub-3", slug: "writer", direction: "user" });
		expect(payload.content).toBe("do the thing");
		expect(notify).toHaveBeenCalledWith("Started subagent writer (sub-3)", "info");
	});

	it("usage 兜底文案：missing-args 指明缺什么 + noop 兜底提示", async () => {
		const { handler } = createMockPi();
		const notify = vi.fn();
		const ctx = fakeCtx({ notify });
		await handler("cancel", ctx);
		await handler("message", ctx);
		await handler("message sub-1", ctx);
		await handler("start", ctx);
		await handler("start writer", ctx);
		await handler("", ctx);
		expect(notify).toHaveBeenCalledWith("Usage: /subagents cancel <id>", "warning");
		expect(notify).toHaveBeenCalledWith(
			"Usage: /subagents message <subagentId> <text> — subagentId is missing",
			"warning",
		);
		expect(notify).toHaveBeenCalledWith("Usage: /subagents message <subagentId> <text> — text is missing", "warning");
		expect(notify).toHaveBeenCalledWith("Usage: /subagents start <slug> <task> — slug is missing", "warning");
		expect(notify).toHaveBeenCalledWith("Usage: /subagents start <slug> <task> — task is missing", "warning");
		expect(notify).toHaveBeenCalledWith("View subagents in the composer task tray", "info");
		expect(mocks.messageHandler).not.toHaveBeenCalled();
		expect(mocks.startHandler).not.toHaveBeenCalled();
	});

	it("getArgumentCompletions：cancel 第二级补全当前 session 子代理 id", () => {
		mocks.collectRecords.mockReturnValue([{ id: "sub-9", agent: "agents/explorer.md", status: "running" }]);
		const { completions } = createMockPi();
		// 第二级触发条件 = parts.length ≥ 2（尾随空格被 filter(Boolean) 吃掉，不构成第二级）
		expect(completions("cancel sub")).toEqual([
			{ label: "sub-9", value: "sub-9", description: "explorer [running]" },
		]);
		// 第一级：cancel 动词补全
		expect(completions("can")).toEqual([
			{ label: "cancel", value: "cancel ", description: "Cancel a running subagent" },
		]);
	});

	it("getArgumentCompletions：无记录 / service 缺席 / collectRecords 抛错 → null 降级", () => {
		const { completions } = createMockPi();
		expect(completions("cancel sub")).toBeNull();
		mocks.state.service = null;
		expect(completions("cancel sub")).toBeNull();
		mocks.state.service = { cancel: mocks.cancel, queries: { collectRecords: mocks.collectRecords } };
		mocks.collectRecords.mockImplementation(() => {
			throw new Error("disposed");
		});
		expect(completions("cancel sub")).toBeNull();
	});
});
