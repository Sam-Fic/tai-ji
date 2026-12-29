/**
 * 提醒与通知文案构造（D3/D4/D5/D13-12）。
 *
 * 全部为纯函数：文案 + 越档判定。注入由 src/index.ts 分两处执行（本文件不投递）：
 * - 常驻类（buildThresholdReminder / buildSwitchNotice / buildDownshiftNotice）由
 *   `before_agent_start` handler 在**投递那一刻复核后**注入（触发时只记 pending，见该 handler）；
 * - 一次性事实回执（压缩完成）经 notices.ts 的 sendSmartContextAgentNotice（nextTurn）。
 * 档位是配置常量，可携带；用量数字不进 agent 文案（buildThresholdReminder 的签名里
 * 根本没有用量参数，想带也无处可带）。
 * 措辞原则（目标 3）：提醒是数据投递不是指令——给三条件自查清单 + 明确的"可忽略"出口，
 * 避免 agent 见提醒就压缩。
 */

import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";

import {
	DEGRADATION_HINT_MIN_COMPACTIONS,
	formatK,
	tierOrdinals,
} from "./pure.js";

/**
 * 阈值提醒 —— **agent 通道**文案（display:false，只有模型看得到；投递点 =
 * `before_agent_start`，投递时用实时用量复核后再注入）。
 *
 * 为什么与用户行分开：这条内容是给模型的操作指引（三条件自查 + 可忽略出口），用户读它
 * 只会觉得长。用户行（notices.ts buildUserThresholdNotice）只报「接近上限 + 用量」。
 *
 * 为什么不再带 tokens/percent 数字：本条只有在下一次 prompt 才会被模型读到（且要过
 * 投递点复核），注入时刻的用量早已与触发时不同——带数字 = 送过期事实。档位是**配置常量**
 * （400K/500K/600K），不随用量漂移，可以安全携带；用量留给用户行（触发即达，数字就是
 * 那一刻的真值）。
 *
 * 长度纪律：两行（降智提示另加一行），三条件压成一行序号列表——这条消息每次请求都进
 * 上下文，长度是账单。
 */
export function buildThresholdReminder(
	crossedThresholds: readonly number[],
	compactionCount: number,
	allThresholds: readonly number[] = crossedThresholds,
): string {
	// 档位序号 = 配置表里的绝对位置（不是本次列表下标）：单独越过第 3 档时不能说「第 1 档」
	const tiers = crossedThresholds
		.map((t) => {
			const ordinal = tierOrdinals(allThresholds, [t])[0];
			// 配置里查不到该值（配置刚改过）→ 只报数值，不猜序号
			return ordinal === undefined ? formatK(t) : `${formatK(t)}（第 ${ordinal} 档）`;
		})
		.join("、");
	const lines = [
		`[smart-context] 上下文已越过提醒档位 ${tiers}（档位是配置常量；当前用量以界面提示与 compact_context 的实时读数为准）。`,
		`达阶段边界且后续不依赖早期细节时才调用 compact_context（三条件同时满足：①当前任务的一个阶段已完成并验证 ②后续工作不再依赖将被压缩的早期细节 ③上下文已超阈值）；否则忽略本提示继续工作（同档只提醒一次，压缩后重置）。`,
	];
	if (compactionCount >= DEGRADATION_HINT_MIN_COMPACTIONS) {
		lines.push(buildDegradationHintLine());
	}
	return lines.join("\n");
}

/** 降智提示单行（D13-12，工具结果复用）。 */
export function buildDegradationHintLine(): string {
	return `Note: this session has been compacted multiple times; fine-grained details may be lost. If the task allows, consider starting a new session.`;
}

/**
 * pi 内建自动压缩触发线（window − reserveTokens）。
 *
 * 单点化（S-4）：downshift 检测与待投复核谓词（index.ts 入队点）都要用这条线，两处各算
 * 一遍就会漂移；算式只在这里出现一次。
 *
 * reserveTokens 可传 pi 生效配置（`pi.getSettings().compaction` 的解析值，见 compact-handler
 * 的 resolveEffectiveCompactionSettings）；缺省回落包根常量 DEFAULT_COMPACTION_SETTINGS
 * （pi 未配 compaction.reserveTokens 时 getCompactionSettings 的解析结果与之同值）。
 */
export function compactionTriggerLine(
	contextWindow: number,
	reserveTokens: number = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
): number {
	return contextWindow - reserveTokens;
}

/**
 * 切换跨界通知（D5）：进入排除 / 恢复可用 两态（**agent 通道**，display:false；投递点 =
 * `before_agent_start`，谓词「投递时当前模型仍是触发时那个」）。
 *
 * 措辞只描述「当前模型与配置的关系」这种稳定事实，不断言「本会话将使用 pi 原生压缩」——
 * 从触发到投递之间模型可能已再切一次，断言会与现状相反（2026-11-29 用户报的过期文案
 * 类问题之一）。可用性以「当前」为限定词，语义天然对投递时刻成立。
 */
export function buildSwitchNotice(kind: "unavailable" | "available", modelId: string): string {
	if (kind === "unavailable") {
		return `[smart-context] 压缩工具当前不可用：当前模型 ${modelId} 已配置为排除（smart-context excludedModels），压缩由 pi 原生行为承担。`;
	}
	return `[smart-context] 压缩工具当前可用：当前模型 ${modelId} 支持压缩（不在排除列表）。超阈值时将收到提醒。`;
}

/**
 * downshift 检测（D5）：新模型窗口更小且当前 tokens 将触线 → 提醒建议先压缩。
 * 返回 null = 无需提醒。
 */
export function buildDownshiftNotice(
	tokens: number | null | undefined,
	previousWindow: number | undefined,
	newWindow: number | undefined,
): string | null {
	if (typeof tokens !== "number" || typeof previousWindow !== "number" || typeof newWindow !== "number") {
		return null;
	}
	if (newWindow >= previousWindow) return null;
	const triggerLine = compactionTriggerLine(newWindow);
	if (tokens < triggerLine) return null;
	// 窗口大小（newWindow）是模型常量、此刻起稳定，可携带；当前 tokens 会漂移，故不写死——
	// 改为「已越过你当前模型窗口的触线」这种对注入时刻仍成立的事实陈述。
	return `[smart-context] 已越过当前模型窗口（${formatK(newWindow)}）的自动压缩触线。建议尽快压缩（调用 compact_context 或 /compact），否则内建自动压缩将在触线时强制执行。`;
}
