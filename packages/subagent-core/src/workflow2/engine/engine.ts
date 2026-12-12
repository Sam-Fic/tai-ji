/**
 * Workflow2 引擎装配（workflow-redesign trunk，最小可用编排）。
 *
 * 五个命令入口（api.md / design.md 转移表的执行体）：
 * - startRun：校验 → 首帧 run.created → pending 登记 → worker 启动（UC-02/03/05）
 * - interruptRun：running 广播 abort → run.interrupted（shutdown / crash / session_tree；
 *   不发通知，UC-21）
 * - settleRun：I4 收敛 + 注销 pending + delivery-port 单条 wf-done:<runId> 通知
 *   （details 按 WorkflowResultProducerSchema 全字段 + extractScriptOutcomeTag 首行标签）
 * - resumeRun：进程内互斥 + 中立文件锁 → 6 项只读校验 → model.overridden /
 *   run.resumed → 首帧 scriptSource 回放（ReplaySettleOrder 顺序闸）+ 断点重派
 *   （UC-25..30）
 * - abortRun：running 广播 abort 后 terminal(cancelled)；interrupted 直接
 *   terminal(cancelled)（UC-17/18）
 *
 * ADR-0190：零墙钟超时、零判死、零自动重试恢复——worker 异常退出按事实收敛
 * failed，在途步骤由 run.settled 原子收敛 cancelled；挂死由用户手动停止。
 */

import { existsSync, readFileSync } from "node:fs";

import Ajv, { type ValidateFunction } from "ajv";

import { resolvePiWorkflowRunsDir } from "../../execution/assembly/workflow-state-root.ts";
import { canonicalJsonHash } from "../../shared/canonical-json.ts";
import { parseResourceMeta } from "../../shared/meta-parser.ts";
import { acquireLock } from "../../shared/file-lock.ts";
import { JournalCorruptedError, MAX_RUN_LOG_EVENTS, MAX_RUN_LOG_MESSAGE_CHARS, type RunOutcome, type StepOutcomeEnvelope, type WorkflowRun, type WorkflowRunEvent } from "../domain/types.ts";
import { generateWorkflowRunId, isWorkflowRunId } from "../domain/ids.ts";
import { applyEvent, reduce } from "../domain/reduce.ts";
import { parseCallSiteSkeleton } from "../domain/skeleton.ts";
import { createCallSiteBinder } from "../domain/callsite-bind.ts";
import {
	buildNotifyFirstLine,
	computeRunOutcome,
	extractScriptOutcomeTag,
	NON_CLEAN_REMINDER,
	outcomeToContractReason,
	type StepTally,
} from "../domain/script-outcome.ts";
import { checkScriptStaticSafety } from "../sandbox/static-check.ts";
import { WorkflowWorkerHost, type WorkerOutboundMessage } from "../sandbox/worker-host.ts";
import { JournalWriter, readJournalEvents, type PendingEvent } from "../storage/journal-store.ts";
import { SpillWriter, runArtifactsDir } from "../storage/spill.ts";
import { assertNotLegacyRunOnly, listNewFormatRunIds } from "../storage/legacy-guard.ts";
import { Workflow2Error } from "./errors.ts";
import { ReplaySettleOrder } from "./replay-order.ts";
import { envelopeOfDispatch, type AgentStepOpts, type RunSummaryRow, type StepDetailRow, type Workflow2EnginePorts } from "./ports.ts";

export { Workflow2Error, isWorkflow2Error } from "./errors.ts";
export type { Workflow2ErrorCode } from "./errors.ts";
export { generateWorkflowRunId, isWorkflowRunId } from "../domain/ids.ts";
export { parseCallSiteSkeleton } from "../domain/skeleton.ts";
export type { CallSite, CallSiteSkeleton } from "../domain/skeleton-types.ts";
export { reduce, applyEvent } from "../domain/reduce.ts";
export { MAX_RUN_LOG_EVENTS, MAX_RUN_LOG_MESSAGE_CHARS } from "../domain/types.ts";
export { outcomeToContractReason, extractScriptOutcomeTag, buildNotifyFirstLine, computeRunOutcome } from "../domain/script-outcome.ts";
export { workflowRunJournalPath, workflowRunLockPath, RESULT_SPILL_THRESHOLD_BYTES } from "../storage/journal-store.ts";
export { listNewFormatRunIds } from "../storage/legacy-guard.ts";
export type { AgentStepOpts, Workflow2EnginePorts, RunSummaryRow, StepDetailRow } from "./ports.ts";

/** result spill 尺寸度量（与存储阈值同源；值形态 = 终局脚本返回或步骤 value）。 */
function inlineSizeOf(value: unknown): number {
	try {
		return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
	} catch {
		return Number.POSITIVE_INFINITY; // 不可序列化按超大处理（走 spill 序列化失败分支）。
	}
}

type RunRuntime = {
	runId: string;
	rootSessionId: string;
	journalPath: string;
	view: WorkflowRun;
	writer: JournalWriter;
	worker: WorkflowWorkerHost | undefined;
	/** 步骤派发中止面（interrupt/abort 时打断宿主侧在途子代理）。 */
	dispatchAbort: AbortController;
	spill: SpillWriter;
	/** 写侧日志计数（MAX_RUN_LOG_EVENTS 硬帽；截断标记只写一次）。 */
	logCount: number;
	logTruncated: boolean;
	/** 终局通知已投递（幂等窗口；I9 恰一条）。 */
	notified: boolean;
	/** 回放顺序闸（仅 resume 存在）。 */
	replay: ReplaySettleOrder | undefined;
	/** 静态骨架绑定器（callSiteId 三要素绑定）。 */
	binder: ReturnType<typeof createCallSiteBinder>;
	/** 步骤终态回执是否已收到（return / error / exit 收敛）。 */
	scriptFinished: boolean;
	/** 中止窗口标志（abort/interrupt 已广播）：派发回执不再落 step.settled，交 run.settled 的 I4 原子收敛为 cancelled。 */
	aborting: boolean;
	/** 派发在途集合（settle 前等待收尾）。 */
	inFlight: Set<Promise<void>>;}

/** startRun 入参（脚本读取与 meta/args/静态校验在引擎内单点执行）。 */
export type StartRunInput = {
	rootSessionId: string;
	/** 脚本绝对路径（displayScriptPath 纯展示；源码一次性读入冻结）。 */
	scriptPath: string;
	args: Record<string, unknown>;
	slug?: string;
	model?: string;
	thinkingLevel?: string;
}

export type StartRunResult = {
	runId: string;
	journalPath: string;
	workflowName: string;
}

/** resume 入参（args 可选深比；model/thinkingLevel 可选切换）。 */
export type ResumeRunInput = {
	rootSessionId: string;
	runId: string;
	args?: Record<string, unknown>;
	model?: string;
	thinkingLevel?: string;
}

/** @pi-meta parameters 的 ajv 校验器缓存（同 schema 恒同编译产物）。 */
const argsValidatorCache = new Map<string, ValidateFunction>();
const argsAjv = new Ajv({ allErrors: true });

export class Workflow2Engine {
	private readonly runs = new Map<string, RunRuntime>();
	/** resume 进程内互斥（api.md：先查进程内 Set，再取文件锁）。 */
	private readonly resuming = new Set<string>();
	private readonly ports: Workflow2EnginePorts;
	private healthy = true;

	// 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
	// 参数属性变换。
	constructor(ports: Workflow2EnginePorts) {
		this.ports = ports;
	}

	/** 存储面健康（session_start 扫描失败置 false → 发起/续跑 fail-fast；恢复时回置 true）。 */
	markUnhealthy(): void {
		this.healthy = false;
	}

	markHealthy(): void {
		this.healthy = true;
	}

	get isHealthy(): boolean {
		return this.healthy;
	}

	private runsDir(rootSessionId: string): string {
		return resolvePiWorkflowRunsDir(rootSessionId);
	}

	private journalPath(rootSessionId: string, runId: string): string {
		return `${this.runsDir(rootSessionId)}/${runId}.jsonl`;
	}

	// ── startRun ────────────────────────────────────────────────────────────

	async startRun(input: StartRunInput): Promise<StartRunResult> {
		if (!this.healthy) {
			throw new Workflow2Error("data_dir_unhealthy", "workflow runs directory is unreadable; repair or remount the session storage tree before starting workflows");
		}
		// 前置拒绝（零副作用）：meta / args / 静态检查 / 模型目录，全部在首帧写盘前。
		if (!existsSync(input.scriptPath)) {
			throw new Workflow2Error("workflow_not_found", `workflow script not found: ${input.scriptPath}. Recovery: pass the absolute .js path of an existing script.`);
		}
		let source: string;
		try {
			source = readFileSync(input.scriptPath, "utf8");
		} catch (err) {
			throw new Workflow2Error("script_read_failed", `workflow script unreadable: ${String(err)}`);
		}
		const meta = parseResourceMeta(source, "workflow");
		if (meta === null || !meta.name || !meta.description) {
			throw new Workflow2Error(
				"invalid_script_meta",
				`script has no valid /* @pi-meta ... */ block (requires non-empty name, description and phases): ${input.scriptPath}`,
			);
		}
		if (meta.kind !== "workflow") {
			throw new Workflow2Error("invalid_script_meta", `script @pi-meta is not workflow kind: ${input.scriptPath}`);
		}
		const declaredPhases = meta.phases.map((p: string | { title: string }) => (typeof p === "string" ? p : p.title));
		this.assertArgsAgainstSchema(meta.parameters, input.args);
		const violations = checkScriptStaticSafety(source);
		if (violations.length > 0) {
			throw new Workflow2Error(
				"static_check_failed",
				`script failed sandbox static check: ${violations.map((v) => `L${v.line} ${v.message}`).join("; ")}`,
				{ violations },
			);
		}
		if (input.model !== undefined) this.ports.assertModelAvailable(input.model);

		const runId = generateWorkflowRunId();
		const path = this.journalPath(input.rootSessionId, runId);
		const writer = new JournalWriter(path, 1);
		const created = await writer.append({
			type: "run.created",
			runId,
			rootSessionId: input.rootSessionId,
			workflowName: meta.name,
			...(input.slug !== undefined ? { slug: input.slug } : {}),
			displayScriptPath: input.scriptPath,
			scriptSource: source,
			declaredPhases,
			args: input.args,
			...(input.model !== undefined ? { model: input.model } : {}),
			...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
		} as PendingEvent);
		const view = reduce([created]);
		const runtime = this.createRuntime(runId, input.rootSessionId, path, writer, view, source);
		this.ports.registerPending({ id: runId, name: meta.name });
		this.launchWorker(runtime, input.args, source, input.model, input.thinkingLevel);
		return { runId, journalPath: path, workflowName: meta.name };
	}

	// ── resumeRun ───────────────────────────────────────────────────────────

	async resumeRun(input: ResumeRunInput): Promise<{ runId: string }> {
		if (!isWorkflowRunId(input.runId)) {
			throw new Workflow2Error("invalid_params", `runId is not a wf2 run id: ${input.runId}`);
		}
		if (!this.healthy) {
			throw new Workflow2Error("data_dir_unhealthy", "workflow runs directory is unreadable; repair before resuming");
		}
		if (this.resuming.has(input.runId)) {
			throw new Workflow2Error("run_already_running", `run ${input.runId} is already resuming in this process`);
		}
		this.resuming.add(input.runId);
		let lockRelease: (() => void) | undefined;
		try {
			const path = this.journalPath(input.rootSessionId, input.runId);
			try {
				// 锁目录 = <runId>.jsonl.lock（api.md 存储节；acquireLock 自追加 .lock 后缀，
				// 传 journal 路径本身，不预拼后缀——双重后缀会偏离锁路径契约）。
				lockRelease = await acquireLock(path);
			} catch (err) {
				if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED") {
					throw new Workflow2Error("lock_held", `resume lock held by another process for ${input.runId}; retry after the holder finishes`);
				}
				throw err;
			}
			assertNotLegacyRunOnly(this.runsDir(input.rootSessionId), input.runId);
			const { events, view } = this.strictRead(path, input.runId);
			// 6 项只读校验（任一失败 → 零事件写入，保持 interrupted 无损）：
			// ① 锁独占（上方 acquire）② 严格读（reduce，撕裂尾自愈后仍断档/损坏即拒）
			// ③ lifecycle === interrupted ④ 首帧 scriptSource 存在且过静态检查
			// ⑤ 可选 args 深全等 ⑥ 可选 model 目录合法。
			if (view.lifecycle === "terminal") {
				throw new Workflow2Error("already_terminal", `run ${input.runId} already reached terminal (outcome=${view.outcome ?? "unknown"}); resuming is not possible`);
			}
			if (view.lifecycle === "running") {
				throw new Workflow2Error("run_already_running", `run ${input.runId} is running (possibly resumed by another process); abort it or wait for settlement`);
			}
			const firstFrame = events[0];
			if (firstFrame.type !== "run.created" || typeof firstFrame.scriptSource !== "string" || firstFrame.scriptSource === "") {
				throw new Workflow2Error("stream_corrupted", `run ${input.runId} first frame has no frozen scriptSource`);
			}
			const violations = checkScriptStaticSafety(firstFrame.scriptSource);
			if (violations.length > 0) {
				throw new Workflow2Error("static_check_failed", `frozen scriptSource fails sandbox static check: ${violations.map((v) => `L${v.line} ${v.message}`).join("; ")}`);
			}
			if (input.args !== undefined && canonicalJsonHash(input.args) !== canonicalJsonHash(firstFrame.args)) {
				throw new Workflow2Error("args_mismatch", `resume args differ from the first-frame args of ${input.runId}; pass the original args or omit to reuse them`);
			}
			if (input.model !== undefined) this.ports.assertModelAvailable(input.model);

			// 校验全过：落 model.overridden（如传）+ run.resumed，补登 revive pending。
			const writer = new JournalWriter(path, events.length + 1);
			let live = view;
			const append = async (event: PendingEvent): Promise<void> => {
				const envelope = await writer.append(event);
				live = applyEvent(live, envelope);
			};
			if (input.model !== undefined) {
				const slash = input.model.indexOf("/");
				await append({
					type: "model.overridden",
					provider: slash > 0 ? input.model.slice(0, slash) : input.model,
					modelId: slash > 0 ? input.model.slice(slash + 1) : input.model,
					...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
				});
			} else if (input.thinkingLevel !== undefined) {
				await append({
					type: "model.overridden",
					provider: live.modelOverride?.provider ?? "",
					modelId: live.modelOverride?.modelId ?? "",
					thinkingLevel: input.thinkingLevel,
				});
			}
			const settledIndexes = events
				.filter((e): e is Extract<WorkflowRunEvent, { type: "step.settled" }> => e.type === "step.settled")
				.map((e) => e.stepIndex);
			await append({ type: "run.resumed", host: `pid-${process.pid}`, replayCount: settledIndexes.length, redispatchCount: 0 });
			this.ports.registerPending({ id: input.runId, name: view.spec.workflowName, reviveEpoch: true });

			const runtime = this.createRuntime(input.runId, input.rootSessionId, path, writer, live, firstFrame.scriptSource);
			// 回放集：历史已落定步骤按首次落定序释放（I5/I6）；溢出步骤结果从 spill
			// 文件重建信封（回放保真）。
			const envelopes = new Map<number, StepOutcomeEnvelope>();
			for (const [index, step] of live.steps) {
				if (step.result !== undefined) {
					envelopes.set(index, step.result);
				} else if (step.spillRef !== undefined) {
					const restored = restoreSpilledEnvelope(step.spillRef, step);
					if (restored !== undefined) envelopes.set(index, restored);
				}
			}
			runtime.replay = new ReplaySettleOrder(settledIndexes, envelopes);
			this.launchWorker(runtime, firstFrame.args, firstFrame.scriptSource, input.model, input.thinkingLevel);
			// 临界区结束（校验 + 事件写 + worker 已启动）：释放文件锁（稳态 0 锁）。
			return { runId: input.runId };
		} finally {
			this.resuming.delete(input.runId);
			lockRelease?.();
		}
	}

	// ── abortRun / interruptRun / settleRun / setModel ──────────────────────

	async abortRun(rootSessionId: string, runId: string, reason = "user abort"): Promise<void> {
		const runtime = this.runs.get(runId);
		if (runtime !== undefined && runtime.rootSessionId === rootSessionId) {
			if (runtime.view.lifecycle === "terminal") {
				throw new Workflow2Error("already_terminal", `run ${runId} already terminal`);
			}
			if (runtime.view.lifecycle === "running") {
				runtime.aborting = true;
				runtime.dispatchAbort.abort(reason);
				runtime.worker?.abortBroadcast(reason);
				void runtime.worker?.terminate();
				await this.settleRun(runtime, "cancelled", { error: reason });
				return;
			}
			// interrupted（本进程内暂停）：直接结清（UC-18）。
			await this.settleRun(runtime, "cancelled", { error: reason });
			return;
		}
		// 非活跃（跨进程 / 重启后）：读盘分诊。
		assertNotLegacyRunOnly(this.runsDir(rootSessionId), runId);
		const { events, view } = this.strictRead(this.journalPath(rootSessionId, runId), runId);
		if (view.lifecycle === "terminal") {
			throw new Workflow2Error("already_terminal", `run ${runId} already terminal`);
		}
		if (view.lifecycle === "running") {
			throw new Workflow2Error("run_already_running", `run ${runId} is running in another process; stop it there first`);
		}
		// 磁盘 interrupted：直接合法边转 terminal(cancelled)（UC-18 跨进程形态）。
		const writer = new JournalWriter(this.journalPath(rootSessionId, runId), events.length + 1);
		await writer.append({ type: "run.settled", outcome: "cancelled", error: reason });
		await writer.flush();
		this.ports.unregisterPending(runId, "workflow:cancelled");
		this.deliverSettlementOf(view, "cancelled", view.settlement?.result);
	}

	/** 被动中断（shutdown / session_tree / 崩溃收编）：run.interrupted，不发通知。 */
	async interruptRun(rootSessionId: string, runId: string, cause: "shutdown" | "crash" | "startup_sweep", reason: string): Promise<void> {
		const runtime = this.runs.get(runId);
		if (runtime !== undefined) {
			if (runtime.view.lifecycle !== "running") return;
			runtime.aborting = true;
			runtime.dispatchAbort.abort(reason);
			runtime.worker?.abortBroadcast(reason);
			void runtime.worker?.terminate();
			await this.appendAndSync(runtime, { type: "run.interrupted", cause, reason });
			return;
		}
		// 非活跃：磁盘补写（startup sweep 收编链；幂等——已非 running 不动）。
		const path = this.journalPath(rootSessionId, runId);
		const { events, view } = this.strictRead(path, runId);
		if (view.lifecycle !== "running") return;
		const writer = new JournalWriter(path, events.length + 1);
		await writer.append({ type: "run.interrupted", cause, reason });
		await writer.flush();
	}

	/** 终局结算（I4 收敛 + 注销 pending + 单条通知；terminal 幂等早退）。 */
	private async settleRun(runtime: RunRuntime, outcome: RunOutcome, extras: { result?: unknown; error?: string }): Promise<void> {
		if (runtime.view.lifecycle === "terminal") return;
		await Promise.allSettled([...runtime.inFlight]);
		const failedSteps = [...runtime.view.steps.values()]
			.filter((s) => s.status === "failed")
			.map((s) => ({ stepIndex: s.stepIndex, name: s.name, ...(s.error !== undefined ? { error: s.error } : {}) }));
		const scriptResult = extras.result;
		let spillRef: string | undefined;
		let resultInline: unknown = scriptResult;
		if (scriptResult !== undefined) {
			const spill = runtime.spill.spillIfLarge(scriptResult);
			if (spill !== undefined) {
				spillRef = spill.spillRef;
				resultInline = undefined; // 溢出后事件只留指针（api.md：常规内联 / 超限溢出）。
			}
		}
		await this.appendAndSync(runtime, {
			type: "run.settled",
			outcome,
			...(resultInline !== undefined ? { result: resultInline } : {}),
			...(spillRef !== undefined ? { spillRef } : {}),
			...(extras.error !== undefined ? { error: extras.error } : {}),
			...(failedSteps.length > 0 ? { failedSteps } : {}),
		} as PendingEvent);
		runtime.worker = undefined;
		this.ports.unregisterPending(runtime.runId, `workflow:${outcome}`);
		this.deliverSettlementOf(runtime.view, outcome, scriptResult);
	}

	/** setModel：running / interrupted 热切落 model.overridden；terminal 拒绝（UC-19/20）。 */
	async setModel(rootSessionId: string, runId: string, provider: string, modelId: string, thinkingLevel?: string): Promise<void> {
		const runtime = this.runs.get(runId);
		if (runtime !== undefined && runtime.rootSessionId === rootSessionId) {
			if (runtime.view.lifecycle === "terminal") {
				throw new Workflow2Error("already_terminal", `run ${runId} already terminal; model override rejected`);
			}
			await this.appendAndSync(runtime, { type: "model.overridden", provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
			return;
		}
		const path = this.journalPath(rootSessionId, runId);
		const { events, view } = this.strictRead(path, runId);
		if (view.lifecycle === "terminal") {
			throw new Workflow2Error("already_terminal", `run ${runId} already terminal; model override rejected`);
		}
		const writer = new JournalWriter(path, events.length + 1);
		await writer.append({ type: "model.overridden", provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
		await writer.flush();
	}

	// ── status 投影（内存活跃 + 磁盘同源 reduce；旧 .record.jsonl 不混入）────

	statusView(rootSessionId: string, runId: string): { summary: RunSummaryRow; steps: StepDetailRow[]; view: WorkflowRun } {
		const runtime = this.runs.get(runId);
		if (runtime === undefined) {
			// 磁盘读面：legacy-only run 先守卫（api.md：按 id 显式查询报
			// legacy_format_unsupported，不落 stream_corrupted/missing 误判）。
			assertNotLegacyRunOnly(this.runsDir(rootSessionId), runId);
		}
		const view = runtime !== undefined ? runtime.view : this.strictRead(this.journalPath(rootSessionId, runId), runId).view;
		return { summary: summaryRowOf(view, this.journalPath(rootSessionId, runId)), steps: stepRowsOf(view), view };
	}

	/** 全部已知 run 摘要（活跃内存优先，磁盘扫描补齐）。 */
	listSummaries(rootSessionId: string): RunSummaryRow[] {
		const rows = new Map<string, RunSummaryRow>();
		for (const runtime of this.runs.values()) {
			if (runtime.rootSessionId !== rootSessionId) continue;
			rows.set(runtime.runId, summaryRowOf(runtime.view, runtime.journalPath));
		}
		for (const runId of listNewFormatRunIds(this.runsDir(rootSessionId))) {
			if (rows.has(runId)) continue;
			try {
				const { view } = this.strictRead(this.journalPath(rootSessionId, runId), runId);
				rows.set(runId, summaryRowOf(view, this.journalPath(rootSessionId, runId)));
			} catch (err) {
				this.ports.log?.("warn", "workflow status scan skipped unreadable journal", { runId, reason: String(err) });
			}
		}
		return [...rows.values()].sort((a, b) => b.runId.localeCompare(a.runId));
	}

	/**
	 * 对账补投（notify reconcile 边沿）：磁盘终局 run 的终局通知按原幂等键重投——
	 * delivery-port 以 notifyId（wf-done:<runId>）判重，已送达吞掉、未送达补投。
	 */
	redeliverSettlement(view: WorkflowRun): void {
		if (view.settlement === undefined) return;
		this.deliverSettlementOf(view, view.settlement.outcome, view.settlement.result);
	}

	/** 会话的活跃（running）runId 集（session_shutdown / sweep 消费用）。 */
	activeRunIds(rootSessionId: string): string[] {
		const ids: string[] = [];
		for (const runtime of this.runs.values()) {
			if (runtime.rootSessionId === rootSessionId && runtime.view.lifecycle === "running") ids.push(runtime.runId);
		}
		return ids;
	}

	// ── worker 消息泵与生命周期内部 ──────────────────────────────────────────

	private createRuntime(
		runId: string,
		rootSessionId: string,
		journalPath: string,
		writer: JournalWriter,
		view: WorkflowRun,
		scriptSource: string,
	): RunRuntime {
		const skeleton = parseCallSiteSkeleton(scriptSource, view.spec.declaredPhases ?? []);
		const runtime: RunRuntime = {
			runId,
			rootSessionId,
			journalPath,
			view,
			writer,
			worker: undefined,
			dispatchAbort: new AbortController(),
			spill: new SpillWriter(runArtifactsDir(rootSessionId), runId),
			logCount: 0,
			logTruncated: false,
			notified: false,
			replay: undefined,
			binder: createCallSiteBinder(skeleton),
			scriptFinished: false,
			aborting: false,
			inFlight: new Set(),
		};
		this.runs.set(runId, runtime);
		return runtime;
	}

	private launchWorker(
		runtime: RunRuntime,
		args: Record<string, unknown>,
		scriptSource: string,
		model: string | undefined,
		thinkingLevel: string | undefined,
	): void {
		const host = new WorkflowWorkerHost({
			payload: {
				scriptSource,
				args,
				ctx: Object.freeze({
					runId: runtime.runId,
					...(model !== undefined ? { model } : {}),
					...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
					workspace: this.ports.workspace,
				}),
			},
			onMessage: (message) => void this.handleWorkerMessage(runtime, message),
			onExit: () => void this.handleWorkerExit(runtime),
		});
		runtime.worker = host;
		host.start();
	}

	private async handleWorkerMessage(runtime: RunRuntime, message: WorkerOutboundMessage): Promise<void> {
		switch (message.type) {
			case "phase": {
				if (runtime.view.lifecycle !== "running") return;
				await this.appendAndSync(runtime, { type: "phase.entered", occurrenceIndex: runtime.view.phaseOccurrences.length, phase: message.phase });
				return;
			}
			case "log": {
				if (runtime.view.lifecycle !== "running") return;
				// I8 硬帽（写侧）：200 条后仅追加 1 条截断标记，静默丢弃冗余日志。
				if (runtime.logCount >= MAX_RUN_LOG_EVENTS) {
					if (!runtime.logTruncated) {
						runtime.logTruncated = true;
						await this.appendAndSync(runtime, { type: "run.logged", level: "warn", message: `run log truncated at ${MAX_RUN_LOG_EVENTS} entries`, truncated: true });
					}
					return;
				}
				runtime.logCount += 1;
				const lastOccurrence = runtime.view.phaseOccurrences[runtime.view.phaseOccurrences.length - 1];
				await this.appendAndSync(runtime, {
					type: "run.logged",
					level: message.level,
					message: message.message.slice(0, MAX_RUN_LOG_MESSAGE_CHARS),
					...(lastOccurrence !== undefined
						? { phaseOccurrenceIndex: lastOccurrence.occurrenceIndex, phase: lastOccurrence.phase }
						: {}),
				});
				return;
			}
			case "step-call":
				await this.handleStepCall(runtime, message);
				return;
			case "return":
				await this.handleScriptReturn(runtime, message.value);
				return;
			case "error":
				await this.handleScriptError(runtime, message);
				return;
		}
	}

	private async handleStepCall(runtime: RunRuntime, message: Extract<WorkerOutboundMessage, { type: "step-call" }>): Promise<void> {
		if (runtime.view.lifecycle !== "running") return;
		const opts = sanitizeStepOpts(message.opts);
		if (opts === undefined) {
			// 畸形入参：信封化失败回发（不炸 worker，对齐 agent() 恒信封契约）。
			runtime.worker?.postStepResult(message.stepIndex, { ok: false, error: { code: "invalid_step_opts", message: "agent() requires non-empty string prompt and name" }, durationMs: 0 }, false);
			return;
		}
		let phaseOccurrenceIndex: number | undefined;
		if (message.phase !== undefined) {
			for (let i = runtime.view.phaseOccurrences.length - 1; i >= 0; i--) {
				if (runtime.view.phaseOccurrences[i]?.phase === message.phase) {
					phaseOccurrenceIndex = runtime.view.phaseOccurrences[i]?.occurrenceIndex;
					break;
				}
			}
		}
		const inputHash = canonicalJsonHash({ prompt: opts.prompt, name: opts.name, agent: opts.agent, schema: opts.schema, reuse: opts.reuse === true });

		// I7 显式同名互斥（并发事实锚 = worker 侧发起时 pendingIndexes 快照，宿主投递
		// 滞后免疫）：本调用发起时同名调用仍未决 → 拒（member_in_flight）。被拒步骤
		// 落 started + 立即 settled(failed)（I5 单调无空洞 + 审计可见），零派发零
		// 成员副作用；先发调用全部落定后的同名复用调用不受限（续写复用）。
		const concurrencyIndexes = message.pendingIndexes ?? [];
		if (concurrencyIndexes.length > 1) {
			for (const other of concurrencyIndexes) {
				if (other === message.stepIndex) continue;
				const otherStep = runtime.view.steps.get(other);
				if (otherStep !== undefined && otherStep.name === opts.name) {
					const rejectMessage =
						`workflow member "${opts.name}" is still running — a run must not have two agent() calls with the same name in flight (zcode-aligned name uniqueness). ` +
						`Recovery: await the in-flight call, or use a distinct name (e.g. "${opts.name}-2") for the concurrent call.`;
					const callSiteId = runtime.binder.bind({ phase: message.phase, stepName: opts.name });
					await this.appendAndSync(runtime, {
						type: "step.started",
						stepIndex: message.stepIndex,
						attempt: 1,
						name: opts.name,
						...(phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex } : {}),
						...(message.phase !== undefined ? { phase: message.phase } : {}),
						...(callSiteId !== undefined ? { callSiteId } : {}),
						inputHash,
						reuse: opts.reuse === true,
						...(effectiveModelOf(runtime) !== undefined ? { model: effectiveModelOf(runtime) } : {}),
						...(effectiveThinkingOf(runtime) !== undefined ? { thinkingLevel: effectiveThinkingOf(runtime) } : {}),
					} as PendingEvent);
					await this.appendAndSync(runtime, {
						type: "step.settled",
						stepIndex: message.stepIndex,
						attempt: 1,
						outcome: "failed",
						durationMs: 0,
						error: `member_in_flight: ${rejectMessage}`,
					} as PendingEvent);
					runtime.worker?.postStepResult(message.stepIndex, {
						ok: false,
						error: { code: "member_in_flight", message: rejectMessage },
						durationMs: 0,
					}, false);
					return;
				}
			}
		}

		// 回放命中检测（I6）：已落定步骤 inputHash 比对；漂移 fail-fast failed(replay_mismatch)。
		if (runtime.replay !== undefined && runtime.replay.isReplay(message.stepIndex)) {
			const historical = runtime.view.steps.get(message.stepIndex);
			if (historical !== undefined && historical.inputHash !== inputHash) {
				runtime.worker?.abortBroadcast("replay_mismatch");
				void runtime.worker?.terminate();
				await this.settleRun(runtime, "failed", {
					error: `replay_mismatch: replay input hash mismatch at step ${message.stepIndex} (non-deterministic script input); original=${historical.inputHash.slice(0, 12)} replay=${inputHash.slice(0, 12)}`,
				});
				return;
			}
			const released = runtime.replay.arrive(message.stepIndex);
			for (const item of released) {
				runtime.worker?.postStepResult(item.stepIndex, item.envelope as StepOutcomeEnvelope, true);
			}
			return;
		}

		// 未落定断点重派（UC-25）：resume 期 worker 重发的历史在途步骤（中断时
		// step.started 已落盘、无 step.settled）。I5 单调禁重复写 started——重派静默
		// 直发（不追加事件），落定走常规 step.settled（attempt 与历史一致）。输入确定性
		// 判据与已落定步骤同法（I6）：inputHash 漂移 fail-fast failed(replay_mismatch)。
		if (runtime.replay !== undefined && runtime.view.steps.has(message.stepIndex)) {
			const historical = runtime.view.steps.get(message.stepIndex);
			if (historical !== undefined && historical.inputHash !== inputHash) {
				runtime.worker?.abortBroadcast("replay_mismatch");
				void runtime.worker?.terminate();
				await this.settleRun(runtime, "failed", {
					error: `replay_mismatch: replay input hash mismatch at frontier step ${message.stepIndex} (non-deterministic script input); original=${historical.inputHash.slice(0, 12)} replay=${inputHash.slice(0, 12)}`,
				});
				return;
			}
			const dispatch = this.dispatchStep(runtime, message.stepIndex, opts);
			const tracked: Promise<void> = dispatch.finally(() => {
				runtime.inFlight.delete(tracked);
			});
			runtime.inFlight.add(tracked);
			await dispatch;
			return;
		}

		// 新步骤：callSiteId 绑定（I10 三要素）→ step.started → 派发 → step.settled。
		const callSiteId = runtime.binder.bind({ phase: message.phase, stepName: opts.name });
		const override = runtime.view.modelOverride;
		const effectiveModel = override !== undefined ? `${override.provider}/${override.modelId}` : runtime.view.spec.model;
		const effectiveThinking = override?.thinkingLevel ?? runtime.view.spec.thinkingLevel;
		await this.appendAndSync(runtime, {
			type: "step.started",
			stepIndex: message.stepIndex,
			attempt: 1,
			name: opts.name,
			...(phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex } : {}),
			...(message.phase !== undefined ? { phase: message.phase } : {}),
			...(callSiteId !== undefined ? { callSiteId } : {}),
			inputHash,
			reuse: opts.reuse === true,
			...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
			...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
		} as PendingEvent);
		const dispatch = this.dispatchStep(runtime, message.stepIndex, opts);
		const tracked: Promise<void> = dispatch.finally(() => {
			runtime.inFlight.delete(tracked);
		});
		runtime.inFlight.add(tracked);
		await dispatch;
	}

	private async dispatchStep(runtime: RunRuntime, stepIndex: number, opts: AgentStepOpts): Promise<void> {
		const startedAt = Date.now();
		let result;
		try {
			result = await this.ports.dispatchStep({
				runId: runtime.runId,
				stepIndex,
				opts,
				signal: runtime.dispatchAbort.signal,
			});
		} catch (err) {
			result = {
				ok: false as const,
				error: { code: "dispatch_failed", message: err instanceof Error ? err.message : String(err) },
				durationMs: Date.now() - startedAt,
			};
		}
		if (runtime.view.lifecycle !== "running" || runtime.aborting) return; // 中断/终局/中止窗口后的迟到回执：不再落事件（在途步骤交 I4 收敛）。
		const envelope = envelopeOfDispatch(result);
		// 大结果溢出：事件流只留 spillRef（信封本体仍回 worker；回放从 spill 文件重建）。
		let eventResult: StepOutcomeEnvelope | undefined = envelope;
		let spillRef: string | undefined;
		if (envelope.ok && inlineSizeOf(envelope.value) > spillThreshold) {
			const spill = runtime.spill.spillIfLarge(envelope.value);
			if (spill !== undefined) {
				spillRef = spill.spillRef;
				eventResult = undefined;
			}
		}
		await this.appendAndSync(runtime, {
			type: "step.settled",
			stepIndex,
			attempt: 1,
			outcome: envelope.ok ? "done" : "failed",
			...(eventResult !== undefined ? { result: eventResult } : {}),
			...(spillRef !== undefined ? { spillRef } : {}),
			...(envelope.memberRecordId !== undefined ? { memberRecordId: envelope.memberRecordId } : {}),
			...(envelope.sessionFile !== undefined ? { sessionFile: envelope.sessionFile } : {}),
			...(envelope.toolCallCount !== undefined ? { toolCallCount: envelope.toolCallCount } : {}),
			...(envelope.usage !== undefined ? { usage: envelope.usage } : {}),
			durationMs: envelope.durationMs,
			...(envelope.ok ? {} : { error: envelope.error.message }),
		} as PendingEvent);
		// 信封回发 worker（agent() Promise resolve 面；漏发 = 脚本永久挂起在 await agent）。
		runtime.worker?.postStepResult(stepIndex, envelope, false);
	}

	private async handleScriptReturn(runtime: RunRuntime, value: unknown): Promise<void> {
		if (runtime.scriptFinished) return;
		// 中止窗口内脚本的 return 是 abort 广播的下游后果（aborted 信封驱动脚本提前收尾），
		// 终局收敛权归 abortRun/interruptRun 的 cancelled——这里抢先落盘会把用户取消伪造成
		// 脚本自然完成。
		if (runtime.aborting) return;
		runtime.scriptFinished = true;
		const tally = tallyOf(runtime.view);
		const outcome = computeRunOutcome(tally, value);
		await this.settleRun(runtime, outcome, { result: value });
	}

	private async handleScriptError(runtime: RunRuntime, message: { code: string; message: string }): Promise<void> {
		if (runtime.scriptFinished) return;
		// 同 handleScriptReturn：中止窗口内的脚本 throw（aborted 驱动）交 cancel 收敛，不算失败。
		if (runtime.aborting) return;
		runtime.scriptFinished = true;
		// UC-29：脚本抛异常 → run.settled(failed)；I4 原子收敛在途步骤（含断点残留）。
		await this.settleRun(runtime, "failed", { error: `${message.code}: ${message.message}` });
	}

	private async handleWorkerExit(runtime: RunRuntime): Promise<void> {
		// 无 return / error 消息的事实退出（SIGKILL / 线程崩溃）：收敛 failed；零重试零判死。
		if (runtime.scriptFinished) return;
		// 中止窗口内的 exit 是 terminate()/abort 广播的预期下游（abort 消息可能未及被
		// worker 处理即被终止），非「无结算的意外退出」——交 abortRun/interruptRun 的
		// run.settled(cancelled) 收敛，否则抢先落 failed 把用户取消伪造成崩溃。
		if (runtime.view.lifecycle !== "running" || runtime.aborting) return;
		runtime.scriptFinished = true;
		await this.settleRun(runtime, "failed", { error: "worker exited without a script settlement" });
	}

	// ── 追加与视图同步（写侧与折叠同源）────────────────────────────────────

	private async appendAndSync(runtime: RunRuntime, event: PendingEvent): Promise<void> {
		const envelope = await runtime.writer.append(event);
		runtime.view = applyEvent(runtime.view, envelope);
	}

	private strictRead(path: string, runId: string): { events: WorkflowRunEvent[]; view: WorkflowRun } {
		let events: WorkflowRunEvent[];
		try {
			events = readJournalEvents(path);
		} catch (err) {
			if (err instanceof JournalCorruptedError) {
				throw new Workflow2Error("stream_corrupted", `journal for ${runId} is corrupted (${err.message}); the file was left untouched`);
			}
			throw err;
		}
		return { events, view: reduce(events) };
	}

	private assertArgsAgainstSchema(parameters: unknown, args: Record<string, unknown>): void {
		if (parameters === undefined || parameters === null) return;
		const cacheKey = canonicalJsonHash(parameters);
		let validate = argsValidatorCache.get(cacheKey);
		if (validate === undefined) {
			validate = argsAjv.compile(parameters);
			argsValidatorCache.set(cacheKey, validate);
		}
		if (!validate(args)) {
			const text = validate.errors?.map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`).join("; ") ?? "args failed schema validation";
			throw new Workflow2Error("invalid_args", `workflow args failed @pi-meta parameters schema: ${text}`);
		}
	}

	/** 终局通知（I9：每 runId 恰一条 wf-done:<runId>；首行脚本终局诚实披露）。 */
	private deliverSettlementOf(view: WorkflowRun, outcome: RunOutcome, scriptResult?: unknown): void {
		const result = scriptResult !== undefined ? scriptResult : view.settlement?.result;
		const tag = extractScriptOutcomeTag(result);
		const firstLine = buildNotifyFirstLine(view.spec.workflowName, outcome, result);
		const content = tag === undefined ? firstLine : `${firstLine}\n${NON_CLEAN_REMINDER}`;
		const settledCount = view.steps.size;
		this.ports.deliverSettlement({
			runId: view.spec.runId,
			workflowName: view.spec.workflowName,
			outcome,
			content,
			details: {
				runId: view.spec.runId,
				name: view.spec.workflowName,
				status: "done",
				reason: outcomeToContractReason(outcome),
				traceLength: settledCount,
				notifyId: `wf-done:${view.spec.runId}`,
				outcome,
				...(view.settlement?.error !== undefined ? { errorCode: view.settlement.error.slice(0, 120) } : {}),
				...(result !== undefined ? { resultSummary: boundedSummary(result) } : {}),
				eventsJournalPath: this.journalPath(view.spec.rootSessionId, view.spec.runId),
			},
		});
	}
}

// ── 模块级 helper（引擎私有；与折叠/存储同源，无第二套口径）───────────────────

const spillThreshold = 131_072;

function boundedSummary(result: unknown): string {
	try {
		return JSON.stringify(result)?.slice(0, 2000) ?? "";
	} catch {
		return String(result).slice(0, 2000);
	}
}

/** 步骤落定统计（批量终局判定输入）。 */
function tallyOf(view: WorkflowRun): StepTally {
	let done = 0;
	let failed = 0;
	let cancelled = 0;
	for (const step of view.steps.values()) {
		if (step.status === "done") done += 1;
		else if (step.status === "failed") failed += 1;
		else if (step.status === "cancelled") cancelled += 1;
	}
	return { done, failed, cancelled };
}

/** 步骤生效模型/档位（run 覆盖优先，spec 缺省兜底；互斥分支与常规派发同源取值）。 */
function effectiveModelOf(runtime: RunRuntime): string | undefined {
	const override = runtime.view.modelOverride;
	return override !== undefined ? `${override.provider}/${override.modelId}` : runtime.view.spec.model;
}

function effectiveThinkingOf(runtime: RunRuntime): string | undefined {
	return runtime.view.modelOverride?.thinkingLevel ?? runtime.view.spec.thinkingLevel;
}

/** 沙箱入参净化（prompt/name 必填字符串；其余字段按可选白名单收窄）。 */
function sanitizeStepOpts(raw: unknown): AgentStepOpts | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const record = raw as Record<string, unknown>;
	if (typeof record.prompt !== "string" || record.prompt.trim() === "") return undefined;
	if (typeof record.name !== "string" || record.name === "") return undefined;
	return {
		prompt: record.prompt,
		name: record.name,
		...(typeof record.agent === "string" ? { agent: record.agent } : {}),
		...(typeof record.model === "string" ? { model: record.model } : {}),
		...(typeof record.thinkingLevel === "string" ? { thinkingLevel: record.thinkingLevel } : {}),
		...(typeof record.schema === "object" && record.schema !== null ? { schema: record.schema as Record<string, unknown> } : {}),
		reuse: record.reuse === true,
	};
}

/** run 摘要行（status 列表投影；elapsedMs 以 runId 时戳为起点、末事件时戳为终点）。 */
function summaryRowOf(view: WorkflowRun, journalPath: string): RunSummaryRow {
	const startedAt = Number(view.spec.runId.slice(4, 17));
	const tag = view.settlement !== undefined ? extractScriptOutcomeTag(view.settlement.result) : undefined;
	return {
		runId: view.spec.runId,
		name: view.spec.workflowName,
		lifecycle: view.lifecycle,
		...(view.outcome !== undefined ? { outcome: view.outcome } : {}),
		...(tag !== undefined ? { scriptOutcomeTag: tag.label } : {}),
		elapsedMs: Math.max(0, (view.lastEventTs || Date.now()) - (Number.isFinite(startedAt) && startedAt > 0 ? startedAt : view.lastEventTs)),
		usage: { input: view.usageTotal.input, output: view.usageTotal.output, totalTokens: view.usageTotal.totalTokens },
		journalPath,
	};
}

/** status 单 run 步骤明细行（api.md：stepIndex / status / name / model / duration / tokens / error）。 */
function stepRowsOf(view: WorkflowRun): StepDetailRow[] {
	return [...view.steps.values()].map((step) => ({
		stepIndex: step.stepIndex,
		status: step.status,
		name: step.name,
		...(step.model !== undefined ? { model: step.model } : {}),
		...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
		...(step.usage !== undefined ? { tokens: step.usage.input + step.usage.output } : {}),
		...(step.error !== undefined ? { error: step.error } : {}),
	}));
}

/** 从 spill 文件重建回放信封（保真回放；读失败 → undefined 走未归属语义）。 */
function restoreSpilledEnvelope(spillRef: string, step: { durationMs?: number; memberRecordId?: string; sessionFile?: string; toolCallCount?: number }): StepOutcomeEnvelope | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(spillRef, "utf8"));
		return {
			ok: true,
			value,
			rawText: "",
			...(step.memberRecordId !== undefined ? { memberRecordId: step.memberRecordId } : {}),
			...(step.sessionFile !== undefined ? { sessionFile: step.sessionFile } : {}),
			...(step.toolCallCount !== undefined ? { toolCallCount: step.toolCallCount } : {}),
			durationMs: step.durationMs ?? 0,
		};
	} catch {
		return undefined;
	}
}
