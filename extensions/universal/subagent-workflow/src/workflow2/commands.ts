/**
 * workflow2 命令注册（workflow-redesign trunk，api.md「命令」节）。
 *
 * - /workflows：TUI 模式打开全屏面板（WorkflowsView 重建版——无参 select 选择 run、
 *   `<runId|prefix>` 精确/唯一前缀直开、零匹配/歧义只提示不擅自打开；abort/resume
 *   子命令 TUI/RPC 同语义）。RPC/其它模式维持静默执行经 ctx.ui.notify 回执；`pause`
 *   显式报错已废弃指路 abort。
 * - /subagent-model：TaiJi GUI RPC 通道（单行 JSON { requestId, recordId?|runId?,
 *   provider, modelId, thinkingLevel? }）。**本文件是唯一注册点**（runId 分支落
 *   model.overridden + 派发侧覆盖，recordId 分支交 subagent-model.ts 的既有单实现）；
 *   pi loader 的 commands.set 后写覆盖，二次注册会让 recordId 分支静默失效。
 */

import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
	getModelConfigService,
	getSubagentModelSwitchResultsDir,
	getSubagentService,
	type ModelOverride,
} from "@zhushanwen/subagent-core";
import { Workflow2Error, isWorkflow2Error, isWorkflowRunId, writeAtomicFileSync } from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { runSubagentModelRpc } from "../interface/command/subagent-model.ts";
import { openWorkflowsRunPanel } from "../interface/tui/views/WorkflowsView.ts";
import { getWorkflow2Assembly, requireRootSessionId, subscribeWorkflow2JournalEvents } from "./engine-assembly.ts";
import type { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

const logger = getLogger("workflow2-commands");

/** requestId 文件名白名单（与 core record id 白名单同式）：非白名单值不落盘（防路径穿越）。 */
const REQUEST_ID_PATTERN = /^[\w-]{1,128}$/;

/** 补全列表的 lifecycle 分组序（api.md：running → interrupted → terminal）。 */
const LIFECYCLE_RANK: Readonly<Record<string, number>> = { running: 0, interrupted: 1, terminal: 2 };

/** 命令错误文本（结构化错误原样 message；其余 message/字符串）。 */
function commandErrorText(err: unknown): string {
	if (isWorkflow2Error(err) || err instanceof Workflow2Error) {
		return (err as Workflow2Error).message;
	}
	return err instanceof Error ? err.message : String(err);
}

/**
 * 注册 /workflows 与 /subagent-model。
 */
export function registerWorkflow2Commands(pi: ExtensionAPI): void {
	pi.registerCommand("workflows", {
		description: "List workflow runs, or abort/resume one: /workflows [abort <runId> | resume <runId> [model]]",
		getArgumentCompletions(prefix: string) {
			if (prefix.startsWith("abort ") || prefix.startsWith("resume ")) {
				const action = prefix.slice(0, prefix.indexOf(" "));
				try {
					const rows = getWorkflow2Assembly().engine.listSummaries(requireRootSessionId());
					return completionOrder(rows).map((r) => ({ value: `${action} ${r.runId}`, label: `${r.runId} [${r.lifecycle}] ${r.name}`, description: action }));
				} catch {
					return null;
				}
			}
			// 一级动词补全只在「空前缀或动词部分输入」时给出；runId|前缀面板打开通道返回
			// null 不弹参数补全——参数 popup 打开时 Enter 是「接受候选」（实测会把候选词
			// abort 插入 composer 并吞掉执行 Enter），runId 直接输入必须 Enter 直执。
			const trimmedVerb = prefix.trim();
			if (trimmedVerb === "" || "abort".startsWith(trimmedVerb) || "resume".startsWith(trimmedVerb)) {
				return [
					{ value: "abort ", label: "abort", description: "abort <runId> — cancel running / discard interrupted" },
					{ value: "resume ", label: "resume", description: "resume <runId> [model] — checkpoint resume" },
				].filter((opt) => trimmedVerb === "" || opt.label.startsWith(trimmedVerb));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const engine = getWorkflow2Assembly().engine;
			const rootSessionId = requireRootSessionId();
			const notify = (text: string): void => {
				ctx.ui.notify(text, "info");
			};
			const trimmed = args.trim();
			if (trimmed.startsWith("pause")) {
				notify("/workflows pause is removed. Use `/workflows abort <runId>` to cancel, or `/workflows resume <runId>` to continue an interrupted run.");
				return;
			}
			if (ctx.mode === "tui") {
				// TUI 全屏面板通道（api.md 命令契约）：无参 select 选择 / runId|前缀直开；
				// abort/resume 动词返回 false 落入下方共享命令面（TUI/RPC 同语义）。
				const handled = await handleTuiPanelCommand(trimmed, { engine, rootSessionId, ctx });
				if (handled) return;
			}
			if (trimmed === "") {
				const rows = engine.listSummaries(rootSessionId);
				if (rows.length === 0) {
					notify("No workflow runs in this session yet. Start one with workflow_run or subagent_batch.");
					return;
				}
				const body = rows
					.map(
						(r) =>
							`${r.runId} [${r.lifecycle}${r.outcome !== undefined ? `/${r.outcome}` : ""}] ${r.name} tokens=${r.usage.totalTokens}${r.scriptOutcomeTag !== undefined ? ` script:${r.scriptOutcomeTag}` : ""}`,
					)
					.join("\n");
				notify(`Workflow runs (${rows.length}):\n${body}\n\nUse /workflows abort <runId> or /workflows resume <runId> [model].`);
				return;
			}
			const parts = trimmed.split(/\s+/);
			const action = parts[0];
			const runId = parts[1];
			if (action === "abort") {
				if (runId === undefined || !isWorkflowRunId(runId)) {
					notify(`Usage: /workflows abort <runId> (got "${trimmed}"); run ids look like wf2-<ts>-<rand>.`);
					return;
				}
				try {
					await engine.abortRun(rootSessionId, runId, "aborted via /workflows abort");
					notify(`Run ${runId} settled as cancelled (in-flight steps converged).`);
				} catch (err) {
					notify(commandErrorText(err));
				}
				return;
			}
			if (action === "resume") {
				if (runId === undefined || !isWorkflowRunId(runId)) {
					notify(`Usage: /workflows resume <runId> [model] (got "${trimmed}").`);
					return;
				}
				const model = parts[2];
				try {
					await engine.resumeRun({
						rootSessionId,
						runId,
						...(model !== undefined ? { model } : {}),
					});
					notify(`Run ${runId} resumed (settled steps replay from cache, the frontier re-dispatches).`);
				} catch (err) {
					notify(commandErrorText(err));
				}
				return;
			}
			notify(`Unknown subcommand "${action}". Usage: /workflows [abort <runId> | resume <runId> [model]]`);
		},
	});

	pi.registerCommand("subagent-model", {
		description: "TaiJi GUI model-switch RPC channel (single-line JSON; recordId = chat domain, runId = workflow run)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "rpc") {
				ctx.ui.notify("/subagent-model is an internal taiji GUI channel — switch models from the subagent panel", "warning");
				return;
			}
			const classified = classifySubagentModelPayload(args);
			if (classified.kind === "delegate") {
				// recordId 域（聊天热切）与一切载荷畸形交 subagent-model.ts 的既有单实现：
				// requestId 白名单、二选一/必填校验与 SetModelReply/envelope 形状都在那里。
				// 本模块只承担 wf2 runId 分支（引擎 setModel + 派发侧覆盖）。
				await runSubagentModelRpc(
					{ getService: getSubagentService, resolveRootSessionId: () => ctx.sessionManager.getSessionId() },
					args,
					ctx,
				);
				return;
			}
			const { requestId, runId, provider, modelId, thinkingLevel } = classified;
			let error: string | undefined;
			let errorCode: string | undefined;
			try {
				if (!isWorkflowRunId(runId)) {
					throw new Workflow2Error("invalid_params", `runId is not a wf2 run id: ${runId}`);
				}
				const engine = getWorkflow2Assembly().engine;
				await engine.setModel(requireRootSessionId(), runId, provider, modelId, thinkingLevel);
				// [B11② 派发侧生效] 引擎 journal 落 model.overridden 之外，同步写派发侧
				// 内存覆盖表（ModelConfigService.setModelOverride——workflow-dispatch 的
				// applyDispatchOverride 每次派发读取）：后续成员派发（step → AgentCallOpts）
				// 即以覆盖值 spawn，热切对后续步骤真实生效。缺这一步时覆盖只落在 journal
				// 与步骤印章（bookkeeping），实际成员派发仍是旧模型（实测 r18）。
				try {
					const modelService = getModelConfigService();
					const override: ModelOverride = {
						ref: { provider, modelId },
						...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
						setAt: Date.now(),
					};
					modelService?.setModelOverride(runId, override);
				} catch (err) {
					logger.warn("[workflow2] dispatch-override registration failed (switch recorded but later steps may keep the previous model)", { runId, reason: err instanceof Error ? err.message : String(err) });
				}
			} catch (err) {
				errorCode = isWorkflow2Error(err) || err instanceof Workflow2Error ? (err as Workflow2Error).code : undefined;
				error = commandErrorText(err);
			}
			// 信箱分区键取宿主当前 session id（与 bindRootSessionId 同源）；不走
			// requireRootSessionId——引擎装配失败时它同样会抛，导致错误信封写不出、
			// 网关只能等通道超时（回执必须比引擎可用性更晚失败）。
			await writeModelSwitchEnvelope(
				ctx.sessionManager.getSessionId(),
				requestId,
				{ runId, provider, modelId, thinkingLevel },
				error,
				errorCode,
			);
			replyModelSwitch(ctx, error === undefined ? { ok: true } : { ok: false, error }, requestId);
		},
	});
}

/**
 * /subagent-model 载荷分流（单一注册点内的两域分流）。
 *
 * - `workflow-run`：requestId 过白名单、恰好只有 runId、provider/modelId 齐备——
 *   本模块消费（wf2 引擎 setModel；非 wf2 形态的 runId 走 invalid_params 信封）。
 * - `delegate`：其余一切形态（recordId 域、二选一违约、requestId 缺失/非法、
 *   JSON 畸形）交 subagent-model.ts 的 runSubagentModelRpc——那边是 record 域与
 *   错误 envelope 的单实现，重复一份校验就会再度分裂出两套回执语义。
 */
type SubagentModelClassification =
	| { kind: "workflow-run"; requestId: string; runId: string; provider: string; modelId: string; thinkingLevel?: string }
	| { kind: "delegate" };

/** delegate 分流守卫链（任一命中 = 非模型切换负载，回退 delegate 通道；顺序即判定序）。 */
function delegateGuardHit(record: Record<string, unknown>): boolean {
	const requestId = record.requestId;
	if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) return true;
	const runId = record.runId;
	if (typeof runId !== "string" || runId === "") return true;
	const recordId = record.recordId;
	if (typeof recordId === "string" && recordId !== "") return true;
	const provider = record.provider;
	const modelId = record.modelId;
	if (typeof provider !== "string" || provider === "" || typeof modelId !== "string" || modelId === "") {
		return true;
	}
	return false;
}

function classifySubagentModelPayload(args: string): SubagentModelClassification {
	let raw: unknown;
	try {
		raw = JSON.parse(args.trim());
	} catch {
		return { kind: "delegate" };
	}
	if (typeof raw !== "object" || raw === null) return { kind: "delegate" };
	const record = raw as Record<string, unknown>;
	if (delegateGuardHit(record)) return { kind: "delegate" };
	const requestId = record.requestId as string;
	const runId = record.runId as string;
	const provider = record.provider as string;
	const modelId = record.modelId as string;
	const thinkingLevel = record.thinkingLevel;
	return {
		kind: "workflow-run",
		requestId,
		runId,
		provider,
		modelId,
		...(typeof thinkingLevel === "string" && thinkingLevel !== "" ? { thinkingLevel } : {}),
	};
}

/**
 * 补全列表序：lifecycle 分组（running → interrupted → terminal）+ 组内 createdAt 倒序。
 *
 * `RunSummaryRow` 不带显式 createdAt；runId = `wf2-<13 位毫秒时间戳>-<rand>`，引擎
 * 唯一序即 `runId` 字典序倒序（summaryRowOf 也用同一段作 startedAt）。生命周期分组
 * 必须在这里做——引擎 listSummaries 只承诺创建时间序。
 */
function completionOrder<T extends { runId: string; lifecycle: string }>(rows: T[]): T[] {
	const rank = (lifecycle: string): number => LIFECYCLE_RANK[lifecycle] ?? LIFECYCLE_RANK.terminal;
	return [...rows].sort((a, b) => rank(a.lifecycle) - rank(b.lifecycle) || b.runId.localeCompare(a.runId));
}

/**
 * 结果/错误信封原子写 model-switch 信箱（runtime 网关回收；全程不抛未捕获异常）。
 *
 * 信封形状 = runtime mapResultFileToWireReply 的三 scope 契约（subagent-model-switch
 * §7.1.1——runtime 网关按 scope 分派，workflow2 run 级走 `scope: 'workflow-run'` 聚合
 * 应答；失败走 `scope: 'error'` 分型透传真实 code/message）。形状漂移会让网关读侧
 * corruptReplyError 把已成功的切换误报为通道失败。
 */
async function writeModelSwitchEnvelope(
	rootSessionId: string,
	requestId: string,
	target: { runId: string; provider: string; modelId: string; thinkingLevel?: string },
	error: string | undefined,
	errorCode: string | undefined,
): Promise<void> {
	try {
		const path = join(getSubagentModelSwitchResultsDir(rootSessionId), `${requestId}.json`);
		const envelope =
			error !== undefined
				? {
						scope: "error",
						error: {
							code: errorCode ?? "subagent_model_switch_failed",
							message: error,
						},
					}
					: {
						scope: "workflow-run" as const,
						aggregate: {
							members: [
								{
									runId: target.runId,
									state: "switched" as const,
									effectiveModel: { provider: target.provider, modelId: target.modelId },
									...(target.thinkingLevel !== undefined
										? { effectiveThinkingLevel: target.thinkingLevel }
										: {}),
								},
							],
							failures: [] as Array<{ runId: string; reason: string }>,
							summary: `workflow run ${target.runId} model switched to ${target.provider}/${target.modelId}`,
						},
					};
			writeAtomicFileSync(path, `${JSON.stringify(envelope)}\n`, { encoding: "utf8" });
		} catch (err) {
			logger.warn("[workflow2] model-switch envelope write failed", { requestId, reason: err instanceof Error ? err.message : String(err) });
		}
}

function replyModelSwitch(
	ctx: ExtensionCommandContext,
	payload: { ok: boolean; error?: string },
	requestId: string | undefined,
): void {
	const text = payload.ok
		? `Model switch applied${requestId !== undefined ? ` (request ${requestId})` : ""}.`
		: `Model switch rejected: ${payload.error ?? "unknown error"}`;
	try {
		ctx.ui.notify(text, payload.ok ? "info" : "error");
	} catch (err) {
		// ui 通道缺席（非交互形态）：信箱信封已落盘，留痕不冒泡。
		logger.debug("[workflow2] ui notify unavailable for model-switch reply", { reason: err instanceof Error ? err.message : String(err) });
	}
}

// ── TUI 全屏面板通道（WorkflowsView 重建版；api.md 命令 + 面板契约）────────────

/** run 选择条目展示（select 列表行：name + lifecycle/outcome + tokens + 短 id）。 */
const RUN_ID_PREVIEW_CHARS = 12;

/** TUI 模式命令分派：无参/单 token 走面板通道（返回 true = 已处理）；abort/resume 动词返回 false 落共享命令面。 */
async function handleTuiPanelCommand(
	trimmed: string,
	deps: { engine: Workflow2Engine; rootSessionId: string; ctx: ExtensionCommandContext },
): Promise<boolean> {
	if (trimmed === "") {
		await openWorkflowsPanelFromList(deps);
		return true;
	}
	const parts = trimmed.split(/\s+/);
	if (parts.length === 1 && parts[0] !== "abort" && parts[0] !== "resume") {
		await openWorkflowsPanelByRunIdOrPrefix(parts[0], deps);
		return true;
	}
	return false;
}

/**
 * runId|前缀解析（api.md：精确匹配优先，唯一前缀匹配次之；零匹配或多个前缀候选
 * 只提示 runId/候选，不擅自打开）。纯函数，单测直驱。
 */
export function resolveRunTarget<T extends { runId: string }>(
	rows: readonly T[],
	token: string,
):
	| { kind: "exact"; row: T }
	| { kind: "prefix"; row: T }
	| { kind: "ambiguous"; candidates: T[] }
	| { kind: "missing" } {
	const exact = rows.find((row) => row.runId === token);
	if (exact !== undefined) return { kind: "exact", row: exact };
	const matched = rows.filter((row) => row.runId.startsWith(token));
	if (matched.length === 1) return { kind: "prefix", row: matched[0]! };
	if (matched.length > 1) return { kind: "ambiguous", candidates: matched };
	return { kind: "missing" };
}

/** 无参分支：0 run notify 指引；恰 1 run 直开；多 run 经 ctx.ui.select 选择后打开。 */
async function openWorkflowsPanelFromList(deps: {
	engine: Workflow2Engine;
	rootSessionId: string;
	ctx: ExtensionCommandContext;
}): Promise<void> {
	const rows = completionOrder(deps.engine.listSummaries(deps.rootSessionId));
	if (rows.length === 0) {
		deps.ctx.ui.notify("No workflow runs in this session yet. Start one with workflow_run or subagent_batch.", "info");
		return;
	}
	if (rows.length === 1) {
		await openWorkflowsPanelSafe(rows[0]!.runId, deps);
		return;
	}
	const entries = rows.map(
		(row) =>
			`${row.name} [${row.lifecycle}${row.outcome !== undefined ? `/${row.outcome}` : ""}] · ${row.usage.totalTokens} tok · (${row.runId.slice(0, RUN_ID_PREVIEW_CHARS)})`,
	);
	const selected = await deps.ctx.ui.select("Select workflow:", entries);
	if (selected === undefined) return;
	const idx = entries.indexOf(selected);
	if (idx === -1) return;
	await openWorkflowsPanelSafe(rows[idx]!.runId, deps);
}

/** runId|前缀分支：精确/唯一前缀直开；歧义/零匹配只提示（不擅自打开）。 */
async function openWorkflowsPanelByRunIdOrPrefix(
	token: string,
	deps: { engine: Workflow2Engine; rootSessionId: string; ctx: ExtensionCommandContext },
): Promise<void> {
	const rows = completionOrder(deps.engine.listSummaries(deps.rootSessionId));
	const resolved = resolveRunTarget(rows, token);
	if (resolved.kind === "exact" || resolved.kind === "prefix") {
		await openWorkflowsPanelSafe(resolved.row.runId, deps);
		return;
	}
	if (resolved.kind === "ambiguous") {
		const candidates = resolved.candidates.map((row) => row.runId.slice(0, RUN_ID_PREVIEW_CHARS)).join(", ");
		deps.ctx.ui.notify(
			`Workflow run '${token}' is ambiguous — ${resolved.candidates.length} runs share this prefix (candidates: ${candidates}). Use the full runId.`,
			"warning",
		);
		return;
	}
	deps.ctx.ui.notify(`No workflow run matches '${token}'.`, "warning");
}

/** 面板打开兜底（journal 不可读等引擎错误 → 可操作 notify，不冒泡炸命令通道）。 */
async function openWorkflowsPanelSafe(
	runId: string,
	deps: { engine: Workflow2Engine; rootSessionId: string; ctx: ExtensionCommandContext },
): Promise<void> {
	try {
		await openWorkflowsRunPanel({
			engine: deps.engine,
			subscribeJournal: subscribeWorkflow2JournalEvents,
			rootSessionId: deps.rootSessionId,
			runId,
			ctx: deps.ctx,
		});
	} catch (err) {
		deps.ctx.ui.notify(`Cannot open workflow panel for ${runId}: ${commandErrorText(err)}`, "error");
	}
}
