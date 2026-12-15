/**
 * L2 步骤详情内容构建（纯函数；从 journal 折叠视图读，零 pi 依赖，可单测）。
 *
 * api.md L2 契约：完整步骤事实（状态、模型、时长、tokens、错误、脱敏结果摘要、
 * memberRecordId/sessionFile）与滚动详情。全部字段只取 journal 可证事实：
 * 不虚构 prompt、不重建 toolCalls 大数组（I8：journal 从不保存）、无 Budget。
 *
 * 单一数据源：buildStepDetailLines 同时供渲染与行数统计（detailLineCount 用
 * 探测宽度调用同一构建器，不复制第二份内容逻辑）。
 */

import { ELLIPSIS, statusDotStr, type StatusText, type ThemeLike } from "../../format/format.ts";
import { BOX_BORDER_CHARS, DETAIL_LINE_MAX, RESULT_FOLD_LINES } from "./view-constants.ts";

/** 探测宽度：足够大避免截断折行影响行数统计（对齐旧 detail-content 口径）。 */
const DETAIL_LEN_PROBE_WIDTH = 9999;
/** result 展开态的最大行数（防极端大结果撑爆渲染；截断标注）。 */
const RESULT_EXPAND_MAX_LINES = 200;
/** 时长格式化（ms → "1.2s" / "3m4s" 形态的秒桶）。 */
const MS_PER_SEC = 1000;

/** 详情快照（L2 进入时按 sessionFile 事实读一次的成员信息；组件侧注入）。 */
export interface MemberSnapshot { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	/** 文件存在时的可读事实行（已格式化；不存在/读失败为 undefined → 显示指针语义）。 */
	lines?: string[];
}

/** 步骤状态 → 展示词表（StepStatus 与 StatusText 同词，仅窄化）。 */
function statusTextOf(step: { status: "running" | "done" | "failed" | "cancelled" }): StatusText {
	return step.status;
}

/** 时长字符串（ms → 人读；负值/缺省 "-"）。 */
export function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
	const secs = ms / MS_PER_SEC;
	if (secs < 60) return `${Math.round(secs * 10) / 10}s`;
	const minutes = Math.floor(secs / 60);
	const rest = Math.round(secs - minutes * 60);
	return `${minutes}m${rest}s`;
}

/** result 信封摘要行（脱敏后的折叠/展开内容；纯字符串变换）。 */
export function resultSummaryLines(
	step: { result?: { ok: boolean; value?: unknown; rawText?: string; error?: { code: string; message: string } } },
	expanded: boolean,
): string[] {
	const envelope = step.result;
	if (envelope === undefined) return ["  (not settled yet)"];
	if (!envelope.ok) {
		const err = envelope.error;
		return [`  ${err !== undefined ? `${err.code}: ${err.message}` : "(failed without detail)"}`.slice(0, DETAIL_LINE_MAX)];
	}
	const text = typeof envelope.value === "string" ? envelope.value : safeJson(envelope.value) ?? envelope.rawText ?? "";
	if (text === "") return ["  (empty result)"];
	const allLines = text.split("\n");
	if (expanded) {
		if (allLines.length > RESULT_EXPAND_MAX_LINES) {
			return [
				...allLines.slice(0, RESULT_EXPAND_MAX_LINES).map((l) => `  ${l}`.slice(0, DETAIL_LINE_MAX)),
				`  ${ELLIPSIS} ${allLines.length - RESULT_EXPAND_MAX_LINES} more lines`,
			];
		}
		return allLines.map((l) => `  ${l}`.slice(0, DETAIL_LINE_MAX));
	}
	if (allLines.length <= RESULT_FOLD_LINES) return allLines.map((l) => `  ${l}`.slice(0, DETAIL_LINE_MAX));
	return [
		...allLines.slice(0, RESULT_FOLD_LINES).map((l) => `  ${l}`.slice(0, DETAIL_LINE_MAX)),
		`  ${ELLIPSIS} ${allLines.length - RESULT_FOLD_LINES} more lines · ⏎ expand`,
	];
}

/** JSON 序列化防御（循环结构/BigInt 等 → undefined，回退 rawText）。 */
function safeJson(value: unknown): string | undefined {
	try {
		const text = JSON.stringify(value, null, 2);
		return text === undefined ? undefined : text;
	} catch {
		return undefined;
	}
}

/**
 * 构建 L2 右侧详情完整内容行（渲染与行数统计同源）。
 *
 * memberSnapshot = 组件在进入 L2 时按 sessionFile 一次性事实读的结果
 * （不周期重读成员文件；journal 步骤事实仍由提交事件推进）。
 */
export function buildStepDetailLines(
	step: {
		stepIndex: number;
		name: string;
		status: "running" | "done" | "failed" | "cancelled";
		attempt: number;
		reuse: boolean;
		model?: string;
		thinkingLevel?: string;
		phase?: string;
		phaseOccurrenceIndex?: number;
		startedAt: number;
		settledAt?: number;
		usage?: { input: number; output: number; totalTokens: number };
		durationMs?: number;
		error?: string;
		result?: { ok: boolean; value?: unknown; rawText?: string; error?: { code: string; message: string } };
		spillRef?: string;
		memberRecordId?: string;
		sessionFile?: string;
		callSiteId?: number;
	},
	opts: {
		expanded: boolean;
		theme: ThemeLike;
		width: number;
		memberSnapshot?: MemberSnapshot;
	},
): string[] {
	const width = Math.max(20, opts.width - BOX_BORDER_CHARS);
	const cut = lineCutter(width);
	const lines: string[] = [];
	pushDetailHeaderBlock(lines, step, opts, cut);
	pushDetailErrorBlock(lines, step, opts, cut);
	pushDetailResultBlock(lines, step, opts, cut);
	pushDetailSpillBlock(lines, step, opts, cut);
	pushDetailMemberBlock(lines, step, opts, cut);
	return lines;
}

/** 详情入参形状（buildStepDetailLines 签名的类型查询别名，块 helper 共用）。 */
type StepDetailInput = Parameters<typeof buildStepDetailLines>[0];
type StepDetailOpts = Parameters<typeof buildStepDetailLines>[1];
type DetailCut = (text: string) => string;

/** 行截断器（详情宽度 = 面板宽 − 盒边框；尾字符换省略号）。 */
function lineCutter(width: number): DetailCut {
	return (text) => (text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text);
}

/** [buildStepDetailLines 拆分] 头部块（step 身份 / status·model / attempt·时长·token / phase·callSite）。 */
function pushDetailHeaderBlock(lines: string[], step: StepDetailInput, opts: StepDetailOpts, cut: DetailCut): void {
	lines.push(opts.theme.fg("muted", `Detail · step #${step.stepIndex}`));
	lines.push(
		`${statusDotStr(statusTextOf(step), opts.theme)} ${step.status} · model: ${step.model ?? "-"}${
			step.thinkingLevel !== undefined ? ` (${step.thinkingLevel})` : ""
		}`,
	);
	const usage = step.usage;
	const tokenText = usage !== undefined ? `${usage.totalTokens} tok (in ${usage.input} / out ${usage.output})` : "tokens: -";
	lines.push(
		opts.theme.fg(
			"dim",
			cut(`attempt ${step.attempt}${step.reuse ? " · reuse" : ""} · ${formatDuration(step.durationMs)} · ${tokenText}`),
		),
	);
	const phaseText = step.phase !== undefined
		? `phase: ${step.phase}#${step.phaseOccurrenceIndex ?? 0}`
		: "phase: -";
	const siteText = step.callSiteId !== undefined ? ` · callSite #${step.callSiteId}` : " · unattributed";
	lines.push(opts.theme.fg("dim", cut(`${phaseText}${siteText}`)));
	lines.push("");
}

/** [buildStepDetailLines 拆分] Error 块（全文逐行，错误色）。 */
function pushDetailErrorBlock(lines: string[], step: StepDetailInput, opts: StepDetailOpts, cut: DetailCut): void {
	if (step.error === undefined) return;
	lines.push(opts.theme.fg("error", "Error"));
	for (const line of step.error.split("\n")) lines.push(opts.theme.fg("error", cut(`  ${line}`)));
	lines.push("");
}

/** [buildStepDetailLines 拆分] Result 块（展开提示 + 摘要行；running 无结果时零提示）。 */
function pushDetailResultBlock(lines: string[], step: StepDetailInput, opts: StepDetailOpts, cut: DetailCut): void {
	const expandHint = step.status === "running" && step.result === undefined ? "" : ` · ⏎ ${opts.expanded ? "collapse" : "expand"}`;
	lines.push(opts.theme.fg("muted", cut(`Result${expandHint}`)));
	lines.push(...resultSummaryLines(step, opts.expanded));
	lines.push("");
}

/** [buildStepDetailLines 拆分] Spill 块（溢出文件指针单行）。 */
function pushDetailSpillBlock(lines: string[], step: StepDetailInput, opts: StepDetailOpts, cut: DetailCut): void {
	if (step.spillRef === undefined) return;
	lines.push(opts.theme.fg("dim", cut(`spill: ${step.spillRef}`)));
}

/** [buildStepDetailLines 拆分] Member 块（recordId / sessionFile / 成员文件快照行）。 */
function pushDetailMemberBlock(lines: string[], step: StepDetailInput, opts: StepDetailOpts, cut: DetailCut): void {
	if (step.memberRecordId === undefined && step.sessionFile === undefined) return;
	lines.push(opts.theme.fg("muted", "Member"));
	if (step.memberRecordId !== undefined) lines.push(opts.theme.fg("dim", cut(`  record: ${step.memberRecordId}`)));
	if (step.sessionFile !== undefined) lines.push(opts.theme.fg("dim", cut(`  session: ${step.sessionFile}`)));
	for (const line of opts.memberSnapshot?.lines ?? []) lines.push(opts.theme.fg("dim", cut(`  ${line}`)));
	lines.push("");
}

/** L2 详情内容总行数（供滚动 max 计算；与渲染同源不重复生成第二份逻辑）。 */
export function stepDetailLineCount(
	step: Parameters<typeof buildStepDetailLines>[0],
	opts: { expanded: boolean; theme: ThemeLike; memberSnapshot?: MemberSnapshot },
): number {
	return buildStepDetailLines(step, { ...opts, width: DETAIL_LEN_PROBE_WIDTH }).length;
}

/** 超长文本字节截断（导出用；与 OUTPUT_TRUNCATE_BYTES 同源口径）。 */
export function truncateUtf8ByBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
	return `${buf.toString("utf8")}…`;
}
