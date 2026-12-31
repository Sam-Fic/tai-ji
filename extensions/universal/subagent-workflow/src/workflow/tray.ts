/**
 * workflow 域重做（next）托盘 widget（B5/G5-2）：数据源 = WorkflowService 只读投影
 * （service.list → WorkflowRunView[]），viewId 仍 "workflow"（宿主 widget 区分区键）。
 *
 * 行内操作按钮完全由 view.ops.*.allowed 驱动（§8.2 派生裁决随视图下发，托盘零自
 * 推导）：stop/resume 沿用 renderer 既有薄命令 id（taiji.workflowAbort /
 * taiji.workflowResume），discard/setModel 引用 G5-4 冻结新 id（taiji.workflowDiscard /
 * taiji.workflowSetModel——跨组冻结契约，G5-4 host-thin-commands.ts 交付后接通执行链）。
 * 行点击 hostAction 开 overlay（ui.workflow），按钮声明与导航并存互斥。
 *
 * 推送通道 = setWidgetDual（宿主 per-session 分区 → composer 托盘 widget 区；TUI
 * text 臂同帧）。变更边沿的推送调度由 G5-1 lifecycle 消费 scheduleWorkflowNextTrayPush
 * （publishEvent 落盘后触发）；本文件挂 session_start/shutdown 的 attach/detach 生命周期。
 * 零定时器零轮询（queueMicrotask 合并同 tick 多次边沿，ADR-0122）。
 *
 * 行数不设上限（全仓禁硬截断红线；托盘为概览面，行集随 service.list 全量渲染）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	guiComponent,
	setWidgetDual,
	type DualWidgetContent,
	type GuiComponent,
	type GuiContext,
	type HostContainerAction,
} from "@zhushanwen/extension-protocol";
import type { GuiComponentProps } from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { guardStaleCtx, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

import { t, readUiLocale, type UiLocale } from "../i18n.ts";
import { buildDualSegmentTrayWidget } from "../interface/gui/tray-widget-dual-segment.ts";
import { runTotalTokens, settledStepCount, type WorkflowNextDomainDeps, type WorkflowRunView } from "./tools.ts";

const logger = getLogger("workflow-next-tray");

/** 托盘 widget 的 viewId（宿主 widget 区分区键）。 */
export const WORKFLOW_NEXT_TRAY_VIEW_ID = "workflow";

/** 行点击导航目标（overlay 内容全局 id；宿主 lookup 侧按 OVERLAY_REGISTRY 投影解析）。 */
const WORKFLOW_NEXT_OVERLAY_CONTENT_ID = "ui.workflow";

/** 宿主薄命令 id（stop/resume = renderer 既有 id；discard/setModel = G5-4 冻结新 id）。 */
const WORKFLOW_NEXT_STOP_COMMAND_ID = "taiji.workflowAbort";
const WORKFLOW_NEXT_RESUME_COMMAND_ID = "taiji.workflowResume";
const WORKFLOW_NEXT_DISCARD_COMMAND_ID = "taiji.workflowDiscard";
const WORKFLOW_NEXT_SET_MODEL_COMMAND_ID = "taiji.workflowSetModel";

type ActionBarItem = GuiComponentProps["action-bar"]["items"][number];

/** 行状态映射（五态显式穷举：running 亮运行；interrupted 暂停；failed 叉；completed 勾；cancelled 中性）。 */
function rowPresentationOf(view: WorkflowRunView): {
	status: "running" | "done" | "failed" | undefined;
	icon: "circle" | "pause" | "cross" | "check";
} {
	switch (view.status) {
		case "running":
			return { status: "running", icon: "circle" };
		case "interrupted":
			return { status: undefined, icon: "pause" };
		case "failed":
			return { status: "failed", icon: "cross" };
		case "completed":
			return { status: "done", icon: "check" };
		case "cancelled":
			return { status: undefined, icon: "circle" };
	}
}

/** 行内操作按钮（完全由 view.ops.*.allowed 驱动；键序 = ops 契约序）。 */
export function rowActionsOf(view: WorkflowRunView, locale: UiLocale): ActionBarItem[] {
	const rowArgs = { sessionId: view.mainSessionId, runId: view.runId };
	const actions: ActionBarItem[] = [];
	if (view.ops.stop.allowed) {
		actions.push({
			id: `stop-${view.runId}`,
			label: t("tray.action.abort", undefined, locale),
			kind: "danger",
			commandId: WORKFLOW_NEXT_STOP_COMMAND_ID,
			args: rowArgs,
			confirm: t("tray.action.abortConfirm", undefined, locale),
		});
	}
	if (view.ops.discard.allowed) {
		actions.push({
			id: `discard-${view.runId}`,
			label: t("tray.workflow.action.discard", undefined, locale),
			kind: "danger",
			commandId: WORKFLOW_NEXT_DISCARD_COMMAND_ID,
			args: rowArgs,
			confirm: t("tray.workflow.action.discardConfirm", undefined, locale),
		});
	}
	if (view.ops.resume.allowed) {
		actions.push({
			id: `resume-${view.runId}`,
			label: t("tray.action.resume", undefined, locale),
			commandId: WORKFLOW_NEXT_RESUME_COMMAND_ID,
			args: rowArgs,
		});
	}
	if (view.ops.setModel.allowed) {
		actions.push({
			id: `setmodel-${view.runId}`,
			label: t("tray.workflow.action.setModel", undefined, locale),
			commandId: WORKFLOW_NEXT_SET_MODEL_COMMAND_ID,
			args: rowArgs,
		});
	}
	return actions;
}

/** 段清单（每行一棵单行 list-tree 富行——label 主名 / subLabel 副文本 / actions）。 */
function traySegment(rows: readonly WorkflowRunView[], locale: UiLocale): GuiComponent[] {
	const children: GuiComponent[] = [];
	for (const view of rows) {
		const presentation = rowPresentationOf(view);
		const { settled, total } = settledStepCount(view);
		const subLabel = [
			total > 0 ? `${settled}/${total}` : "",
			runTotalTokens(view) > 0 ? `tokens=${runTotalTokens(view)}` : "",
		]
			.filter(Boolean)
			.join(" · ");
		children.push(
			guiComponent("list-tree", {
				items: [
					{
						label: view.workflowName,
						...(view.spec.workspace !== "" ? { fullLabel: view.spec.workspace } : {}),
						status: presentation.status,
						icon: presentation.icon,
						depth: 0,
						...(view.status === "interrupted"
							? { statusLabel: t("tray.workflow.interruptedLabel", undefined, locale) }
							: view.status === "cancelled"
								? { statusLabel: t("tray.workflow.cancelledLabel", undefined, locale) }
								: {}),
						...(subLabel !== "" ? { subLabel } : {}),
						...(rowActionsOf(view, locale).length > 0 ? { actions: rowActionsOf(view, locale) } : {}),
						action: {
							hostAction: {
								kind: "overlay",
								tabId: WORKFLOW_NEXT_OVERLAY_CONTENT_ID,
								params: { runId: view.runId },
							} satisfies HostContainerAction,
						},
					},
				],
			}),
		);
	}
	return children;
}

/** TUI text 臂行组装（`[status] name · N/M · tokens`）。 */
function trayTextLines(rows: readonly WorkflowRunView[]): string[] {
	return rows.map((view) => {
		const { settled, total } = settledStepCount(view);
		const parts = [
			view.workflowName,
			total > 0 ? `${settled}/${total}` : "",
			runTotalTokens(view) > 0 ? `tokens=${runTotalTokens(view)}` : "",
		].filter(Boolean);
		return `[${view.status}] ${parts.join(" · ")}`;
	});
}

/** 投影 → 双模内容（纯函数，单测直驱；空集 → undefined 清屏）。 */
export function buildWorkflowNextTrayContent(
	views: readonly WorkflowRunView[],
	locale: UiLocale,
): DualWidgetContent | undefined {
	if (views.length === 0) return undefined;
	// running 段只含真运行行：段计数 / badge / 呼吸点与「正在运行」语义一致（停跑即归零）；
	// interrupted 入 ended 段并以「已中断（可续跑）」标签与 resume 按钮显式区分。
	const running = views.filter((v) => v.status === "running");
	const ended = views.filter((v) => v.status !== "running");
	const hasFailure = views.some((v) => rowPresentationOf(v).status === "failed");
	return buildDualSegmentTrayWidget<WorkflowRunView>(
		{
			records: views,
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
let trayDeps: WorkflowNextDomainDeps | null = null;
let flushScheduled = false;
let firstFailureLogged = false;
/** 按 session 缓存上次成功读取的视图（读失败时保留上次快照，不推空清屏；shutdown 清理）。
 * 登记：docs/architecture/data-source-registry.md #136（权威源 / 写点 / 清理语义以该条目为准）。 */
const lastGoodViewsBySession = new Map<string, WorkflowRunView[]>(); // @data-owner #136

/** 已绑定的 mainSessionId；未绑定（session_start 绑定边沿尚未到）返回 undefined。 */
function boundSessionIdOf(deps: WorkflowNextDomainDeps): string | undefined {
	try {
		return deps.getMainSessionId();
	} catch {
		return undefined;
	}
}

/** 单次推送（绝对投影——service.list 即当前真值）。 */
export async function pushWorkflowNextTray(): Promise<void> {
	const ctx = trayCtx;
	const deps = trayDeps;
	if (ctx === null || deps === null) return;
	// 未绑定 = 无会话归属事实（session_start 绑定边沿尚未到）：跳过推送而不是推空清屏——
	// 空集投影会摘掉托盘（reload 后 interrupted run 的 resume 按钮随之消失）。
	const sessionId = boundSessionIdOf(deps);
	if (sessionId === undefined) {
		logger.debug("[workflow-next-tray] widget push skipped (main session not bound yet)");
		return;
	}
	const locale = readUiLocale();
	const views = await readViewsSafe(deps, sessionId);
	// 跨 await 持有的 ctx 可能已换代或被 detach（session_shutdown 置 null / 新 session 覆盖）：
	// 旧代 ctx 一律丢弃（C-pi-17 接入，语义登记见 ext-guards/docs/stale-ctx-audit.md §4）。
	try {
		const pushed = guardStaleCtx(
			() => {
				setWidgetDual(ctx as GuiContext, WORKFLOW_NEXT_TRAY_VIEW_ID, buildWorkflowNextTrayContent(views, locale));
				return true;
			},
			{
				label: "subagent-workflow:workflow-next-tray",
				isCtxStale: () => trayCtx !== ctx,
				onStale: () => logger.warn("[workflow-next-tray] widget push skipped (stale ctx)"),
			},
		);
		if (pushed === true) firstFailureLogged = false;
	} catch (err) {
		if (!firstFailureLogged) {
			firstFailureLogged = true;
			logger.warn(`[workflow-next-tray] widget push failed; will retry on next engine edge: ${toErrorMessage(err)}`);
		}
	}
}

/** 投影读取（装配/list 失败 → 有快照保留快照，无快照空集留痕；不反噬推送链）。 */
async function readViewsSafe(deps: WorkflowNextDomainDeps, sessionId: string): Promise<WorkflowRunView[]> {
	try {
		const views = await deps.getService().list(sessionId);
		lastGoodViewsBySession.set(sessionId, views);
		return views;
	} catch (err) {
		const cached = lastGoodViewsBySession.get(sessionId);
		if (cached !== undefined) {
			logger.warn(
				`[workflow-next-tray] projection read failed; retaining last good snapshot (${cached.length} runs): ${toErrorMessage(err)}`,
			);
			return cached;
		}
		logger.warn(`[workflow-next-tray] projection read failed; projecting empty (no snapshot cached): ${toErrorMessage(err)}`);
		return [];
	}
}

/** 同 tick 多次变更信号合并为一次推送（微任务边界合并，无 timer）。 */
export function scheduleWorkflowNextTrayPush(): void {
	if (flushScheduled) return;
	flushScheduled = true;
	queueMicrotask(() => {
		flushScheduled = false;
		void pushWorkflowNextTray();
	});
}

/**
 * session_start 边沿绑定（reload 后新 ctx 覆盖）。
 *
 * 首帧推送挂 mainSessionId 绑定之后（跨模块顺序契约）：绑定由 G5-1 lifecycle 的
 * session_start handler 完成，本 handler 先注册先执行但不得抢先推送（未绑定时读投影
 * 恒失败 → 推空清屏）。本函数只在绑定已可用时（绑定先于 attach 的注册序）调度首推；
 * 常规顺序下由 lifecycle 绑定完成后经 hooks.scheduleTrayPush 触发。
 */
export function attachWorkflowNextTray(ctx: ExtensionContext, deps: WorkflowNextDomainDeps): void {
	trayCtx = ctx;
	trayDeps = deps;
	if (boundSessionIdOf(deps) !== undefined) {
		scheduleWorkflowNextTrayPush();
	}
}

/** session_shutdown 边沿解绑（stale ctx 防推）并清理快照缓存。 */
export function detachWorkflowNextTray(): void {
	lastGoodViewsBySession.clear();
	trayCtx = null;
	trayDeps = null;
}

/**
 * 托盘生命周期挂点（mountWorkflowNextDomain 消费）：session_start attach；
 * session_shutdown detach。推送数据经 deps 注入（G5-1 装配槽），与 G5-1 lifecycle
 * 的 session_start handler 并存（多 handler 注册幂等安全）；首帧推送由 lifecycle 在
 * mainSessionId 绑定完成后经 hooks.scheduleTrayPush 触发（见 attachWorkflowNextTray）。
 */
export function attachWorkflowNextTrayLifecycle(pi: ExtensionAPI, deps: WorkflowNextDomainDeps): void {
	pi.on("session_start", async (_event, ctx) => {
		attachWorkflowNextTray(ctx, deps);
	});
	pi.on("session_shutdown", async () => {
		detachWorkflowNextTray();
	});
}
