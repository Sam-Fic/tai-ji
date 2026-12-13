/**
 * workflow2 两命令（workflow-redesign trunk，api.md「命令」节）。
 *
 * - /workflows：abort/resume 子命令 + 无参列表（RPC 静默执行经 ctx.ui.notify 返回
 *   回执；`pause` 显式报错已废弃指路 abort）。TUI 全屏面板归 branch-host-projection
 *   （trunk 不注册面板，命令面保持可用）。
 * - /subagent-model：TaiJi GUI RPC 通道（单行 JSON { requestId, runId?, provider,
 *   modelId, thinkingLevel? }）；running/interrupted 热切落 model.overridden，terminal
 *   拒绝；结果信封原子写 model-switch/<requestId>.json 供 runtime 网关回收。
 */

import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { getModelConfigService, getSubagentModelSwitchResultsDir, type ModelOverride } from "@zhushanwen/subagent-core";
import { Workflow2Error, isWorkflow2Error, isWorkflowRunId, writeAtomicFileSync } from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { getWorkflow2Assembly, requireRootSessionId } from "./engine-assembly.ts";

const logger = getLogger("workflow2-commands");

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
					return rows.map((r) => ({ value: `${action} ${r.runId}`, label: `${r.runId} [${r.lifecycle}] ${r.name}`, description: action }));
				} catch {
					return null;
				}
			}
			return [
				{ value: "abort ", label: "abort", description: "abort <runId> — cancel running / discard interrupted" },
				{ value: "resume ", label: "resume", description: "resume <runId> [model] — checkpoint resume" },
			];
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
		description: "TaiJi GUI model-switch RPC channel (single-line JSON; runId branch switches a workflow run's model)",
		handler: async (args, ctx) => {
			const parsed = parseSubagentModelArgs(args);
			if (parsed === undefined) {
				await replyModelSwitch(ctx, { ok: false, error: "invalid JSON payload for /subagent-model" }, undefined);
				return;
			}
			const { requestId, runId, provider, modelId, thinkingLevel } = parsed;
			if (runId === undefined) {
				// 非 runId 分支（record 域热切）不在 workflow2 范围：交还旧通道处理。
				return;
			}
			let error: string | undefined
			let errorCode: string | undefined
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
			await writeModelSwitchEnvelope(requestId, { runId, provider, modelId, thinkingLevel }, error, errorCode);
			replyModelSwitch(ctx, error === undefined ? { ok: true } : { ok: false, error }, requestId);
		},
	});
}

/** /subagent-model 单行 JSON 入参（recordId 与 runId 二选一；本模块只消费 runId）。 */
function parseSubagentModelArgs(args: string): {
	requestId: string;
	runId?: string;
	provider: string;
	modelId: string;
	thinkingLevel?: string;
} | undefined {
	try {
		const raw: unknown = JSON.parse(args.trim());
		if (typeof raw !== "object" || raw === null) return undefined;
		const record = raw as Record<string, unknown>;
		const requestId = record.requestId;
		if (typeof requestId !== "string" || requestId === "") return undefined;
		const provider = record.provider;
		const modelId = record.modelId;
		if (typeof provider !== "string" || typeof modelId !== "string") return undefined;
		const runId = typeof record.runId === "string" ? record.runId : undefined;
		const thinkingLevel = typeof record.thinkingLevel === "string" ? record.thinkingLevel : undefined;
		if (runId === undefined) return undefined;
		return { requestId, runId, provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
	} catch {
		return undefined;
	}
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
	requestId: string,
	target: { runId: string; provider: string; modelId: string; thinkingLevel?: string },
	error: string | undefined,
	errorCode: string | undefined,
): Promise<void> {
	try {
		const path = join(getSubagentModelSwitchResultsDir(requireRootSessionId()), `${requestId}.json`);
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
	ctx: import("@earendil-works/pi-coding-agent").ExtensionCommandContext,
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
