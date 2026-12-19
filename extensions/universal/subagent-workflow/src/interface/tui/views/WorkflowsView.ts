/**
 * Workflow 全屏 TUI 面板（workflow-redesign branch-tui-panel 重建版）。
 *
 * 三级导航：L0 = PhaseOccurrence 列表（右：本列静态卡概览 + branch 声明标签）
 * → L1 = 步骤列表 + 摘要 → L2 = 完整步骤事实（滚动）。`↑/↓` 移动，`Enter` 下钻
 * 或展开结果，`Esc` 返回/关闭，`PgUp/PgDn/Home/End` 滚动；`a` 中止（仅 running），
 * `s` 导出脱敏 Markdown，`<runId|prefix>` 打开由 /workflows 命令面承接，
 * escape/ctrl+c 退出。
 *
 * 数据通道（api.md「数据通道（无轮询）」逐条对应，构造性消除断旧 bug）：
 *   1. 打开面板时**先订阅**目标 run（subscribeWorkflow2JournalEvents）；
 *   2. 再以 engine.statusView 事实读基线（订阅与读取之间到达的事件按 seq 排队）；
 *   3. JournalViewBuffer 按 event.seq 去重、取 seq 较新的 view；
 *   4. 后续每次提交用事件携带的同源 view 刷新并 requestRender——零 setInterval、
 *      零文件 watcher、零 IF11 签名比对、零乐观状态改写（`a` 只调 engine.abortRun，
 *      视图只在 run.settled 提交后经提交事件更新）。
 *
 * SDK 集成沿用旧实现有效经验：ctx.ui.custom 第二参数
 * `{ overlay: true, overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 } }`
 * （全屏 overlay——旧实现四条关键实现点之一）；matchesKey 处理终端转义差异；
 * 渲染按 terminal rows pad 到满屏，resize 使缓存失效。
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { redactRunViewEcho, type WorkflowRun } from "@zhushanwen/subagent-core/workflow2";

import type { ThemeLike } from "../../format/format.ts";
import { termRows } from "../tui-kit.ts";
import { buildPanelModel, JournalViewBuffer, parsePanelSkeleton, type PanelModel } from "./panel-model.ts";
import {
	applyPanelScroll,
	clampPanelNav,
	clampPanelScroll,
	initialPanelNavState,
	PANEL_DETAIL_LEVEL,
	processPanelKey,
	type PanelNavState,
	type PanelNavShape,
} from "./panel-nav.ts";
import { panelBodyHeight, panelStepEntries, renderPanelFrame } from "./panel-render.ts";
import { stepDetailLineCount, type MemberSnapshot } from "./detail-content.ts";
import { exportTraceToFile } from "./markdown-export.ts";
import { MIN_BODY_LINES } from "./view-constants.ts";
import type { Workflow2JournalSubscriber } from "../../../workflow2/engine-assembly.ts";

const logger = getLogger("workflow2-tui");

/** 面板消费的引擎窄接口（Workflow2Engine 结构兼容；测试可注入 fake）。 */
export interface WorkflowPanelEnginePort { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	statusView(mainSessionId: string, runId: string): { view: WorkflowRun };
	abortRun(mainSessionId: string, runId: string, reason?: string): Promise<void>;
}

/** Minimal TUI duck-type（与旧实现同口径：terminal + requestRender）。 */
interface TuiLike { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	terminal: { columns: number; rows: number };
	requestRender(): void;
}

/** notify 最小面（ExtensionContext.ui.notify 同形；测试可注入）。 */
type NotifyFn = (message: string, type?: "info" | "warning" | "error") => void;

// ── G-017：模块级 overlay 单例（防叠加；连按两次 /workflows 先关前一个）──────

let activePanelView: { close: () => void } | null = null;

/** 面板打开入口（/workflows 命令面唯一调用点；也供测试直接驱动）。 */
export async function openWorkflowsRunPanel(input: {
	engine: WorkflowPanelEnginePort;
	subscribeJournal: (subscriber: Workflow2JournalSubscriber) => () => void;
	mainSessionId: string;
	runId: string;
	ctx: ExtensionContext;
}): Promise<void> {
	if (activePanelView !== null) {
		activePanelView.close();
		activePanelView = null;
	}
	await input.ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const tuiLike = tui as TuiLike;
		const notify: NotifyFn = (message, type) => input.ctx.ui.notify(message, type);
		const buffer = new JournalViewBuffer();
		let current: WorkflowRun;
		let model: PanelModel;
		let state: PanelNavState = initialPanelNavState();
		let disposed = false;
		const cache: { key: string | undefined; lines: string[] | undefined } = { key: undefined, lines: undefined };
		const memberSnapshots = new Map<number, MemberSnapshot | undefined>();

		// ── 1. 先订阅（api.md 数据通道第 1 条；订阅先于事实读）────────────────
		const unsubscribe = input.subscribeJournal((event) => {
			if (disposed) return;
			if (event.runId !== input.runId || event.mainSessionId !== input.mainSessionId) return;
			try {
				// 事件携带的 view 是引擎内存折叠产物（未脱敏）；回显面入口统一脱敏。
				buffer.offer({ event: event.event, view: redactRunViewEcho(event.view) });
				applyCommittedViews();
			} catch (err) {
				logger.warn("[workflow2] panel journal handler failed (subscription isolated)", {
					runId: input.runId,
					reason: err instanceof Error ? err.message : String(err),
				});
			}
		});

		// ── 2. 事实读基线（失败 = journal 不可读：显式 notify 后关闭，不留死面板）──
		try {
			const baseline = input.engine.statusView(input.mainSessionId, input.runId);
			current = buffer.takeBaseline(baseline.view);
		} catch (err) {
			unsubscribe();
			notify(`Cannot open workflow run ${input.runId}: ${err instanceof Error ? err.message : String(err)}`, "error");
			done();
			return {
				render(): string[] {
					return [];
				},
				invalidate(): void {},
			};
		}
		// 骨架每 run 只解析一次（首帧 scriptSource 冻结不可变；事件推进不重解析）。
		const skeleton = parsePanelSkeleton(current);
		model = buildPanelModel(current, skeleton);

		function applyCommittedViews(): void {
			const newer = buffer.drain();
			if (newer === undefined) return;
			current = newer;
			model = buildPanelModel(current, skeleton);
			cache.key = undefined;
			cache.lines = undefined;
			tuiLike.requestRender();
		}

		const wrappedDone = (): void => {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			if (activePanelView !== null && activePanelView.close === wrappedDone) activePanelView = null;
			done();
		};
		activePanelView = { close: wrappedDone };

		function navShape(): PanelNavShape {
			return {
				occurrenceCount: model.occurrences.length,
				stepCountOf: (occIdx) => panelStepEntries(model, occIdx).length,
			};
		}

		/** 当前步骤 = 渲染列表第 stepIdx 行（卡实例序，与 panel-render 同一序源）。 */
		function currentStepOf(navState: PanelNavState) {
			const entry = panelStepEntries(model, navState.occIdx)[navState.stepIdx];
			return entry !== undefined ? model.stepByIndex.get(entry.stepIndex) : undefined;
		}

		function snapshotFor(navState: PanelNavState): MemberSnapshot | undefined {
			const step = currentStepOf(navState);
			if (step === undefined) return undefined;
			return memberSnapshots.get(step.stepIndex);
		}

		/** L2 进入（进层/切步骤）时按 sessionFile 事实读一次成员信息（不周期重读）。 */
		function syncMemberSnapshot(navState: PanelNavState): void {
			if (navState.level !== PANEL_DETAIL_LEVEL) return;
			const step = currentStepOf(navState);
			if (step === undefined || memberSnapshots.has(step.stepIndex)) return;
			memberSnapshots.set(step.stepIndex, step.sessionFile !== undefined ? readMemberSnapshot(step.sessionFile) : undefined);
		}

		function handleInput(data: string): void {
			if (disposed) return;
			const before = state;
			const result = processPanelKey(data, state, navShape(), matchesKey);
			state = result.state;
			switch (result.action.kind) {
				case "close":
					wrappedDone();
					return;
				case "abort": {
					// 仅 running 可用；同一 engine.abortRun 路径；失败显式 notify（不静默）；
					// 无乐观状态改写——视图只在 run.settled(cancelled) 提交后经事件更新。
					if (model.view.lifecycle !== "running") return;
					invokeAbortWithNotify(
						input.runId,
						(id) => input.engine.abortRun(input.mainSessionId, id, "aborted via /workflows panel"),
						notify,
					);
					return;
				}
				case "export":
					// 导出当前最新折叠视图（与屏幕同源；journal 不可证内容不进导出）。
					exportTraceToFile(model.view, input.ctx, input.mainSessionId);
					return;
				case "scroll": {
					const step = currentStepOf(state);
					if (step === undefined) return;
					const viewH = Math.max(MIN_BODY_LINES, panelBodyHeight(termRows(tuiLike)));
					const next = applyPanelScroll(
						result.action.key,
						{ scrollOffset: state.scrollOffset, followTail: state.followTail },
						viewH,
						stepDetailLineCount(step, {
							expanded: state.expanded,
							theme,
							memberSnapshot: snapshotFor(state),
						}),
					);
					state = { ...state, scrollOffset: next.scrollOffset, followTail: next.followTail };
					break;
				}
				case "state":
					break;
			}
			syncMemberSnapshot(state);
			// L2 内部滚动收敛（render 路径 clamp 兜底；此处保证 offset 合法入缓存）。
			if (state.level === PANEL_DETAIL_LEVEL) {
				const step = currentStepOf(state);
				if (step !== undefined) {
					const viewH = Math.max(MIN_BODY_LINES, panelBodyHeight(termRows(tuiLike)));
					const contentCount = stepDetailLineCount(step, {
						expanded: state.expanded,
						theme,
						memberSnapshot: snapshotFor(state),
					});
					const converged = clampPanelScroll(state.scrollOffset, state.followTail && step.status === "running", viewH, contentCount);
					state = { ...state, scrollOffset: converged.scrollOffset, followTail: converged.followTail };
				}
			}
			if (state !== before || result.action.kind !== "state") {
				cache.key = undefined;
				cache.lines = undefined;
			}
			tuiLike.requestRender();
		}

		return {
			invalidate(): void {
				cache.key = undefined;
				cache.lines = undefined;
			},
			render(width: number): string[] {
				const height = termRows(tuiLike);
				const key = `${width}x${height}`;
				if (cache.lines !== undefined && cache.key === key) return cache.lines;
				state = clampPanelNav(state, navShape());
				syncMemberSnapshot(state);
				const raw = renderPanelFrame(model, state, theme as ThemeLike, width, height, snapshotFor(state));
				// Pad 到终端高度——overlay 填满屏幕（旧实现有效经验）。
				const lines = raw.length < height
					? [...raw, ...Array.from({ length: height - raw.length }, () => "")]
					: raw;
				cache.key = key;
				cache.lines = lines;
				return lines;
			},
			handleInput,
		};
	}, {
		overlay: true,
		overlayOptions: { anchor: "center" as const, width: "100%", maxHeight: "100%", margin: 0 },
	});
}

/**
 * abort 编排（视图不静默吞失败）：engine.abortRun 失败 → notify(error)；
 * 成功路径的界面更新完全交给 run.settled 提交事件（无乐观状态改写）。
 */
export function invokeAbortWithNotify(
	runId: string,
	abort: (runId: string) => Promise<void>,
	notify: NotifyFn,
): void {
	void abort(runId).then(
		() => {},
		(err: unknown) => notify(`Abort failed: ${err instanceof Error ? err.message : String(err)}`, "error"),
	);
}

/** 成员会话文件的尾部事实读（L2 进入时一次；64KB 尾窗 + 行计数 + 末行类型）。 */
const BYTES_PER_KIB = 1024;
const MEMBER_SNAPSHOT_TAIL_KIB = 64;
const MEMBER_SNAPSHOT_TAIL_BYTES = MEMBER_SNAPSHOT_TAIL_KIB * BYTES_PER_KIB;

function readMemberSnapshot(sessionFile: string): MemberSnapshot {
	try {
		const stat = statSync(sessionFile);
		if (!stat.isFile()) return { lines: ["(session path is not a regular file)"] };
		const start = Math.max(0, stat.size - MEMBER_SNAPSHOT_TAIL_BYTES);
		const length = stat.size - start;
		const fd = openSync(sessionFile, "r");
		try {
			const buf = Buffer.alloc(length);
			readSync(fd, buf, 0, length, start);
			const rows = buf.toString("utf8").split("\n").filter((line) => line.trim() !== "");
			return {
				lines: [
					`snapshot at open: ${rows.length} rows${start > 0 ? " (tail window)" : ""}`,
					`last entry type: ${lastRowType(rows)}`,
				],
			};
		} finally {
			closeSync(fd);
		}
	} catch (err) {
		return { lines: [`(unreadable: ${err instanceof Error ? err.message : String(err)})`] };
	}
}

/** 末行类型提取（防御性 JSON.parse；非 JSON 行给形态标注）。 */
function lastRowType(rows: string[]): string {
	const last = rows[rows.length - 1];
	if (last === undefined) return "-";
	try {
		const parsed: unknown = JSON.parse(last);
		if (typeof parsed === "object" && parsed !== null && "type" in parsed) {
			const type = parsed.type;
			if (typeof type === "string") return type;
		}
		return "(no type field)";
	} catch {
		return "(torn tail row)";
	}
}
