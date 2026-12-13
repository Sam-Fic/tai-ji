/**
 * workflow2 生命周期挂点（workflow-redesign trunk，api.md「挂点」节）。
 *
 * - session_start：reload 活体接管（跳过崩溃恢复）／常规启动崩溃收编（扫本会话
 *   workflow/runs/*.jsonl，折叠仍 running 的补写 run.interrupted(startup_sweep)），
 *   目录不可读置 storeHealthy = false（发起/续跑 fail-fast，不阻塞会话启动）。
 * - session_shutdown：非 reload → 全部 running 广播 abort + run.interrupted(shutdown)
 *   不发完成通知；reload 保活跳过破坏性终止。
 * - session_tree：与非 reload 关闭相同的 interrupted 收尾（保持 pi 绑定不作废）。
 * - agent_settled：轻量通知对账（终局 run 的 wf-done 通知按 notifyId 幂等补投——
 *   delivery-port 幂等键承接已送达判重，进程内 notifiedRunIds 只作本进程跳过）。
 * - before_agent_start：注入 <available_workflows>（内置 batch / 项目 / 用户脚本，
 *   损坏 @pi-meta 具名进 invalids 不阻断其余）。
 */

import { existsSync } from "node:fs";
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

import { setupSessionLifecycle } from "../session-lifecycle.ts";
import { builtinBatchTemplatePath } from "./batch-template.ts";
import { bindRootSessionId, getWorkflow2Assembly } from "./engine-assembly.ts";
import { discoverWorkflowScripts } from "./scripts-discovery.ts";
import { attachWorkflow2Tray, detachWorkflow2Tray, scheduleWorkflow2TrayPush } from "./tray-widget.ts";

const logger = getLogger("workflow2-lifecycle");

/** 通知对账的进程内已投递窗（本进程去重；跨进程幂等由 delivery-port notifyId 承接）。 */
const notifiedRunIds = new Set<string>();

/** 注册全部生命周期挂点（factory 期调用一次）。 */
export function setupWorkflow2Lifecycle(pi: ExtensionAPI): void {
	pi.on("session_start", async (event, ctx) => {
		// 双 Service 装配（SubagentService 单例 = dispatchStep 的宿主半边）经旧 seam
		// 默认 deps（createOrReuseServices 单例语义；deps 全可选）。旧 workflow store
		// 装配无消费方（旧工具未注册），装配面保持同链——分离装配会分裂单例初始化序。
		try {
			await setupSessionLifecycle(pi, ctx, {}, { reason: event.reason });
		} catch (err) {
			logger.warn("[workflow2] session service assembly failed — dispatch will fail closed until next session_start", { reason: err instanceof Error ? err.message : String(err) });
		}
		bindRootSessionId(ctx);
		if (event.reason !== "reload") {
			await startupSweep(ctx);
		}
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

	pi.on("before_agent_start", async () => {
		return { systemPrompt: buildAvailableWorkflowsBlock() };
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
	engine.markHealthy();
	if (!existsSync(runsDir)) return;
	for (const runId of listNewFormatRunIds(runsDir)) {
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
			notifiedRunIds.add(runId);
			// 幂等键 = wf-done:<runId>；已送达由 delivery-port 判重吞掉，未送达补投。
			assembly.engine.redeliverSettlement(view);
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

/** <available_workflows> 注入块（before_agent_start；损坏脚本具名进 invalids）。 */
function buildAvailableWorkflowsBlock(): string {
	const lines: string[] = ["<available_workflows>"];
	const invalids: string[] = [];
	try {
		const scripts = discoverWorkflowScripts(builtinBatchTemplatePath());
		for (const script of scripts) {
			if (script.meta !== null) {
				lines.push(`- <location>${script.path}</location> <name>${script.meta.name}</name> ${script.meta.description}`);
			} else {
				invalids.push(script.path);
			}
		}
	} catch (err) {
		logger.warn("[workflow2] builtin batch template missing for injection", { reason: err instanceof Error ? err.message : String(err) });
	}
	if (invalids.length > 0) {
		lines.push(`<invalid_workflows>${invalids.join(", ")}</invalid_workflows>`);
	}
	lines.push("</available_workflows>");
	return lines.join("\n");
}
