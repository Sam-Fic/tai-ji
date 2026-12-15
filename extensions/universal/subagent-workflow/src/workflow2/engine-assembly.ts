/**
 * workflow2 引擎 pi 侧装配（workflow-redesign trunk）。
 *
 * Workflow2EnginePorts 的 pi 兑现：dispatchStep 委托 SubagentService.executeWorkflowAgent
 * （origin:"workflow" 成员走既有共享池 / record / 守护编排），pending 登记走
 * pending-notifications 协议（events.emit + 终局 appendEntry 权威直落），通知走
 * delivery-port（notifyId 幂等键 wf-done:<runId>，rejected 单次重提后移交对账）。
 *
 * 本文件是适配器层：领域词表（WorkflowSettlementOutcome / StepOutcomeEnvelope）不翻译，直接透传。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	PENDING_REGISTER_ENTRY_TYPE,
	PENDING_REVIVE_EPOCH_KEY,
	PENDING_UNREGISTER_ENTRY_TYPE,
	WORKFLOW_RESULT_CUSTOM_TYPE,
} from "@zhushanwen/extension-protocol";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { GLOBAL_SLOT_KEYS, assertModelInCatalog, configureCore, getModelConfigService, getSubagentService, type AgentCallOpts, type AgentResult } from "@zhushanwen/subagent-core";
import type { AgentStepOpts, StepDispatchResult, Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";
import { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

import { createPiHostServices } from "../host/pi-host.ts";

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

/** AgentResult → StepDispatchResult（信封原料；失败以返回值表达，不抛）。
 *  导出面：纯函数测试锚定（engine-assembly-dispatch.test.ts——[conformance MF-6]
 *  subagentId → memberRecordId 映射的回归锚），非引擎扩展点。 */
export function toDispatchResult(result: AgentResult): StepDispatchResult {
	const usage = result.usage;
	return {
		ok: result.error === undefined,
		value: result.parsedOutput !== undefined ? result.parsedOutput : result.content,
		rawText: result.content,
		...(result.error !== undefined
			? { error: { code: result.failureKind ?? "step_failed", message: result.error } }
			: {}),
		...dispatchOptionalFieldsOf(result),
		...(usage !== undefined ? { usage: dispatchUsageOf(usage) } : {}),
		durationMs: result.durationMs ?? 0,
	};
}

/** [toDispatchResult 拆分] 回联可选段（sessionId / memberRecordId / sessionFile / toolCallCount）。
 *  [conformance MF-6] record id 映射（宿主 AgentResult.subagentId → 域面 memberRecordId）：下游
 *  journal step 帧写点与 GUI 成员详情入口的消费链已在位，此前唯独本读取面缺席 → 写点恒
 *  undefined（RW §2.1 断链的最后一环）。 */
function dispatchOptionalFieldsOf(result: AgentResult): Pick<
	StepDispatchResult,
	"sessionId" | "memberRecordId" | "sessionFile" | "toolCallCount"
> {
	return {
		...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
		...(result.subagentId !== undefined ? { memberRecordId: result.subagentId } : {}),
		...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
		...(result.toolCalls !== undefined ? { toolCallCount: result.toolCalls.length } : {}),
	};
}

/** [toDispatchResult 拆分] usage 换算（input/output 缺席归零，totalTokens = input + output）。 */
function dispatchUsageOf(usage: NonNullable<AgentResult["usage"]>): NonNullable<StepDispatchResult["usage"]> {
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	return {
		input,
		output,
		totalTokens: input + output,
		...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
		...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
		...(usage.cost !== undefined ? { cost: usage.cost } : {}),
	};
}

/** workflow2 会话装配态（pi 句柄 + 引擎单例；reload 随 factory 重跑重建）。 */
export type Workflow2Assembly = {
	engine: Workflow2Engine;
	/** session_start 绑定（resolveRootSessionId 用；未绑定时 fail-fast）。 */
	rootSessionId: string | undefined;
}

/**
 * journal 提交事件订阅者（E30 onJournalEvent 消费侧）。
 *
 * 输入即引擎 publishJournalEvent 的原参数（rootSessionId/runId/journalPath + 事件 +
 * 折叠视图快照）。订阅方自行按 runId/rootSessionId 过滤；view 是引擎内存折叠产物
 * （未脱敏），回显面消费者必须在入口处过 redactRunViewEcho（面板/托盘同约定）。
 */
export type Workflow2JournalSubscriber = (input: {
	rootSessionId: string;
	runId: string;
	journalPath: string;
	event: import("@zhushanwen/subagent-core/workflow2").WorkflowRunEvent;
	view: import("@zhushanwen/subagent-core/workflow2").WorkflowRun;
}) => void;

/**
 * 进程级装配槽。
 *
 * 为什么不能放模块级变量：pi 的 extension loader 用 `createJiti(..., {moduleCache:false})`
 * 且 `reload()` 先 `clearExtensionCache()`——reload 后本模块会被整体重新求值（实测：jiti
 * 对 .ts/.js 均不复用上一世代模块实例，模块级 `let` 归零）。若装配态住模块级，reload 会
 * new 出第二个 Workflow2Engine，而旧引擎的在途 run 只存在于旧实例内存表 → 新控制面 abort
 * 报 `run_already_running`（"running in another process"）、activeRunIds 为空使
 * session_shutdown/session_tree 扫不到它、磁盘路径建第二个写者与旧 seq 相撞 → journal
 * 永久 stream_corrupted 且从 status 列表消失。引擎与 journal 单写者一一对应，因此装配态
 * 必须挂 Symbol.for 槽跨模块世代存活（同一进程只允许一个引擎实例）。
 */
const PROCESS_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly);

/**
 * 当前模块世代的宿主钩子（reload 后由新世代覆盖，旧引擎经槽取用）。
 *
 * 端口闭包由创建引擎的那个模块世代持有；reload 后新世代的 `tray-widget` 模块有自己的
 * `trayCtx`/推送实现。经槽转发而不是闭包直取，保证旧引擎的在途事件仍推进新世代的托盘，
 * 不会用已失效的旧 ctx 推送（那会静默停更）。
 *
 * 登记点 = 装配代 factory（setupWorkflow2Lifecycle → setWorkflow2HostHooks）：引擎不直接
 * import 托盘模块（托盘反读装配态会成环——托盘 → engine-assembly 单向依赖）。
 */
type Workflow2HostHooks = {
	scheduleTrayPush: () => void;
};

/** 本世代宿主钩子登记（factory 期调用；reload 后由新世代覆盖）。 */
export function setWorkflow2HostHooks(hooks: Workflow2HostHooks): void {
	processSlot().hooks = hooks;
}

type Workflow2ProcessSlot = {
	assembly: Workflow2Assembly | undefined;
	pi: ExtensionAPI | undefined;
	hooks: Workflow2HostHooks | undefined;
	/** E30 提交事件扇出集（跨世代同一 Set 实例；订阅方自过滤 runId）。 */
	journalSubscribers: Set<Workflow2JournalSubscriber>;
};

/** 槽形状守卫（跨模块世代读 globalThis 时不做无校验断言）。 */
function isProcessSlot(value: unknown): value is Workflow2ProcessSlot {
	return typeof value === "object" && value !== null && "assembly" in value;
}

function processSlot(): Workflow2ProcessSlot {
	const existing: unknown = Reflect.get(globalThis, PROCESS_SLOT_KEY);
	if (isProcessSlot(existing)) {
		// 跨世代槽形状补齐（同进程旧世代先建槽、新世代加字段时）：journalSubscribers
		// 必须恒为 Set——ports.onJournalEvent 闭包按 slot.journalSubscribers 动态取用。
		if (!(existing.journalSubscribers instanceof Set)) {
			existing.journalSubscribers = new Set();
		}
		return existing;
	}
	const slot: Workflow2ProcessSlot = {
		assembly: undefined,
		pi: undefined,
		hooks: undefined,
		journalSubscribers: new Set(),
	};
	Reflect.set(globalThis, PROCESS_SLOT_KEY, slot);
	return slot;
}

/** 测试重置（vitest 同进程多用例；生产不得调用）。 */
export function _resetWorkflow2AssemblyForTest(): void {
	Reflect.set(globalThis, PROCESS_SLOT_KEY, undefined);
}

/** 取当前装配（未装配 = 工具/命令不可达，给可操作错误）。 */
export function getWorkflow2Assembly(): Workflow2Assembly {
	const assembly = processSlot().assembly;
	if (assembly === undefined) {
		throw new Error(
			"[workflow2] engine not assembled yet (before session_start). Recovery: wait for session start or restart the extension.",
		);
	}
	return assembly;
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
 *
 * 进程内幂等：factory 重跑（pi extension reload）复用槽里的既有引擎实例，不 new 第二个
 * （根因与槽的存在理由见 PROCESS_SLOT_KEY 注释）。rootSessionId 由
 * bindWorkflow2Factory 清空、session_start 重绑（api.md reload 活体接管语义）。
 */
export function assembleWorkflow2(_pi: ExtensionAPI): Workflow2Engine {
	// HostServices 宿主装配（与旧域 index.ts 同款单点）：workflow2 独立装载形态
	// 不经旧入口，缺 configureCore 时孙进程扩展白名单（extensionPaths 端口）恒空——
	// 带 schema 的 agent() 步骤在 spawn-runner schema-arming 断言②秒级 fail-fast
	// （断言判据与 pi-host 白名单是同一契约两端）。configureCore 覆盖式写入，
	// reload/factory 重跑语义不变；两入口互斥装载无覆盖冲突。
	configureCore(createPiHostServices());
	const slot = processSlot();
	if (slot.assembly !== undefined) {
		logger.debug("[workflow2] factory rerun: reusing the in-process engine (in-flight runs stay controllable)", {
			activeRuns: slot.assembly.rootSessionId === undefined ? "unbound" : slot.assembly.engine.activeRunIds(slot.assembly.rootSessionId).length,
		});
		return slot.assembly.engine;
	}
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
			withPi(slot.pi, "pending:register", (active) => {
				active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
					id,
					type: "workflow",
					name,
					...(reviveEpoch === true ? { [PENDING_REVIVE_EPOCH_KEY]: true } : {}),
				});
			});
		},
		unregisterPending(id, reason) {
			// 单写者：与 registerPending 对称，本端口只发事件，落盘归 pending-notifications
			// 的 PENDING_UNREGISTER 监听器（它同时做 id 活跃性判重与 reason→status 映射）。
			// 本处再 appendEntry 会与监听器各写一条同形条目（历史 07-A4 实测重复）。
			withPi(slot.pi, "pending:unregister emit", (active) => {
				active.events.emit(PENDING_UNREGISTER_ENTRY_TYPE, { id, reason });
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
						"[workflow2] settlement notify rejected twice; recovery handed to the notify reconcile edge (agent_settled)",
						{ runId, notifyId, outcome },
					);
				}
			}
		},
		onJournalEvent(input) {
			// E30 消费侧扇出（面板/托盘等订阅方）；订阅器异常逐个隔离——一个坏订阅者
			// 不得吞掉同次提交的其余订阅方，也不得反向改变执行（引擎侧已 try/catch 整体）。
			for (const subscriber of slot.journalSubscribers) {
				try {
					subscriber(input);
				} catch (err) {
					logger.warn("[workflow2] journal subscriber failed (isolated; execution unaffected)", {
						runId: input.runId,
						seq: input.event.seq,
						reason: err instanceof Error ? err.message : String(err),
					});
				}
			}
		},
	};
	const engine = new Workflow2Engine(ports);
	slot.assembly = { engine, rootSessionId: undefined };
	// [B11 托盘边沿束] 进程内事件边沿 → 托盘重推（queueMicrotask 合并；零定时器零轮询）：
	// dispatchStep 回执（步骤落定邻近帧）/ pending register·unregister（run 创建/终局）/
	// deliverSettlement（终局通知投递）。包装不改变端口语义，只附加调度；
	// 推进入口经槽取当前世代（见 Workflow2HostHooks 注释）。
	const trayPush = (): void => {
		slot.hooks?.scheduleTrayPush();
	};
	const originalDispatch = ports.dispatchStep.bind(ports);
	ports.dispatchStep = async (input) => {
		try {
			return await originalDispatch(input);
		} finally {
			trayPush();
		}
	};
	const originalRegister = ports.registerPending.bind(ports);
	ports.registerPending = (input) => {
		trayPush();
		originalRegister(input);
	};
	const originalUnregister = ports.unregisterPending.bind(ports);
	ports.unregisterPending = (id, reason) => {
		trayPush();
		originalUnregister(id, reason);
	};
	const originalDeliver = ports.deliverSettlement.bind(ports);
	ports.deliverSettlement = (input) => {
		trayPush();
		originalDeliver(input);
	};
	return engine;
}

/** factory 期绑定 pi 句柄与装配（index.ts 唯一调用点）。 */
export function bindWorkflow2Factory(pi: ExtensionAPI, engine: Workflow2Engine): void {
	const slot = processSlot();
	slot.pi = pi;
	// reload 后 session_start 会重绑；清空期间工具/命令 fail-fast（api.md 语义）。
	if (slot.assembly !== undefined && slot.assembly.engine === engine) {
		slot.assembly.rootSessionId = undefined;
	}
}

/** session_start 绑定 rootSessionId（事件处理器调用）。 */
export function bindRootSessionId(ctx: ExtensionContext): void {
	const assembly = processSlot().assembly;
	if (assembly !== undefined) {
		assembly.rootSessionId = ctx.sessionManager.getSessionId();
	}
}

/**
 * 订阅 E30 journal 提交事件（面板/托盘等消费侧唯一入口）。
 *
 * 订阅时序契约（api.md 数据通道）：面板先经本函数订阅目标 run，再调
 * engine.statusView 事实读基线——订阅与读取之间到达的事件由订阅方按
 * event.seq 去重（取 seq 较新的 view）。返回退订函数（面板关闭时必须调用）。
 */
export function subscribeWorkflow2JournalEvents(subscriber: Workflow2JournalSubscriber): () => void {
	const subscribers = processSlot().journalSubscribers;
	subscribers.add(subscriber);
	return () => {
		subscribers.delete(subscriber);
	};
}

/** 当前 rootSessionId（未绑定 fail-fast——写侧目录归属纪律）。 */
export function requireRootSessionId(): string {
	const assembly = getWorkflow2Assembly();
	if (assembly.rootSessionId === undefined || assembly.rootSessionId === "") {
		throw new Error("[workflow2] root session id not bound (before session_start). Recovery: retry after the session fully starts.");
	}
	return assembly.rootSessionId;
}
