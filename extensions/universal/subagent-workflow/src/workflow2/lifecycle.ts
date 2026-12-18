/**
 * workflow2 生命周期挂点（workflow-redesign trunk，api.md「挂点」节）。
 *
 * - session_start：reload 活体接管（跳过崩溃恢复）／常规启动崩溃收编（扫本会话
 *   workflow/runs/*.jsonl，折叠仍 running 的补写 run.interrupted(startup_sweep)），
 *   目录不可读置 storeHealthy = false + 明确错误回执（发起/续跑 fail-fast，不阻塞
 *   会话启动）。
 * - session_shutdown：非 reload → 全部 running 广播 abort + run.interrupted(shutdown)
 *   不发完成通知；reload 保活跳过破坏性终止。
 * - session_tree：与非 reload 关闭相同的 interrupted 收尾（保持 pi 绑定不作废）。
 * - agent_settled：轻量通知对账（终局 run 的 wf-done 通知按 notifyId 幂等补投——
 *   delivery-port 幂等键承接已送达判重，进程内 notifiedRunIds 只作本进程跳过）。
 *
 * 本文件不注册自己的 before_agent_start：`<available_workflows>` 注入的唯一实现是
 * injectors/workflow-list-injector.ts（core formatWorkflowList 渲染 + escapeXml +
 * 条目预算 + 空态/invalids 具名），本文件只负责在独立装配形态下幂等补装它。这里
 * 曾有第二个注入实现裸拼同一段，且返回 `{ systemPrompt: 段 }` —— pi 的
 * before_agent_start 是 last-writer-wins 全量替换（runner.js 把返回值写进
 * currentOptions.forceSystemPrompt，system-prompt.js 对 forced prompt 直接 return），
 * 每回合把基础提示词整段换掉。双通道还会重复列出同一批脚本；清单口径只允许一个写者。
 */

import { readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	listNewFormatRunIds,
	readJournalEvents,
	reduce,
	resolvePiWorkflowRunsDir,
	type WorkflowRun,
	type WorkflowRunEvent,
} from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";
import { subscribeResumeReconcile } from "@zhushanwen/pi-delivery-port";
import { getSubagentService, setJournalAppendListener } from "@zhushanwen/subagent-core";

import { getOrCreateDialogQueue, setupSessionLifecycle, type SessionLifecycleResult } from "../session-lifecycle.ts";
import { setupWorkflowListInjector } from "../injectors/workflow-list-injector.ts";
import { createJournalReporter, type JournalReporter } from "../host/journal-reporter.ts";
import { createSubagentTrayWidgetPusher, type SubagentTrayWidgetPusher } from "../interface/gui/tray-widget.ts";
import {
	bindRootSessionId,
	getWorkflow2Assembly,
	setWorkflow2HostHooks,
	unbindRootSessionId,
} from "./engine-assembly.ts";
import { attachWorkflow2Tray, detachWorkflow2Tray, scheduleWorkflow2TrayPush } from "./tray-widget.ts";
import { deleteLastEngineBaseline, setLastEngineBaseline } from "./engine-baseline-state.ts";

const logger = getLogger("workflow2-lifecycle");

/** 通知对账的进程内已投递窗（本进程去重；跨进程幂等由 delivery-port notifyId 承接）。 */
const notifiedRunIds = new Set<string>();

/**
 * 生命周期装配 seam：生产缺省 = session-lifecycle 全量装配（Service + 维护扫描）；
 * 测试注入 no-op 才能在不起跑那些副作用的前提下驱动 session_start 的引擎健康判定。
 * 推送器 / reporter 为测试注入点（生产缺省在 setupWorkflow2Lifecycle 内按 factory 新建）。
 */
export type Workflow2LifecycleDeps = {
	assembleSession?: (
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		reason: string | undefined,
	) => Promise<SessionLifecycleResult | void>;
	trayWidgetPusher?: SubagentTrayWidgetPusher;
	journalReporter?: JournalReporter;
};

/** 注册全部生命周期挂点（factory 期调用一次）。 */
export function setupWorkflow2Lifecycle(pi: ExtensionAPI, deps: Workflow2LifecycleDeps = {}): void {
	// 推送通道实例（per-factory 闭包，禁模块级共享：同进程多 factory 会串台旧 ctx）——
	// subagent 托盘件与 journal 推送出口都在本 seam 创建并由 session_start/shutdown 驱动
	// attach/detach（旧 workflow-events seam 的装配位承接）。
	const trayWidgetPusher = deps.trayWidgetPusher ?? createSubagentTrayWidgetPusher();
	const journalReporter = deps.journalReporter ?? createJournalReporter();

	// [event-push-channel W-P1] journal 落盘出口接线：core 两域落盘提交点 → reporter
	// （按 domain/fileKey 分组经 select marker 通道带回收回执）→ runtime 派生视图。
	// 进程级单监听（后注册覆盖先注册，jiti 重载幂等）；两个消费者各自围栏：一个
	// 出口故障不阻断另一个、都不反噬 core 落盘主链。run 域帧落盘 = run 生命周期转移
	// 的权威出口，同帧触发 workflow 托盘重推。
	setJournalAppendListener((domain, fileKey, events) => {
		try {
			journalReporter.onJournalAppended(domain, fileKey, events);
		} catch (err) {
			logger.warn(`[workflow2] journal reporter dispatch failed: ${toErrorMessage(err)}`);
		}
		if (domain === "run") scheduleWorkflow2TrayPush();
	});

	// 各推送通道统一摘除（reload 与结束两条分支共用；每路独立围栏，一路失败不跳过其余）。
	const detachPushChannels = (): void => {
		try {
			detachWorkflow2Tray();
		} catch (err) {
			logger.warn("[workflow2] workflow tray detach failed", { reason: toErrorMessage(err) });
		}
		try {
			trayWidgetPusher.detach();
		} catch (err) {
			logger.warn("[workflow2] subagent tray detach failed", { reason: toErrorMessage(err) });
		}
		try {
			journalReporter.detachSession();
		} catch (err) {
			logger.warn("[workflow2] journal reporter detach failed", { reason: toErrorMessage(err) });
		}
	};

	// [B11 托盘边沿束] 本世代托盘推送钩子先登记（factory 期；reload 后由新世代覆盖）——
	// 即使复用旧引擎，后续端口边沿也推到本世代的托盘模块（经槽转发，见 engine-assembly
	// Workflow2HostHooks 注释；托盘反读装配态会成环，故由 lifecycle 层单向桥接）。
	setWorkflow2HostHooks({ scheduleTrayPush: () => scheduleWorkflow2TrayPush() });
	// 清单注入装的是 canonical injector（非本文件重实现）：组合根（src/index.ts）已在
	// 前面装过 → 幂等 no-op；本函数不再重复装——单一入口组合下恒恰好一个写者、一份
	// 渲染实现。
	setupWorkflowListInjector(pi);
	const assembleSession =
		deps.assembleSession ??
		(async (activePi: ExtensionAPI, ctx: ExtensionContext, reason: string | undefined): Promise<SessionLifecycleResult> => {
			return await setupSessionLifecycle(activePi, ctx, {}, { reason });
		});
	pi.on("session_start", async (event, ctx) => {
		// [event-push-channel W-P1] journal 推送出口 attach（事件驱动无初始帧；非 rpc
		// 模式 reporter 自身 no-op）。
		try {
			journalReporter.attachSession(ctx);
		} catch (err) {
			logger.warn("[workflow2] journal reporter attach failed", { reason: toErrorMessage(err) });
		}
		// 双 Service 装配（SubagentService 单例 = dispatchStep 的宿主半边）经旧 seam
		// 默认 deps（createOrReuseServices 单例语义；deps 全可选）。旧 workflow store
		// 装配无消费方（旧工具未注册），装配面保持同链——分离装配会分裂单例初始化序。
		let assembledOk = true;
		try {
			const result = await assembleSession(pi, ctx, event.reason);
			if (result !== undefined) {
				// [engine-awareness D1b] session_start 的 lastEngine 基线播种（旧 sessionState
				// 条目字段的承接位）；缺省 undefined = 初始化读失败 → 首 turn 静默基线化。
				if (result.lastEngine !== undefined) {
					setLastEngineBaseline(result.sessionId, result.lastEngine);
				}
			}
		} catch (err) {
			assembledOk = false;
			logger.warn("[workflow2] session service assembly failed — dispatch will fail closed until next session_start", { reason: err instanceof Error ? err.message : String(err) });
		}
		// [容器扩展点统一 §6.6 U9] subagent 托盘初始推送 + record 变更订阅：attach 必须在
		// service 装配之后（订阅 queries.onChange 需要 service 实例；初始推送经
		// collectRecords 磁盘重建覆盖冷读）。attach 失败不阻断会话启动其余步骤。
		if (assembledOk) {
			try {
				trayWidgetPusher.attach(ctx);
			} catch (err) {
				logger.warn("[workflow2] subagent tray attach failed", { reason: toErrorMessage(err) });
			}
		}
		bindRootSessionId(ctx);
		if (event.reason !== "reload") {
			await startupSweep(ctx);
		}
		// 终局通知对账（session_start 边沿；含 reload）：进程死亡窗口丢失的 wf-done 通知
		// 按 notifyId 幂等补投（delivery-port 判重，已送达无副作用）。必须挂在
		// bindRootSessionId 之后（对账读 runs 目录要 rootSessionId）。
		await reconcileNotifies();
		// [B11] 托盘初始推送（attach ctx + 绝对投影重推；reload 活体接管同样重推一次）。
		attachWorkflow2Tray(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason === "reload") {
			// reload 保活：跳过破坏性清理（dispose / rejectAll / shutdownInterruptAll），
			// 只作废旧 pi 句柄绑定（在途 run 交给 reload 后 adoption 接管）并摘掉各推送
			// 通道（旧 ctx 已死；新 session_start 重新 attach）。
			try {
				getSubagentService()?.invalidatePiBinding("session replacement (reload)");
			} catch (err) {
				logger.error("[workflow2] session_shutdown(reload) invalidatePiBinding failed", { reason: toErrorMessage(err) });
			}
			detachPushChannels();
			return;
		}
		// 非 reload：会话真离开。各步独立围栏（失败留痕不跳过后续清理）：
		// SubagentService.dispose（abort/kill/级联关 record/flush notify/store dispose）
		// → 推送通道 detach → dialogQueue.rejectAll（settle 所有 pending dialog Promise，
		// 防闭包泄漏）→ 全部 running 中断 → 解绑 rootSessionId + 清本 session 基线。
		const sessionId = sessionIdOf(ctx);
		try {
			getSubagentService()?.dispose();
		} catch (err) {
			logger.error(`[workflow2] session_shutdown SubagentService.dispose failed (sessionId=${sessionId ?? "unknown"})`, { reason: toErrorMessage(err) });
		}
		detachPushChannels();
		try {
			getOrCreateDialogQueue().rejectAll();
		} catch (err) {
			logger.error("[workflow2] session_shutdown dialogQueue.rejectAll failed", { reason: toErrorMessage(err) });
		}
		try {
			await shutdownInterruptAll("shutdown");
		} finally {
			unbindRootSessionId();
			if (sessionId !== undefined) deleteLastEngineBaseline(sessionId);
		}
	});

	pi.on("session_tree", async () => {
		await shutdownInterruptAll("shutdown");
	});

	pi.on("agent_settled", async () => {
		await reconcileNotifies();
		// [B11] 主回合收尾边沿 → 托盘重推（回合内步骤落定后的收敛帧；与 reconcileNotifies
		// 同边沿，queueMicrotask 合并去重）。
		scheduleWorkflow2TrayPush();
	});

	// 切回边沿对账（D8② 三入口同构的补强边沿）：同进程「切走会话再切回」不重发
	// session_start，切走期间结算的 run 的通知债权由本边沿承接。触发源 = base-tool-enhance
	// 注册的 `__taiji_bg_reconcile__` 内部命令，经三方共同依赖包 pi-delivery-port 的
	// 进程级注册槽派发（session-manager 域同款接线先例）。订阅生命周期与 pi.on 装配期
	// 订阅同款：同域 key 重复订阅覆盖前值（reload 后新闭包覆盖旧闭包，无死 handler）。
	// 域侧围栏 = reconcileNotifies 内部全量 catch，异常不向派发方传播。
	subscribeResumeReconcile("subagent-workflow", () => {
		void reconcileNotifies();
	});
}

/** session_id 读取（session_shutdown 的两分支/日志共用；ctx 缺席或取 id 失败不反噬清理）。 */
function sessionIdOf(ctx: ExtensionContext | undefined): string | undefined {
	try {
		return ctx?.sessionManager.getSessionId();
	} catch (err) {
		logger.warn("[workflow2] session id unavailable during session_shutdown", { reason: toErrorMessage(err) });
		return undefined;
	}
}

/** 崩溃收编：折叠仍 running 的 run 幂等补写 run.interrupted(startup_sweep)。 */
async function startupSweep(ctx: ExtensionContext): Promise<void> {
	const engine = getWorkflow2Assembly().engine;
	const rootSessionId = ctx.sessionManager.getSessionId();
	let runsDir: string;
	try {
		runsDir = resolvePiWorkflowRunsDir(rootSessionId);
	} catch (err) {
		engine.markUnhealthy();
		logger.warn("[workflow2] runs dir unresolvable at session_start — engine marked unhealthy", { reason: err instanceof Error ? err.message : String(err) });
		return;
	}
	const probe = probeRunsDirectory(runsDir);
	if (probe.kind === "unreadable") {
		// api.md 挂点表：runs 目录不可读 → storeHealthy=false，发起/续跑 fail-fast 报
		// data_dir_unhealthy。可读性探测必须在这里做：listNewFormatRunIds 把 readdir
		// 错误吞成 []（core 单文件读的 fail-safe 口径），拿它判「无 run」会把「目录
		// 不可读」伪装成「目录为空」，run 创建随后以裸 EACCES 崩在写盘半路。
		engine.markUnhealthy();
		logger.error("[workflow2] runs dir unreadable at session_start — engine marked unhealthy (start/resume fail fast with data_dir_unhealthy)", { runsDir, reason: probe.reason });
		ctx.ui.notify(
			`Workflow storage is unreadable: ${runsDir} (${probe.reason}). Starting or resuming workflows will fail until the session storage tree is repaired.`,
			"error",
		);
		return;
	}
	engine.markHealthy();
	for (const runId of probe.runIds) {
		try {
			const view = foldJournal(join(runsDir, `${runId}.jsonl`));
			if (view === undefined || view.lifecycle !== "running") continue;
			await engine.interruptRun(rootSessionId, runId, "startup_sweep", "crash recovery sweep at session start");
			logger.debug("[workflow2] startup sweep adopted interrupted run", { runId });
		} catch (err) {
			// 单文件损坏跳过记错，不阻断启动（api.md 降级行为）。
			logger.warn("[workflow2] startup sweep skipped unreadable journal", { runId, reason: err instanceof Error ? err.message : String(err) });
		}
	}
}

type RunsDirProbe =
	| { kind: "missing"; runIds: string[] }
	| { kind: "unreadable"; reason: string }
	| { kind: "ready"; runIds: string[] };

/**
 * runs 目录可用性探测：区分「目录从未落盘」「目录存在但不可读」「可读（附新格式
 * runId 列表）」。用 statSync 而不是 existsSync 立案：existsSync 对 EACCES 也返回
 * false（父目录无 x 位权限时同样 false）——那会把不可读的存储树归成「不存在」。
 * 列表过滤仍交 core listNewFormatRunIds（新格式口径单源，含 *.record.jsonl 排除）。
 */
function probeRunsDirectory(runsDir: string): RunsDirProbe {
	try {
		statSync(runsDir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing", runIds: [] };
		return { kind: "unreadable", reason: toErrorMessage(err) };
	}
	try {
		// readdir 先探可读性：listNewFormatRunIds 内部吞 readdir 错误，单独调它无法
		// 区分「空目录」与「读不了」。（小目录双读一次，换口径单源。）
		readdirSync(runsDir);
		return { kind: "ready", runIds: listNewFormatRunIds(runsDir) };
	} catch (err) {
		return { kind: "unreadable", reason: toErrorMessage(err) };
	}
}

/** 非关闭性退出 / 切树：全部 running 中断（不发完成通知）。 */
async function shutdownInterruptAll(cause: "shutdown"): Promise<void> {
	const assembly = getWorkflow2Assembly();
	if (assembly.rootSessionId === undefined) return;
	for (const runId of assembly.engine.activeRunIds(assembly.rootSessionId)) {
		try {
			await assembly.engine.interruptRun(assembly.rootSessionId, runId, cause, "session shutdown / tree navigation");
		} catch (err) {
			// 单条中断失败记日志并继续清理其余（api.md 降级行为）。
			logger.warn("[workflow2] shutdown interrupt failed", { runId, reason: err instanceof Error ? err.message : String(err) });
		}
	}
}

/** 轻量通知对账：磁盘终局 run 的 wf-done 通知按 notifyId 幂等补投。 */
async function reconcileNotifies(): Promise<void> {
	try {
		const assembly = getWorkflow2Assembly();
		if (assembly.rootSessionId === undefined) return;
		const runsDir = resolvePiWorkflowRunsDir(assembly.rootSessionId);
		if (!existsSync(runsDir)) return;
		for (const runId of listNewFormatRunIds(runsDir)) {
			if (notifiedRunIds.has(runId)) continue;
			const view = foldJournal(join(runsDir, `${runId}.jsonl`));
			if (view === undefined || view.lifecycle !== "terminal") continue;
			// 受理成功才入进程内去重窗：投递失败（端口缺席 / rejected）保持候选，下一对账
			// 边沿幂等重查（幂等键 = wf-done:<runId>；已送达由 delivery-port 判重吞掉，
			// 未送达补投）。失败也标记 = 补投链回退：对账边沿从此跳过该 id，通知永失。
			if (assembly.engine.redeliverSettlement(view)) notifiedRunIds.add(runId);
		}
	} catch (err) {
		// 对账异常只记日志不抛错影响主回合（api.md 降级行为）。
		logger.warn("[workflow2] notify reconcile failed", { reason: err instanceof Error ? err.message : String(err) });
	}
}

/** journal 折叠（读侧共用 engine 严格读；损坏静默跳过）。 */
function foldJournal(journalPath: string): WorkflowRun | undefined {
	try {
		return reduce(readJournalEvents(journalPath) as WorkflowRunEvent[]);
	} catch {
		return undefined;
	}
}
