/**
 * workflow2 托盘 widget（branch-host-projection B11：数据源 = Workflow2Engine 投影，
 * 替代旧域 workflow-tray-widget 的 LauncherDeps.runs 数据源——workflow2 run 不进旧域
 * 投影，旧件对它们零感知）。
 *
 * 行级信息 = engine.listSummaries（RunSummaryRow：lifecycle / outcome / tokens /
 * scriptOutcomeTag）+ running 行追加 statusView（N/M 步骤计数）；变更出口 = 进程内
 * 事件边沿束（register/unregister pending、dispatchStep 回执、deliverSettlement、
 * session_start / agent_settled——零定时器零轮询，queueMicrotask 合并同 tick 多次触发，
 * ADR-0122 事件顺序承载）。推送通道 = setWidgetDual（宿主 ViewHost per-session 分区 →
 * composer 托盘 widget 区；TUI text 臂同帧）。
 *
 * 与旧域互斥装载（workflow2 独立入口，同 viewId "workflow" 不同进程共存——旧域入口
 * 挂旧件、本入口挂本件；合入后旧件随 cleanup-legacy 删除）。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	guiComponent,
	setWidgetDual,
	type DualWidgetContent,
	type GuiComponent,
	type GuiComponentProps,
	type GuiContext,
	type HostContainerAction,
} from "@zhushanwen/extension-protocol";
import type { RunSummaryRow } from "@zhushanwen/subagent-core/workflow2";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";
import { t, readUiLocale, type UiLocale } from "../i18n.ts";
import { buildDualSegmentTrayWidget } from "../interface/gui/tray-widget-dual-segment.ts";
import { getWorkflow2Assembly, requireRootSessionId } from "./engine-assembly.ts";

const logger = getLogger("workflow2-tray");

/** 托盘 widget 的 viewId（宿主 widget 区分区键；与旧件同键——两入口互斥装载不共存）。 */
export const WORKFLOW2_TRAY_VIEW_ID = "workflow";

/** 行点击导航目标（旧件同款全局 id；宿主 lookup 侧按 OVERLAY_REGISTRY 投影解析）。 */
const WORKFLOW2_OVERLAY_CONTENT_ID = "ui.workflow";

/** 宿主薄命令 id（action-bar items 经宿主 commandExecutor 分叉直转 session.workflowAction）。 */
const WORKFLOW2_ABORT_COMMAND_ID = "taiji.workflowAbort";
const WORKFLOW2_RESUME_COMMAND_ID = "taiji.workflowResume";

type ActionBarItem = GuiComponentProps["action-bar"]["items"][number];

/** 单次推送的 run 行上限（托盘是概览面；序 = listSummaries 的 runId 倒序）。 */
const TRAY_RUN_LIMIT = 50;

/** 行级展示载荷（RunSummaryRow + running 行的 N/M 计数增强）。 */
type TrayRow = {
	summary: RunSummaryRow;
	/** 已落定步骤数 / 总步骤数（statusView 增强；仅 running/interrupted 行取值）。 */
	settled: number;
	total: number;
};

/** 行状态映射（旧件 rowPresentation 同口径：running 亮运行；interrupted 暂停；终局按 outcome 分档）。 */
function rowPresentationOf(row: TrayRow): { status?: "running" | "done" | "failed"; icon: "circle" | "pause" | "cross" | "check" } {
	const summary = row.summary;
	if (summary.lifecycle === "running") return { status: "running", icon: "circle" };
	if (summary.lifecycle === "interrupted") return { icon: "pause" };
	switch (summary.outcome) {
		case "failed":
		case "partially_succeeded":
			return { status: "failed", icon: "cross" };
		case "done":
		case "cancelled":
			return { status: "done", icon: "check" };
		default:
			return { icon: "pause" };
	}
}

/** 行副文本：`N/M · tokens · [script: <label>]`（脚本非正常终局标签显式披露——B11 断言面）。 */
function rowSubLabelOf(row: TrayRow): string {
	const summary = row.summary;
	return [
		row.total > 0 ? `${row.settled}/${row.total}` : "",
		summary.usage.totalTokens > 0 ? `tokens=${summary.usage.totalTokens}` : "",
		summary.scriptOutcomeTag !== undefined ? `[script: ${summary.scriptOutcomeTag}]` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

/** 行内操作按钮（running 中止带 confirm 两段式 / interrupted 续跑；终局无操作）。 */
function rowActionsOf(row: TrayRow, locale: UiLocale): ActionBarItem[] {
	const summary = row.summary;
	if (summary.lifecycle === "running") {
		return [
			{
				id: `abort-${summary.runId}`,
				label: t("tray.action.abort", undefined, locale),
				kind: "danger",
				commandId: WORKFLOW2_ABORT_COMMAND_ID,
				args: { runId: summary.runId },
				confirm: t("tray.action.abortConfirm", undefined, locale),
			},
		];
	}
	if (summary.lifecycle === "interrupted") {
		return [
			{
				id: `resume-${summary.runId}`,
				label: t("tray.action.resume", undefined, locale),
				commandId: WORKFLOW2_RESUME_COMMAND_ID,
				args: { runId: summary.runId },
			},
		];
	}
	return [];
}

/** 段清单（每行一棵单行 list-tree 富行——label 主名 / subLabel 副文本 / statusLabel 覆盖 / actions）。 */
function traySegment(rows: readonly TrayRow[], locale: UiLocale): GuiComponent[] {
	const children: GuiComponent[] = [];
	for (const row of rows) {
		const presentation = rowPresentationOf(row);
		const subLabel = rowSubLabelOf(row);
		const actions = rowActionsOf(row, locale);
		const fullLabel = row.summary.journalPath;
		children.push(
			guiComponent("list-tree", {
				items: [
					{
						label: row.summary.name,
						...(fullLabel !== "" ? { fullLabel } : {}),
						status: presentation.status,
						icon: presentation.icon,
						depth: 0,
						...(row.summary.lifecycle === "interrupted"
							? { statusLabel: t("tray.workflow.interruptedLabel", undefined, locale) }
							: {}),
						...(subLabel !== "" ? { subLabel } : {}),
						...(actions.length > 0 ? { actions } : {}),
						action: {
							hostAction: {
								kind: "overlay",
								tabId: WORKFLOW2_OVERLAY_CONTENT_ID,
								params: { runId: row.summary.runId },
							} satisfies HostContainerAction,
						},
					},
				],
			}),
		);
	}
	return children;
}

/** TUI text 臂行组装（`[lifecycle] name · N/M · tokens · [script: tag]`）。 */
function trayTextLines(rows: readonly TrayRow[]): string[] {
	return rows.map((row) => {
		const parts = [row.summary.name, rowSubLabelOf(row)].filter(Boolean);
		return `[${row.summary.lifecycle}] ${parts.join(" · ")}`;
	});
}

/** 引擎投影 → 行集（读侧故障按空集留痕，不反噬推送链）。 */
function readRowsSafe(): TrayRow[] {
	try {
		const engine = getWorkflow2Assembly().engine;
		const rootSessionId = requireRootSessionId();
		const summaries = engine.listSummaries(rootSessionId);
		const rows: TrayRow[] = [];
		for (const summary of summaries) {
			let settled = 0;
			let total = 0;
			if (summary.lifecycle !== "terminal") {
				try {
					const detail = engine.statusView(rootSessionId, summary.runId);
					for (const step of detail.steps) {
						total += 1;
						if (step.status !== "running") settled += 1;
					}
				} catch (err) {
					logger.debug("[workflow2-tray] status read failed for row (projecting counts as 0)", {
						runId: summary.runId,
						reason: err instanceof Error ? err.message : String(err),
					});
				}
			}
			rows.push({ summary, settled, total });
		}
		return rows;
	} catch (err) {
		logger.warn(`[workflow2-tray] engine projection read failed; projecting empty: ${toErrorMessage(err)}`);
		return [];
	}
}

/** 双模内容组装（旧件同款双段骨架单点复用；空集 → undefined 清屏）。 */
function buildTrayContent(rows: readonly TrayRow[], locale: UiLocale): DualWidgetContent | undefined {
	if (rows.length === 0) return undefined;
	const running = rows.filter((r) => r.summary.lifecycle === "running");
	const ended = rows.filter((r) => r.summary.lifecycle !== "running");
	const hasFailure = ended.some((r) => rowPresentationOf(r).status === "failed");
	return buildDualSegmentTrayWidget<TrayRow>(
		{
			records: rows,
			running,
			ended,
			hasFailure,
			titleKey: "tray.workflow.title",
			icon: "workflow",
			segment: traySegment,
			textLines: trayTextLines,
		},
		locale,
	);
}

// ── 推送器（进程内单例；ctx 绑定 = session_start 边沿）───────────────────────

let trayCtx: ExtensionContext | null = null;
let flushScheduled = false;
let firstFailureLogged = false;

/** 单次推送（绝对投影——引擎内存态 + 磁盘 listSummaries 即当前真值）。 */
export async function pushWorkflow2Tray(): Promise<void> {
	if (trayCtx === null) return;
	const locale = readUiLocale();
	try {
		setWidgetDual(
			trayCtx as GuiContext,
			WORKFLOW2_TRAY_VIEW_ID,
			buildTrayContent(readRowsSafe().slice(0, TRAY_RUN_LIMIT), locale),
		);
		firstFailureLogged = false;
	} catch (err) {
		if (!firstFailureLogged) {
			firstFailureLogged = true;
			logger.warn(`[workflow2-tray] widget push failed; will retry on next engine edge: ${toErrorMessage(err)}`);
		}
	}
}

/** 同 tick 多次变更信号合并为一次推送（微任务边界合并，无 timer）。 */
export function scheduleWorkflow2TrayPush(): void {
	if (flushScheduled) return;
	flushScheduled = true;
	queueMicrotask(() => {
		flushScheduled = false;
		void pushWorkflow2Tray();
	});
}

/** session_start 边沿绑定（lifecycle.setupWorkflow2Lifecycle 调用；reload 后新 ctx 覆盖）。 */
export function attachWorkflow2Tray(ctx: ExtensionContext): void {
	trayCtx = ctx;
	scheduleWorkflow2TrayPush();
}

/** session_shutdown 边沿解绑（stale ctx 防推）。 */
export function detachWorkflow2Tray(): void {
	trayCtx = null;
}
