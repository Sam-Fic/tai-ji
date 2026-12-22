/**
 * workflow 域重做（next）命令注册：/workflows + /subagent-model（B5/G5-2）。
 *
 * 冻结裁决（rollout plan §B5）：flag=next 下 /subagent-model 必须继续存在——
 * subagentId 分支（聊天域热切）直调既有单实现 interface/command/subagent-model.ts
 * 的 runSubagentModelRpc；runId 分支（§8.3 删除直切语义）给引导文案指向
 * workflow_control setModel。本命令是唯一注册点（pi loader 的 commands.set 后写
 * 覆盖，二次注册会让 subagentId 分支静默失效——见 src/index.ts 头注释教训）。
 *
 * /workflows 动词 = list（缺省）/ stop / discard / resume / model（redesign §5
 * 操作表；无 TUI 面板通道——运行面板归 renderer overlay，G5-4 ops 驱动）。
 * RPC/其余模式经 ctx.ui.notify 回执。runId 预校验同工具面（wf-<uuid>）。
 *
 * pi 工具名引用一律下划线（workflow_run / workflow_control）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { getSubagentService } from "@zhushanwen/subagent-core";
import { WorkflowOpError, isWorkflowRunId } from "@zhushanwen/subagent-core/workflow";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { runSubagentModelRpc } from "../interface/command/subagent-model.ts";
import { runTotalTokens, settledStepCount, type WorkflowNextDomainDeps, type WorkflowRunView } from "./tools.ts";

const logger = getLogger("workflow-next-commands");

/** 一级动词补全清单（list 为缺省动词，显式保留便于发现）。 */
const COMMAND_VERBS = ["list", "stop", "discard", "resume", "model"] as const;

/** 动词用法提示（补全 description 与 usage 文案共用）。 */
const VERB_HINTS: Readonly<Record<(typeof COMMAND_VERBS)[number], string>> = {
	list: "list — show all runs in this session",
	stop: "stop <runId> — interrupt a running run (resumable)",
	discard: "discard <runId> — settle as cancelled (terminal)",
	resume: "resume <runId> — checkpoint resume from frozen source",
	model: "model <runId> <provider/modelId> — switch model for later steps",
};

/** 命令错误文本（WorkflowOpError.message 人读；其余 message/字符串）。 */
function commandErrorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 单 run 列表行（命令回执 / 补全共用：`[status] name · N/M · tokens`）。 */
function runRowText(view: WorkflowRunView): string {
	const { settled, total } = settledStepCount(view);
	return (
		`${view.runId} [${view.status}] ${view.workflowName}` +
		(total > 0 ? ` · ${settled}/${total}` : "") +
		` · tokens=${runTotalTokens(view)}`
	);
}

/** runId 预校验（命令侧早失败给 usage 文案；返回 undefined = 不合法）。 */
function parseRunId(runId: string | undefined): string | undefined {
	return runId !== undefined && runId !== "" && isWorkflowRunId(runId) ? runId : undefined;
}

/** /subagent-model 载荷的 runId 域分流（与 workflow2 同构判定，重新实现于本文件）：
 * requestId 过白名单 + 有 runId + 无 subagentId → workflow-run 域（next 域给引导
 * 文案）；其余一切形态（subagentId 域、二选一违约、requestId 缺失/非法、JSON 畸形）
 * → delegate 域，交 runSubagentModelRpc 单实现（requestId 白名单、必填校验、错误
 * envelope 都在那边，重复一份校验就会分裂回执语义）。 */
const REQUEST_ID_PATTERN = /^[\w-]{1,128}$/;

type SubagentModelClassification =
	| { kind: "workflow-run"; runId: string }
	| { kind: "delegate" };

function classifySubagentModelPayload(args: string): SubagentModelClassification {
	let raw: unknown;
	try {
		raw = JSON.parse(args.trim());
	} catch {
		return { kind: "delegate" };
	}
	if (typeof raw !== "object" || raw === null) return { kind: "delegate" };
	const record = raw as Record<string, unknown>;
	const requestId = record.requestId;
	if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) return { kind: "delegate" };
	const runId = record.runId;
	if (typeof runId !== "string" || runId === "") return { kind: "delegate" };
	if (typeof record.subagentId === "string" && record.subagentId !== "") return { kind: "delegate" };
	return { kind: "workflow-run", runId };
}

/**
 * 注册 /workflows 与 /subagent-model（mountWorkflowNextDomain 消费的单入口）。
 */
export function registerWorkflowNextCommands(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	registerWorkflowsCommand(pi, deps);
	registerSubagentModelCommand(pi);
}

function registerWorkflowsCommand(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	pi.registerCommand("workflows", {
		description:
			"List workflow runs or operate on one: /workflows [list | stop <runId> | discard <runId> | resume <runId> | model <runId> <provider/modelId>]",
		getArgumentCompletions(prefix: string) {
			// 一级动词补全（runId 候选不做：WorkflowService.list 是异步读，本槽为同步签名）。
			const parts = prefix.split(/\s+/);
			if (parts.length <= 1) {
				const typed = (parts[0] ?? "").trim();
				return COMMAND_VERBS.filter((v) => v.startsWith(typed)).map((v) => ({
					value: `${v} `,
					label: v,
					description: VERB_HINTS[v],
				}));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const notify = (text: string, level: "info" | "warning" | "error" = "info"): void => {
				ctx.ui.notify(text, level);
			};
			const trimmed = args.trim();
			const parts = trimmed === "" ? [] : trimmed.split(/\s+/);
			const verb = parts[0];
			if (verb === undefined || verb === "list") {
				try {
					const views = await deps.getService().list(deps.getMainSessionId());
					if (views.length === 0) {
						notify("No workflow runs in this session yet. Start one with workflow_run.");
						return;
					}
					notify(
						`Workflow runs (${views.length}):\n${views.map(runRowText).join("\n")}\n\nUse /workflows stop|discard|resume <runId>, or /workflows model <runId> <provider/modelId>.`,
					);
				} catch (err) {
					notify(commandErrorText(err), "error");
				}
				return;
			}
			const usage = `Usage: /workflows [list | stop <runId> | discard <runId> | resume <runId> | model <runId> <provider/modelId>] (got "${trimmed}")`;
			const runId = parseRunId(parts[1]);
			if (runId === undefined) {
				notify(`${usage} — run ids look like wf-<uuid>.`, "warning");
				return;
			}
			try {
				const service = deps.getService();
				const mainSessionId = deps.getMainSessionId();
				if (verb === "stop") {
					const view = await service.stop(mainSessionId, runId);
					notify(`Run ${runId} stopped (status: ${view.status}; resumable).`);
					return;
				}
				if (verb === "discard") {
					const view = await service.discard(mainSessionId, runId);
					notify(`Run ${runId} discarded (status: ${view.status}).`);
					return;
				}
				if (verb === "resume") {
					const view = await service.resume(mainSessionId, runId);
					notify(`Run ${runId} resumed (settled steps replay, the frontier re-dispatches; status: ${view.status}).`);
					return;
				}
				if (verb === "model") {
					const model = parts[2];
					if (model === undefined) {
						notify(`${usage} — setModel requires a target model (provider/modelId or tier id).`, "warning");
						return;
					}
					const selection = deps.resolveModel({ model }).model;
					if (selection === undefined) {
						notify(`No model resolved for "${model}".`, "warning");
						return;
					}
					const view = await service.setModel(mainSessionId, runId, selection);
					notify(
						`Run ${runId} model set to ${selection.provider}/${selection.modelId}${selection.thinkingLevel !== undefined ? ` (thinking: ${selection.thinkingLevel})` : ""} (status: ${view.status}).`,
					);
					return;
				}
				notify(`Unknown subcommand "${verb}". ${usage}`, "warning");
			} catch (err) {
				if (err instanceof WorkflowOpError) {
					logger.warn("[workflow-next] /workflows op rejected", { verb, runId, code: err.code });
				} else {
					logger.warn("[workflow-next] /workflows failed", { verb, runId, reason: commandErrorText(err) });
				}
				notify(commandErrorText(err), "error");
			}
		},
	});
}

/**
 * /subagent-model（冻结裁决：flag=next 下继续注册；subagentId 分支直用既有单实现，
 * runId 分支引导文案——§8.3 删除 runId 直切语义）。RPC 通道专用内部命令（非交互
 * 入口给指引提示，与 workflow2 先例同款）。
 */
function registerSubagentModelCommand(pi: ExtensionAPI): void {
	pi.registerCommand("subagent-model", {
		description:
			"TaiJi GUI model-switch RPC channel (single-line JSON; subagentId = chat domain). Workflow runs switch via workflow_control setModel.",
		handler: async (args, ctx) => {
			if (ctx.mode !== "rpc") {
				ctx.ui.notify(
					"/subagent-model is an internal taiji GUI channel — switch models from the subagent panel",
					"warning",
				);
				return;
			}
			const classified = classifySubagentModelPayload(args);
			if (classified.kind === "workflow-run") {
				// runId 分支（next 域无直切）：引导文案。不经 workflow_run 通道超时兜底——
				// 本分支不写信箱 envelope，runtime 通道超时按既有失败语义应答（flag=next
				// 是开发态开关，GUI 侧 G5-4 已切 session.workflowAction setModel 通道）。
				ctx.ui.notify(
					`Workflow run ${classified.runId} model switching moved: use workflow_control with action "setModel" instead of /subagent-model.`,
					"warning",
				);
				return;
			}
			await runSubagentModelRpc(
				{ getService: getSubagentService, resolveMainSessionId: () => ctx.sessionManager.getSessionId() },
				args,
				ctx,
			);
		},
	});
}
