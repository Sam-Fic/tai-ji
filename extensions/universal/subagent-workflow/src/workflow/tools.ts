/**
 * workflow 域重做（next）工具注册：workflow_run / workflow_control（B5/G5-2）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §5（入口薄壳——所有操作
 * 收敛到 WorkflowService，本文件只做参数解析与转发）、§7（错误码闭集）、§8.2（view
 * 派生字段随视图下发，工具侧零自推导）。形态要点：
 * - start 冻结 scriptSource（本文件 readFile 读文本传入 StartRunInput），不再是脚本路径；
 * - 动词集 = status/list/stop/discard/resume/setModel（abort 拆分为 stop + discard）；
 * - 输出 = WorkflowRunView JSON（成功）或 {code,message,detail?} JSON（失败——经
 *   pi isError 通道 throw，文本为错误 JSON，模型可解析 code 走后续操作）。
 *
 * pi 工具名一律下划线（workflow_run / workflow_control；全仓裁决：codemode 标识符
 * 转换恒等，三通道同名）。
 *
 * 依赖注入（与 G5-1 并行收口）：工具面不直接 import G5-1 装配槽模块，全部宿主访问
 * 经 WorkflowNextDomainDeps 注入（mountWorkflowNextDomain 在组合根装配生产实现；
 * 单测注入 fake）。runId 预校验用 next 域 isWorkflowRunId（wf-<uuid>；旧 wf2- 前缀
 * 不入 next 投影，按 invalid_params 拒绝）。
 */

import { readFileSync } from "node:fs";
import os from "node:os";

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { THINKING_ORDER } from "@zhushanwen/subagent-core";
import { WorkflowOpError, isWorkflowRunId } from "@zhushanwen/subagent-core/workflow";
import type { WorkflowService } from "@zhushanwen/subagent-core/workflow";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import type { WorkflowModelParams } from "./model-params.ts";
import { ID_PREVIEW_LENGTH } from "../interface/format/id-preview.ts";
import { assertNotAborted, renderTextResult } from "../interface/tool/tool-shared.ts";

const logger = getLogger("workflow-next-tools");

/** workflow_control 动作词表（status/list 只读 + ops 四变更操作，§5 操作表）。 */
export const CONTROL_ACTIONS = ["status", "list", "stop", "discard", "resume", "setModel"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

/**
 * run 派生视图（形状单源 = @taiji/shared/workflow-next 的 WorkflowRunView，经引擎
 * start 返回表面提取——extensions 包未声明 @taiji/shared dep 且类型面随引擎契约走，
 * 不手抄第二份）。
 */
export type WorkflowRunView = Awaited<ReturnType<WorkflowService["start"]>>; // oe-exempt:20261222:framework:视图类型单源别名（服务表面提取，无双份）

/**
 * workflow 域（next）宿主访问注入点：G5-1 装配槽（WorkflowEngine / mainSessionId）
 * 与 G5-1 model-params（model/thinkingLevel 参数 → WorkflowModelParams，含档位展开）
 * 的单一注入面。生产实现 = 组合根 mountWorkflowNextDomain 从 G5-1 barrel 取；单测
 * 注入 fake（引擎面方法与 WorkflowService 同名同签名；生产装配 WorkflowService）。
 */
export interface WorkflowNextDomainDeps { // oe-exempt:20261222:framework:B5 跨组注入点（G5-1 装配槽消费，单实现常态）
	/** 当前装配的 WorkflowService（未装配 = G5-1 槽侧可操作错误，工具透传）。 */
	getService: () => WorkflowService;
	/** 当前 mainSessionId（未绑定 = G5-1 槽侧 fail-fast，工具透传）。 */
	getMainSessionId: () => string;
	/**
	 * model/thinkingLevel 参数 → 塑形产物（档位展开 + provider/modelId 拆分归 G5-1
	 * model-params 单实现；失败 throw WorkflowOpError，未传 model → model undefined）。
	 * tierTrail 供工具在下游失败时前置溯源行（C-P1）。
	 */
	resolveModel: (params: { model?: string; thinkingLevel?: string }) => WorkflowModelParams;
}

// ── 输出形态（成功 = view JSON；失败 = {code,message,detail?} JSON 经 isError 通道）──

/** view JSON 序列化缩进（模型/人两读的可读档位）。 */
const VIEW_JSON_INDENT = 2;

function viewJson(view: WorkflowRunView): string {
	return JSON.stringify(view, null, VIEW_JSON_INDENT);
}

/** WorkflowOpError → pi isError 通道 JSON（{code,message,detail?}；tierTrail 在场时
 * 前置溯源/语境行——C-P1：档位命中后的下游失败要能归因到档位名）；其余错误原样
 * 重抛（不造错误码闭集外的码）。 */
function throwOpErrorJson(err: unknown, tierTrail?: string): never {
	if (err instanceof WorkflowOpError) {
		const payload: Record<string, unknown> = { code: err.code, message: err.message };
		if (err.detail !== undefined) payload.detail = err.detail;
		const text = JSON.stringify(payload);
		throw new Error(tierTrail !== undefined ? `${tierTrail}\n${text}` : text);
	}
	throw err;
}

/** view 级小派生（命令列表 / 托盘行共用单点；字段语义见 redesign §8.2）。 */

/** Σ usageTotal 的 token 计数（input + output + cacheRead? + cacheWrite?）。 */
export function runTotalTokens(view: WorkflowRunView): number {
	const u = view.usageTotal;
	return u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/** 已落定步骤数 / 总步骤数（仅 done / failed 算已落定；running / interrupted / cancelled 不算）。 */
export function settledStepCount(view: WorkflowRunView): { settled: number; total: number } {
	return {
		settled: view.steps.filter((s) => s.status === "done" || s.status === "failed").length,
		total: view.steps.length,
	};
}

// ── 参数解析（~/ 展开 + 脚本读取）──────────────────────────────────────────

/** "~/" 前缀长度（~/ 展开切点）。 */
const TILDE_SLASH_PREFIX_LENGTH = 2;

/** 工作流脚本文件扩展名（renderCall 短名剥除）。 */
const WORKFLOW_SCRIPT_EXT = ".js";

function expandHome(path: string): string {
	if (path.startsWith("~/")) {
		return `${os.homedir()}/${path.slice(TILDE_SLASH_PREFIX_LENGTH)}`;
	}
	return path;
}

/** 脚本读取失败 → invalid_script（零写入零 runId；start 前置拒绝形态）。 */
function readScriptSource(scriptPath: string): string {
	try {
		return readFileSync(scriptPath, "utf8");
	} catch (err) {
		throw new WorkflowOpError(
			"invalid_script",
			`Cannot read workflow script at ${scriptPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/** runId 预校验（next 域形态 wf-<uuid>；给出可操作指引）。 */
function requireRunId(runId: string | undefined, action: string): string {
	if (runId === undefined || runId === "") {
		throw new WorkflowOpError("invalid_params", `action=${action} requires runId`);
	}
	if (!isWorkflowRunId(runId)) {
		throw new WorkflowOpError(
			"invalid_params",
			`Invalid workflow runId: ${runId} — next-domain run ids look like wf-<uuid>. Use workflow_control list to see current runs.`,
		);
	}
	return runId;
}

// ── TUI 标题行（renderCall：参数流式拼接期调用，解析失败降级空串不抛）────────

function scriptDisplayName(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? name;
	return base.endsWith(WORKFLOW_SCRIPT_EXT) ? base.slice(0, -WORKFLOW_SCRIPT_EXT.length) : base;
}

function workflowRunRenderCall(args: Record<string, unknown>, theme: Theme): Text {
	const name = typeof args.name === "string" && args.name !== "" ? scriptDisplayName(args.name) : "";
	return new Text(theme.fg("toolTitle", theme.bold("workflow_run ")) + theme.fg("accent", name), 0, 0);
}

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

function textResult(text: string, details?: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

// ── workflow_run ─────────────────────────────────────────────────────────────

const WorkflowRunParams = Type.Object({
	name: Type.String({
		description:
			"Absolute path to a single-file .js workflow script (supports ~/ expansion). The script source is frozen at start; resume replays from it.",
	}),
	args: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "Arguments passed to $ARGS; validated against the script's @pi-meta parameters schema.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Run-level initial model override (provider/modelId, or a configured tier id).",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Union(THINKING_ORDER.map((l) => Type.Literal(l)), {
			description:
				"Thinking depth for the run's initial model (THINKING_ORDER, includes 'max'). Requires the model parameter — thinkingLevel alone has no model to belong to and is rejected (invalid_params). With model: that level, or that model's highest available level when unsupported. Omit to inherit the host default.",
		}),
	),
});

/**
 * 注册 workflow_run（常驻暴露）。发起前置拒绝零副作用（脚本缺失 / meta 非法 /
 * 参数不合 schema / 初始模型不可用 / 静态检查命中）→ execute throw（pi isError，
 * 文本 = {code,message,detail?} JSON），不创建运行日志。
 */
export function registerWorkflowRunTool(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	pi.registerTool({
		name: "workflow_run",
		label: "Workflow Run",
		description:
			"Start a single-file workflow script by absolute path. Runs in background; returns the run view JSON (runId, status, steps, ops) immediately and a single completion notice is delivered when it settles. Use workflow_control for status/list/stop/discard/resume/setModel.",
		promptSnippet: "Run a workflow script in background",
		promptGuidelines: [
			"Refs come from <available_workflows>; read the <location> script for @pi-meta parameters before passing args.",
			'Call shape (JSON): {"name":"<abs .js path>","args":{...}} — never flatten args sub-fields to the top level.',
			"Do not poll for completion: the wf-done notice (collect id = runId) arrives via collect_results.",
		],
		parameters: WorkflowRunParams,
		renderCall: workflowRunRenderCall,
		renderResult: renderTextResult,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
			assertNotAborted(signal);
			// 溯源行提升到 try 外（catch 消费）：档位命中后的下游失败前置溯源行（C-P1）。
			let tierTrail: string | undefined;
			try {
				const service = deps.getService();
				const scriptSource = readScriptSource(expandHome(params.name));
				const resolved = deps.resolveModel({
					...(params.model !== undefined ? { model: params.model } : {}),
					...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
				});
				tierTrail = resolved.tierTrail;
				const view = await service.start({
					mainSessionId: deps.getMainSessionId(),
					scriptSource,
					args: params.args ?? {},
					...(resolved.model !== undefined ? { initialModel: resolved.model } : {}),
				});
				return textResult(viewJson(view), {
					action: "run",
					runId: view.runId,
					workflowName: view.workflowName,
					status: view.status,
				});
			} catch (err) {
				logger.warn("[workflow-next] workflow_run rejected", {
					name: params.name,
					reason: err instanceof Error ? err.message : String(err),
				});
				throwOpErrorJson(err, tierTrail);
			}
		},
	});
}

// ── workflow_control ─────────────────────────────────────────────────────────

const WorkflowControlParams = Type.Object({
	action: Type.Union(CONTROL_ACTIONS.map((a) => Type.Literal(a)), {
		description:
			"status: one run's view (runId required). list: all runs in this session. stop: interrupt a running run (no final notice; resumable). discard: settle a running/interrupted run as cancelled. resume: restart an interrupted run from its frozen source. setModel: switch the model used by later steps (model required).",
	}),
	runId: Type.Optional(
		Type.String({ description: "Run id (wf-<uuid>). Required for every action except list." }),
	),
	model: Type.Optional(
		Type.String({
			description: "setModel only: target model (provider/modelId, or a configured tier id).",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Union(THINKING_ORDER.map((l) => Type.Literal(l)), {
			description:
				"setModel only: thinking depth for the target model. Carrying it with any other action is rejected (invalid_params). With model: that level, or that model's highest available level when unsupported. Omit for the model's highest available level.",
		}),
	),
});

/**
 * workflow_control 执行内核（工具面与 Host Bridge 方法共用，同一 WorkflowService）。
 * 返回结构化数据：list → {runs}；其余动作 → WorkflowRunView。失败 throw WorkflowOpError。
 * onModelResolved：档位展开产出后即回调（内核成功/下游抛错两路都带得回 tierTrail，
 * 供工具侧在下游失败时前置溯源行 C-P1）。
 */
export async function runWorkflowControlAction(
	deps: WorkflowNextDomainDeps,
	params: { action: ControlAction; runId?: string; model?: string; thinkingLevel?: string },
	onModelResolved?: (tierTrail: string | undefined) => void,
): Promise<unknown> {
	const service = deps.getService();
	const mainSessionId = deps.getMainSessionId();
	const action = params.action;
	if (action !== "setModel" && (params.model !== undefined || params.thinkingLevel !== undefined)) {
		throw new WorkflowOpError(
			"invalid_params",
			`model / thinkingLevel apply to action=setModel only (got action=${action}); nothing was changed`,
		);
	}
	if (action === "list") {
		const views = await service.list(mainSessionId);
		return { runs: views };
	}
	const runId = requireRunId(params.runId, action);
	if (action === "status") {
		return service.status(mainSessionId, runId);
	}
	if (action === "setModel") {
		if (params.model === undefined) {
			throw new WorkflowOpError("invalid_params", 'action=setModel requires the model parameter (provider/modelId or tier id)');
		}
		const resolved = deps.resolveModel({
			model: params.model,
			...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
		});
		if (resolved.model === undefined) {
			throw new WorkflowOpError("invalid_params", "model is required for setModel");
		}
		onModelResolved?.(resolved.tierTrail);
		return service.setModel(mainSessionId, runId, resolved.model);
	}
	return action === "stop"
		? service.stop(mainSessionId, runId)
		: action === "discard"
			? service.discard(mainSessionId, runId)
			: service.resume(mainSessionId, runId);
}

/**
 * 注册 workflow_control（deferred 暴露）。所有动词经 deps 注入的 WorkflowService
 * 转发；runId 预校验在工具侧（早失败 + 统一错误 JSON），服务侧再校验一次（§7）。
 */
export function registerWorkflowControlTool(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	pi.registerTool({
		name: "workflow_control",
		label: "Workflow Control",
		description:
			"Control workflow runs: status/list (read-only run views), stop (interrupt running), discard (settle as cancelled), resume (checkpoint resume from frozen source), setModel (switch model for later steps).",
		promptSnippet: "Inspect or control a workflow run (status / list / stop / discard / resume / setModel)",
		exposure: "deferred",
		parameters: WorkflowControlParams,
		renderCall: workflowControlRenderCall,
		renderResult: renderTextResult,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
			assertNotAborted(signal);
			// 溯源行提升到 try 外（catch 消费；仅 setModel 分支解析产出非 undefined）。内核
			// 解析档位后经 onModelResolved 回调把 tierTrail 交回，下游失败也能前置溯源行。
			let tierTrail: string | undefined;
			try {
				const result = await runWorkflowControlAction(deps, params, (trail) => {
					tierTrail = trail;
				});
				if (params.action === "list") {
					const views = (result as { runs: WorkflowRunView[] }).runs;
					return textResult(JSON.stringify(result, null, VIEW_JSON_INDENT), {
						action: "list",
						count: views.length,
					});
				}
				const view = result as WorkflowRunView;
				return textResult(viewJson(view), { action: params.action, runId: params.runId, status: view.status });
			} catch (err) {
				logger.warn("[workflow-next] workflow_control rejected", {
					action: params.action,
					runId: params.runId,
					reason: err instanceof Error ? err.message : String(err),
				});
				throwOpErrorJson(err, tierTrail);
			}
		},
	});
}

/** 注册 next 域两工具（mountWorkflowNextDomain 消费的单入口）。 */
export function registerWorkflowNextTools(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	registerWorkflowRunTool(pi, deps);
	registerWorkflowControlTool(pi, deps);
}
