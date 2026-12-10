// message-manage-tool.test.ts — message_manage 工具面行为锁（v13.1 E 档接线，波 2）。
//
// 覆盖：注册形态（snake_case 名 / deferred / 顶层 Object schema）+ execute 全链路
// （marker 通道载荷形状 = 嵌套 {action:'manage', params} / raw JSON 回执透传 /
// details.summary 分流）+ 失败纪律（channel error 与 error envelope 均 throw，
// extension-conventions「禁止错误成功模式」）。
// runtime 侧（MessageManageService 语义）由 runtime 包测试覆盖；本文件锁扩展侧契约。

import { describe, expect, it } from "vitest";

import { SESSION_MANAGER_MARKER } from "@zhushanwen/extension-protocol";

import { registerMessageManageTool } from "../message-manage-tool.ts";

/** 最小 pi 桩：只捕 registerTool（本工具零事件订阅）。 */
function stubPi() {
	const registered: Array<Record<string, unknown>> = [];
	const pi = {
		registerTool: (tool: Record<string, unknown>) => registered.push(tool),
	};
	registerMessageManageTool(pi as never);
	const tool = registered.find((t) => t.name === "message_manage");
	if (!tool) throw new Error("message_manage not registered");
	return tool;
}

/** 构造 ExtensionToolContext 最小桩：ui.select 可编程应答并记录调用入参。 */
function stubCtx(respond: (marker: string, payload: string) => string | undefined) {
	const calls: Array<{ marker: string; payload: string }> = [];
	const ctx = {
		mode: "rpc",
		hasUI: true,
		ui: {
			select: async (marker: string, options: string[]) => {
				calls.push({ marker, payload: options[0] ?? "" });
				return respond(marker, options[0] ?? "");
			},
		},
	};
	return { ctx: ctx as never, calls };
}

describe("message_manage tool", () => {
	it("注册形态：snake_case 名 + deferred + promptSnippet + 顶层 Object schema（action 必填枚举）", () => {
		const tool = stubPi();
		expect(tool.name).toBe("message_manage");
		expect(tool.exposure).toBe("deferred");
		expect(typeof tool.promptSnippet).toBe("string");
		const schema = tool.parameters as Record<string, unknown>;
		expect(schema.type).toBe("object");
		const props = schema.properties as Record<string, Record<string, unknown>>;
		expect(props.target).toBeDefined();
		expect(props.action).toBeDefined();
		// action 词表 = revoke/edit（协议 SessionManagerManageParams 同词表）
		const actionEnum = (props.action.enum ?? (props.action as { anyOf?: Array<{ enum?: string[] }> }).anyOf?.[0]?.enum) as string[] | undefined;
		expect(actionEnum).toEqual(["revoke", "edit"]);
		const required = schema.required as string[];
		expect(required).toEqual(expect.arrayContaining(["target", "action"]));
		expect(required).not.toContain("content");
	});

	it("execute 全链路：marker 通道载荷 = 嵌套 {action:'manage', params}，回执 raw 透传 + summary", async () => {
		const tool = stubPi();
		const { ctx, calls } = stubCtx(() =>
			JSON.stringify({ action: "revoked", layer: "pending", revoked: true, content: "hello" }),
		);
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<{ content: Array<{ type: string; text: string }>; details: { summary: string } }>;
		const result = await execute(
			"call-1",
			{ target: "sess-1", action: "revoke", content: "hello" },
			undefined,
			undefined,
			ctx,
		);
		// marker + 嵌套载荷（契约 SSOT：event-adapter 按 data.params 提取，扁平化丢 params）
		expect(calls).toHaveLength(1);
		expect(calls[0]!.marker).toBe(SESSION_MANAGER_MARKER);
		const payload = JSON.parse(calls[0]!.payload) as { action: string; params: Record<string, unknown> };
		expect(payload.action).toBe("manage");
		expect(payload.params).toEqual({ target: "sess-1", action: "revoke", content: "hello" });
		// 回执 raw 透传（模型可见 = runtime MessageManageReply 原样）+ summary 分流
		expect(result.content[0]?.text).toBe(
			JSON.stringify({ action: "revoked", layer: "pending", revoked: true, content: "hello" }),
		);
		expect(result.details?.summary).toContain("revoke on sess-1");
		expect(result.details?.summary).toContain("[pending]");
	});

	it("[F2/E1] execute 前置校验：edit 缺省/空串 content → throw，零通道往返（唯一对外入口最省一层）", async () => {
		const tool = stubPi();
		const { ctx, calls } = stubCtx(() => {
			throw new Error("channel must not be reached");
		});
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<never>;
		await expect(
			execute("call-3", { target: "sess-x", action: "edit", entryId: "e-1" }, undefined, undefined, ctx),
		).rejects.toThrow("requires non-empty");
		await expect(
			execute("call-4", { target: "sess-x", action: "edit", entryId: "e-1", content: "" }, undefined, undefined, ctx),
		).rejects.toThrow("requires non-empty");
		// 通道零调用（前置 throw 在 marker select 之前）
		expect(calls).toHaveLength(0);
		// revoke 不涉本门：无 content 也照常走通道
		const tool2 = stubPi();
		const { ctx: ctx2, calls: calls2 } = stubCtx(() =>
			JSON.stringify({ action: "revoked", layer: "pending", revoked: true, content: "hello" }),
		);
		const execute2 = tool2.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<unknown>;
		await execute2("call-5", { target: "sess-x", action: "revoke" }, undefined, undefined, ctx2);
		expect(calls2).toHaveLength(1);
	});

	it("execute：error envelope（无 revoked:false 标记的 {error}）→ throw（不伪装成功）", async () => {
		const tool = stubPi();
		const { ctx } = stubCtx(() => JSON.stringify({ error: "message manage is not available in this runtime", hint: "wiring" }));
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<never>;
		await expect(
			execute("call-2", { target: "sess-x", action: "edit", entryId: "e-1", content: "new" }, undefined, undefined, ctx),
		).rejects.toThrow("message manage is not available");
	});

	it("execute：服务失败回执 {revoked:false, error} → 结构化透传不 throw（api §2 回执表）", async () => {
		const tool = stubPi();
		const { ctx, calls } = stubCtx(() => JSON.stringify({ revoked: false, error: "no-target" }));
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<{ content: Array<{ text: string }>; details: { summary: string } }>;
		const result = await execute(
			"call-2b",
			{ target: "sess-x", action: "edit", entryId: "e-1", content: "new" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content[0]?.text).toBe(JSON.stringify({ revoked: false, error: "no-target" }));
		expect(result.details?.summary).toContain("failed (no-target)");
		expect(calls).toHaveLength(1);
	});

	it("execute：select 取消（resolve undefined）→ throw 通道错误文案（带恢复动作）", async () => {
		const tool = stubPi();
		const { ctx } = stubCtx(() => undefined);
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<never>;
		await expect(
			execute("call-3", { target: "sess-x", action: "revoke", entryId: "e-1" }, undefined, undefined, ctx),
		).rejects.toThrow("cancelled or channel error");
	});

	it("summary 分流：unsupported / busy / edited-pending 三形态", async () => {
		const tool = stubPi();
		// summarize 经 execute 的 details 断言（不直取模块私有函数——行为面锁定）
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: never,
		) => Promise<{ details: { summary: string } }>;
		const run = (reply: unknown) => {
			const { ctx } = stubCtx(() => JSON.stringify(reply));
			return execute("call-n", { target: "s", action: "edit", entryId: "e", content: "t" }, undefined, undefined, ctx);
		};
		expect((await run({ unsupported: "tree-navigation" })).details.summary).toContain("unsupported");
		expect((await run({ revoked: false, error: "busy" })).details.summary).toContain("failed (busy)");
		expect((await run({ action: "edited", layer: "pending", rev: 2 })).details.summary).toContain("rev:2");
	});
});
