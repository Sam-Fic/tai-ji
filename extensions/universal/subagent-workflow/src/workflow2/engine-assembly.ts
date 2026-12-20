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
import { assertModelInCatalog, configureCore, getModelConfigService, getSubagentService, type AgentCallOpts, type AgentResult } from "@zhushanwen/subagent-core";
import type { AgentStepOpts, StepDispatchResult, Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";
import { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

import { createPiHostServices } from "../host/pi-host.ts";
import {
	processSlot,
	type Workflow2HostHooks,
	type Workflow2JournalSubscriber,
} from "./assembly-slot.ts";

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
 *  导出面：纯函数测试锚定（workflow2-tools-ports-bundle.test.ts 的 toDispatchResult 用例段（原 engine-assembly-ports.test.ts 已并簇）——[conformance MF-6]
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

/** workflow2 会话装配态与订阅者类型：定义在 assembly-slot（槽访问单点），此处 re-export 保持消费面 import 不动。 */
export type { Workflow2Assembly, Workflow2JournalSubscriber } from "./assembly-slot.ts";

/** 槽访问函数（processSlot / getWorkflow2Assembly / requireRootSessionId / 测试重置）：单一源 assembly-slot，re-export 保持既有消费面（commands/lifecycle/tools）不动。 */
export {
	_resetWorkflow2AssemblyForTest,
	getWorkflow2Assembly,
	requireRootSessionId,
	unbindRootSessionId,
} from "./assembly-slot.ts";

/** 本世代宿主钩子登记（factory 期由 setupWorkflow2Lifecycle 调用；reload 后由新世代覆盖）。 */
export function setWorkflow2HostHooks(hooks: Workflow2HostHooks): void {
	processSlot().hooks = hooks;
}

/**
 * 进程级装配槽：实现在 assembly-slot（断 tray-widget 反向依赖环；世代语义注释见该文件）。
 * 本文件保留装配/hook 挂载与 pi 句柄绑定职责，经 processSlot() 读写槽。
 */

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
	// reload/factory 重跑语义不变；正式入口直接装配（无第二入口，无覆盖冲突）。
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
		async dispatchStep({ runId, stepIndex, opts, inheritThinkingLevel, signal }) {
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
				// [model-tiers E13] run 级档位继承缺省走独立通道（不进 opts——候选链最高位
				// 留给脚本显式值），合成序在 executeWorkflowAgent 展开点承担。
				inheritThinkingLevel,
			);
			return toDispatchResult(result);
		},
		async findRunningMembers({ runId, members }) {
			// [workflow2 resume 前置核实] 断点成员收敛事实查询的宿主半边：委托 SubagentService
			// （成员绑定池 + 记录域内存活态）。Service 缺席 = 无成员可查（装配失败形态，
			// 派发面同样会 fail closed）——返回空集放行，由 resume 后续校验/派发链收口。
			const service = getSubagentService();
			if (service === null) return [];
			return service.findRunningWorkflowMembers(runId, members);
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
				// 端口缺席 = 未受理：对账边沿（session_start / agent_settled / 切回）按同幂等键补投。
				logger.warn("[workflow2] delivery port not bound — settlement notify not delivered (notify reconcile edge will re-deliver)", { runId, notifyId });
				return false;
			}
			const result = port.deliver(envelope, { collectKey: [runId] });
			if (result.kind === "rejected") {
				// 处置阶梯①：立即单次重提原 envelope（同幂等键；rejected 未登记受理，重提合法）。
				const retryPort = getDeliveryPort();
				const retry = retryPort?.deliver(envelope, { collectKey: [runId] });
				if (retry === undefined || retry.kind === "rejected") {
					logger.warn(
						"[workflow2] settlement notify rejected twice; recovery handed to the notify reconcile edge (session_start / agent_settled / resume)",
						{ runId, notifyId, outcome },
					);
					return false;
				}
			}
			// accepted（已受理出站）与 swallowed（幂等判重——此前已出站）都算已交付。
			return true;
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
		return originalDeliver(input);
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
