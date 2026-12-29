import path from "node:path";

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { callLLM, joinTextBlocks, resolveModel } from "@zhushanwen/pi-ext-kit/llm";

import { type RenameSessionConfig, type RenameStyle, cleanTitle, truncateCodePoints } from "./pure.js";

const logger = getLogger("rename-session");

// ──────────────────────── prompt 常量 ────────────────────────

/**
 * rename 专属 systemPrompt（slug 词组风格约束）。
 *
 * 收口自旧版 `ctx.getSystemPrompt()`（搭便车整个 agent prompt，含 AGENTS.md/技能/工具说明，> 2000 字符）。
 * 本常量 < 200 字符（llm.test.ts LTC16 断言），只为标题生成服务，省 input token 成本。
 * slug 风格重写：旧版只约束「3-8 词」，实测产出常是完整句子（如「我帮你修复了登录 bug」）；
 * 新版锚定 slug 词组形态（名词/动名词词组、非主谓宾、无句尾标点、英文 kebab-case 小写）。
 */
export const RENAME_SYSTEM_PROMPT =
	"你是会话标题生成器。根据对话生成 slug 式标题：名词或动名词词组，不要完整句子、不要主谓宾、不要代词或「已/完成了」这类时态表述、不要句尾标点。英文用小写 kebab-case。使用对话所用的语言，3-6 个词。只输出标题文本。";

/**
 * 追加到对话末尾的 user 指令（与 RENAME_SYSTEM_PROMPT 双处一致约束）。
 * 含正例（「修复登录超时」「refactor-config-loader」）与反例（「我帮你修复了登录 bug」）
 * few-shot 锚定——正反例是最有效的风格锚定手段（被否方案：只在 instruction 加一句弱提示，遵从率低）。
 */
export const RENAME_INSTRUCTION =
	"根据以上对话，为这个会话生成一个 slug 式标题。要求：\n- 名词或动名词词组，例：「修复登录超时」「重构配置加载」「refactor-config-loader」\n- 反例（错误）：「我帮你修复了登录 bug」「This session is about fixing bugs」\n- 英文小写 kebab-case，中文直接用词组，不要句号\n使用对话所用的语言。只输出标题文本。";

/**
 * 「完整短句」风格内置词表（rename-prompt-config 设计）：不超过 20 字的完整短句，概括任务
 * 目标或结果。与 slug 风格同为 user 指令形态（追加在对话末尾），正反例锚定与 RENAME_INSTRUCTION 同范式。
 * 仅 BUILTIN_TEMPLATES 消费（renderer 侧是跨包字面量对拍测试，不 import 本模块）。
 */
const SENTENCE_INSTRUCTION =
	"根据以上对话，为这个会话生成一个简短标题：一个不超过 20 字的完整短句，概括本次任务的目标或结果，不加句尾标点。反例（错误）：「重构」。使用对话所用的语言。只输出标题文本。";

/**
 * 「主题标签」风格内置词表（rename-prompt-config 设计）：主题标签 = 「对象 + 动作」短词组
 * （如「对话投递重构」「provider统一」），代码符号保留英文原词；定时/等待类任务例外用
 * 「触发条件 + 动作」完整短句。正反例取自用户真实重命名样本（风格锚定，与
 * RENAME_INSTRUCTION 同范式）。仅 BUILTIN_TEMPLATES 消费（renderer 侧是跨包字面量
 * 对拍测试，不 import 本模块）。
 */
const TOPIC_INSTRUCTION =
	"为会话生成一个「主题标签」式标题——像代码库里的分支名或任务卡名，不像一句话。\n默认形态：对象 + 动作（修复、重构、优化、简化、清理、设计、审查、适配、统一），4~15 个字。\n- 会话围绕具体模块、工具、技能或文件时，标题里直接用它的原词（英文原样保留），例：「provider统一」「composer icon」「pr-cr-fix」\n- 主题本身就是单一功能点时，裸名词即可，例：「托盘」「快捷键」「changeset」\n例外：定时或等待类任务（定时执行、等某条件满足后继续、额度恢复后重试），标题写成「触发条件 + 动作」的完整短句，例：「18:46 额度恢复后继续 dev-flow 开发」「每30分钟检查两会话完成后执行 pr-cr-fix」\n禁止：完整叙述句（如「我帮你修复了登录 bug」）、超长任务描述（如「分析侧边栏会话重命名失败的问题并给出修复方案」）、时态与结果表述（已修复X、完成了X）、emoji、句尾标点。\n用对话所用的语言写，代码符号保留原词。只输出标题文本。";

/**
 * 「Emoji 点缀」风格内置词表（rename-prompt-config 设计）：以贴切 emoji 开头 + 不超过 15 字
 * 词组或短句。正例锚定输出形态，避免模型漏掉 emoji 或输出多行。
 * 仅 BUILTIN_TEMPLATES 消费（同 SENTENCE_INSTRUCTION，renderer 侧字面量对拍不 import）。
 */
const EMOJI_INSTRUCTION =
	"根据以上对话，为这个会话生成一个标题：以一个贴切的 emoji 开头，后接不超过 15 字的词组或短句。例：「🔧 重构配置加载」「🐛 修复登录超时」。使用对话所用的语言。只输出标题文本。";

/**
 * 自定义指令时的通用 systemPrompt 骨架（rename-prompt-config 设计）：只保留「你是标题生成器 +
 * 只输出标题文本」的输出契约，剥离 slug 风格细节——避免「system 说 slug、user 自定义说短句」
 * 的风格冲突（用户自定义指令时唯一风格权威 = 用户指令）。
 */
export const GENERIC_SYSTEM_PROMPT =
	"你是会话标题生成器。根据对话生成一个简短标题，只输出标题文本。";

/**
 * 内置风格词表（rename-prompt-config 设计）：style 非 custom 时的 user 指令映射。
 * custom 不在此表（消费 config.customInstruction，空串回落 slug 默认）。
 */
export const BUILTIN_TEMPLATES: Readonly<Record<Exclude<RenameStyle, "custom">, string>> = {
	slug: RENAME_INSTRUCTION,
	sentence: SENTENCE_INSTRUCTION,
	emoji: EMOJI_INSTRUCTION,
	topic: TOPIC_INSTRUCTION,
};

/**
 * 按配置解析生效的标题提示词（rename-prompt-config 设计核心收敛点）：
 * - 非 custom 枚举风格 → BUILTIN_TEMPLATES 词表 + RENAME_SYSTEM_PROMPT（slug 约束与词表自洽）
 * - topic 例外 → 词表 + GENERIC_SYSTEM_PROMPT（topic 词表自带完整风格约束，且含定时类
 *   「完整短句」例外正例，与 RENAME_SYSTEM_PROMPT 的「不要完整句子」直接冲突——风格
 *   权威 = 词表指令，system 降级为输出契约骨架，与 custom 路径同理由）
 * - custom 且自定义指令非空 → 自定义指令 + GENERIC_SYSTEM_PROMPT（风格权威 = 用户指令，
 *   system 降级为输出契约骨架，消解双处风格冲突）
 * - custom 但自定义指令为空（含全空白）→ 回落 slug 默认（与「空 = 内置默认」语义一致）
 */
export function resolveTitlePrompt(config: RenameSessionConfig): { systemPrompt: string; instruction: string } {
	if (config.style === "custom" && config.customInstruction.trim() !== "") {
		return { systemPrompt: GENERIC_SYSTEM_PROMPT, instruction: config.customInstruction };
	}
	// custom 但自定义指令为空（含全空白）→ 回落 slug 默认（「空 = 内置默认」语义）；
	// 其余枚举 → 词表直查（Record 键完备，无 fallback 分支）
	const style: Exclude<RenameStyle, "custom"> = config.style === "custom" ? "slug" : config.style;
	if (style === "topic") {
		return { systemPrompt: GENERIC_SYSTEM_PROMPT, instruction: BUILTIN_TEMPLATES.topic };
	}
	return { systemPrompt: RENAME_SYSTEM_PROMPT, instruction: BUILTIN_TEMPLATES[style] };
}

// ──────────────────────── 纯函数 ────────────────────────

/**
 * sessionDir 路径含 subagents 段 → 是 subagent 子进程 session，跳过 rename。
 *
 * 跨包路径耦合（constraints.json C-ext-21）：`subagents/sessions` 目录布局的**形态单源** =
 * `packages/shared/src/session-store-paths.ts` `isSubagentSessionFilePath`（纯谓词，路径含
 * `subagents/sessions` 连续段即真；runtime 扫描侧同调该函数）；子代理会话目录写入点 =
 * `packages/subagent-core/src/execution/assembly/path-encoding.ts`（getSubagentSessionDir）。
 * [session-store-layout-inversion D2/D3] 布局 = `<dataDir>/ext-sessions/
 * <mainSessionId>/subagents/sessions/`（mainSessionId 树内分区，旧 encodeCwd 层消除）。
 * 嗅探规则「路径含 `<sep>subagents<sep>` 段」对新旧布局同构命中，无需形态分支；
 * 防误判：普通主会话（`<agentDir>/sessions/<encodeCwd>/`）与存储树内其他域目录
 * （btw / workflow / canvases 等）均不含 `subagents` 段，不会误判为 subagent 会话。
 * 本包 role=universal，不 import taiji shared（import 会把 universal 包绑死在
 * taiji 体系上），只按路径形态守卫并声明与 shared 单源同形——改布局/嗅探规则必须同步
 * shared 谓词、path-encoding 与该单源登记注释。三模式的新入口（message_end /
 * rename_session 工具）同样复用本守卫。
 */
export function isSubagentSession(sessionDir: string): boolean {
	return sessionDir.includes(path.sep + "subagents" + path.sep);
}

/** entry 的宽松类型（structural typing，兼容 pi 的 SessionEntry[] 但不依赖 pi 类型）。 */
interface EntryLike {
	type: string;
	message?: unknown;
}

// ──────────────────────── 标题输入构造（两段信号：首条 user prompt / 触发 turn 最终回复） ────────────────────────
//
// isRecord / joinTextBlocks 均为共享导出（ext-simplify-17 D3/D7）：isRecord 用 ext-guards
// 排数组严版（数组 message 输入下三消费点 continue/return "" 殊途同归，等价论证见设计
// 文档 §3.1 D3）；joinTextBlocks 用 llm-shared unknown 安全内核（不 trim，trim 是调用方策略）。

/**
 * 取 session entries 中首条 user message 的 prompt 文本（标题输入信号之一）。
 *
 * content 为 string 直接返回；为 blocks 数组时拼接 type==='text' 的 text（多 block 用
 * join(' ')，对齐 llm-shared extractText 惯例），跳过 ImageContent（标题模型可能不支持图片输入）。
 * 首条 user 前的 compaction 等非 message entry 自然跳过；无 user message 返回 null
 * （理论不发生：round 由 user message 触发，调用方 null 时跳过 rename 并记 debug 日志）。
 */
export function extractUserPromptText(entries: ReadonlyArray<EntryLike>): string | null {
	for (const entry of entries) {
		if (entry.type !== "message" || !isRecord(entry.message)) continue;
		const message = entry.message;
		if (message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		// blocks 数组拼接 text blocks；其他形态（异常数据）按无文本处理返回空串，不继续扫后续 user
		return joinTextBlocks(message.content);
	}
	return null;
}

/**
 * 从触发 turn 的 assistant message（turn_end 的 event.message）提取最终回复文本。
 * 拼接 content 内 type==='text' 的 text（join(' ')，跳过 thinking/toolCall）；无 text 返回 ''。
 * 参数为 unknown（callRenameLLM 的 finalMessage 契约），非对象 / content 形态未知按无 text 处理。
 */
export function extractFinalText(message: unknown): string {
	return isRecord(message) ? joinTextBlocks(message.content) : "";
}

/**
 * 取 message 载荷的文本（first-prompt：message_end(role=user) 的 event.message）。
 * content 为 string 直接返回；blocks 数组拼接 text blocks——与 extractUserPromptText 的
 * 单条 message 拼装逻辑同构（探针 P1 实测：rpc 模式 user message_end 载荷 content 为
 * text blocks 数组）。非对象 / 异常形态返回 ''（调用方按无文本 skip）。
 */
export function extractMessageText(message: unknown): string {
	if (!isRecord(message)) return "";
	return typeof message.content === "string" ? message.content : joinTextBlocks(message.content);
}

/** 输入段截断上限（Unicode 码点数；中文场景约 4k token/段，任何现代模型窗口都远超此值）。 */
const MAX_TITLE_INPUT_CODE_POINTS = 4000;

/**
 * 按 Unicode 码点截断标题输入段（两段信号各 4000 码点，中文场景约 4k token/段，成本可控）。
 * 截断内核见 pure.ts truncateCodePoints（ext-simplify-17 D13 收口）；超长才追加 '…' 后缀，
 * ≤ 上限（含恰好等于）原样返回。
 */
export function truncateForTitle(text: string): string {
	return truncateCodePoints(text, MAX_TITLE_INPUT_CODE_POINTS, "…");
}

/**
 * 合成 assistant 条目的输入侧类型：剥掉 pi 输出侧记账必填字段
 * （api/provider/model/usage/stopReason/timestamp），只留输入路径消费的字段。
 * 构造处标注本类型——多写/漏写字段（如误加 usage）编译报错；最终单点 as Message。
 */
type AssistantTextInput = Omit<
	AssistantMessage,
	"api" | "provider" | "model" | "usage" | "stopReason" | "timestamp"
>;

/**
 * 构造标题 LLM 的 messages：[user(prompt), assistant(finalText 仅非空时), user(instruction)]。
 * 两段文本信号（任务意图 + 轮次结论）恰好与标题语义对齐，不含 toolCall/toolResult 等过程数据。
 * finalText 为空（纯工具结束的 round）时降级为两条——标题主信号本就是 prompt，不因此跳过 rename。
 */
export function buildTitleMessages(
	userPrompt: string,
	finalText: string,
	instruction: string,
): Message[] {
	const messages: Message[] = [
		{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() },
	];
	if (finalText !== "") {
		// AssistantMessage 的 api/usage/stopReason 等是 pi 侧输出记账字段，输入路径不消费
		// （已核 anthropic-messages/google-shared/openai-completions 三家 convertMessages：
		// assistant 输入只读 role + content blocks；google 对 msg.provider/model 的读取仅在
		// thinking 块保留分支，本合成条目 text-only 不经过）→ 单点 as Message（沿用项目既有注释惯例）。
		const assistantText: AssistantTextInput = {
			role: "assistant",
			content: [{ type: "text", text: finalText }],
		};
		messages.push(assistantText as Message);
	}
	messages.push({
		role: "user",
		content: [{ type: "text", text: instruction }],
		timestamp: Date.now(),
	});
	return messages;
}

// ──────────────────────── debug 证据链 ────────────────────────

/** title empty warn 的 raw 预览上限（Unicode 码点数；预览是 LLM 标题候选，非对话原文）。 */
const TITLE_EMPTY_RAW_PREVIEW_CODE_POINTS = 100;

/** debug 开关 live 读（每次调用查 process.env，非模块加载时读——vi.stubEnv 可测 + 运行时可切换）。 */
export function isRenameDebugEnabled(): boolean {
	return process.env.TAIJI_AGENT_DEBUG === "1";
}

/**
 * debug 日志（C3 契约）：[rename-session] + t=<ISO时间> + 文案。
 * 本体不含 turnIndex——该字段只在 index.ts handler 作用域可达，handler 侧以包装函数
 * 前缀 turnIndex 后复用本函数（不为日志字段扩 callRenameLLM 签名）。
 */
export function debugLog(message: string): void {
	if (isRenameDebugEnabled()) {
		logger.warn(`t=${new Date().toISOString()} ${message}`);
	}
}

/** preview 阈值（Unicode 码点数，契约：≤300 码点全文；>300 输出 head 200 码点 + 字面 … + tail 100 码点）。 */
const PREVIEW_MAX_CODE_POINTS = 300;
const PREVIEW_HEAD_CODE_POINTS = 200;
const PREVIEW_TAIL_CODE_POINTS = 100;

/**
 * debug 日志的文本预览（≤300 码点直接全文；超长输出 head 200 码点 + 字面 … + tail 100 码点
 * （head/tail 双段支撑 E2E 对长 prompt 首尾片段的断言）。截断内核见 pure.ts truncateCodePoints
 * （ext-simplify-17 D13 收口，双段形态经 head/keepTail 参数表达——300/200/100 是 15 号 §6.4
 * D4 裁决的三个独立契约数字）；e2e/harness.mjs 的 rebuildPreview 是同构实现，两处必须同步改。
 */
function previewText(text: string): string {
	return truncateCodePoints(
		text,
		PREVIEW_MAX_CODE_POINTS,
		"…",
		PREVIEW_HEAD_CODE_POINTS,
		PREVIEW_TAIL_CODE_POINTS,
	);
}

/** 取 message content 内文本（debug 内省用，与发给 LLM 的数据同源）——复用 extractMessageText 拼装。 */
function messageText(message: Message): string {
	return extractMessageText(message);
}

// ──────────────────────── LLM 调用 ────────────────────────

// ──────────────────────── 注入项（usage 落账） ────────────────────────

/**
 * callRenameLLM 可选注入项。llm.ts 不依赖 pi 句柄（ExtensionAPI）——依赖 pi 的副作用由
 * index.ts 调用处注入回调（闭包捕获 pi），本模块只定义回调形状与调用时点。
 */
export interface CallRenameLLMOptions {
	/**
	 * usage 落账回调：`callLLM` 返回 `ok:true && usage` 存在后**立即**、
	 * `cleanTitle` 之前调用——计量「LLM 调用事实」与标题清洗成败解耦（标题清洗为空导致
	 * rename 跳过时，调用用量照常落账）。`usage` 缺失时不调用（存在性守卫）。
	 * 契约：catch 必须位于回调实现内部（index.ts 侧 try/catch + logger.error），
	 * 不向调用方抛错；本函数不包裹 try/catch（catch 归属钉死回调体内，防双重 catch 漂移）。
	 */
	appendUsageEntry?: (model: string, usage: Usage) => void;
	/**
		 * 显式 prompt 文本（first-prompt 模式）：文本从 message_end(role=user) 的
	 * event 载荷取（handler 先于 entries append，getEntries() 此时不含本条，探针 P1 实测），
	 * 调用方（index.ts）负责提取并保证非空（空文本在 handler 侧先 skip）。
	 * 未提供时走 extractUserPromptText 从 session entries 取（first-stop 现状路径）。
	 */
	promptText?: string;
}

/**
 * 发起 rename LLM 调用，返回提取+清洗后的标题（空串/异常返回 null 表示应跳过 rename）。
 *
 * finalMessage：触发 turn 的 event.message（stopReason==='stop' 的 turn_end 自带最终
 * assistant message，final text 零遍历可得）。
 *
 * 收口要点（对比旧版搭便车逻辑）：
 * - model：空 ref → `ctx.model` 跟随会话主模型（消灭「默认配置静默不工作」）；
 *   非空 ref → `resolveModel(ctx, config.model)` 独立选模（解析失败静默跳过 + warn）
 * - systemPrompt：`RENAME_SYSTEM_PROMPT` 精简版（旧版 `ctx.getSystemPrompt()` 整个 agent prompt）
 * - messages：两段信号 [user(prompt), assistant(finalText), user(instruction)]
 *   （替换旧版全量前缀方案——过程数据稀释标题信号且 token 成本随工具数增长）
 * - tools：不传（callLLM 内部显式 tools:[]；旧版 `pi.getAllTools()` 塞全部工具，纯浪费 token）
 * - model 不可用（resolveModel 返回 null）→ 静默跳过返回 null，不报错不阻断
 * - signal：透传 ctx.signal（保留旧版随 session abort 取消的语义）
 * - options.appendUsageEntry：usage 落账回调注入（时点 ok:true && usage 后立即、
 *   cleanTitle 前；catch 归属回调实现内部）
 *
 * 本函数是 async（内部 await callLLM，这是 callRenameLLM 自身流程）；
 * 调用方（turn_end handler）用 fire-and-forget 包裹（`void callRenameLLM(...).then(...).catch(...)`），
 * 禁止 await 本函数（会阻塞 handler，与现有 fire-and-forget 契约不符）。
 */
export async function callRenameLLM(
	ctx: ExtensionContext,
	config: RenameSessionConfig,
	finalMessage: unknown,
	options?: CallRenameLLMOptions,
): Promise<string | null> {
	// 内部顺序不可调换（E2E 竞态断言依赖「内省日志在请求发起前打出」）：
	// resolveModel（含空 ref fallback）→ extract prompt → extract finalText → truncate ×2 → build → debug 内省 → callLLM
	// 模型解析：空 ref = 未配置语义 → 跟随会话主模型（ctx.model，探针 P2 实测首轮可用；
	// undefined 时无 fallback 走下方静默跳过）；非空 ref 解析失败 = 显式配错 → 同一守卫静默跳过 + warn。
	const model =
		config.model.ref === "" ? ctx.model : resolveModel(ctx, config.model);
	if (!model) {
		// A1 日志：不可用不静默（可排查）
		logger.warn("model not available, skipping");
		return null;
	}
	// config.thinkingLevel 类型为 string 且 normalizeRenameConfig 恒回填默认值（"off"），
	// 生产路径不存在 undefined 形态，无需 !== undefined 谓词。
	const reasoningLevel = getSupportedThinkingLevels(model).find((l) => l === config.thinkingLevel);
	if (reasoningLevel === undefined) {
		logger.warn(
			`configured thinkingLevel "${config.thinkingLevel}" is not supported by ${model.provider}/${model.id}; calling without a thinking level`,
		);
	}

	const userPrompt =
		options?.promptText ??
		extractUserPromptText(ctx.sessionManager.getEntries() as ReadonlyArray<EntryLike>);
	if (userPrompt === null) {
		// 理论不发生（round 由 user message 触发），null = 连 user message 都没有
		debugLog("skip: no user prompt");
		return null;
	}
	const finalText = extractFinalText(finalMessage);

	// 提示词解析（rename-prompt-config）：内置风格 → 词表 + slug system；custom 非空 →
	// 自定义指令 + 通用骨架 system（风格权威 = 用户指令）。事件面 live 读 config 后每次调用重解析。
	const { systemPrompt, instruction } = resolveTitlePrompt(config);

	// 两段输入信号各截断 4000 码点（成本可控，标题语义足够）
	const messages = buildTitleMessages(
		truncateForTitle(userPrompt),
		truncateForTitle(finalText),
		instruction,
	);

	// debug 内省：日志与 callLLM 收到的是同一 messages 对象，日志内容即 LLM 收到的内容；
	// 必须在 callLLM 之前打出（E2E 轮询此日志在 rename 返回前抢入手动命名）
	if (isRenameDebugEnabled()) {
		const preview = messages.map((m) => ({ role: m.role, text: previewText(messageText(m)) }));
		debugLog(`LLM request messages: ${JSON.stringify(preview)}`);
	}

	const sessionId = ctx.sessionManager.getSessionId();
	const result = await callLLM(ctx, {
		model,
		systemPrompt,
		messages,
		// 输出预算必须覆盖「thinking + 标题」两部分：thinking 计入 maxTokens 的模型
		//（StepFun step-5-preview 实测 thinking 600-1500 tokens 且不可禁用/不可压低，
		// reasoning_effort/thinking 参数均被无视）在 64 预算下正文必然截断为空。
		// 2048 = 实测最大总输出 843 tokens 的 2.4x 余量。截断发生时空标题 warn 带 stopReason=length 留痕，
		// 该 warn 累积出现即上调本常量的数据信号。maxTokens 是截断上限非预扣额度，按实际用量计费。
		maxTokens: 2048,
		// 不传 timeoutMs（ADR-0122：不设包内超时兜底，LLM 挂死由上层失败直报；调用方显式超时走 llm-shared C2 通道）
		// 档位按「该模型自己的 supportedLevels」判定（pi-ai 数据驱动，本层不自持词表）：
		// 配置写了该模型不支持的档位 → 留痕并按「不传档位」处理（不静默换成别的档）。
		// llm-shared 内部会把 "off" 映射为不传 reasoning（provider 默认）。
		reasoning: reasoningLevel,
		// 保留随 session abort 取消调用的语义（旧版 llm.ts 同样透传 ctx.signal）
		signal: ctx.signal,
		sessionId,
	});
	if (!result.ok) {
		// A1 失败路径日志：调用失败不静默（不抛错，靠日志留痕）。
		logger.warn("rename LLM call failed", { error: result.error ?? "unknown error" });
		return null;
	}

	// usage 落账：ok:true && usage 存在后立即、cleanTitle 之前——「LLM 调用
	// 事实」的计量与标题清洗成败解耦（cleanTitle 为空跳过 rename 不影响已落账）；usage 缺失
	// （provider 不回）→ 跳过回调不落账（存在性守卫）。回调契约自带 catch（归属
	// 回调实现内部），此处不包裹 try/catch。
	if (options?.appendUsageEntry && result.usage) {
		options.appendUsageEntry(`${model.provider}/${model.id}`, result.usage);
	}

	// A1 成功路径日志（B2+B3 修正）：默认不输出，避免常开 console.warn 污染 Pi 输入框；
	// 需要排查时设 TAIJI_AGENT_DEBUG=1，经 debugLog 输出（带时间戳）。
	// - B2 位置：原在 callLLM 调用前打出，失败时会误导（日志已落但 rename 未发生）；移到 result.ok 确认后
	// - B3 文案：补 provider 前缀，区分两个 provider 同名 model
	debugLog(`rename with model ${model.provider}/${model.id}`);

	const title = cleanTitle(result.content, config.maxTitleLength);
	if (!title) {
		// A1 契约（不可用不静默）：调用成功但标题为空是可排查的失败形态，不走 debugLog——
		// warn 经 appendEntry 无条件写 session 文件（rename-session:log entry），任何环境可 grep。
		// stopReason=length = 输出预算被 thinking 吃光（上调 maxTokens 的数据信号）；
		// stopReason=stop = 模型正常返回空/纯标点文本（换标题模型）。raw 是 LLM 生成的标题候选非对话原文。
		logger.warn("title empty after clean, skipping rename", {
			model: `${model.provider}/${model.id}`,
			stopReason: result.stopReason,
			raw: truncateCodePoints(result.content, TITLE_EMPTY_RAW_PREVIEW_CODE_POINTS, "…"),
		});
		debugLog("skip: title empty");
		return null;
	}
	// 落库报捷日志由 index.ts handler 侧在 setSessionName 之后打出——此处只返回候选标题，
	// 防覆盖检查未过时并未落库，不能在 LLM 层提前报捷
	return title;
}
