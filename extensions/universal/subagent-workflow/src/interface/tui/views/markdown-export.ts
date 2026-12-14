/**
 * `s` 键 journal Markdown 导出（api.md 面板契约：仅 journal 可证明内容）。
 *
 * 内容 = Run 身份/lifecycle/outcome/起止/累计 token、逐 PhaseOccurrence、逐 Step
 * 状态/模型/时长/token/error/结果摘要/sessionFile、按 seq 混排的 `run.logged`、
 * 终局 settlement 摘要；视图为脱敏投影（redactRunViewEcho 已应用于面板持有的
 * view，本模块导出前再做一次幂等脱敏——回显面防线双保险）。
 *
 * 明确不导出：Budget（已删域）、Prompt 段、toolCalls 大数组（journal 从不保存，
 * I8——导出不得编造这些段）、源码坐标（callSiteId 仅内部键）。
 *
 * 本文件构建为纯函数（可单测）；落盘 + notify 的 IO 边在 exportTraceToFile。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { redactRunViewEcho, type PhaseOccurrence, type Step, type WorkflowRun } from "@zhushanwen/subagent-core/workflow2";

import { seqOrderedLogs } from "./panel-model.ts";
import { formatDuration, truncateUtf8ByBytes } from "./detail-content.ts";
import { OUTPUT_TRUNCATE_BYTES } from "./view-constants.ts";

/** 导出中单条日志/摘要的最大字节预算。 */
const EXPORT_ITEM_TRUNCATE_BYTES = 2000;

/** 构建 trace Markdown 全文（纯函数；入参必须是（或将被再次脱敏的）折叠视图）。 */
export function buildTraceMarkdown(rawView: WorkflowRun): string {
	// 幂等再脱敏：面板持有的 view 已过 redactRunViewEcho，此处二次应用兜住
	// 「直接以磁盘折叠视图调用」的旁路（导出面恒等回显面）。
	const view = redactRunViewEcho(rawView);
	// 每段 helper 返回含段尾空行的完整段，顺序拼接即全文。
	const lines = [
		...runHeaderLines(view),
		...phaseSectionLines(view),
		...runLogSectionLines(view),
		...settlementSectionLines(view),
	];
	return `${lines.join("\n")}\n`;
}

/** run 身份 + lifecycle/起止/时长/usage 元信息段（含段尾空行）。 */
function runHeaderLines(view: WorkflowRun): string[] {
	const lines = [
		`# Workflow Run: ${view.spec.workflowName} (${view.spec.runId})`,
		"",
		`- Status: ${lifecycleText(view)}`,
		`- Script: ${view.spec.displayScriptPath}`,
	];
	if (view.spec.slug !== undefined) lines.push(`- Slug: ${view.spec.slug}`);
	if (view.modelOverride !== undefined) {
		lines.push(`- Model override: ${view.modelOverride.provider}/${view.modelOverride.modelId}`);
	}
	lines.push(`- Started: ${isoOf(runStartedAtMs(view))}`);
	lines.push(`- Ended: ${view.settlement !== undefined ? isoOf(view.settlement.settledAt) : "-"}`);
	lines.push(
		`- Duration: ${runStartedAtMs(view) !== undefined
			? formatDuration((view.settlement?.settledAt ?? Date.now()) - (runStartedAtMs(view) as number))
			: "-"}`,
	);
	const usage = view.usageTotal;
	lines.push(`- Usage: ${usage.totalTokens} tokens (input ${usage.input} / output ${usage.output})`);
	lines.push("");
	return lines;
}

/** 逐 PhaseOccurrence / 逐 Step 段（含段尾空行；空集占位行也自带空行）。 */
function phaseSectionLines(view: WorkflowRun): string[] {
	const lines: string[] = ["## Phases", ""];
	if (view.phaseOccurrences.length === 0) {
		lines.push("(no phase entered)", "");
		return lines;
	}
	for (const occ of view.phaseOccurrences) {
		lines.push(`### Phase: ${occ.phase} (occurrence #${occ.occurrenceIndex}, entered ${isoOf(occ.enteredAt)})`, "");
		const steps = occSteps(view, occ);
		if (steps.length === 0) {
			lines.push("(no step in this occurrence)", "");
			continue;
		}
		for (const step of steps) lines.push(...stepLines(step), "");
	}
	return lines;
}

/** 按 seq 混排的 run.logged 段（含段尾空行；空集占位行也自带空行）。 */
function runLogSectionLines(view: WorkflowRun): string[] {
	const lines: string[] = ["## Run log (seq-ordered)", ""];
	const logs = seqOrderedLogs(view);
	if (logs.length === 0) {
		lines.push("(no run.logged events)", "");
		return lines;
	}
	for (const entry of logs) {
		const tag = entry.truncated === true ? " [truncated]" : "";
		lines.push(`- [${entry.seq}] [${entry.level}]${tag} ${oneLine(entry.message)}`);
	}
	lines.push("");
	return lines;
}

/** 终局 settlement 段（含段尾空行；未落定占位行也自带空行）。 */
function settlementSectionLines(view: WorkflowRun): string[] {
	const lines: string[] = ["## Settlement", ""];
	if (view.settlement === undefined) {
		lines.push(`(not settled — lifecycle ${view.lifecycle})`, "");
		return lines;
	}
	lines.push(`- Outcome: ${view.settlement.outcome}`);
	if (view.settlement.error !== undefined) lines.push(`- Error: ${oneLine(view.settlement.error)}`);
	if (view.settlement.spillRef !== undefined) lines.push(`- Spill: ${view.settlement.spillRef}`);
	if (view.settlement.failedSteps !== undefined && view.settlement.failedSteps.length > 0) {
		for (const failed of view.settlement.failedSteps) {
			lines.push(`- Failed step: #${failed.stepIndex} ${failed.name}${failed.error !== undefined ? ` — ${oneLine(failed.error)}` : ""}`);
		}
	}
	if (view.settlement.result !== undefined) {
		lines.push("", "**Result (redacted, truncated):**", "", "```");
		lines.push(...truncateUtf8ByBytes(safeText(view.settlement.result), OUTPUT_TRUNCATE_BYTES).split("\n"));
		lines.push("```");
	}
	lines.push("");
	return lines;
}

/** 面板/导出共用的 export 入口：写 `<agentDir>/workflow-traces/<runId>.md` 并 notify。 */
export function exportTraceToFile(view: WorkflowRun, ctx: ExtensionContext): void {
	const dir = pathJoin(getAgentDir(), "workflow-traces");
	const filePath = pathJoin(dir, `${view.spec.runId}.md`);
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(filePath, buildTraceMarkdown(view), "utf8");
		ctx.ui.notify(`Trace exported: ${filePath}`, "info");
	} catch (err) {
		ctx.ui.notify(`Export failed: ${err instanceof Error ? err.message : String(err)}`, "error");
	}
}

// ── 私有拼装 ─────────────────────────────────────────────────────────────────

function lifecycleText(view: WorkflowRun): string {
	return view.outcome !== undefined ? `${view.lifecycle} (${view.outcome})` : view.lifecycle;
}

/** run 起始 epoch ms（首 occurrence enteredAt ∪ 首 step startedAt 取小；无则 undefined）。 */
function runStartedAtMs(view: WorkflowRun): number | undefined {
	let started: number | undefined;
	for (const occ of view.phaseOccurrences) {
		if (started === undefined || occ.enteredAt < started) started = occ.enteredAt;
	}
	for (const step of view.steps.values()) {
		if (started === undefined || step.startedAt < started) started = step.startedAt;
	}
	return started;
}

function occSteps(view: WorkflowRun, occ: PhaseOccurrence): Step[] {
	return occ.stepIndices
		.map((index) => view.steps.get(index))
		.filter((step): step is Step => step !== undefined)
		.sort((a, b) => a.stepIndex - b.stepIndex);
}

function stepLines(step: Step): string[] {
	const lines: string[] = [];
	lines.push(`#### [#${step.stepIndex}] ${step.name} — ${step.status}`);
	lines.push(`- Model: ${step.model ?? "-"}${step.thinkingLevel !== undefined ? ` (${step.thinkingLevel})` : ""}`);
	lines.push(`- Attempt: ${step.attempt}${step.reuse ? " (reuse)" : ""}`);
	lines.push(`- Phase: ${step.phase ?? "-"}#${step.phaseOccurrenceIndex ?? "-"}`);
	lines.push(`- Duration: ${formatDuration(step.durationMs)}`);
	lines.push(
		`- Tokens: ${step.usage !== undefined
			? `${step.usage.totalTokens} (input ${step.usage.input} / output ${step.usage.output})`
			: "-"}`,
	);
	if (step.error !== undefined) lines.push(`- Error: ${oneLine(step.error)}`);
	if (step.memberRecordId !== undefined) lines.push(`- memberRecordId: ${step.memberRecordId}`);
	if (step.sessionFile !== undefined) lines.push(`- sessionFile: ${step.sessionFile}`);
	if (step.spillRef !== undefined) lines.push(`- Spill: ${step.spillRef}`);
	if (step.result !== undefined || step.status !== "running") {
		lines.push("", "**Result (redacted, truncated):**", "", "```");
		lines.push(...truncateUtf8ByBytes(resultText(step), EXPORT_ITEM_TRUNCATE_BYTES).split("\n"));
		lines.push("```");
	}
	return lines;
}

/** 步骤结果摘要文本（脱敏后取值；失败信封给 code+message，成功给 value/rawText）。 */
function resultText(step: Step): string {
	if (step.result === undefined) return "(not settled)";
	if (!step.result.ok) {
		return step.result.error !== undefined ? `${step.result.error.code}: ${step.result.error.message}` : "(failed without detail)";
	}
	if (typeof step.result.value === "string") return step.result.value;
	const json = safeJsonText(step.result.value);
	return json ?? step.result.rawText ?? "(empty result)";
}

function safeJsonText(value: unknown): string | undefined {
	try {
		return JSON.stringify(value, null, 2) ?? undefined;
	} catch {
		return undefined;
	}
}

function safeText(value: unknown): string {
	if (typeof value === "string") return value;
	return safeJsonText(value) ?? "(unserializable result)";
}

function oneLine(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > 400 ? `${flat.slice(0, 399)}…` : flat;
}

function isoOf(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "-";
	return new Date(ms).toISOString();
}
