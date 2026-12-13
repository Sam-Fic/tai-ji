// src/workflow-notify-reconcile.ts — workflow 域 wf-done 收尾通知的对账补投
// （workflow-redesign branch-sandbox-resume：判据发现面改直扫 `workflow/runs/*.jsonl`）。
//
// 为什么改直扫（G7/F10，E16 撤销 manifest 面）：trunk 起停写主会话 workflow-record
// 条目——旧「manifest 面 = 主 session 注册条目」的候选源构造性失明（零条目 = 零
// 候选 = 补投静默失效）。run 归属的磁盘事实 = 物理目录
// `<dataDir>/ext-sessions/<rootSid>/workflow/runs/<runId>.jsonl` 本身（ADR-0141
// 会话存储树，物理目录即归属）——对账直扫该目录（listNewFormatRunIds 只认新格式
// `.jsonl` 且排除 `*.record.jsonl`）+ 共享 `reduce()` 折叠出终局事实，不再依赖
// 任何主会话注册条目。
//
// 判据链（每 run 独立判定，幂等收敛）：
//   候选 = run 已终局（折叠 lifecycle === "terminal"）∧ 送达痕迹未命中 ∧
//          投递日志无该幂等键承载 ∧ 进程内通知窗口未含
// 送达痕迹/投递日志两抵消事实仍读 session JSONL 落盘条目（判据事实源磁盘化纪律
// 不变——pi SessionManager._appendEntry 先内存后 _persist、persist 失败无回滚的
// 幽灵内存 entry 教训保留；经 resolveReconcileFactEntries 单源读盘）。
//
// 幂等键 = wf-done:<runId>（WORKFLOW_DONE_NOTIFY_ID_PREFIX，与引擎主路径
// deliverSettlementOf 同构造）；跨进程幂等由 delivery-port 按 id 判重承接。
//
// 载荷构造 = workflow2 领域纯函数单源（buildNotifyFirstLine / extractScriptOutcomeTag
// / outcomeToContractReason）从折叠视图重建，与引擎主路径 deliverSettlementOf 同构
// 同词（WorkflowResultProducerSchema 全字段，assertDetails 硬校验）——补投与主路径
// 不可能漂移出第二套通知形态。
//
// deps 兼容（workflow-events.ts 三入口零改动）：entries / sessionFile 继续承载
// 送达痕迹读侧；settledRecordOf / loadRuns 为旧 manifest 面 stub 位，现役流程
// 不再消费（保留入参防调用方编译断裂，标 @deprecated）。

import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	collectJournaledDeliveryIds,
	getDeliveryPort,
	resolveReconcileFactEntries,
} from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import {
	buildNotifyFirstLine,
	extractScriptOutcomeTag,
	listNewFormatRunIds,
	NON_CLEAN_REMINDER,
	outcomeToContractReason,
	readJournalEvents,
	reduce,
	resolvePiWorkflowRunsDir,
	type WorkflowRun,
} from "@zhushanwen/subagent-core/workflow2";

import { assertDetails, WORKFLOW_RESULT_CONTRACT } from "@zhushanwen/extension-protocol/contracts";
import { WORKFLOW_RESULT_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
// 幂等键前缀单点（[cleanup-legacy] 自已删的 workflow-notify.ts 收编——消费方
// = 本文件 buildDoneNotifyId 与 workflow2 engine-assembly 的引擎主路径同字面）。
const WORKFLOW_DONE_NOTIFY_ID_PREFIX = "wf-done:";

const logger = getLogger("subagents");

/** 补投幂等键（引擎主路径 deliverSettlementOf 同构造）。 */
export function buildDoneNotifyId(runId: string): string {
	return `${WORKFLOW_DONE_NOTIFY_ID_PREFIX}${runId}`;
}

/**
 * 从会话 entries 提取本域已送达收尾通知的幂等键集合（送达痕迹判据事实源）。
 * 判定通道两条任一命中：details.notifyId（主路径/补投 payload 携带）/ details.
 * deliveryId（port 受理时统一写入 details 的送达凭据键）。刻意不收 content
 * 文本兜底：content 内的 runId 片段会让成员结果条目误命中收尾键（宁滥勿缺的
 * 反向才是双投——痕迹收集按结构化字段精确收，与 subagent 域同款纪律）。
 */
export function collectDeliveredWorkflowNotifyIds(entries: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (entry.customType !== WORKFLOW_RESULT_CUSTOM_TYPE) continue;
		const details = entry.details;
		if (details === null || typeof details !== "object") continue;
		const record = details as Record<string, unknown>;
		const notifyId = record.notifyId;
		if (typeof notifyId === "string" && notifyId !== "") ids.add(notifyId);
		const deliveryId = record.deliveryId;
		if (typeof deliveryId === "string" && deliveryId !== "") ids.add(deliveryId);
	}
	return ids;
}

/** 单次对账结果（日志 + 测试断言面）。 */
export interface NotifyReconcileResult {
	/** 扫描的新格式 run journal 数（直扫 runs 目录量级）。 */
	scanned: number;
	/** 终局 run 数（折叠 lifecycle === terminal）。 */
	terminal: number;
	/** 预检候选数（终局且未被承载未被送达）。 */
	candidates: number;
	/** 补投已受理（通知已出站）的 runId。 */
	redelivered: string[];
	/** 终局事实缺席（流缺失/损坏/非终局）而跳过的 runId。 */
	skippedNotTerminal: string[];
	/** 送达痕迹命中而跳过的 runId。 */
	skippedDelivered: string[];
	/** 投递日志承载命中而跳过的 runId。 */
	skippedJournaled: string[];
}

/** 直扫单 run 的折叠事实（损坏 journal 保守跳过——对账是通知链不是恢复侧）。 */
function foldTerminalRun(runsDir: string, runId: string): WorkflowRun | undefined {
	try {
		const events = readJournalEvents(join(runsDir, `${runId}.jsonl`));
		const view = reduce(events);
		return view.lifecycle === "terminal" ? view : undefined;
	} catch (err) {
		logger.warn("workflow notify reconcile skipped unreadable journal", {
			detail: { runId, reason: err instanceof Error ? err.message : String(err) },
		});
		return undefined;
	}
}

/**
 * 补投出口：从折叠视图重建契约载荷并经 delivery-port 投递（幂等键
 * wf-done:<runId>；rejected 单次重提后放弃——恢复交下一对账边沿）。
 * 返回 = 是否受理（通知已出站）。
 */
function deliverSettlementFromView(view: WorkflowRun, journalPath: string, notifiedRunIds: Set<string>): boolean {
	const runId = view.spec.runId;
	if (view.settlement === undefined) return false;
	const outcome = view.settlement.outcome;
	const scriptResult = view.settlement.result;
	const notifyId = buildDoneNotifyId(runId);
	const tag = extractScriptOutcomeTag(scriptResult);
	const firstLine = buildNotifyFirstLine(view.spec.workflowName, outcome, scriptResult);
	const content = tag === undefined ? firstLine : `${firstLine}\n${NON_CLEAN_REMINDER}`;
	let resultSummary: string | undefined;
	if (scriptResult !== undefined && scriptResult !== null) {
		try {
			resultSummary = JSON.stringify(scriptResult)?.slice(0, 2000) ?? undefined;
		} catch {
			resultSummary = String(scriptResult).slice(0, 2000);
		}
	}
	const details: Record<string, unknown> = {
		runId,
		name: view.spec.workflowName,
		status: "done",
		reason: outcomeToContractReason(outcome),
		traceLength: view.steps.size,
		notifyId,
		outcome,
		...(view.settlement.error !== undefined ? { errorCode: view.settlement.error.slice(0, 120) } : {}),
		...(resultSummary !== undefined ? { resultSummary } : {}),
		eventsJournalPath: journalPath,
	};
	assertDetails(WORKFLOW_RESULT_CONTRACT.producerSchema, WORKFLOW_RESULT_CUSTOM_TYPE, details);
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
	const collectOption = { collectKey: [runId] };
	const port = getDeliveryPort();
	if (port === undefined) {
		logger.warn("workflow notify reconcile: delivery port not bound — redelivery skipped (retried at next reconcile edge)", {
			detail: { runId, notifyId },
		});
		return false;
	}
	const attempt = (label: string): boolean => {
		const current = getDeliveryPort() ?? port;
		const result = current.deliver(envelope, collectOption);
		if (result.kind === "rejected") {
			logger.warn(`workflow notify reconcile delivery rejected (${label}); retried at next reconcile edge if the retry also fails`, {
				detail: { runId, notifyId, reason: result.reason },
			});
			return false;
		}
		return true;
	};
	if (!attempt("main")) {
		if (!attempt("retry-once")) return false;
	}
	notifiedRunIds.add(runId);
	return true;
}

/**
 * 对账编排（session_start / agent_settled / 切回三入口互调的唯一函数；探针辅助
 * 扩展亦直调本函数做真机对账）。幂等：重复执行时已补投键有投递日志承载/送达痕迹
 * 抵消，判据不再命中。失败吞掉记 warn（对账/补投失败无害：候选判据仍命中，下一
 * 对账边沿幂等重查）——调用方不需自行 try-catch。
 *
 * deps（source-compat 形态，workflow-events.ts 三入口零改动）：
 * - entries / sessionFile：送达痕迹与投递日志两抵消事实的读侧（磁盘化纪律保留）；
 * - notifiedRunIds：进程内通知窗口（缺席 = 新建空 Set，仅本次调用内生效）；
 * - settledRecordOf / loadRuns：@deprecated 旧 manifest 面桩位——直扫形态不再
 *   消费，保留入参仅防调用方编译断裂。
 *
 * runs 目录锚 = 进程级 rootSessionId（resolvePiWorkflowRunsDir 无参形态；
 * SessionBaselines.initSession 在 session_start 绑定）。未绑定（装配前调用）
 * → 空结果 + debug 留痕，不抛错。
 */
export async function runNotifyReconcileMaintenance(deps: {
	/** 入口来源（session_start / agent_settled / resume / probe）——日志可辨。 */
	reason: string;
	/** 当前 pi（送达事实读侧经 resolveReconcileFactEntries 消费）。 */
	pi: ExtensionAPI;
	/** 当前 session entries（送达痕迹读侧 + no-persist 退化事实源）。 */
	entries: readonly unknown[];
	/** 当前 session JSONL 路径（判据事实源磁盘读侧；undefined 退化内存 entries）。 */
	sessionFile?: string;
	/** 进程内通知去重窗口（调用方持有；缺席 = 本次调用内新建）。 */
	notifiedRunIds?: Set<string>;
	/**
	 * 显式 rootSessionId（runs 目录分区键）。跨 jiti 模块实例的调用方（探针辅助
	 * 扩展相对路径加载）必须传——无参锚是模块级 let，实例间不共享；同实例调用方
	 * （workflow-events 三入口）可省略（回落进程级锚）。
	 */
	rootSessionId?: string;
	/** @deprecated 旧 manifest 面桩位（直扫形态不消费）。 */
	settledRecordOf?: (runId: string) => unknown;
	/** @deprecated 旧聚合重建桩位（直扫形态不消费）。 */
	loadRuns?: () => Promise<unknown[]>;
}): Promise<NotifyReconcileResult> {
	const result: NotifyReconcileResult = {
		scanned: 0,
		terminal: 0,
		candidates: 0,
		redelivered: [],
		skippedNotTerminal: [],
		skippedDelivered: [],
		skippedJournaled: [],
	};
	try {
		logger.debug("workflow notify reconcile dispatch", { detail: { reason: deps.reason } });
		let runsDir: string;
		try {
			// 显式 sid 优先（跨 jiti 模块实例安全：进程级锚是模块级 let，不同解析链的
			// import 会各持一份实例锚——探针辅助扩展经相对路径加载时锚不可见）；缺省
			// 回落无参锚形态（旧入口 workflow-events 三调用方零改动）。
			runsDir = deps.rootSessionId !== undefined ? resolvePiWorkflowRunsDir(deps.rootSessionId) : resolvePiWorkflowRunsDir();
		} catch (err) {
			// 进程级 rootSessionId 未绑定（session_start 装配前）：无可对账目录，空结果。
			logger.debug("workflow notify reconcile skipped (runs dir unresolvable)", {
				detail: { reason: deps.reason, err: err instanceof Error ? err.message : String(err) },
			});
			return result;
		}

		// 直扫发现面（唯一候选源）：新格式 `.jsonl` 全量 + 折叠终局事实。
		const runIds = listNewFormatRunIds(runsDir);
		result.scanned = runIds.length;
		const notified = deps.notifiedRunIds ?? new Set<string>();
		const factEntries = resolveReconcileFactEntries({
			domain: "workflow notify reconcile",
			reason: deps.reason,
			entries: deps.entries,
			sessionFile: deps.sessionFile,
		});
		const deliveredIds = collectDeliveredWorkflowNotifyIds(factEntries);
		const journaledIds = collectJournaledDeliveryIds(factEntries);

		for (const runId of runIds) {
			const notifyId = buildDoneNotifyId(runId);
			const delivered = deliveredIds.has(notifyId) || notified.has(runId);
			const journaled = journaledIds.has(notifyId) || journaledIds.has(runId);
			if (delivered) {
				result.skippedDelivered.push(runId);
				continue;
			}
			if (journaled) {
				result.skippedJournaled.push(runId);
				continue;
			}
			const view = foldTerminalRun(runsDir, runId);
			if (view === undefined || view.settlement === undefined) {
				result.skippedNotTerminal.push(runId);
				continue;
			}
			result.terminal += 1;
			result.candidates += 1;
			const accepted = deliverSettlementFromView(view, join(runsDir, `${runId}.jsonl`), notified);
			if (accepted) {
				result.redelivered.push(runId);
				logger.debug("workflow notify reconciled via delivery port", {
					detail: { reason: deps.reason, runId, notifyId },
				});
			}
		}
	} catch (err) {
		logger.warn("workflow notify reconcile failed; candidates retried at next reconcile edge", {
			detail: { reason: deps.reason, err: err instanceof Error ? err.message : String(err) },
		});
	}
	return result;
}
