/**
 * workflow2 三工具注册（workflow-redesign trunk，api.md「工具」节）。
 *
 * - workflow_run（常驻）：按绝对路径异步发起任意单文件工作流脚本，立即返回 runId。
 * - workflow_control（deferred）：status / abort / resume 统一控制面。
 *
 * 并行派发 + 聚合走 subagent_start 的 group 组追加机制（subagent-domain-redesign M3：
 * subagent_batch 工具与内置 batch.js 已退役）。
 *
 * pi 工具名一律下划线（ADR 全仓裁决：codemode 标识符转换恒等，三通道同名）。
 */

import os from "node:os";

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { displayWorkflowName } from "@zhushanwen/subagent-core";
import { Workflow2Error, isWorkflow2Error, isWorkflowRunId } from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { ID_PREVIEW_LENGTH } from "../interface/format/id-preview.ts";
import { optionSlugSuffix, renderTextResult } from "../interface/tool/tool-shared.ts";
import { getWorkflow2Assembly, requireRootSessionId } from "./engine-assembly.ts";

const logger = getLogger("workflow2-tools");

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 单 run 步骤行渲染预算（api.md：超 8,000 字符优先保留失败行）。 */
const STATUS_RENDER_BUDGET_CHARS = 8000;

/** 错误 → 工具结果文本（结构化 Workflow2Error 带 code；其余原样）。 */
function errorText(err: unknown): string {
	if (err instanceof Workflow2Error || isWorkflow2Error(err)) {
		const w2 = err as Workflow2Error;
		return `${w2.message}`;
	}
	return err instanceof Error ? err.message : String(err);
}

function textResult(text: string, isError: boolean, details?: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(isError ? { isError: true as const } : {}),
	};
}

/**
 * TUI 标题行（平台契约项 renderCall）：与实际调用同形——run 名取 basename 短名
 * （与 subagent 标题行的 displayAgentName 对称），slug 追加 accent 段。
 *
 * 只做纯展示，不读引擎/磁盘：renderCall 会在参数流式拼接中调用（args 可能残缺），
 * 任何解析失败都必须降级为空串而不是抛错（抛错会污染 TUI 渲染线程）。
 */
function workflowRunRenderCall(args: Record<string, unknown>, theme: Theme): Text {
	const name = typeof args.name === "string" && args.name !== "" ? displayWorkflowName(args.name) : "";
	return new Text(
		theme.fg("toolTitle", theme.bold("workflow_run ")) +
			theme.fg("accent", name) +
			optionSlugSuffix(args.slug, theme),
		0,
		0,
	);
}

/** control 标题行：action + runId 短前缀（与浮层/GUI 的 id 预览同长）。 */
function workflowControlRenderCall(args: Record<string, unknown>, theme: Theme): Text {
	const action = typeof args.action === "string" ? args.action : "";
	const runId = typeof args.runId === "string" ? ` ${args.runId.slice(0, ID_PREVIEW_LENGTH)}` : "";
	return new Text(
		theme.fg("toolTitle", theme.bold("workflow_control ")) +
			theme.fg("muted", action) +
			theme.fg("dim", runId),
		0,
		0,
	);
}

// ── workflow_run ─────────────────────────────────────────────────────────────

const WorkflowRunParams = Type.Object({
	name: Type.String({ description: "Absolute path to a single-file .js workflow script (supports ~/ expansion; must carry a /* @pi-meta */ block)." }),
	args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arguments passed to $ARGS; validated against the script's @pi-meta parameters schema." })),
	slug: Type.Optional(Type.String({ maxLength: 35, description: "Short label (max 35 chars)." })),
	model: Type.Optional(Type.String({ description: "Run-level initial model override (provider/modelId)." })),
	thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l)))),
});

/**
 * 注册 workflow_run（常驻暴露）。发起前置拒绝零副作用：脚本缺失 / meta 非法 /
 * 参数不合 schema / 模型不在目录 / 静态检查命中 → isError 且不创建 journal。
 */
export function registerWorkflowRunTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "workflow_run",
		label: "Workflow Run",
		description:
			"Start a single-file workflow script by absolute path. Runs in background; returns the runId immediately and a single completion notice is delivered when it settles. Use workflow_control for status/abort/resume.",
		promptSnippet: "Run a workflow script in background",
		promptGuidelines: [
			"Refs come from <available_workflows>; read the <location> script for @pi-meta parameters before passing args.",
			"Call shape (JSON): {\"name\":\"<abs .js path>\",\"args\":{...}} — never flatten args sub-fields to the top level.",
			"Do not poll for completion: the wf-done notice (collect id = runId) arrives via collect_results.",
		],
		parameters: WorkflowRunParams,
		renderCall: workflowRunRenderCall,
		renderResult: renderTextResult,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
			if (signal?.aborted === true) {
				throw new Error("workflow_run aborted before dispatch");
			}
			try {
				const engine = getWorkflow2Assembly().engine;
				const scriptPath = expandHome(params.name);
				const started = await engine.startRun({
					rootSessionId: requireRootSessionId(),
					scriptPath,
					args: params.args ?? {},
					...(params.slug !== undefined ? { slug: params.slug } : {}),
					...(params.model !== undefined ? { model: params.model } : {}),
					...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
				});
				return textResult(
					`Workflow started in background.\nrunId: ${started.runId}\nname: ${started.workflowName}\nCollect the result later via collect_results with id "${started.runId}".`,
					false,
					{
						action: "run",
						name: started.workflowName,
						runId: started.runId,
						status: "running",
						stateFile: started.journalPath,
					},
				);
			} catch (err) {
				logger.warn("[workflow2] workflow_run rejected", { reason: errorText(err) });
				return textResult(errorText(err), true);
			}
		},
	});
}

// ── workflow_control ─────────────────────────────────────────────────────────

const WorkflowControlParams = Type.Object({
	action: Type.Union([Type.Literal("status"), Type.Literal("abort"), Type.Literal("resume")], { description: "status: list runs or show one run's steps. abort: cancel a running run or discard an interrupted one. resume: resume an interrupted run from its frozen first-frame source." }),
	runId: Type.Optional(Type.String({ description: "wf2 run id (required for abort/resume; optional for status single-run view)." })),
	args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "resume only: must deep-equal the first-frame args." })),
	model: Type.Optional(Type.String({ description: "resume/set: model override applied via model.overridden before replay." })),
	thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l)))),
});

/** status 单 run 步骤行渲染（超 8000 字符预算优先保留失败行）。 */
function renderStepRows(steps: Array<{ stepIndex: number; status: string; name: string; model?: string; durationMs?: number; tokens?: number; error?: string }>): string {
	const rows = steps.map((s) => ({
		line:
			`#${s.stepIndex} [${s.status}] ${s.name}` +
			(s.model !== undefined ? ` model=${s.model}` : "") +
			(s.durationMs !== undefined ? ` ${s.durationMs}ms` : "") +
			(s.tokens !== undefined ? ` tokens=${s.tokens}` : "") +
			(s.error !== undefined ? ` error=${s.error}` : ""),
		failed: s.status === "failed",
	}));
	let out = rows.map((r) => r.line).join("\n");
	if (out.length > STATUS_RENDER_BUDGET_CHARS) {
		const failedLines = rows.filter((r) => r.failed).map((r) => r.line);
		// 截断标注作为独立一行（数组元素）：裸字符串经展开运算符会按字符拆成逐行单字。
		out = [...failedLines, ...(failedLines.length > 0 ? ["(truncated; failed rows prioritized)"] : [])].join("\n").slice(0, STATUS_RENDER_BUDGET_CHARS);
	}
	return out;
}

/**
 * 注册 workflow_control（deferred 暴露）。
 */
export function registerWorkflowControlTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "workflow_control",
		label: "Workflow Control",
		description: "Control workflow runs: status (list or inspect), abort (cancel running / discard interrupted), resume (checkpoint resume of an interrupted run from its frozen source).",
		exposure: "deferred",
		parameters: WorkflowControlParams,
		renderCall: workflowControlRenderCall,
		renderResult: renderTextResult,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
			if (signal?.aborted === true) {
				throw new Error("workflow_control aborted before dispatch");
			}
			const engine = getWorkflow2Assembly().engine;
			const rootSessionId = requireRootSessionId();
			try {
				if (params.action === "status") {
					if (params.runId === undefined) {
						const rows = engine.listSummaries(rootSessionId);
						if (rows.length === 0) {
							return textResult("No workflow runs in this session yet.", false);
						}
						const body = rows
							.map(
								(r) =>
									`${r.runId} [${r.lifecycle}${r.outcome !== undefined ? `/${r.outcome}` : ""}] ${r.name} elapsed=${r.elapsedMs}ms tokens=${r.usage.totalTokens}${r.scriptOutcomeTag !== undefined ? ` script:${r.scriptOutcomeTag}` : ""}`,
							)
							.join("\n");
						return textResult(`Workflow runs (${rows.length}):\n${body}`, false);
					}
					if (!isWorkflowRunId(params.runId)) {
						throw new Workflow2Error("invalid_params", `runId is not a wf2 run id: ${params.runId}`);
					}
					const { summary, steps } = engine.statusView(rootSessionId, params.runId);
					return textResult(
						`${summary.runId} [${summary.lifecycle}${summary.outcome !== undefined ? `/${summary.outcome}` : ""}] ${summary.name} elapsed=${summary.elapsedMs}ms tokens=${summary.usage.totalTokens}\n${renderStepRows(steps)}`,
						false,
					);
				}
				if (params.runId === undefined) {
					throw new Workflow2Error("invalid_params", `action=${params.action} requires runId`);
				}
				if (!isWorkflowRunId(params.runId)) {
					throw new Workflow2Error("invalid_params", `runId is not a wf2 run id: ${params.runId}`);
				}
				if (params.action === "abort") {
					await engine.abortRun(rootSessionId, params.runId, "aborted via workflow_control");
					return textResult(`Run ${params.runId} settled as cancelled (in-flight steps converged).`, false);
				}
				// resume
				await engine.resumeRun({
					rootSessionId,
					runId: params.runId,
					...(params.args !== undefined ? { args: params.args } : {}),
					...(params.model !== undefined ? { model: params.model } : {}),
					...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
				});
				return textResult(`Run ${params.runId} resumed (settled steps replay from cache, the frontier re-dispatches).`, false);
			} catch (err) {
				logger.warn("[workflow2] workflow_control rejected", { action: params.action, runId: params.runId, reason: errorText(err) });
				return textResult(errorText(err), true);
			}
		},
	});
}

/** "~/" 前缀长度（~/ 展开切点）。 */
const TILDE_SLASH_PREFIX_LENGTH = 2;

/** ~/ 展开（workflow_run name 通道；api.md 允许形态）。 */
function expandHome(path: string): string {
	if (path.startsWith("~/")) {
		return `${os.homedir()}/${path.slice(TILDE_SLASH_PREFIX_LENGTH)}`;
	}
	return path;
}
