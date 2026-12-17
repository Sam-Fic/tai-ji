/**
 * TUI 面板帧渲染（纯函数：模型 + 导航态 + 主题 → 终端行数组）。
 *
 * 布局口径沿用旧 WorkflowsView 的有效经验（box 框 + 左右分屏 + 固定 body 高度 +
 * pad 到满屏），数据面全部换成 E30/E31 新架构产物（PanelModel——共享派生画布），
 * 旧 IF11 签名比对与 trace 轮询不在本层存在（刷新唯一入口 = 提交事件 →
 * requestRender，见 WorkflowsView）。
 *
 * 命名面：卡名/实例名一律消费共享派生的人类可读降级（deriveWorkflowCanvas 的
 * title——零 `*` 零 `L<行>:<列>` 零裸表达式原文，与 GUI 浮层同源）。
 */

import { ELLIPSIS, statusDotStr, type StatusText, type ThemeLike } from "../../format/format.ts";
import type { WorkflowCanvasCard } from "@zhushanwen/extension-protocol/workflow-canvas";
import { b, dashes, padToVisible, plainBorder, walled } from "../tui-kit.ts";
import type { Step } from "@zhushanwen/subagent-core/workflow2";
import type { PanelModel } from "./panel-model.ts";
import { buildStepDetailLines, formatDuration, type MemberSnapshot } from "./detail-content.ts";
import type { PanelNavState } from "./panel-nav.ts";
import { clampPanelScroll } from "./panel-nav.ts";
import { BOX_BORDER_CHARS, HEADER_FOOTER_LINES, MIN_BODY_LINES, SIDEBAR_WIDTH } from "./view-constants.ts";

/** 分屏视图固定头部行数（title + separator = 2）。 */
const SPLIT_HEADER_LINES = 2;
/** overlay 居中计算的除数。 */
const CENTER_DIVISOR = 2;
/** 固定 body 高度比例（屏高 2/3）。 */
const BODY_HEIGHT_NUMERATOR = 2;
const BODY_HEIGHT_DENOMINATOR = 3;

/** 固定 body 高度（与旧实现同口径：header/border/footer 预算 + 屏高 2/3）。 */
export function panelBodyHeight(screenHeight: number): number {
	return Math.max(MIN_BODY_LINES, Math.floor((screenHeight * BODY_HEIGHT_NUMERATOR) / BODY_HEIGHT_DENOMINATOR) - HEADER_FOOTER_LINES);
}

/** 计算滚动视口起始 index（选中项居中，顶/底贴边；与旧实现同算法）。 */
function computeViewport(
	totalCount: number,
	selectedIdx: number,
	bodyH: number,
): { startIdx: number; viewportH: number } {
	const viewportH = Math.max(0, bodyH - SPLIT_HEADER_LINES);
	if (viewportH <= 0) return { startIdx: 0, viewportH: 0 };
	if (totalCount <= viewportH) return { startIdx: 0, viewportH };
	const maxStart = Math.max(0, totalCount - viewportH);
	const center = Math.floor(selectedIdx - viewportH / CENTER_DIVISOR);
	return { startIdx: Math.max(0, Math.min(center, maxStart)), viewportH };
}

/** mergeBody：左列 + │ 分隔 + 右列（分隔线 borderMuted）。 */
function mergeBody(lines: string[], leftLines: string[], rightLines: string[], theme: ThemeLike): void {
	const height = Math.max(leftLines.length, rightLines.length);
	for (let i = 0; i < height; i++) {
		const left = padToVisible(leftLines[i] ?? "", SIDEBAR_WIDTH);
		lines.push(left + b(theme, "│") + (rightLines[i] ?? ""));
	}
}

/** lifecycle/outcome → 展示词（statusDotStr 词表同源）。 */
function lifecycleStatus(view: PanelModel["view"]): StatusText {
	if (view.lifecycle === "running") return "running";
	if (view.lifecycle === "interrupted") return "interrupted";
	return view.outcome ?? "done";
}

/** 整帧渲染（header + body（按层）+ 底框 + footer；调用方 pad 到满屏）。 */
export function renderPanelFrame(
	model: PanelModel,
	state: PanelNavState,
	theme: ThemeLike,
	screenWidth: number,
	screenHeight: number,
	memberSnapshot: MemberSnapshot | undefined,
): string[] {
	const lines: string[] = [];
	const contentWidth = screenWidth - BOX_BORDER_CHARS;
	const mainWidth = contentWidth - SIDEBAR_WIDTH - 1;
	const viewH = panelBodyHeight(screenHeight);

	renderHeader(lines, model, theme, contentWidth);

	const bodyStart = lines.length;
	if (state.level === 0) {
		renderLevel0(lines, model, state, theme, mainWidth, viewH);
	} else if (state.level === 1) {
		renderLevel1(lines, model, state, theme, mainWidth, viewH);
	} else {
		renderLevel2(lines, model, state, theme, mainWidth, viewH, memberSnapshot);
	}
	for (let i = bodyStart; i < lines.length; i++) {
		lines[i] = walled(theme, lines[i], contentWidth);
	}
	lines.push(plainBorder(theme, "╰", "╯", contentWidth));
	renderFooter(lines, model, state, theme);
	return lines;
}

/** Header：╭─╮ + run 名 + lifecycle 徽标 · 步骤进度 · elapsed · tokens。 */
function renderHeader(lines: string[], model: PanelModel, theme: ThemeLike, contentWidth: number): void {
	const spec = model.view.spec;
	const elapsedText = model.startedAtMs !== undefined
		? formatDuration((model.view.settlement?.settledAt ?? Date.now()) - model.startedAtMs)
		: "-";
	const right = `${statusDotStr(lifecycleStatus(model.view), theme)} ${lifecycleStatus(model.view)}${
		model.view.outcome !== undefined ? ` (${model.view.outcome})` : ""
	} · ${model.settledCount}/${model.stepCount} steps · ${elapsedText} · ${model.totalTokens} tok`;
	const nameLine = theme.bold(spec.workflowName) + (spec.slug !== undefined ? theme.fg("dim", ` · ${spec.slug}`) : "");
	lines.push(plainBorder(theme, "╭", "╮", contentWidth));
	lines.push(walled(theme, nameLine, contentWidth));
	lines.push(walled(theme, theme.fg("muted", right), contentWidth));
	lines.push(plainBorder(theme, "├", "┤", contentWidth));
}

/** 卡片概览行：`● <title> ×N · k done` / 待触发 `○ <title> · pending`。 */
function cardOverviewLine(card: WorkflowCanvasCard, theme: ThemeLike): string {
	if (card.pending) {
		return `○ ${card.title} · pending`;
	}
	const instances = card.instances;
	const done = instances.filter((i) => i.step.status === "done").length;
	const failed = instances.filter((i) => i.step.status === "failed").length;
	const cancelled = instances.filter((i) => i.step.status === "cancelled").length;
	const running = instances.filter((i) => i.step.status === "running").length;
	const parts: string[] = [];
	if (running > 0) parts.push(`${running} running`);
	if (done > 0) parts.push(`${done} done`);
	if (failed > 0) parts.push(`${failed} failed`);
	if (cancelled > 0) parts.push(`${cancelled} cancelled`);
	const dot = running > 0 ? statusDotStr("running", theme) : failed > 0 ? statusDotStr("failed", theme) : statusDotStr(done + cancelled === instances.length ? "done" : "pending", theme);
	return `${dot} ${card.title}${instances.length > 1 ? ` ×${instances.length}` : ""} · ${parts.join(" ")}`;
}

/** L0：左 occurrence 列表（Cycle 泳道标注），右本列卡概览 + branch 声明标签。 */
function renderLevel0(
	lines: string[],
	model: PanelModel,
	state: PanelNavState,
	theme: ThemeLike,
	mainWidth: number,
	bodyH: number,
): void {
	const leftLines: string[] = [];
	const rightLines: string[] = [];
	const occurrences = model.occurrences;

	leftLines.push(theme.fg("muted", "Phases"));
	leftLines.push(dashes(theme, SIDEBAR_WIDTH));
	const { startIdx, viewportH } = computeViewport(occurrences.length, state.occIdx, bodyH);
	for (let i = startIdx; i < startIdx + viewportH && i < occurrences.length; i++) {
		const occ = occurrences[i];
		if (occ === undefined) continue;
		const selected = i === state.occIdx;
		const pointer = selected ? "❯ " : "  ";
		const cycleTag = occ.cycle > 1 ? ` · Cycle ${occ.cycle}` : "";
		const label = `${pointer}${statusDotStr(listDot(model, occ), theme)} ${occ.phase}${cycleTag} · ${occ.stepIndices.length} steps`;
		leftLines.push(truncPlain(label, SIDEBAR_WIDTH));
	}
	while (leftLines.length < bodyH) leftLines.push("");
	leftLines.length = bodyH;

	const selected = occurrences[state.occIdx];
	rightLines.push(
		theme.fg(
			"muted",
			selected !== undefined
				? `${selected.phase} · ${selected.cards.filter((c) => !c.pending).length} cards · ${selected.tokens} tok`
				: "(no phase)",
		),
	);
	rightLines.push(dashes(theme, mainWidth));
	if (selected !== undefined) {
		const cardViewport = computeViewport(selected.cards.length, 0, bodyH);
		const visibleCards = selected.cards.slice(cardViewport.startIdx, cardViewport.startIdx + cardViewport.viewportH);
		for (const card of visibleCards) rightLines.push(truncPlain(cardOverviewLine(card, theme), mainWidth));
		if (selected.cards.length === 0) rightLines.push(theme.fg("dim", "  (no static cards — runtime-only view)"));
		for (const label of selected.branchLabels.slice(0, Math.max(0, bodyH - rightLines.length - 1))) {
			rightLines.push(theme.fg("dim", truncPlain(`⌥ ${label}`, mainWidth)));
		}
		const unattributed = model.unattributedStepIndices.length;
		if (unattributed > 0 && rightLines.length < bodyH) {
			rightLines.push(theme.fg("warning", truncPlain(`⚠ unattributed instances: ${unattributed}`, mainWidth)));
		}
	}
	while (rightLines.length < bodyH) rightLines.push("");
	rightLines.length = bodyH;
	mergeBody(lines, leftLines, rightLines, theme);
}

/** L1：左 = 本列步骤列表（卡分组标注），右 = 选中步骤摘要。 */
function renderLevel1(
	lines: string[],
	model: PanelModel,
	state: PanelNavState,
	theme: ThemeLike,
	mainWidth: number,
	bodyH: number,
): void {
	const leftLines = level1LeftLines(model, state, theme, bodyH);
	const rightLines = level1RightLines(model, state, theme, mainWidth, bodyH);
	mergeBody(lines, leftLines, rightLines, theme);
}

/** [renderLevel1 拆分] 左列：本列步骤列表（卡分组标注 + viewport 窗口，pad 到满高）。 */
function level1LeftLines(model: PanelModel, state: PanelNavState, theme: ThemeLike, bodyH: number): string[] {
	const leftLines: string[] = [];
	const selected = model.occurrences[state.occIdx];
	const stepEntries = stepEntriesOf(model, state);
	leftLines.push(theme.fg("muted", selected !== undefined ? `${selected.phase} steps` : "Steps"));
	leftLines.push(dashes(theme, SIDEBAR_WIDTH));
	const { startIdx, viewportH } = computeViewport(stepEntries.length, state.stepIdx, bodyH);
	for (let i = startIdx; i < startIdx + viewportH && i < stepEntries.length; i++) {
		const entry = stepEntries[i];
		if (entry === undefined) continue;
		const pointer = i === state.stepIdx ? "❯ " : "  ";
		const step = model.stepByIndex.get(entry.stepIndex);
		const dot = statusDotStr(step?.status ?? "pending", theme);
		leftLines.push(truncPlain(`${pointer}${dot} ${entry.cardTitle !== undefined ? `${entry.cardTitle} · ` : ""}#${entry.stepIndex} ${step?.name ?? ""}`, SIDEBAR_WIDTH));
	}
	while (leftLines.length < bodyH) leftLines.push("");
	leftLines.length = bodyH;
	return leftLines;
}

/** [renderLevel1 拆分] 右列：选中步骤摘要（未选占位，pad 到满高）。 */
function level1RightLines(model: PanelModel, state: PanelNavState, theme: ThemeLike, mainWidth: number, bodyH: number): string[] {
	const rightLines: string[] = [];
	rightLines.push(theme.fg("muted", "Step summary"));
	rightLines.push(dashes(theme, mainWidth));
	const current = stepEntriesOf(model, state)[state.stepIdx];
	const step = current !== undefined ? model.stepByIndex.get(current.stepIndex) : undefined;
	if (step !== undefined) {
		pushStepSummaryLines(rightLines, step, theme, mainWidth);
	} else {
		rightLines.push(theme.fg("dim", "  (no step selected)"));
	}
	while (rightLines.length < bodyH) rightLines.push("");
	rightLines.length = bodyH;
	return rightLines;
}

/** [level1RightLines 拆分] 单步摘要行（状态头 / 维度行 / error / result 首行）。 */
function pushStepSummaryLines(lines: string[], step: Step, theme: ThemeLike, mainWidth: number): void {
	lines.push(`${statusDotStr(step.status, theme)} #${step.stepIndex} ${step.name}`);
	lines.push(
		theme.fg(
			"dim",
			truncPlain(
				`${step.status} · ${step.model ?? "-"} · ${formatDuration(step.durationMs)} · ${
					step.usage?.totalTokens !== undefined ? `${step.usage.totalTokens} tok` : "tokens: -"
				}${step.phase !== undefined ? ` · ${step.phase}#${step.phaseOccurrenceIndex ?? 0}` : ""}`,
				mainWidth,
			),
		),
	);
	if (step.error !== undefined) {
		lines.push(theme.fg("error", truncPlain(`  error: ${firstLineOf(step.error)}`, mainWidth)));
	}
	lines.push(theme.fg("dim", truncPlain(`  ${firstLineOf(resultFirstLine(step))}`, mainWidth)));
}

/** L2：左 = 步骤列表（窄列），右 = 完整步骤详情（viewport 截断 + 滚动）。 */
function renderLevel2(
	lines: string[],
	model: PanelModel,
	state: PanelNavState,
	theme: ThemeLike,
	mainWidth: number,
	viewH: number,
	memberSnapshot: MemberSnapshot | undefined,
): void {
	const leftLines: string[] = [];
	const rightLines: string[] = [];
	const stepEntries = stepEntriesOf(model, state);

	leftLines.push(theme.fg("muted", "Steps"));
	leftLines.push(dashes(theme, SIDEBAR_WIDTH));
	for (let i = 0; i < stepEntries.length; i++) {
		const entry = stepEntries[i];
		if (entry === undefined) continue;
		const pointer = i === state.stepIdx ? "❯ " : "  ";
		const step = model.stepByIndex.get(entry.stepIndex);
		leftLines.push(truncPlain(`${pointer}#${entry.stepIndex} ${step?.name ?? ""}`, SIDEBAR_WIDTH));
	}

	const current = stepEntries[state.stepIdx];
	const step = current !== undefined ? model.stepByIndex.get(current.stepIndex) : undefined;
	if (step !== undefined) {
		const content = buildStepDetailLines(step, { expanded: state.expanded, theme, width: mainWidth, memberSnapshot });
		const contentCount = content.length;
		const scrolled = clampPanelScroll(state.scrollOffset, state.followTail && step.status === "running", viewH, contentCount);
		state.scrollOffset = scrolled.scrollOffset;
		state.followTail = scrolled.followTail;
		const start = state.scrollOffset;
		const visible = content.slice(start, start + viewH);
		while (visible.length < viewH) visible.push("");
		rightLines.push(...visible);
		if (contentCount > viewH) {
			const end = Math.min(start + viewH, contentCount);
			rightLines[0] = theme.fg("muted", `Detail (${start + 1}-${end}/${contentCount})`);
		}
	} else {
		rightLines.push(theme.fg("dim", "  (no step)"));
	}
	const leftPadded: string[] = [];
	for (let i = 0; i < viewH; i++) leftPadded.push(leftLines[i] ?? "");
	mergeBody(lines, leftPadded, rightLines, theme);
}

/** Footer（框外）：nav hint + 动作键提示。 */
function renderFooter(lines: string[], model: PanelModel, state: PanelNavState, theme: ThemeLike): void {
	const navPart = state.level === 0
		? "↑↓ phase · ⏎ enter"
		: state.level === 1
			? "↑↓ step · ⏎ detail"
			: "↑↓ step · ⏎ expand · PgUp/PgDn scroll";
	const actionParts: string[] = [];
	if (model.view.lifecycle === "running") actionParts.push("a abort");
	actionParts.push("s export");
	actionParts.push("esc back");
	lines.push("");
	lines.push(theme.fg("muted", `${navPart} · ${actionParts.join(" · ")}`));
}

// ── 私有 helper ───────────────────────────────────────────────────────────────

/** L1/L2 的步骤条目（卡标题挂接；未归属实例 cardTitle = undefined 进尾部）。 */
export interface PanelStepEntry { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	stepIndex: number;
	cardTitle?: string;
}

/** 当前 occurrence 的步骤条目（卡实例序 + 未归属组兜底）。 */
function stepEntriesOf(model: PanelModel, state: PanelNavState): PanelStepEntry[] {
	return panelStepEntries(model, state.occIdx);
}

/**
 * 指定 occurrence 的步骤条目序（L1/L2 列表与组件「当前步骤」的唯一序源）：卡实例序 +
 * 未归属组兜底。组件的 currentStepOf / navShape 必须走同一函数——按 stepIndices 数值序
 * 取步会与渲染列表的卡序错位（高亮行与详情行不是同一步：成员快照 / 滚动收敛按另一步算）。
 */
export function panelStepEntries(model: PanelModel, occIdx: number): PanelStepEntry[] {
	const selected = model.occurrences[occIdx];
	const entries: PanelStepEntry[] = [];
	if (selected !== undefined) {
		for (const card of selected.cards) {
			for (const instance of card.instances) {
				if (selected.stepIndices.includes(instance.stepIndex)) {
					entries.push({ stepIndex: instance.stepIndex, cardTitle: card.title });
				}
			}
		}
		for (const stepIndex of selected.stepIndices) {
			if (!entries.some((entry) => entry.stepIndex === stepIndex)) {
				entries.push({ stepIndex });
			}
		}
	}
	return entries;
}

/** occurrence 状态点（任一 running → running；任一 failed → failed；有步骤全落定 → done；空列 → pending）。 */
function listDot(model: PanelModel, occ: { stepIndices: number[] }): StatusText {
	const steps = occ.stepIndices
		.map((index) => model.stepByIndex.get(index))
		.filter((step): step is Step => step !== undefined);
	if (steps.length === 0) return "pending";
	if (steps.some((step) => step.status === "running")) return "running";
	if (steps.some((step) => step.status === "failed")) return "failed";
	return "done";
}

function truncPlain(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, Math.max(1, width - 1))}${ELLIPSIS}` : text;
}

function firstLineOf(text: string): string {
	return text.split("\n")[0] ?? "";
}

function resultFirstLine(step: Step): string {
	const envelope = step.result;
	if (envelope === undefined) return "(running — awaiting settlement)";
	if (!envelope.ok) return envelope.error !== undefined ? `${envelope.error.code}: ${envelope.error.message}` : "failed";
	const value = typeof envelope.value === "string" ? envelope.value : JSON.stringify(envelope.value) ?? envelope.rawText ?? "";
	return value === "" ? "(empty result)" : value;
}
