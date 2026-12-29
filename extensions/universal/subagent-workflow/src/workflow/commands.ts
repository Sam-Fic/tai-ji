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

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerDeferredMethod } from "@zhushanwen/extension-protocol/host-bridge";

import { getSubagentService } from "@zhushanwen/subagent-core";
import { WorkflowOpError, decodeWorkflowModelArg, isWorkflowRunId, workflowActionReplyPath } from "@zhushanwen/subagent-core/workflow";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import {
	runSubagentModelRpc,
	parsePayloadObject,
	runSubagentModelSwitch,
	errorEnvelope,
	INVALID_PAYLOAD_RECOVERY,
} from "../interface/command/subagent-model.ts";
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
	model: "model <runId> <provider/modelId|tierId> — switch model for later steps",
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

// ── /workflows 执行结果回执（session.workflowAction --__req 通道，P1-1）──────────────

type CommandReceipt = { ok: true } | { ok: false; error: { code: string; message: string } };
type NoticeLevel = "info" | "warning" | "error";
type WorkflowsCommandOutcome = {
	receipt: CommandReceipt;
	notice: { text: string; level: NoticeLevel };
};

/** runtime 注入的回执请求 id 白名单（与 workflowActionReplyPath 内校验同式）。 */
const ACTION_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

/** 内部失败码：非 WorkflowOpError 的未预期异常统一映射码（不污染 §7 闭集码语义）。 */
const INTERNAL_ERROR_CODE = "internal_error";

/** 内部编码模型参数剥除 --__req 后的固定段数：['model', runId, '--__model', token]。 */
const MODEL_FLAG_PARTS_COUNT = 4;

/** 仅接 runId 的动词段数：['stop'|'discard'|'resume', runId]。 */
const RUN_ID_ONLY_PARTS_COUNT = 2;

/** model 内联形态段数：['model', runId, provider/modelId|tierId]。 */
const MODEL_INLINE_PARTS_COUNT = 3;

/** 回执写盘失败（或 sessionId 缺席）时的统一失败提示：不弹业务结果 toast，与 runtime prompt 后读不到回执抛 workflow_action_reply_missing 配对。 */
const ACTION_RECEIPT_UNWRITTEN_NOTICE =
	"Workflow action receipt could not be written — result unconfirmed. Refresh the workflow list and retry.";

/**
 * 剥除命令末尾 `--__req <requestId>`（仅当 requestId 过白名单才剥除并返回 id）。
 * 无 `--__req` 或 id 非法 → 原 args 原样返回、requestId=undefined（人手敲命令行为照旧）。
 */
function extractActionRequestId(args: string): { args: string; requestId: string | undefined } {
	const match = /(?:^|\s)--__req\s+(\S+)\s*$/.exec(args);
	if (match === null) return { args, requestId: undefined };
	const candidate = match[1] ?? "";
	if (!ACTION_REQUEST_ID_PATTERN.test(candidate)) return { args, requestId: undefined };
	return { args: args.slice(0, match.index).trim(), requestId: candidate };
}

function okOutcome(text: string): WorkflowsCommandOutcome {
	return { receipt: { ok: true }, notice: { text, level: "info" } };
}

function failOutcome(code: string, message: string, level: NoticeLevel = "error"): WorkflowsCommandOutcome {
	return { receipt: { ok: false, error: { code, message } }, notice: { text: message, level } };
}

/** 回执文件原子写（mkdir 父目录 + 同目录固定 `${replyPath}.tmp` 写入 + rename 覆盖）；requestId 本身唯一 UUID 单请求不撞名，固定 tmp 名使 runtime 能按精确路径清理崩溃残留。成功返回 true，失败清理 tmp + error 留痕并返回 false（由 handler 发失败提示，不弹成功 toast）。 */
function writeActionReplyReceipt(sessionId: string, requestId: string, receipt: CommandReceipt): boolean {
	let tmpPath: string | undefined;
	try {
		const envDataDir = process.env.TAIJI_AGENT_DATA_DIR;
		const replyPath = workflowActionReplyPath(
			sessionId,
			requestId,
			envDataDir !== undefined && envDataDir !== "" ? envDataDir : undefined,
		);
		mkdirSync(dirname(replyPath), { recursive: true });
		tmpPath = `${replyPath}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(receipt), "utf-8");
		renameSync(tmpPath, replyPath);
		return true;
	} catch (err) {
		if (tmpPath !== undefined) {
			try {
				rmSync(tmpPath, { force: true });
			} catch (cleanupErr) {
				logger.debug("[workflow-next] /workflows reply tmp cleanup failed (best-effort)", {
					reason: commandErrorText(cleanupErr),
				});
			}
		}
		logger.error("[workflow-next] /workflows action reply write failed", {
			requestId,
			reason: commandErrorText(err),
		});
		return false;
	}
}

/** 回执归属 sessionId（优先装配 mainSessionId，缺席回落 ctx.sessionManager）。 */
function resolveReplySessionId(deps: WorkflowNextDomainDeps, ctx: ExtensionCommandContext): string | undefined {
	try {
		return deps.getMainSessionId();
	} catch {
		try {
			return ctx.sessionManager.getSessionId();
		} catch {
			return undefined;
		}
	}
}

/** /workflows list 分支（无 verb 或不带子命令）。 */
async function executeListSubcommand(deps: WorkflowNextDomainDeps): Promise<WorkflowsCommandOutcome> {
	try {
		const views = await deps.getService().list(deps.getMainSessionId());
		if (views.length === 0) {
			return okOutcome("No workflow runs in this session yet. Start one with workflow_run.");
		}
		return okOutcome(
			`Workflow runs (${views.length}):\n${views.map(runRowText).join("\n")}\n\nUse /workflows stop|discard|resume <runId>, or /workflows model <runId> <provider/modelId|tierId>.`,
		);
	} catch (err) {
		logger.warn("[workflow-next] /workflows list failed", { reason: commandErrorText(err) });
		return failOutcome(
			err instanceof WorkflowOpError ? err.code : INTERNAL_ERROR_CODE,
			commandErrorText(err),
		);
	}
}

function modelSetOutcome(runId: string, selection: { provider: string; modelId: string; thinkingLevel?: string }, status: string): WorkflowsCommandOutcome {
	return okOutcome(
		`Run ${runId} model set to ${selection.provider}/${selection.modelId}${selection.thinkingLevel !== undefined ? ` (thinking: ${selection.thinkingLevel})` : ""} (status: ${status}).`,
	);
}

/** /workflows model 分支：`--__model <encoded>` 与内联 `provider/modelId` 两形态。 */
async function executeModelSubcommand(
	parts: string[],
	usage: string,
	runId: string,
	mainSessionId: string,
	deps: WorkflowNextDomainDeps,
	service: ReturnType<WorkflowNextDomainDeps["getService"]>,
): Promise<WorkflowsCommandOutcome> {
	if (parts[2] === "--__model") {
		const token = parts[3];
		if (parts.length !== MODEL_FLAG_PARTS_COUNT || token === undefined || token === "") {
			return failOutcome("invalid_params", `${usage} — --__model requires a single non-empty encoded token.`, "warning");
		}
		// token 已由 runtime 编码完整 ModelSelection：直接解码透传，不再过手写 ref/tier 解析（避免二次改写 thinkingLevel）。
		const selection = decodeWorkflowModelArg(token);
		const view = await service.setModel(mainSessionId, runId, selection);
		return modelSetOutcome(runId, selection, view.status);
	}
	const model = parts[2];
	if (model === undefined) {
		return failOutcome("invalid_params", `${usage} — setModel requires a target model (provider/modelId or tier id).`, "warning");
	}
	if (parts.length > MODEL_INLINE_PARTS_COUNT) {
		return failOutcome(
			"invalid_params",
			`${usage} — "model" takes <runId> <provider/modelId|tierId> only.`,
			"warning",
		);
	}
	const selection = deps.resolveModel({ model }).model;
	if (selection === undefined) {
		return failOutcome("model_unavailable", `No model resolved for "${model}".`, "warning");
	}
	const view = await service.setModel(mainSessionId, runId, selection);
	return modelSetOutcome(runId, selection, view.status);
}

/** 带 runId 的四个子命令分派（stop / discard / resume / model）。 */
async function executeRunSubcommand(verb: string, parts: string[], usage: string, runId: string, deps: WorkflowNextDomainDeps): Promise<WorkflowsCommandOutcome> {
	const service = deps.getService();
	const mainSessionId = deps.getMainSessionId();
	if (verb === "stop" || verb === "discard" || verb === "resume") {
		// 旧用法 `/workflows resume <runId> <model>` 的第三参曾被静默忽略：显式拒绝并指向 /workflows model。
		if (parts.length > RUN_ID_ONLY_PARTS_COUNT) {
			return failOutcome(
				"invalid_params",
				`${usage} — "${verb}" takes only <runId>; to switch the model use /workflows model <runId> <provider/modelId|tierId>.`,
				"warning",
			);
		}
	}
	if (verb === "stop") {
		const view = await service.stop(mainSessionId, runId);
		return okOutcome(`Run ${runId} stopped (status: ${view.status}; resumable).`);
	}
	if (verb === "discard") {
		const view = await service.discard(mainSessionId, runId);
		return okOutcome(`Run ${runId} discarded (status: ${view.status}).`);
	}
	if (verb === "resume") {
		const view = await service.resume(mainSessionId, runId);
		return okOutcome(`Run ${runId} resumed (settled steps replay, the frontier re-dispatches; status: ${view.status}).`);
	}
	if (verb === "model") {
		return executeModelSubcommand(parts, usage, runId, mainSessionId, deps, service);
	}
	return failOutcome("invalid_params", `Unknown subcommand "${verb}". ${usage}`, "warning");
}

/** /workflows 执行体（返回回执 + 原 notify 文案；本函数内部捕获全部执行异常）。 */
async function executeWorkflowsCommand(cleanArgs: string, deps: WorkflowNextDomainDeps): Promise<WorkflowsCommandOutcome> {
	const trimmed = cleanArgs.trim();
	const parts = trimmed === "" ? [] : trimmed.split(/\s+/);
	const verb = parts[0];
	if (verb === undefined || verb === "list") return executeListSubcommand(deps);
	if (verb === "abort") {
		return failOutcome("invalid_params", `"abort" was renamed to "stop" — use /workflows stop <runId>.`, "warning");
	}
	const usage = `Usage: /workflows [list | stop <runId> | discard <runId> | resume <runId> | model <runId> <provider/modelId|tierId>] (got "${trimmed}")`;
	const runId = parseRunId(parts[1]);
	if (runId === undefined) {
		return failOutcome("invalid_params", `${usage} — run ids look like wf-<uuid>.`, "warning");
	}
	try {
		return await executeRunSubcommand(verb, parts, usage, runId, deps);
	} catch (err) {
		if (err instanceof WorkflowOpError) {
			logger.warn("[workflow-next] /workflows op rejected", { verb, runId, code: err.code });
		} else {
			logger.warn("[workflow-next] /workflows failed", { verb, runId, reason: commandErrorText(err) });
		}
		return failOutcome(err instanceof WorkflowOpError ? err.code : INTERNAL_ERROR_CODE, commandErrorText(err));
	}
}

/** /subagent-model 载荷的 runId 域分流（本文件独立实现）：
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
			"List workflow runs or operate on one: /workflows [list | stop <runId> | discard <runId> | resume <runId> | model <runId> <provider/modelId|tierId>]",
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
			const extracted = extractActionRequestId(args);
			let outcome: WorkflowsCommandOutcome;
			try {
				outcome = await executeWorkflowsCommand(extracted.args, deps);
			} catch (err) {
				const message = commandErrorText(err);
				logger.warn("[workflow-next] /workflows unexpected failure", { reason: message });
				outcome = failOutcome(INTERNAL_ERROR_CODE, message);
			}
			// 先落回执再 notify：runtime 在命令 ack 后按回执文件裁决结果（读不到即抛
			// workflow_action_reply_missing）。写失败 / sessionId 缺席时不发业务结果 toast，
			// 改发 error 级「结果未确认」提示，避免 GUI 收到成功提示但 runtime 报错的口径分裂。
			if (extracted.requestId !== undefined) {
				const sessionId = resolveReplySessionId(deps, ctx);
				if (sessionId === undefined) {
					logger.warn("[workflow-next] /workflows action reply skipped: main session id unavailable", {
						requestId: extracted.requestId,
					});
					ctx.ui.notify(ACTION_RECEIPT_UNWRITTEN_NOTICE, "error");
					return;
				}
				if (!writeActionReplyReceipt(sessionId, extracted.requestId, outcome.receipt)) {
					ctx.ui.notify(ACTION_RECEIPT_UNWRITTEN_NOTICE, "error");
					return;
				}
			}
			ctx.ui.notify(outcome.notice.text, outcome.notice.level);
		},
	});
}

/**
 * /subagent-model（冻结裁决：flag=next 下继续注册；subagentId 分支直用既有单实现，
 * runId 分支引导文案——§8.3 删除 runId 直切语义）。RPC 通道专用内部命令（非交互
 * 入口给指引提示，与旧域先例同款）。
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
	// Host Bridge `subagent.model_set` 方法提供者（延迟登记）：与上方命令同一执行体
	//（runSubagentModelSwitch——payload 校验 + 宿主 setModel + 结构化结果，禁止第二套
	// 逻辑），host-bridge 扩展在通道 READY 后经 installDeferredMethods 消费本登记。
	// 与命令路的两点形态分家：① 桥接 params 直传解码后对象（单行 JSON 是命令 args
	// 通道的传输形态，桥接 params 无此环节——同一 parsePayloadObject 解析面）；② 结果
	// 不落信箱文件，直接作为桥接回执返回（runtime 侧跳过结果文件读取路径）。全程不抛
	// 语义保持：域内失败（含校验型）落 scope:error envelope 随回执返回，真实 code 由
	// runtime 适配器透传；仅 requestId 缺失（runtime 恒生成，缺 = 协议集成损坏）按
	// invalid_params 协议级失败抛出，与 context.compact 先例同款。handler 无 ctx 依赖
	//（getService 进程单例 + 无信箱落盘 + 无 notify），首个 session_start 前同样可用
	//（service 未装配时由内核 subagent_runtime_not_ready envelope fail-closed 应答）。
	registerDeferredMethod("subagent-workflow", "subagent.model_set", async (params) => {
		const parsed = parsePayloadObject(
			typeof params === "object" && params !== null && !Array.isArray(params)
				? params
				: {},
		);
		if (!parsed.ok) {
			if (parsed.requestIdMissing) {
				throw Object.assign(new Error("subagent.model_set: payload requires requestId"), {
					code: "invalid_params",
				});
			}
			return errorEnvelope("invalid_payload", parsed.validationMessage, INVALID_PAYLOAD_RECOVERY);
		}
		return runSubagentModelSwitch({ getService: getSubagentService }, parsed.payload);
	});
}
