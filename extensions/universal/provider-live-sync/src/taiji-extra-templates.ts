/**
 * taiji 附加段 provider 模板镜像（provider-instances 设计 G5：opendesign 类 taiji 自建内置
 * provider 的实例模型源之一「模板快照」）。
 *
 * 本文件由 scripts/gen-taiji-extra-templates.mjs 生成，禁止手改——权威源 = 编译期快照
 * builtin-providers.json 的 taijiExtra 段。快照段变化时重跑生成脚本并随快照同一提交入库；
 * 漂移由 __tests__/taiji-extra-templates.test.ts 拦成红灯。
 *
 * 为什么是镜像而不是 import：快照在 runtime 包的生成目录里，pi 子树不能 import @taiji/shared
 * （包边界 + check-pi-subtree-shared-imports 源码级拦截），打包态快照只内联在 runtime bundle
 * 中、磁盘上没有可读副本。实例桥（instances-bridge.ts）在同进程内直接消费本常量。
 *
 * 只镜像注册消费面：id / name / api / baseUrl / models。模型条目保持快照 summarizeModel 的
 * 11 键原形（可选字段以 null 表示未声明）——剥 null 与缺省值填充在 taiji-extra-models.ts
 * 的归一处统一做，这里不做任何变换，镜像才逐字段可比对。
 */

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/**
 * pi 扩展注册用的 chat 模型定义。pi 主入口只导出三变体联合类型 ProviderModelConfig
 * （chat / image / classifier），chat 变体 ProviderChatModelConfig 不经主入口导出，按 type 收窄得到。
 */
export type ProviderChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

/**
 * 快照模型摘要的形态（与 builtin-providers.json providers[].models[] 同构）：可选字段允许
 * null = 快照对该字段写「未声明」。
 */
export type TaijiExtraTemplateModel = {
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning: boolean;
	input: ProviderChatModelConfig["input"];
	cost?: ProviderChatModelConfig["cost"] | null;
	contextWindow: number;
	maxTokens?: number | null;
	thinkingLevelMap?: ProviderChatModelConfig["thinkingLevelMap"] | null;
	compat?: ProviderChatModelConfig["compat"] | null;
};

/** 附加段 provider 模板（注册消费面投影）。 */
export type TaijiExtraTemplate = {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	models: TaijiExtraTemplateModel[];
};

/** 全部 taijiExtra 模板（顺序 = 快照顺序）。 */
export const TAIJI_EXTRA_TEMPLATES: readonly TaijiExtraTemplate[] = [
	{
		id: "opendesign",
		name: "OpenDesign",
		api: "openai-completions",
		baseUrl: "https://amr-link.open-design.ai/v1",
		models: [
			{
				id: "claude-haiku-5.5",
				name: "claude-haiku-5.5",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] },
				contextWindow: 1000000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "deepseek-v4-flash",
				name: "deepseek-v4-flash",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0.44, output: 1.32, cacheRead: 0.014, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "deepseek-v4-flash-vision-exp",
				name: "deepseek-v4-flash-vision-exp",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.44, output: 1.32, cacheRead: 0.014, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "deepseek-v4-pro",
				name: "deepseek-v4-pro",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "deepseek-v4.1-flash",
				name: "deepseek-v4.1-flash",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "deepseek-v4.1-flash-eco",
				name: "deepseek-v4.1-flash-eco",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "glm-5.3-flash",
				name: "glm-5.3-flash",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "glm-5.3-flashx",
				name: "glm-5.3-flashx",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0 },
				contextWindow: 1000000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: null, high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "gpt-6-luna",
				name: "gpt-6-luna",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 272000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }] },
				contextWindow: 1050000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "hy4-preview",
				name: "hy4-preview",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "kimi-k2.7-code",
				name: "kimi-k2.7-code",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
				contextWindow: 262000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "mimo-v2.6-flash",
				name: "mimo-v2.6-flash",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "mimo-v2.6-pro",
				name: "mimo-v2.6-pro",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
				contextWindow: 1048000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
			{
				id: "minimax-m3.1-flash",
				name: "minimax-m3.1-flash",
				api: "openai-completions",
				baseUrl: "https://amr-link.open-design.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
				contextWindow: 1000000,
				maxTokens: 32000,
				thinkingLevelMap: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				compat: { thinkingFormat: "deepseek", supportsDeveloperRole: false, supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
			},
		],
	},
];
