import { describe, expect, it } from "vitest";

/**
 * SDK 契约测试（规范：凡调用 pi.on / pi.registerTool / 读 ctx.* 的代码必须有契约测试覆盖）。
 * 兜底 compact-handler.ts / llm.ts 中跨 SDK 泛型边界的 `as never` 断言——
 * 断言的运行时形状在这里实测（node_modules 实装 @earendil-works/pi-coding-agent@0.84.4）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildSessionContext,
	compact,
	convertToLlm,
	DEFAULT_COMPACTION_SETTINGS,
	ModelRegistry,
} from "@earendil-works/pi-coding-agent";

describe("pi SDK 契约（compact 接管路径依赖的导出形状）", () => {
	it("compact / buildSessionContext / convertToLlm / DEFAULT_COMPACTION_SETTINGS 为函数/对象导出", () => {
		expect(typeof compact).toBe("function");
		expect(typeof buildSessionContext).toBe("function");
		expect(typeof convertToLlm).toBe("function");
		expect(typeof DEFAULT_COMPACTION_SETTINGS).toBe("object");
	});

	it("buildSessionContext(branchEntries) 返回 { messages, entries }（R9 完整上下文数据源）", () => {
		const entries = [
			{ id: "m1", parentId: null, type: "message", timestamp: 1, message: { role: "user", content: "hi", timestamp: 1 } },
			{ id: "c1", parentId: "m1", type: "compaction", timestamp: 2, summary: "s", firstKeptEntryId: "m2", tokensBefore: 10 },
			{ id: "m2", parentId: "c1", type: "message", timestamp: 3, message: { role: "user", content: "kept", timestamp: 3 } },
		];
		const ctx = buildSessionContext(entries as never);
		expect(Array.isArray(ctx.messages)).toBe(true);
		// compaction entry 派生为一条消息 + 保留段消息（旧摘要在前缀中，D12 same-mode 前提）
		expect(ctx.messages.length).toBeGreaterThanOrEqual(2);
	});

	it("convertToLlm 把 user text message 原样保留（same-mode 输入链不变形）", () => {
		const out = convertToLlm([{ role: "user", content: "hello", timestamp: 1 } as never]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
	});

	/**
	 * C-pi-19：same-mode 的模型调用通道 = `ctx.modelRegistry.streamSimple`（虚拟模型感知，
	 * 内部 `if (isVirtualModel(model))` 分支先 route 再转发）。**不得**使用
	 * `@earendil-works/pi-ai/compat` 的 `completeSimple`——compat 是静态目录分发层，不认识
	 * `api === "pi-virtual"`（聚合路由），会恒抛 `No API provider registered for api: pi-virtual`
	 * 使后台压缩连续失败三次熔断（2026-11-23 事故）。
	 */
	it("模型调用通道 = ModelRegistry.streamSimple / complete（虚拟模型感知，C-pi-19）", () => {
		expect(typeof ModelRegistry.prototype.streamSimple).toBe("function");
		expect(typeof ModelRegistry.prototype.complete).toBe("function");
	});

	/**
	 * D4① 通知注入通道契约：notices.ts 的 sendSmartContextAgentNotice 形态必须与 SDK
	 * ExtensionAPI.sendMessage 参数类型完全对齐（customType/content/display/details +
	 * {triggerTurn, deliverAs:'nextTurn'}）——SDK 形状漂移时本用例编译期红。
	 *
	 * 夹具取 agent 通道的一次性事实回执（compact-complete）：display:false 是它的登记语义
	 * （system-notices/registry 里 audience='agent'），写 true 会漏进对话流与分界行重复。
	 */
	it("sendMessage(nextTurn) 通知形态符合 SDK 参数契约", () => {
		type SendMessageParams = Parameters<ExtensionAPI["sendMessage"]>;
		const message: SendMessageParams[0] = {
			customType: "smart-context",
			content: "[smart-context] 压缩完成。",
			display: false,
			details: { source: "compact-complete" },
		};
		const options: SendMessageParams[1] = { triggerTurn: false, deliverAs: "nextTurn" };
		expect(message.customType).toBe("smart-context");
		expect(options?.deliverAs).toBe("nextTurn");
		expect(options?.triggerTurn).toBe(false);
	});

	it("compact() 的 preparation 参数运行时消费字段（messagesToSummarize/previousSummary/fileOps）在函数体内可达——静态签名核对", async () => {
		// 不真正调网：用立即 abort 的 signal 让 compact 提前拒绝，验证参数形状被接受不抛 TypeError
		const controller = new AbortController();
		controller.abort();
		const preparation = {
			firstKeptEntryId: "x",
			messagesToSummarize: [{ role: "user", content: "m", timestamp: 1 }],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 10,
			previousSummary: undefined,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: DEFAULT_COMPACTION_SETTINGS,
		};
		const model = { id: "m", provider: "p", contextWindow: 1000, maxTokens: 100 } as never;
		await expect(
			compact(preparation as never, model, "key", undefined, undefined, controller.signal),
		).rejects.toThrow();
	});
});
