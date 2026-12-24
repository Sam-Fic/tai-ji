// tray.test.ts —— workflow next 域托盘 widget（B5/G5-2）。
//
// 三视角：
//   ①使用者（宿主 widget 区视角）——行内操作按钮完全由 view.ops.*.allowed 驱动：
//     stop/resume 沿用既有薄命令 id（taiji.workflowAbort / taiji.workflowResume），
//     discard/setModel 引用 G5-4 冻结新 id（taiji.workflowDiscard / taiji.workflowSetModel）；
//     按钮声明形状（danger/confirm/args.{sessionId,runId}）；行点击 hostAction 开 overlay；
//   ②构建者——buildWorkflowNextTrayContent 纯函数（真 extension-protocol 树构造，
//     仅 setWidgetDual 推送点 mock）；生命周期挂点注入 fake deps 推送真实投影；
//   ③观察者——段结构（双段 tab-bar 纯 list-tree）；i18n 新键在册（zh/en 双侧）。

import { beforeEach, describe, expect, it, vi } from "vitest";

// ── 共用 fixture 单点（mock 注册置顶：logger 防落盘 / setWidgetDual 推送点 mock；
// guiComponent/guiResult 走真实现——树形状断言消费真实产物）。 */
import {
	expectSegmentsAllListTree,
	rowHostAction,
	segmentActionItems,
	segmentItems,
	TRAY_TEST_LOCALE,
	trayWidgetMocks,
} from "../../__tests__/tray-widget-test-fixtures.ts";

import { dictionaryKeys, t } from "../../i18n.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowService } from "@zhushanwen/subagent-core/workflow";
import {
	attachWorkflowNextTray,
	attachWorkflowNextTrayLifecycle,
	buildWorkflowNextTrayContent,
	detachWorkflowNextTray,
	pushWorkflowNextTray,
	rowActionsOf,
	scheduleWorkflowNextTrayPush,
	WORKFLOW_NEXT_TRAY_VIEW_ID,
} from "../tray.ts";
import type { WorkflowNextDomainDeps, WorkflowRunView } from "../tools.ts";

// ── fixture ──────────────────────────────────────────────────────────────────

const RUN_ID = "wf-1b8d9c62-3f4e-4a5b-8c9d-0e1f2a3b4c5d";
const RUN_ID_2 = "wf-2c9e0d73-4a5f-4b6c-9d0e-1f2a3b4c5d6e";

function makeView(over: Partial<WorkflowRunView> = {}): WorkflowRunView {
	return {
		runId: RUN_ID,
		mainSessionId: "root-sess",
		workflowName: "review-loop",
		spec: { args: {}, workspace: "/tmp/ws" },
		artifactsDir: "/tmp/ws/artifacts",
		runLogPath: "/tmp/ws/workflow/runs/run.jsonl",
		status: "running",
		owner: { pid: 1 },
		ownerAlive: true,
		steps: [
			{ stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "h", status: "done", startedAt: 1, model: { provider: "p", modelId: "m" } },
			{ stepIndex: 1, kind: "agent", attempt: 1, name: "b", inputHash: "h", status: "running", startedAt: 2, model: { provider: "p", modelId: "m" } },
		],
		seq: 1,
		createdAt: 1000,
		lastEventTs: 1000,
		elapsed: 0,
		terminal: false,
		resumable: { resumable: false, code: "run_already_running", reason: "owner_alive" },
		ops: {
			stop: { allowed: true },
			discard: { allowed: true },
			resume: { allowed: false },
			setModel: { allowed: true },
		},
		usageTotal: { input: 5, output: 7 },
		...over,
	};
}

function makeDeps(views: WorkflowRunView[]): WorkflowNextDomainDeps {
	const list = vi.fn(async () => views);
	return { getService: () => ({ list } as unknown as WorkflowService), getMainSessionId: () => "root-sess", resolveModel: () => ({ model: undefined, tierTrail: undefined }) };
}

function fakePi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>();
	const api = {
		on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		}),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
	};
	return { api: api as unknown as ExtensionAPI, handlers };
}

const fakeTrayCtx = { sessionManager: { getSessionId: () => "root-sess" } } as unknown as ExtensionContext;

/** 微任务 flush（scheduleWorkflowNextTrayPush 的 queueMicrotask 合并边界）。 */
async function flushMicrotasks(): Promise<void> {
	await new Promise<void>((resolve) => queueMicrotask(resolve));
	await new Promise<void>((resolve) => queueMicrotask(resolve));
}

beforeEach(() => {
	detachWorkflowNextTray();
	trayWidgetMocks.setWidgetDual.mockReset();
	trayWidgetMocks.instance.warn.mockReset();
});

// ── 按钮面 = ops.allowed（使用者视角核心判据）───────────────────────────────

describe("rowActionsOf：按钮集 = view.ops.*.allowed", () => {
	it("running 行：stop(danger+confirm, taiji.workflowAbort) + discard(danger+confirm, taiji.workflowDiscard) + setModel(taiji.workflowSetModel)；resume.allowed=false 无 resume", () => {
		const actions = rowActionsOf(makeView(), TRAY_TEST_LOCALE);
		expect(actions.map((a) => a.commandId)).toEqual(["taiji.workflowAbort", "taiji.workflowDiscard", "taiji.workflowSetModel"]);
		const rowArgs = { sessionId: "root-sess", runId: RUN_ID };
		expect(actions[0]).toMatchObject({ id: `stop-${RUN_ID}`, label: "中止", kind: "danger", args: rowArgs, confirm: "确认中止？" });
		expect(actions[1]).toMatchObject({
			id: `discard-${RUN_ID}`,
			label: "放弃",
			kind: "danger",
			commandId: "taiji.workflowDiscard",
			args: rowArgs,
			confirm: "确认放弃？运行将终态取消，不可续跑",
		});
		expect(actions[2]).toMatchObject({ id: `setmodel-${RUN_ID}`, label: "改模型", commandId: "taiji.workflowSetModel", args: rowArgs });
	});

	it("interrupted 行：resume(taiji.workflowResume) + discard + setModel；stop.allowed=false 无 stop", () => {
		const view = makeView({
			status: "interrupted",
			interruptedReason: "user_stop",
			ops: {
				stop: { allowed: false, code: "not_interrupted", reason: "wrong_status" },
				discard: { allowed: true },
				resume: { allowed: true },
				setModel: { allowed: true },
			},
		});
		const actions = rowActionsOf(view, TRAY_TEST_LOCALE);
		expect(actions.map((a) => a.commandId)).toEqual(["taiji.workflowDiscard", "taiji.workflowResume", "taiji.workflowSetModel"]);
		expect(actions.some((a) => a.commandId === "taiji.workflowAbort")).toBe(false);
		expect(actions[1]).toMatchObject({ commandId: "taiji.workflowResume", args: { sessionId: "root-sess", runId: RUN_ID } });
	});

	it("terminal 行（ops 全 false）→ 零按钮", () => {
		const view = makeView({
			status: "cancelled",
			terminal: true,
			ops: {
				stop: { allowed: false, code: "already_terminal" },
				discard: { allowed: false, code: "already_terminal" },
				resume: { allowed: false, code: "already_terminal" },
				setModel: { allowed: false, code: "already_terminal" },
			},
		});
		expect(rowActionsOf(view, TRAY_TEST_LOCALE)).toEqual([]);
	});
});

// ── 树形状（观察者：双段纯 list-tree + 行点击导航）──────────────────────────

describe("buildWorkflowNextTrayContent", () => {
	it("空集 → undefined（清屏）", () => {
		expect(buildWorkflowNextTrayContent([], TRAY_TEST_LOCALE)).toBeUndefined();
	});

	it("段分组：仅 running 进「进行中」段，interrupted 与三终态进「已结束」段（中断带专属标签与图标）；行 label=N/M + tokens；五态图标与 statusLabel", () => {
		const step = (i: number, status: "done" | "failed" | "running" | "interrupted" | "cancelled") => ({
			stepIndex: i,
			kind: "agent" as const,
			attempt: 1,
			name: `s${i}`,
			inputHash: "h",
			status,
			startedAt: i + 1,
			model: { provider: "p", modelId: "m" },
		});
		const terminalOps = {
			stop: { allowed: false, code: "already_terminal" as const },
			discard: { allowed: false, code: "already_terminal" as const },
			resume: { allowed: false, code: "already_terminal" as const },
			setModel: { allowed: false, code: "already_terminal" as const },
		};
		const widget = buildWorkflowNextTrayContent(
			[
				makeView(),
				makeView({
					runId: RUN_ID_2,
					workflowName: "interrupted-run",
					status: "interrupted",
					interruptedReason: "user_stop",
					usageTotal: { input: 0, output: 0 },
					steps: [step(0, "done"), step(1, "interrupted")],
				}),
				makeView({
					runId: "wf-3d0f1e84-5b6a-4c7d-8e9f-0a1b2c3d4e5f",
					workflowName: "done-run",
					status: "completed",
					terminal: true,
					ops: terminalOps,
					steps: [step(0, "done")],
				}),
				makeView({
					runId: "wf-4e1a2f95-6c7b-4d8e-9f0a-1b2c3d4e5f60",
					workflowName: "failed-run",
					status: "failed",
					terminal: true,
					ops: terminalOps,
					steps: [step(0, "failed")],
				}),
				makeView({
					runId: "wf-5f2b3a06-7d8c-4e9f-a0b1-2c3d4e5f6071",
					workflowName: "cancelled-run",
					status: "cancelled",
					terminal: true,
					ops: terminalOps,
					usageTotal: { input: 0, output: 0 },
					steps: [step(0, "done"), step(1, "cancelled")],
				}),
			],
			TRAY_TEST_LOCALE,
		);
		expect(widget).toBeDefined();
		const component = widget!.gui.component;
		const runningItems = segmentItems(component, 0);
		const endedItems = segmentItems(component, 1);
		expect(runningItems.map((it) => it.label)).toEqual(["review-loop"]);
		expect(endedItems.map((it) => it.label)).toEqual([
			"interrupted-run",
			"done-run",
			"failed-run",
			"cancelled-run",
		]);
		expect(runningItems[0]!.subLabel).toBe("1/2 · tokens=12");
		expect(endedItems[0]!.icon).toBe("pause");
		expect(endedItems[0]!.status).toBeUndefined();
		expect(endedItems[0]!.statusLabel).toBe("已中断（可续跑）");
		expect(endedItems[0]!.subLabel).toBe("1/2");
		expect(endedItems[1]!.status).toBe("done");
		expect(endedItems[1]!.icon).toBe("check");
		expect(endedItems[2]!.status).toBe("failed");
		expect(endedItems[2]!.icon).toBe("cross");
		expect(endedItems[3]!.status).toBeUndefined();
		expect(endedItems[3]!.icon).toBe("circle");
		expect(endedItems[3]!.statusLabel).toBe("已取消");
		expect(endedItems[3]!.subLabel).toBe("1/2");
		expectSegmentsAllListTree(component);
	});

	it("行点击 hostAction：overlay ui.workflow + params.runId（导航声明不随按钮增删变化）", () => {
		const widget = buildWorkflowNextTrayContent([makeView()], TRAY_TEST_LOCALE)!;
		const item = segmentItems(widget.gui.component, 0)[0]!;
		expect(rowHostAction(item)).toEqual({
			kind: "overlay",
			tabId: "ui.workflow",
			params: { runId: RUN_ID },
		});
		expect(segmentActionItems(widget.gui.component, 0)).toHaveLength(3);
	});
});

// ── 生命周期挂点：attach 推真实投影 / detach 防推 ────────────────────────────

describe("attachWorkflowNextTrayLifecycle", () => {
	it("session_start：attach + 推送 viewId=workflow 的投影；session_shutdown 后不再推", async () => {
		const deps = makeDeps([makeView()]);
		const { api, handlers } = fakePi();
		attachWorkflowNextTrayLifecycle(api, deps);
		expect(handlers.get("session_start")).toHaveLength(1);
		expect(handlers.get("session_shutdown")).toHaveLength(1);

		await handlers.get("session_start")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(1);
		const call = trayWidgetMocks.setWidgetDual.mock.calls[0]!;
		expect(call[1]).toBe(WORKFLOW_NEXT_TRAY_VIEW_ID);
		expect(call[2]).toBeDefined();

		handlers.get("session_shutdown")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(1);
	});

	it("首次投影读失败（无快照）→ 空集留痕不反噬推送链（setWidgetDual 不抛）", async () => {
		const deps: WorkflowNextDomainDeps = {
			getService: () => {
				throw new Error("[workflow-next] engine not assembled yet");
			},
			getMainSessionId: () => "root-sess",
			resolveModel: () => ({ model: undefined, tierTrail: undefined }),
		};
		const { api, handlers } = fakePi();
		attachWorkflowNextTrayLifecycle(api, deps);
		await handlers.get("session_start")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(1);
		expect(trayWidgetMocks.setWidgetDual.mock.calls[0]![2]).toBeUndefined();
		expect(trayWidgetMocks.instance.warn).toHaveBeenCalled();
	});

	it("已有成功快照后投影读失败 → 保留上次成功快照不推空清屏；shutdown 清理快照后再次失败回空", async () => {
		const list = vi.fn(async () => [makeView()]);
		const deps: WorkflowNextDomainDeps = {
			getService: () => ({ list }) as unknown as WorkflowService,
			getMainSessionId: () => "root-sess",
			resolveModel: () => ({ model: undefined, tierTrail: undefined }),
		};
		const { api, handlers } = fakePi();
		attachWorkflowNextTrayLifecycle(api, deps);
		await handlers.get("session_start")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(1);
		const goodContent = trayWidgetMocks.setWidgetDual.mock.calls[0]![2];
		expect(goodContent).toBeDefined();

		// list 失败 → 推上次快照（非 undefined 清屏）。
		list.mockRejectedValueOnce(new Error("corrupt run log"));
		scheduleWorkflowNextTrayPush();
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(2);
		expect(trayWidgetMocks.setWidgetDual.mock.calls[1]![2]).toEqual(goodContent);

		// shutdown 清理缓存 → 重 attach 后再失败 → 无快照回落空集。
		await handlers.get("session_shutdown")![0]!({}, fakeTrayCtx);
		list.mockRejectedValue(new Error("still failing"));
		await handlers.get("session_start")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenLastCalledWith(expect.anything(), WORKFLOW_NEXT_TRAY_VIEW_ID, undefined);
	});
});

// ── stale ctx 检查（C-pi-17）─────────────────────────────────────────────

describe("pushWorkflowNextTray 跨 await 的 stale ctx 防线", () => {
	it("await 期间 detach（session_shutdown）→ 旧代 ctx 不推送，stale 静默降级 warn 留痕", async () => {
		let resolveList!: (views: WorkflowRunView[]) => void;
		const pending = new Promise<WorkflowRunView[]>((resolve) => {
			resolveList = resolve;
		});
		const deps: WorkflowNextDomainDeps = {
			getService: () => ({ list: vi.fn(() => pending) }) as unknown as WorkflowService,
			getMainSessionId: () => "root-sess",
			resolveModel: () => ({ model: undefined, tierTrail: undefined }),
		};
		attachWorkflowNextTray(fakeTrayCtx, deps);
		const inflight = pushWorkflowNextTray();
		await Promise.resolve();
		detachWorkflowNextTray();
		resolveList([makeView()]);
		await inflight;
		await flushMicrotasks();
		expect(trayWidgetMocks.setWidgetDual).not.toHaveBeenCalled();
		expect(trayWidgetMocks.instance.warn).toHaveBeenCalledWith("[workflow-next-tray] widget push skipped (stale ctx)");
	});

	it("setWidgetDual 抛 stale 文案错误 → 静默降级（不当作推送失败）；非 stale 错误 → 失败 warn 留痕", async () => {
		const deps = makeDeps([makeView()]);
		const { api, handlers } = fakePi();
		attachWorkflowNextTrayLifecycle(api, deps);
		trayWidgetMocks.setWidgetDual.mockImplementation(() => {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		});
		await handlers.get("session_start")![0]!({}, fakeTrayCtx);
		await flushMicrotasks();
		expect(trayWidgetMocks.instance.warn).toHaveBeenCalledWith("[workflow-next-tray] widget push skipped (stale ctx)");
		expect(trayWidgetMocks.instance.warn).not.toHaveBeenCalledWith(expect.stringContaining("widget push failed"));

		trayWidgetMocks.instance.warn.mockReset();
		trayWidgetMocks.setWidgetDual.mockImplementation(() => {
			throw new Error("boom");
		});
		scheduleWorkflowNextTrayPush();
		await flushMicrotasks();
		expect(trayWidgetMocks.instance.warn).toHaveBeenCalledWith(expect.stringContaining("widget push failed"));
	});
});

// ── i18n 键在册（zh/en 双侧；dictionaryKeys 回落链单源）─────────────────────

describe("i18n 新文案键", () => {
	it("discard/setModel/cancelledLabel 键在册且中文文案正确（stop/resume 复用既有 abort/resume 键）", () => {
		const keys = dictionaryKeys(TRAY_TEST_LOCALE);
		expect(keys).toContain("tray.workflow.action.discard");
		expect(keys).toContain("tray.workflow.action.discardConfirm");
		expect(keys).toContain("tray.workflow.action.setModel");
		expect(t("tray.workflow.cancelledLabel", undefined, "zh-CN")).toBe("已取消");
		expect(t("tray.workflow.cancelledLabel", undefined, "en-US")).toBe("Cancelled");
		expect(keys).toContain("tray.action.abort");
		expect(keys).toContain("tray.action.resume");
		expect(t("tray.workflow.action.discard", undefined, TRAY_TEST_LOCALE)).toBe("放弃");
		expect(t("tray.workflow.action.setModel", undefined, TRAY_TEST_LOCALE)).toBe("改模型");
	});
});
