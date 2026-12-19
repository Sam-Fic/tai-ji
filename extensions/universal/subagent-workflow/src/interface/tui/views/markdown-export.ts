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
 *
 * 写点 = ADR-0141 会话存储树 artifacts 域子目录
 * `<dataDir>/ext-sessions/<mainSessionId>/artifacts/workflow-traces/<runId>.md`
 * （会话产物语义；目录随会话删除整树级联回收，原 `<agentDir>/workflow-traces/`
 * 无界累积写点退役）。路径推导经 subagent-core workflow2 的 runArtifactsDir
 * （= shared paths.ts getSessionArtifactsDir 同字面镜像，对拍机检守护）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { redactRunViewEcho, runArtifactsDir, type PhaseOccurrence, type Step, type WorkflowRun } from "@zhushanwen/subagent-core/workflow2";

import { seqOrderedLogs } from "./panel-model.ts";
import { formatDuration, truncateUtf8ByBytes } from "./detail-content.ts";
import { OUTPUT_TRUNCATE_BYTES } from "./view-constants.ts";

/** 导出中单条日志/摘要的最大字节预算。 */
const EXPORT_ITEM_TRUNCATE_BYTES = 2000;
const JSON_INDENT_SPACES = 2;
const ONE_LINE_MAX_CHARS = 400;

/** 构建 trace Markdown 全文（纯函数；入参必须是（或将被再次脱敏的）折叠视图）。 */
export function buildTraceMarkdown(rawView: WorkflowRun): string {
	// 幂等再脱敏：面板持有的 view 已过 redactRunViewEcho，此处二次应用兜住
	// 「直接以磁盘折叠视图调用」的旁路（导出面恒等回显面）。
	const view = redactRunViewEcho(rawView);
	const lines: string[] = [];
	lines.push(...headerLines(view));
	lines.push(...phaseSections(view));
	lines.push(...runLogSection(view));
	lines.push(...settlementSection(view));
	return `${lines.join("\n")}\n`;
}

/** [buildTraceMarkdown 拆分] 头部段（身份 / lifecycle / 起止 / 时长 / 累计 token）。 */
function headerLines(view: WorkflowRun): string[] {
	const lines: string[] = [];
	lines.push(`# Workflow Run: ${view.spec.workflowName} (${view.spec.runId})`, "");
	lines.push(`- Status: ${lifecycleText(view)}`);
	lines.push(`- Script: ${view.spec.displayScriptPath}`);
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
	lines.push(
		`- Usage: ${usage.totalTokens} tokens (input ${usage.input} / output ${usage.output})`,
	);
	lines.push("");
	return lines;
}

/** [buildTraceMarkdown 拆分] Phases 段（逐 occurrence，段内按 stepIndex 升序列 step）。 */
function phaseSections(view: WorkflowRun): string[] {
	const lines: string[] = [];
	lines.push("## Phases", "");
	if (view.phaseOccurrences.length === 0) {
		lines.push("(no phase entered)", "");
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

/** [buildTraceMarkdown 拆分] Run log 段（seq 混排 run.logged）。 */
function runLogSection(view: WorkflowRun): string[] {
	const lines: string[] = [];
	lines.push("## Run log (seq-ordered)", "");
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

/** [buildTraceMarkdown 拆分] Settlement 段（outcome / error / spill / failedSteps / result 摘要）。 */
function settlementSection(view: WorkflowRun): string[] {
	const lines: string[] = [];
	lines.push("## Settlement", "");
	if (view.settlement === undefined) {
		lines.push(`(not settled — lifecycle ${view.lifecycle})`, "");
		return lines;
	}
	lines.push(`- Outcome: ${view.settlement.outcome}`);
	if (view.settlement.error !== undefined) lines.push(`- Error: ${oneLine(view.settlement.error)}`);
	if (view.settlement.spillRef !== undefined) lines.push(`- Spill: ${view.settlement.spillRef}`);
	pushFailedStepLines(view, lines);
	pushResultLines(view, lines);
	lines.push("");
	return lines;
}

/** [settlementSection 拆分] failedSteps 逐条行（stepIndex + name + 可选 error）。 */
function pushFailedStepLines(view: WorkflowRun, lines: string[]): void {
	const failedSteps = view.settlement?.failedSteps;
	if (failedSteps === undefined || failedSteps.length === 0) return;
	for (const failed of failedSteps) {
		lines.push(`- Failed step: #${failed.stepIndex} ${failed.name}${failed.error !== undefined ? ` — ${oneLine(failed.error)}` : ""}`);
	}
}

/** [settlementSection 拆分] result 摘要块（脱敏 + 截断，代码围栏）。 */
function pushResultLines(view: WorkflowRun, lines: string[]): void {
	if (view.settlement?.result === undefined) return;
	lines.push("", "**Result (redacted, truncated):**", "", "```");
	lines.push(...truncateUtf8ByBytes(safeText(view.settlement.result), OUTPUT_TRUNCATE_BYTES).split("\n"));
	lines.push("```");
}

/** 面板/导出共用的 export 入口：写会话存储树 artifacts 域的 `workflow-traces/<runId>.md` 并 notify。 */
export function exportTraceToFile(view: WorkflowRun, ctx: ExtensionContext, mainSessionId: string): void {
	const dir = pathJoin(runArtifactsDir(mainSessionId), "workflow-traces");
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
	if (step.memberSubagentId !== undefined) lines.push(`- memberSubagentId: ${step.memberSubagentId}`);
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
		return JSON.stringify(value, null, JSON_INDENT_SPACES) ?? undefined;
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
	return flat.length > ONE_LINE_MAX_CHARS ? `${flat.slice(0, ONE_LINE_MAX_CHARS - 1)}…` : flat;
}

function isoOf(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "-";
	return new Date(ms).toISOString();
}
