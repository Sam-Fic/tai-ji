/**
 * workflow2 三工具注册（workflow-redesign trunk，api.md「工具」节）。
 *
 * - workflow_run（常驻）：按绝对路径异步发起任意单文件工作流脚本，立即返回 runId。
 * - subagent_batch（常驻）：一跳并发派发 N 个独立子代理任务，固定走内置单文件
 *   batch.js（同一 WorkflowRun 引擎、同一状态机、同一通知与控制面），maxConcurrency
 *   1..20 越界拒绝。
 * - workflow_control（deferred）：status / abort / resume 统一控制面。
 *
 * pi 工具名一律下划线（ADR 全仓裁决：codemode 标识符转换恒等，三通道同名）。
 */

import os from "node:os";

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { Workflow2Error, isWorkflow2Error, isWorkflowRunId } from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { getWorkflow2Assembly, requireRootSessionId } from "./engine-assembly.ts";
import { builtinBatchTemplatePath } from "./batch-template.ts";

const logger = getLogger("workflow2-tools");

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** subagent_batch 任务数上限（api.md 1..20；模板 planBatch 同值夹取）。 */
const BATCH_MAX_TASKS = 20;
/** 单 run 步骤行渲染预算（api.md：超 8,000 字符优先保留失败行）。 */
const STATUS_RENDER_BUDGET_CHARS = 8000;
/** batch slug 缺省后缀的 base36 进制（api.md：batch-<base36>）。 */
const BATCH_SLUG_BASE36 = 36;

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

// ── subagent_batch ───────────────────────────────────────────────────────────

const BatchTaskParams = Type.Object({
	task: Type.String({ minLength: 1, description: "Task prompt (non-empty)." }),
	agent: Type.Optional(Type.String({ description: "Member-level agent ref (absolute .md path)." })),
	model: Type.Optional(Type.String({ description: "Member-level model override (provider/modelId)." })),
	thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l)))),
});

const SubagentBatchParams = Type.Object({
	tasks: Type.Array(BatchTaskParams, { minItems: 1, maxItems: BATCH_MAX_TASKS, description: "1..20 independent task prompts." }),
	agent: Type.Optional(Type.String({ description: "Run-level default agent ref (absolute .md path)." })),
	model: Type.Optional(Type.String({ description: "Run-level default model (provider/modelId); fail-closed catalog check for run-level and member-level explicit models." })),
	thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l)))),
	maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: BATCH_MAX_TASKS, description: "Max concurrently in-flight members (1..20). Default: min(tasks.length, global pool limit)." })),
	slug: Type.Optional(Type.String({ maxLength: 35, description: "Short label (max 35 chars); default batch-<base36>." })),
});

/** batch 模板参数 schema 的入口侧等价校验（fail-closed：越界即拒，零引擎副作用）。 */
function assertBatchParams(params: {
	tasks: Array<{ task: string; agent?: string; model?: string; thinkingLevel?: string }>;
	agent?: string;
	model?: string;
	thinkingLevel?: string;
	maxConcurrency?: number;
	slug?: string;
}): void {
	if (!Array.isArray(params.tasks) || params.tasks.length === 0 || params.tasks.length > BATCH_MAX_TASKS) {
		throw new Workflow2Error("invalid_params", "subagent_batch tasks must contain 1..20 items");
	}
	for (const [i, task] of params.tasks.entries()) {
		if (typeof task.task !== "string" || task.task.trim() === "") {
			throw new Workflow2Error("invalid_params", `tasks[${i}].task must be a non-empty string`);
		}
	}
	if (params.maxConcurrency !== undefined) {
		if (!Number.isInteger(params.maxConcurrency) || params.maxConcurrency < 1 || params.maxConcurrency > BATCH_MAX_TASKS) {
			throw new Workflow2Error("invalid_params", "maxConcurrency must be an integer in 1..20");
		}
	}
}

/**
 * 注册 subagent_batch（常驻暴露；固定走内置 batch.js，同一引擎同一控制面）。
 */
export function registerSubagentBatchTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "subagent_batch",
		label: "Subagent Batch",
		description:
			"Dispatch 1..20 independent subagent tasks concurrently and collect results. Returns the runId immediately; a single completion notice with per-task outcomes arrives when the batch settles. Optional maxConcurrency (1..20) caps concurrent members.",
		promptSnippet: "Run parallel subagent tasks",
		promptGuidelines: [
			"Tasks are flat independent prompts — no inter-task data flow; for pipelines use workflow_run scripts.",
			"Call shape (JSON): {\"tasks\":[{\"task\":\"...\"}],\"maxConcurrency\":4}.",
		],
		parameters: SubagentBatchParams,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
			if (signal?.aborted === true) {
				throw new Error("subagent_batch aborted before dispatch");
			}
			try {
				assertBatchParams(params);
				const engine = getWorkflow2Assembly().engine;
				const started = await engine.startRun({
					rootSessionId: requireRootSessionId(),
					scriptPath: builtinBatchTemplatePath(),
					args: {
						tasks: params.tasks,
						...(params.agent !== undefined ? { agent: params.agent } : {}),
						...(params.model !== undefined ? { model: params.model } : {}),
						...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
						...(params.maxConcurrency !== undefined ? { maxConcurrency: params.maxConcurrency } : {}),
						...(params.slug !== undefined ? { slug: params.slug } : { slug: `batch-${Date.now().toString(BATCH_SLUG_BASE36)}` }),
					},
					...(params.model !== undefined ? { model: params.model } : {}),
					...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
				});
				return textResult(
					`Batch started in background (${params.tasks.length} tasks).\nrunId: ${started.runId}\nCollect the result later via collect_results with id "${started.runId}".`,
					false,
					{
						action: "batch",
						runId: started.runId,
						status: "running",
						taskCount: params.tasks.length,
						stateFile: started.journalPath,
					},
				);
			} catch (err) {
				logger.warn("[workflow2] subagent_batch rejected", { reason: errorText(err) });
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
		out = [...failedLines, ...(failedLines.length > 0 ? "\n(truncated; failed rows prioritized)" : [])].join("\n").slice(0, STATUS_RENDER_BUDGET_CHARS);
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
