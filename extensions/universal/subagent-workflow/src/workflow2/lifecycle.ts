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

import { setupSessionLifecycle } from "../session-lifecycle.ts";
import { setupWorkflowListInjector } from "../injectors/workflow-list-injector.ts";
import { bindRootSessionId, getWorkflow2Assembly, setWorkflow2HostHooks } from "./engine-assembly.ts";
import { attachWorkflow2Tray, detachWorkflow2Tray, scheduleWorkflow2TrayPush } from "./tray-widget.ts";

const logger = getLogger("workflow2-lifecycle");

/** 通知对账的进程内已投递窗（本进程去重；跨进程幂等由 delivery-port notifyId 承接）。 */
const notifiedRunIds = new Set<string>();

/**
 * 生命周期装配 seam：生产缺省 = session-lifecycle 全量装配（Service + 维护扫描）；
 * 测试注入 no-op 才能在不起跑那些副作用的前提下驱动 session_start 的引擎健康判定。
 */
export type Workflow2LifecycleDeps = {
	assembleSession?: (pi: ExtensionAPI, ctx: ExtensionContext, reason: string | undefined) => Promise<void>;
};

/** 注册全部生命周期挂点（factory 期调用一次）。 */
export function setupWorkflow2Lifecycle(pi: ExtensionAPI, deps: Workflow2LifecycleDeps = {}): void {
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
		(async (activePi: ExtensionAPI, ctx: ExtensionContext, reason: string | undefined): Promise<void> => {
			await setupSessionLifecycle(activePi, ctx, {}, { reason });
		});
	pi.on("session_start", async (event, ctx) => {
		// 双 Service 装配（SubagentService 单例 = dispatchStep 的宿主半边）经旧 seam
		// 默认 deps（createOrReuseServices 单例语义；deps 全可选）。旧 workflow store
		// 装配无消费方（旧工具未注册），装配面保持同链——分离装配会分裂单例初始化序。
		try {
			await assembleSession(pi, ctx, event.reason);
		} catch (err) {
			logger.warn("[workflow2] session service assembly failed — dispatch will fail closed until next session_start", { reason: err instanceof Error ? err.message : String(err) });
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

	pi.on("session_shutdown", async (event) => {
		if (event.reason === "reload") return; // reload 保活：跳过破坏性终止。
		detachWorkflow2Tray();
		await shutdownInterruptAll("shutdown");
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
