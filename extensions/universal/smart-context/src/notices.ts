/**
 * 通知注入唯一出口（D4① 通道三分，2026-11-29 用户报「提醒重复且过长」后重排）。
 *
 * 三条通道（判据 = 受众；登记表 SSOT = @zhushanwen/extension-protocol 的 system-notices/registry.ts，
 * 新增通道先登记再实现，未登记的 customType 由 scripts/check-system-notice-contract.mjs 拦截）：
 *
 *  A. **user 通道**（sendSmartContextUserNotice）：给用户看的状态播报，走「无 deliverAs +
 *     triggerTurn:false」——pi 空闲时同帧 append + emit，对话流立刻出现；streaming 窗口内
 *     挂回合尾（秒级）。**禁止**挂 nextTurn：队列要等用户下一条消息才 drain，届时用量/事实
 *     已变，用户看到的是过去的判断（2026-11-29 实测：23:10 的提醒 04:25 才送达，数字早已
 *     不成立）。文案只交**事实字段**（tokens / contextWindow / percent / crossedTiers /
 *     firedAt / advice），短语与 meta 由 ui `SystemNotice` 按 i18n 组装——扩展不写用户文案
 *     （content 只放一句独立 pi TUI 的兜底正文，见 sendSmartContextUserNotice 头注）。
 *
 *  B. **agent 通道**：给模型的上下文注入，display:false，不进对话流。分两条路径：
 *     - 常驻内容（三条件自查 / 模型可用性 / 窗口触线）**本文件不提供入口**——
 *       它们由 index.ts 在触发时记 pending、`before_agent_start` 投递点用实时事实复核后
 *       返回 message（见 index.ts 该 handler 注释）。理由同 A：队列会等下一次 prompt，
 *       中间发生的压缩/再切模型会让句子变假（2026-11-29 二次收紧）。
 *     - 一次性事实回执（压缩完成）→ sendSmartContextAgentNotice（nextTurn：已发生的事实，
 *       不随后续状态失真；用户侧由分界行承担）。
 *     文案一律不含会过期的用量数字（档位是配置常量，可带）。
 *
 *  C. **result 回执**（sendCompactionPersistSignal / buildCompactCompleteNotice）：终局事实。
 *     压缩完成对用户只演一次——分界行（compactionSummary entry → ui 那行）是唯一可见形态，
 *     完成回执本身降为 display:false 的模型侧记录（历史上两者都是可见消息，同屏重复）。
 *
 * 语义登记 docs/pi-semantics.json#PS-06（`_pendingNextTurnMessages` 常驻至被消费、不自起 run）
 * 仍然适用——只是它现在只服务 B 通道。
 *
 * 语义定性（设计 D4「C-ext-19 合规定性」四类两分）：
 * - 阈值提醒 / model_select 两条 = **提醒语义**（与 scheduler 2026-09-15 逐条处理完毕先例同类：
 *   提醒不承载必须必达的结果）；
 * - 压缩结果 onComplete / onError = **结果语义**，本改造是**存量域内改判而非新建
 *   at-most-once 通道**：原 steer 通道即 at-most-once 且自起 run，nextTurn 化后必达性
 *   （常驻至被消费）与运行侧（不自起 run）同时持平或改善；账本化正向要求的完整迁移维持
 *   pi-boundary-reliability 附录 B 挂着不处理不变（设计 §1.3 Out）。
 *
 * 已接受代价（设计 D4 四要素）：阈值提醒不再于 agent 空闲时立即生效，改为随用户下一条消息
 * 注入——pi 内建 overflow/threshold 自动压缩兜底在场，无人在场时上下文可能持续增长。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	COMPACTION_ENTRY_APPENDED_SOURCE,
	SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
} from "@zhushanwen/extension-protocol";
import type {
	SmartContextNoticeDetails,
	SmartContextUserNoticeSource,
} from "@zhushanwen/extension-protocol";

import { debugLog } from "./compact-handler.js";
import type { DroppedReason } from "./compact-handler.js";
import { formatK, tierOrdinals } from "./pure.js";

// customType 单源在 extension-protocol（runtime 分诊同源消费），此处 re-export 保持既有
// import 路径（本扩展历史消费方）不变
export { SMART_CONTEXT_NOTICE_CUSTOM_TYPE };

/** 百分比换算基数（比例 → 百分数，一行 meta 的扫读精度）。 */
const PERCENT_SCALE = 100;
/** 百分比保留的小数位（与 ui 的 `${percent}%` 展示同口径）。 */
const PERCENT_DECIMALS = 1;

/** 通知来源（进 details.source，排障定位用）。 */
export type SmartContextNoticeSource =
	| "compact-complete"
	| "compact-failed"
	| "compact-busy"
	| "compact-start-failed"
	| "threshold-reminder"
	| "agent-threshold-reminder"
	| "model-switch"
	| "model-downshift";

/**
 * 注入一条 **agent 通道** 一次性事实回执（nextTurn 投递，不自起 run，不进对话流）。
 *
 * 适用范围仅限「已发生、不随后续状态失真」的事实（当下唯一消费方 = 压缩完成回执）。
 * 常驻状态类内容（阈值自查 / 模型可用性 / 窗口触线）**必须**走 index.ts 的
 * `before_agent_start` 复核投递点，不得调用本函数——否则队列 drain 时句子可能已假。
 *
 * `deliverAs:'nextTurn'` 是投递路径之一（pi 实装分支序：nextTurn 分支先命中，`triggerTurn`
 * 不再参与判定）；`triggerTurn:false` 是意图的显式声明（双写防未来实现分支序漂移）。
 * `display:false` 保证这条只进模型上下文（用户侧的同一事实由 user 通道另行呈现，
 * 因此这里绝不会在对话流里出现第二行）。
 */
export function sendSmartContextAgentNotice(
	pi: Pick<ExtensionAPI, "sendMessage">,
	text: string,
	source: SmartContextNoticeSource,
): void {
	pi.sendMessage(
		{
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			content: text,
			display: false,
			details: { source },
		},
		{ triggerTurn: false, deliverAs: "nextTurn" },
	);
}

/**
 * user 通道通知的独立宿主兜底正文（S-22）。
 *
 * 本扩展在 extensions/universal/，独立 pi 用户可以单独安装：pi 原生 TUI 不读 details，
 * content 空串会渲染成一个空的自定义消息框（用户看到一坨空白）。taiji 侧不受影响——
 * `SystemNotice` 的结构化分支命中后主体由 ui 按 i18n 组装，content 从不参与渲染
 * （`resolveNotice` 的 smart-context 分支不读 message.content）。
 *
 * 取值与 ui 短语 `panel.message.smartContextThreshold` 等价（同一句话，两份措辞源是既有
 * 裁决：ui 要 i18n、这里只服务无 i18n 的原生 TUI）。**新增 user source 走本函数时必须
 * 同步核对这句话是否仍等价**——它是兜底不是第二文案源，不该长成独立措辞。
 */
const STANDALONE_FALLBACK_TEXT = "上下文接近上限";

/**
 * 注入一条 **user 通道** 通知（触发即达，对话流立刻可见）。
 *
 * 形态 = 无 deliverAs + `{triggerTurn:false}`：pi `sendCustomMessage` 该形态空闲时直接
 * `_appendCustomMessage`（同帧 append + emit message_start/end，runtime 立刻收到 customStart
 * 帧），streaming 窗口内挂回合尾（`_pendingCustomMessages` 回合尾 flush，秒级）。
 * 这正是「先到就触达」的语义——用户不敲下一条消息也能看到；而同一次事实若走 nextTurn，
 * 会等到用户下一条消息才 drain，届时数字与判断都可能过期。
 *
 * `details` 交结构化事实（`SmartContextNoticeDetails`），ui 侧按 i18n 组装短语 + meta +
 * 悬停详情：扩展不写用户文案，避免同一行出现两份措辞。
 */
export function sendSmartContextUserNotice(
	pi: Pick<ExtensionAPI, "sendMessage">,
	details: SmartContextNoticeDetails,
	source: SmartContextUserNoticeSource,
): void {
	pi.sendMessage(
		{
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
		// content 放兜底正文（独立 pi TUI 用，理由见 STANDALONE_FALLBACK_TEXT）；taiji 侧
		// details 解析命中即忽略它
			content: STANDALONE_FALLBACK_TEXT,
			display: true,
			details: { ...details, source },
		},
		{ triggerTurn: false },
	);
}

/**
 * 纯文本 user 行（失败回执类：原因文案本身即事实，无结构化字段可拆）。
 *
 * 为什么不复用 sendSmartContextUserNotice：那一条只交 details、content 是给原生 TUI 的
 * 兜底正文；失败回执的主体就是一句人话（含原因），直接给 content 更省一次映射，ui 走
 * 兜底分支（单行短语，超阈值的部分进悬停详情）。
 */
export function sendSmartContextUserText(
	pi: Pick<ExtensionAPI, "sendMessage">,
	text: string,
	source: SmartContextUserNoticeSource,
	extra?: Omit<SmartContextNoticeDetails, "source">,
): void {
	pi.sendMessage(
		{
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			content: text,
			display: true,
			details: { source, ...extra },
		},
		{ triggerTurn: false },
	);
}

/** 完成通知数据（U5：D6 完成通知的组装输入；token 数为压缩前后口径）。 */
export interface CompactCompleteNoticeInput {
	/** 本次压缩的模式（与生成入口判定同源）。 */
	mode: "same-model" | "cross-model";
	/** 压缩前上下文 token（触发快照口径）。 */
	tokensBefore: number;
	/** 压缩后上下文 token（estimatedTokensAfter 或「保留段 + 摘要」估算，接线层定口径）。 */
	tokensAfter: number;
}

/**
 * 后台压缩完成回执文案（**agent 通道**，display:false）。
 *
 * 为什么不再是用户可见消息：压缩完成对用户已经有唯一可见形态——对话流的分界行
 * （compactionSummary entry → ui「已压缩上下文」+ token meta + 摘要悬停详情）。本条只做
 * 模型侧事实记录（模型需要知道「刚才压过、压缩前后多少」以便后续决策），历史上它是
 * display:true 可见消息，与分界行同屏重复（2026-11-29 用户报）。
 */
export function buildCompactCompleteNotice(input: CompactCompleteNoticeInput): string {
	return (
		`[smart-context] 后台压缩完成（${input.mode} 模式）：上下文 ` +
		`${formatK(input.tokensBefore)} → ${formatK(input.tokensAfter)} tokens。` +
		`下一条消息起将使用压缩后的上下文。`
	);
}

/**
 * 用户行的档位提醒事实（结构化，由 ui 组装短语与 meta）。
 *
 * 只交事实：短语「上下文接近上限」是 ui 的 i18n 文案，用量数字是 meta，建议动作进悬停
 * 详情。扩展侧不写用户文案，避免同一行两份措辞漂移。
 */
export function buildUserThresholdNotice(input: {
	tokens: number
	contextWindow: number
	crossedTiers: readonly number[]
	/** 用户配置的完整档位表（用于算出「第几档」的绝对序号，见下方注释）。 */
	allThresholds: readonly number[]
	firedAt: number
}): SmartContextNoticeDetails {
	// 百分比换算基数（比例 → 百分数），命名常量避免魔法数字告警
	const percent =
		input.contextWindow > 0
			? Number(((input.tokens / input.contextWindow) * PERCENT_SCALE).toFixed(PERCENT_DECIMALS))
			: undefined;
	// 绝对序号必须写侧算：ui 只知道「越过了哪几个值」，不知道它们在用户配置里排第几。
	// 单独越过 600K 是第 3 档（不是第 1 档）——用列表下标推断曾在提示条里输出
	// 「600K（第 1 档）」（2026-11-29 用户实际看到）。
	// 同一个算式原先后求值两次（序号数组本身 + 它的 length 判空），提为局部变量单点求值（S-12）
	const ordinals = tierOrdinals(input.allThresholds, input.crossedTiers);
	return {
		source: "threshold-reminder",
		tokens: input.tokens,
		contextWindow: input.contextWindow,
		...(percent !== undefined && { percent }),
		crossedTiers: [...input.crossedTiers],
		...(ordinals.length > 0 && { crossedTierOrdinals: ordinals }),
		tierCount: input.allThresholds.length,
		firedAt: input.firedAt,
		advice: "达成阶段边界后压缩上下文；正在推进的工作可直接继续。",
	};
}

/** 失败通知数据（U5：D6 失败通知的组装输入；条件 = 校验放弃/探测失败/生成空结果/异常/熔断）。 */
export interface CompactFailureNoticeInput {
	/** 失败终局（dropped 涵盖落盘兜底校验放弃与 appendCompaction 探测失败两类）。 */
	outcome: "inflated" | "dropped" | "empty" | "error";
	/**
	 * outcome=dropped 时的细分原因（compact-handler 透传）：按实际终局分文案——
	 * preempted / session-mismatch / branch-diverged 下上下文已被另一轮压缩、会话切换或分支回退改变，不得声称「上下文保持原样」。
	 */
	droppedReason?: DroppedReason;
	/** outcome=error 时的错误消息。 */
	error?: string;
	/** 失败类终局的独立熔断计数（文案展示用）。 */
	failureStreak?: number;
	/** 递增后计数达到熔断阈值：自动触发已暂停（工具路径不受影响，SI5）。 */
	circuitBreakerOpen?: boolean;
}

/**
 * 失败原因行（按终局给短语与恢复动作）。「上下文保持原样」不是各终局共同的不变量——
 * 只对确认未触碰上下文的终局声明（inflated / empty / error / persist-unavailable）；
 * preempted / session-mismatch / branch-diverged 下上下文已被另一轮压缩、会话切换或分支回退改变，文案如实描述发生了什么。
 */
function compactFailureReasonLine(input: CompactFailureNoticeInput): string {
	switch (input.outcome) {
		case "inflated":
			return "后台压缩已放弃：生成的摘要未缩小上下文（无净收益），结果未落盘，上下文保持原样。";
		case "dropped":
			switch (input.droppedReason) {
				case "preempted":
					return "后台压缩已放弃：另一轮压缩已先行落盘，上下文已使用该较新的压缩结果，本次结果未再写入。";
				case "session-mismatch":
					return "后台压缩已放弃：生成期间会话已切换，本次结果未落盘；当前会话的上下文不受本次压缩影响。";
				case "branch-diverged":
					return "后台压缩已放弃：生成期间会话回退或切换了分支，本次基于原分支的结果未落盘；当前分支上下文不受本次压缩影响。";
				case "persist-unavailable":
					return "后台压缩已放弃：会话存储的压缩写入接口不可用，结果未落盘，上下文保持原样。";
				default:
					return "后台压缩已放弃：生成期间会话状态已变化，结果未落盘。";
			}
		case "empty":
			return "后台压缩失败：摘要生成未返回结果，上下文保持原样。";
		case "error":
			return `后台压缩失败：${input.error ?? "未知错误"}，上下文保持原样。`;
	}
}

/**
 * 后台压缩进行中幂等回执文案（C2 手动触发入口：`__taiji_compact__` 命令在后台任务
 * 进行中再触发时的用户回执）。口径与 compact_context 工具的 busy 回执逐字一致（同一
 * 互斥事实，两入口共用一份事实描述）。
 */
export function buildCompactBusyNotice(): string {
	// 短语化：主体「压缩进行中」，细则（已并入本次、可继续工作、完成会有结果行）进 details.advice
	return "压缩进行中";
}

/** 幂等回执的详情载荷（用户悬停可见的完整说明）。 */
export function buildCompactBusyDetails(): SmartContextNoticeDetails {
	return {
		source: "compact-busy",
		advice: "本次请求已并入该任务，无需重复触发。压缩在后台进行，你可以继续任何工作；完成后会收到一条结果行。",
	};
}

/**
 * 后台压缩启动失败的用户行主体（C2 手动触发入口的非互斥失败）。
 *
 * 短语化：主体只报「压缩未启动」；原因（门控拒绝 / 探测失败 / 无可压内容 / 参数解码失败）
 * 由调用点放进 details.reason → ui 悬停详情（本函数不接收 reason：主体与原因分离后，
 * 函数签名里留一个用不到的参数只会诱导实现者又把它拼回主体）。
 * 历史形态是 `[smart-context] 后台压缩未启动：<整段原因>`，前缀无视觉意义且原因可能上百
 * 字符，直接把横线挤成 0（DESIGN §6.1 方案 A 已裁决）。
 */
export function buildCompactStartFailureNotice(): string {
	return "压缩未启动";
}

/**
 * 后台压缩失败的用户行主体（D6：失败不静默）。
 *
 * 短语化：主体「压缩未完成」，后果与恢复动作进 details（reason / advice / 熔断）——
 * 理由见 buildCompactStartFailureNotice。同一事实只投一条（熔断语义并入该条）。
 */
export function buildCompactFailureNotice(input: CompactFailureNoticeInput): string {
	return input.circuitBreakerOpen ? "压缩未完成，自动压缩已暂停" : "压缩未完成";
}

/** 失败行的详情载荷（原因原文 + 恢复动作 + 熔断事实）。 */
export function buildCompactFailureDetails(input: CompactFailureNoticeInput): SmartContextNoticeDetails {
	const advice = input.circuitBreakerOpen
		? `已连续失败 ${input.failureStreak ?? "?"} 次，本会话自动触发压缩已暂停（compact_context 工具仍可手动调用）。`
		: input.outcome === "empty" || input.outcome === "error"
			? "可稍后重试（调用 compact_context），或忽略本轮继续工作。"
			: "本次结果未落盘，上下文保持原样。";
	return {
		source: "compact-failed",
		reason: compactFailureReasonLine(input),
		advice,
		...(input.circuitBreakerOpen && { circuitBreakerOpen: true }),
	};
}

/**
 * 后台压缩落盘信号（C1 分界行实时化）：落盘成功这个事实点的即时通知。消费方是 taiji
 * runtime（分诊 customType + details.source 命中后取 compaction entry 合成对话流分界行帧），
 * 不是用户——content 空串 + display:false（对话流不渲染，details 是信号唯一载荷）。
 * LLM 上下文路径（实况链）：该 custom_message entry 进 pi 的上下文投影，convertToLlm 将
 * role:"custom" 无条件转 user 消息（不读 display）——content 空串即映射为空文本 text block，
 * provider transform 层过滤空 text block（不耗 token、不报错），对模型净效果为零。这是
 * 空串 content 的结构性无害，不是「不进上下文」的协议保证——content 若非空即对模型可见。
 * 投递形态 `{triggerTurn:false}` 无 deliverAs：空闲时 pi 立即 append 并 emit
 * message_start/end（agent-session sendCustomMessage 末段分支），runtime 即时收到 customStart
 * 帧；streaming 窗口内挂回合尾（秒级延迟，接受并登记）。
 *
 * 失败语义（与通知投递失败同款，dmg-r1-2）：同步抛错只 debugLog 留痕、不上抛——调用点
 * （BackgroundPersistCallbacks.onPersisted）在 persistBackgroundCompaction 的 appendCompaction
 * try 块内，上抛会把已落盘的压缩改记失败并无谓递增熔断计数（成败事实被信号失败篡改）。
 * 信号丢失的最坏结果 = 分界行退回「重开会话才可见」的原状，压缩本身不受影响。
 */
export function sendCompactionPersistSignal(
	pi: Pick<ExtensionAPI, "sendMessage">,
	compactionId: string | undefined,
	tokensAfter?: number,
): void {
	try {
		pi.sendMessage(
			{
				customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
				content: "",
				display: false,
				// tokensAfter：压缩后上下文估算（落盘现场 pi 同款公式）——runtime 在「压缩后无新
				// turn」窗口内用它服务 context.update 估算帧（否则前端「已用」显示 0）；读不到投影
				// 时缺省，runtime 维持无值占位帧语义。
				details: { source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId, ...(tokensAfter !== undefined && { tokensAfter }) },
			},
			{ triggerTurn: false },
		);
	} catch (error) {
		debugLog(`compaction persist signal delivery failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}
