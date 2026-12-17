/**
 * workflow2 托盘 widget（branch-host-projection B11）：引擎投影 → 双模内容 → setWidgetDual。
 *
 * 断言面 = 推送出口（宿主 ctx.ui.setWidget 收到的 key 与载荷）与引擎读取入参：
 * - TUI 臂：`[lifecycle] name · N/M · tokens · [script: tag]` 行文本；
 * - GUI 臂：单行 list-tree 富行（状态 / 图标 / 中断标签 / 行内 abort·resume 动作 /
 *   overlay 导航 params.runId）经 marker 编码；
 * - 读侧故障按空集留痕（清屏 undefined），不反噬推送链；推送失败首败留痕、不抛。
 * 数据源经进程级装配槽直写 fake engine（tray-widget 只读 getWorkflow2Assembly）。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";

import {
	WORKFLOW2_TRAY_VIEW_ID,
	attachWorkflow2Tray,
	detachWorkflow2Tray,
	pushWorkflow2Tray,
	scheduleWorkflow2TrayPush,
} from "../tray-widget.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
const ASSEMBLY_SLOT = Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly);

const RUNNING_ID = "wf2-1797174961000-aaaaaaaaaaaa";
const INTERRUPTED_ID = "wf2-1797174962000-bbbbbbbbbbbb";
const FAILED_ID = "wf2-1797174963000-cccccccccccc";
const DONE_ID = "wf2-1797174964000-dddddddddddd";

type SummaryRow = {
	runId: string;
	lifecycle: "running" | "interrupted" | "terminal";
	name: string;
	elapsedMs: number;
	usage: { totalTokens: number };
	outcome?: string;
	scriptOutcomeTag?: string;
	journalPath?: string;
};

function rows(): SummaryRow[] {
	return [
		{ runId: RUNNING_ID, lifecycle: "running", name: "live-flow", elapsedMs: 10, usage: { totalTokens: 50 }, journalPath: `/data/runs/${RUNNING_ID}.jsonl` },
		{ runId: INTERRUPTED_ID, lifecycle: "interrupted", name: "paused-flow", elapsedMs: 0, usage: { totalTokens: 0 } },
		{ runId: FAILED_ID, lifecycle: "terminal", outcome: "failed", name: "failed-flow", elapsedMs: 0, usage: { totalTokens: 9 }, scriptOutcomeTag: "status=error" },
		{ runId: DONE_ID, lifecycle: "terminal", outcome: "done", name: "done-flow", elapsedMs: 0, usage: { totalTokens: 0 } },
	];
}

function installAssembly(engine: Record<string, unknown>): void {
	Reflect.set(globalThis, ASSEMBLY_SLOT, { assembly: { engine, rootSessionId: ROOT_SESSION_ID }, pi: undefined, hooks: undefined, journalSubscribers: new Set() });
}

/** 缺省投影：running 行 2 步（1 落定）；interrupted 行 statusView 抛错（计数归 0）；终局行不读 statusView。 */
function defaultEngine(): { listSummaries: ReturnType<typeof vi.fn>; statusView: ReturnType<typeof vi.fn> } {
	const listSummaries = vi.fn(() => rows());
	const statusView = vi.fn((_sid: string, runId: string) => {
		if (runId === INTERRUPTED_ID) throw new Error("journal not readable");
		return { summary: {}, steps: [{ stepIndex: 0, status: "done" }, { stepIndex: 1, status: "running" }] };
	});
	return { listSummaries, statusView };
}

function makeCtx(mode: "tui" | "rpc"): { ctx: ExtensionContext; setWidget: ReturnType<typeof vi.fn> } {
	const setWidget = vi.fn();
	const ctx = { mode, ui: { setWidget } } as unknown as ExtensionContext;
	return { ctx, setWidget };
}

/** 微任务边界（scheduleWorkflow2TrayPush 的 queueMicrotask 合并）落定 + 推送 promise 收尾。 */
async function settlePush(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

beforeEach(() => {
	installAssembly(defaultEngine());
});

afterEach(() => {
	detachWorkflow2Tray();
	Reflect.set(globalThis, ASSEMBLY_SLOT, undefined);
	vi.restoreAllMocks();
});

describe("workflow2 托盘推送", () => {
	it("未 attach 不推送（stale ctx 防推）；detach 后再推也静默", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		await pushWorkflow2Tray();
		expect(setWidget).not.toHaveBeenCalled();
		attachWorkflow2Tray(ctx);
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
		detachWorkflow2Tray();
		await pushWorkflow2Tray();
		expect(setWidget).toHaveBeenCalledTimes(1);
	});

	it("TUI 臂：行文本 `[lifecycle] name · N/M · tokens · [script: tag]`；序 = 引擎投影序", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx);
		await pushWorkflow2Tray();
		expect(setWidget).toHaveBeenCalledWith(WORKFLOW2_TRAY_VIEW_ID, [
			`[running] live-flow · 1/2 · tokens=50`,
			"[interrupted] paused-flow",
			"[terminal] failed-flow · tokens=9 · [script: status=error]",
			"[terminal] done-flow",
		]);
	});

	it("GUI 臂：running 行带 abort 动作（confirm 两段式）、interrupted 行带 resume 动作与中断标签、终局行无动作；每行 overlay 导航 params.runId", async () => {
		const { ctx, setWidget } = makeCtx("rpc");
		attachWorkflow2Tray(ctx); // attach 边沿自动排一次推送
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
		const [key, encoded] = setWidget.mock.calls[0] as [string, string[]];
		expect(key).toBe(WORKFLOW2_TRAY_VIEW_ID);
		expect(Array.isArray(encoded)).toBe(true);
		const json = encoded[0]!;
		expect(json).toContain(`"id":"abort-${RUNNING_ID}"`);
		expect(json).toContain('"commandId":"taiji.workflowAbort"');
		expect(json).toContain(`"args":{"runId":"${RUNNING_ID}"}`);
		expect(json).toContain(`"id":"resume-${INTERRUPTED_ID}"`);
		expect(json).toContain('"commandId":"taiji.workflowResume"');
		expect(json).toContain('"statusLabel"');
		expect(json).not.toContain(`"id":"abort-${FAILED_ID}"`);
		expect(json).not.toContain(`"id":"resume-${FAILED_ID}"`);
		expect(json).toContain(`"tabId":"ui.workflow","params":{"runId":"${DONE_ID}"}`);
		expect(json).toContain('"fullLabel":"/data/runs/wf2-1797174961000-aaaaaaaaaaaa.jsonl"');
	});

	it("引擎投影读失败 → 清屏（undefined）且不抛；statusView 单行失败只把该行计数归 0", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx);
		const engine = defaultEngine();
		Reflect.set(globalThis, ASSEMBLY_SLOT, { assembly: { engine: { ...engine, listSummaries: () => { throw new Error("engine projection down"); } }, rootSessionId: ROOT_SESSION_ID }, pi: undefined, hooks: undefined, journalSubscribers: new Set() });
		await expect(pushWorkflow2Tray()).resolves.toBeUndefined();
		expect(setWidget).toHaveBeenLastCalledWith(WORKFLOW2_TRAY_VIEW_ID, undefined);
		// interrupted 行的 statusView 抛错已在缺省投影中：其行文本无 N/M 段（计数 0 不显）
		expect(engine.statusView).not.toHaveBeenCalled(); // 上面的失败引擎不读 statusView
	});

	it("scheduleWorkflow2TrayPush 同 tick 多次信号合并为一次推送（微任务边界，无 timer）", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx); // 自身排一次
		scheduleWorkflow2TrayPush();
		scheduleWorkflow2TrayPush();
		scheduleWorkflow2TrayPush();
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
	});

	it("宿主 setWidget 抛错：首败不抛（留痕走扩展 logger），后续推送照常", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		setWidget.mockImplementationOnce(() => {
			throw new Error("widget channel closed");
		});
		attachWorkflow2Tray(ctx);
		await settlePush(); // attach 排的那一次撞上宿主抛错
		await expect(pushWorkflow2Tray()).resolves.toBeUndefined();
		await pushWorkflow2Tray();
		// 三次推送全部抵达宿主（首败不留死标志：之后每次边沿照常推）
		expect(setWidget).toHaveBeenCalledTimes(3);
	});
});
