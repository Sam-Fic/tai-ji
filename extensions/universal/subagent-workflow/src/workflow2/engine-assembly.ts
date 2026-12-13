/**
 * workflow2 引擎 pi 侧装配（workflow-redesign trunk）。
 *
 * Workflow2EnginePorts 的 pi 兑现：dispatchStep 委托 SubagentService.executeWorkflowAgent
 * （origin:"workflow" 成员走既有共享池 / record / 守护编排），pending 登记走
 * pending-notifications 协议（events.emit + 终局 appendEntry 权威直落），通知走
 * delivery-port（notifyId 幂等键 wf-done:<runId>，rejected 单次重提后移交对账）。
 *
 * 本文件是适配器层：领域词表（RunOutcome / StepOutcomeEnvelope）不翻译，直接透传。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	PENDING_REGISTER_ENTRY_TYPE,
	PENDING_REVIVE_EPOCH_KEY,
	PENDING_UNREGISTER_ENTRY_TYPE,
	WORKFLOW_RESULT_CUSTOM_TYPE,
	mapReasonToStatus,
} from "@zhushanwen/extension-protocol";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { assertModelInCatalog, configureCore, getModelConfigService, getSubagentService, type AgentCallOpts, type AgentResult } from "@zhushanwen/subagent-core";
import type { AgentStepOpts, StepDispatchResult, Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";
import { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

import { createPiHostServices } from "../host/pi-host.ts";
import { scheduleWorkflow2TrayPush } from "./tray-widget.ts";

const logger = getLogger("workflow2");

/**
 * 沙箱 7 字段 AgentStepOpts → Subagent 域 AgentCallOpts 的唯一映射点。
 * 严格隔离纪律：两个类型不共用（映射即隔离的证据面）；显式 reuse 的在途互斥由
 * branch-sandbox-resume 的 workflow-dispatch 改造承接（trunk 透传 description 身份键）。
 */
function toAgentCallOpts(opts: AgentStepOpts): AgentCallOpts {
	return {
		prompt: opts.prompt,
		description: opts.name,
		...(opts.agent !== undefined ? { agent: opts.agent } : {}),
		...(opts.model !== undefined ? { model: opts.model } : {}),
		...(opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
		...(opts.schema !== undefined ? { schema: opts.schema } : {}),
	};
}

/** AgentResult → StepDispatchResult（信封原料；失败以返回值表达，不抛）。 */
function toDispatchResult(result: AgentResult): StepDispatchResult {
	const usage = result.usage;
	return {
		ok: result.error === undefined,
		value: result.parsedOutput !== undefined ? result.parsedOutput : result.content,
		rawText: result.content,
		...(result.error !== undefined
			? { error: { code: result.failureKind ?? "step_failed", message: result.error } }
			: {}),
		...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
		...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
		...(result.toolCalls !== undefined ? { toolCallCount: result.toolCalls.length } : {}),
		...(usage !== undefined
			? {
					usage: {
						input: usage.input ?? 0,
						output: usage.output ?? 0,
						totalTokens: (usage.input ?? 0) + (usage.output ?? 0),
						...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
						...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
						...(usage.cost !== undefined ? { cost: usage.cost } : {}),
					},
				}
			: {}),
		durationMs: result.durationMs ?? 0,
	};
}

/** workflow2 会话装配态（pi 句柄 + 引擎单例；reload 随 factory 重跑重建）。 */
export type Workflow2Assembly = {
	engine: Workflow2Engine;
	/** session_start 绑定（resolveRootSessionId 用；未绑定时 fail-fast）。 */
	rootSessionId: string | undefined;
}

/** 当前装配（模块级单槽；factory 每次重跑覆盖——reload 后新 pi 新装配）。 */
let current: Workflow2Assembly | undefined;

/** 取当前装配（未装配 = 工具/命令不可达，给可操作错误）。 */
export function getWorkflow2Assembly(): Workflow2Assembly {
	if (current === undefined) {
		throw new Error(
			"[workflow2] engine not assembled yet (before session_start). Recovery: wait for session start or restart the extension.",
		);
	}
	return current;
}

/** pi 句柄 stale 防御的 best-effort 执行（旧装配对已替换 session 的触碰留痕不冒泡）。 */
function withPi<T>(pi: ExtensionAPI | undefined, label: string, fn: (active: ExtensionAPI) => T): T | undefined {
	if (pi === undefined) return undefined;
	try {
		return fn(pi);
	} catch (err) {
		logger.warn(`[workflow2] ${label} failed (best-effort)`, { reason: err instanceof Error ? err.message : String(err) });
		return undefined;
	}
}

/**
 * 装配 workflow2 引擎（factory 期调用；session_start 时绑定 rootSessionId）。
 */
export function assembleWorkflow2(_pi: ExtensionAPI): Workflow2Engine {
	// HostServices 宿主装配（与旧域 index.ts 同款单点）：workflow2 独立装载形态
	// 不经旧入口，缺 configureCore 时孙进程扩展白名单（extensionPaths 端口）恒空——
	// 带 schema 的 agent() 步骤在 spawn-runner schema-arming 断言②秒级 fail-fast
	// （断言判据与 pi-host 白名单是同一契约两端）。configureCore 覆盖式写入，
	// reload/factory 重跑语义不变；两入口互斥装载无覆盖冲突。
	configureCore(createPiHostServices());
	const ports: Workflow2EnginePorts = {
		workspace: process.cwd(),
		log: (level, message, data) => {
			if (level === "error") logger.error(`[workflow2] ${message}`, data);
			else if (level === "warn") logger.warn(`[workflow2] ${message}`, data);
			else logger.debug(`[workflow2] ${message}`, data);
		},
		async dispatchStep({ runId, stepIndex, opts, signal }) {
			const service = getSubagentService();
			if (service === null) {
				return {
					ok: false,
					error: {
						code: "service_unavailable",
						message:
							"workflow agent dispatch unavailable: subagent service not initialized (session_start assembly failed). Recovery: check extension startup logs, then re-issue the run.",
					},
					durationMs: 0,
				};
			}
			const result = await service.executeWorkflowAgent(
				toAgentCallOpts(opts),
				runId,
				signal,
				undefined,
				undefined,
				stepIndex,
			);
			return toDispatchResult(result);
		},
		assertModelAvailable(model) {
			if (model === undefined) return;
			const modelService = getModelConfigService();
			if (modelService === null) {
				logger.warn("[workflow2] model catalog unavailable — catalog check skipped; dispatch-time identity resolution remains authoritative");
				return;
			}
			assertModelInCatalog(model, modelService.getModelRegistry(), { source: "workflow2 model override" });
		},
		registerPending({ id, name, reviveEpoch }) {
			withPi(piRef, "pending:register", (active) => {
				active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
					id,
					type: "workflow",
					name,
					...(reviveEpoch === true ? { [PENDING_REVIVE_EPOCH_KEY]: true } : {}),
				});
			});
		},
		unregisterPending(id, reason) {
			withPi(piRef, "pending:unregister emit", (active) => {
				active.events.emit(PENDING_UNREGISTER_ENTRY_TYPE, { id, reason });
			});
			withPi(piRef, "pending:unregister appendEntry", (active) => {
				active.appendEntry(PENDING_UNREGISTER_ENTRY_TYPE, { id, reason, status: mapReasonToStatus(reason) });
			});
		},
		deliverSettlement({ runId, outcome, content, details }) {
			const notifyId = typeof details.notifyId === "string" ? details.notifyId : `wf-done:${runId}`;
			const envelope = {
				payload: {
					kind: "custom" as const,
					customType: WORKFLOW_RESULT_CUSTOM_TYPE,
					content,
					display: true,
					details,
				},
				id: notifyId,
			};
			const port = getDeliveryPort();
			if (port === undefined) {
				logger.warn("[workflow2] delivery port not bound — settlement notify skipped (reconcile edge will re-deliver)", { runId, notifyId });
				return;
			}
			const result = port.deliver(envelope, { collectKey: [runId] });
			if (result.kind === "rejected") {
				// 处置阶梯①：立即单次重提原 envelope（同幂等键；rejected 未登记受理，重提合法）。
				const retryPort = getDeliveryPort();
				const retry = retryPort?.deliver(envelope, { collectKey: [runId] });
				if (retry === undefined || retry.kind === "rejected") {
					logger.warn(
						"[workflow2] settlement notify rejected twice; recovery handed to the notify reconcile edge (agent_settled / session_start)",
						{ runId, notifyId, outcome },
					);
				}
			}
		},
	};
	const engine = new Workflow2Engine(ports);
	current = { engine, rootSessionId: undefined };
	// [B11 托盘边沿束] 进程内事件边沿 → 托盘重推（queueMicrotask 合并；零定时器零轮询）：
	// dispatchStep 回执（步骤落定邻近帧）/ pending register·unregister（run 创建/终局）/
	// deliverSettlement（终局通知投递）。包装不改变端口语义，只附加调度。
	const originalDispatch = ports.dispatchStep.bind(ports);
	ports.dispatchStep = async (input) => {
		try {
			return await originalDispatch(input);
		} finally {
			scheduleWorkflow2TrayPush();
		}
	};
	const originalRegister = ports.registerPending.bind(ports);
	ports.registerPending = (input) => {
		scheduleWorkflow2TrayPush();
		originalRegister(input);
	};
	const originalUnregister = ports.unregisterPending.bind(ports);
	ports.unregisterPending = (id, reason) => {
		scheduleWorkflow2TrayPush();
		originalUnregister(id, reason);
	};
	const originalDeliver = ports.deliverSettlement.bind(ports);
	ports.deliverSettlement = (input) => {
		scheduleWorkflow2TrayPush();
		originalDeliver(input);
	};
	return engine;
}

/** factory 期捕获的 pi 句柄（volatile；reload 后 factory 重跑覆盖）。 */
let piRef: ExtensionAPI | undefined;

/** factory 期绑定 pi 句柄与装配（index.ts 唯一调用点）。 */
export function bindWorkflow2Factory(pi: ExtensionAPI, engine: Workflow2Engine): void {
	piRef = pi;
	const assembly = current;
	if (assembly !== undefined && assembly.engine === engine) {
		assembly.rootSessionId = undefined;
	}
}

/** session_start 绑定 rootSessionId（事件处理器调用）。 */
export function bindRootSessionId(ctx: ExtensionContext): void {
	const assembly = current;
	if (assembly !== undefined) {
		assembly.rootSessionId = ctx.sessionManager.getSessionId();
	}
}

/** 当前 rootSessionId（未绑定 fail-fast——写侧目录归属纪律）。 */
export function requireRootSessionId(): string {
	const assembly = getWorkflow2Assembly();
	if (assembly.rootSessionId === undefined || assembly.rootSessionId === "") {
		throw new Error("[workflow2] root session id not bound (before session_start). Recovery: retry after the session fully starts.");
	}
	return assembly.rootSessionId;
}
