// tray-session-start-order.test.ts —— 组合级时序回归（托盘 × G5-1 lifecycle 同一 mock pi）。
//
// 单测 tray.test.ts / lifecycle.test.ts 各自孤立驱动 handler，覆盖不到跨 handler 顺序：
// 托盘 attach handler 先注册先执行，mainSessionId 由 lifecycle 的 session_start handler
// 在 await 装配后绑定。若托盘在 attach 时抢先推首帧，未绑定 → 投影读失败 → 推空清屏
// （reload 后 interrupted run 无后续边沿则托盘恒空，resume 按钮不出现）。
//
// 判据：按注册序 await 触发 session_start 后，setWidgetDual 的调用帧内容非空且 list 收到
// 的是已绑定的 mainSessionId；绑定前不发生任何空帧推送。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowService } from "@zhushanwen/subagent-core/workflow";

import { trayWidgetMocks } from "../../__tests__/tray-widget-test-fixtures.ts";

vi.mock("../event-publisher.ts", () => ({
	attachWorkflowNextEventPublisher: vi.fn(),
	detachWorkflowNextEventPublisher: vi.fn(),
}));

vi.mock("../../session-lifecycle.ts", () => ({
	getOrCreateDialogQueue: () => ({ rejectAll: vi.fn() }),
	setupSessionLifecycle: async () => ({}),
}));

import {
	attachWorkflowNextTrayLifecycle,
	detachWorkflowNextTray,
	scheduleWorkflowNextTrayPush,
	WORKFLOW_NEXT_TRAY_VIEW_ID,
} from "../tray.ts";
import { setupWorkflowNextLifecycle } from "../lifecycle.ts";
import { _resetWorkflowNextAssemblyForTest, processSlot, requireMainSessionId } from "../assembly-slot.ts";
import type { WorkflowNextDomainDeps, WorkflowRunView } from "../tools.ts";
import type { WorkflowEngine } from "@zhushanwen/subagent-core/workflow";

const SID = "06b0d1a2-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
const RUN_ID = "wf-1b8d9c62-3f4e-4a5b-8c9d-0e1f2a3b4c5d";

function makeView(): WorkflowRunView {
	return {
		runId: RUN_ID,
		mainSessionId: SID,
		workflowName: "review-loop",
		spec: { args: {}, workspace: "/tmp/ws" },
		artifactsDir: "/tmp/ws/artifacts",
		runLogPath: "/tmp/ws/workflow/runs/run.jsonl",
		status: "interrupted",
		interruptedReason: "user_stop",
		owner: { pid: 1 },
		ownerAlive: true,
		steps: [
			{ stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "h", status: "done", startedAt: 1, model: { provider: "p", modelId: "m" } },
			{ stepIndex: 1, kind: "agent", attempt: 1, name: "b", inputHash: "h", status: "interrupted", startedAt: 2, model: { provider: "p", modelId: "m" } },
		],
		seq: 1,
		createdAt: 1000,
		lastEventTs: 1000,
		elapsed: 0,
		terminal: false,
		resumable: { resumable: true },
		ops: {
			stop: { allowed: false, code: "not_interrupted", reason: "wrong_status" },
			discard: { allowed: true },
			resume: { allowed: true },
			setModel: { allowed: true },
		},
		usageTotal: { input: 5, output: 7 },
	};
}

type AnyHandler = (event: Record<string, unknown>, ctx: ExtensionContext) => Promise<void> | void;

function makePi(): { pi: ExtensionAPI; handlers: Map<string, AnyHandler[]> } {
	const handlers = new Map<string, AnyHandler[]>();
	const pi = {
		on: (event: string, handler: AnyHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		appendEntry: () => {},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

const fakeCtx = {
	cwd: process.cwd(),
	mode: "rpc",
	sessionManager: { getSessionId: () => SID, getSessionFile: () => undefined, getSessionDir: () => "" },
	ui: { notify: vi.fn() },
} as unknown as ExtensionContext;

/** 微任务 flush（scheduleWorkflowNextTrayPush 的 queueMicrotask 合并边界）。 */
async function flushMicrotasks(): Promise<void> {
	await new Promise<void>((resolve) => queueMicrotask(resolve));
	await new Promise<void>((resolve) => queueMicrotask(resolve));
}

beforeEach(() => {
	_resetWorkflowNextAssemblyForTest();
	detachWorkflowNextTray();
	trayWidgetMocks.setWidgetDual.mockReset();
	trayWidgetMocks.instance.warn.mockReset();
});

afterEach(() => {
	detachWorkflowNextTray();
	_resetWorkflowNextAssemblyForTest();
	vi.restoreAllMocks();
});

describe("session_start 跨 handler 顺序：首帧托盘推送晚于 mainSessionId 绑定", () => {
	it("托盘 handler 先注册 → lifecycle 后注册，按注册序 await 触发 session_start：setWidgetDual 首帧非空且 list 收到已绑定 sessionId", async () => {
		const engine = {
			hasLiveWriter: vi.fn(() => false),
			interruptRunningRuns: vi.fn(async () => [] as string[]),
			redeliverSettlement: vi.fn(async () => false),
		};
		processSlot().assembly = { engine: engine as unknown as WorkflowEngine, mainSessionId: undefined };

		const list = vi.fn(async (_sid: string) => [makeView()]);
		const deps: WorkflowNextDomainDeps = {
			getService: () => ({ list }) as unknown as WorkflowService,
			getMainSessionId: requireMainSessionId,
			resolveModel: () => ({ model: undefined, tierTrail: undefined }),
		};

		const { pi, handlers } = makePi();
		// 与 mountWorkflowNextDomain 同序：托盘先注册，lifecycle 后注册。
		attachWorkflowNextTrayLifecycle(pi, deps);
		setupWorkflowNextLifecycle(pi, {
			assembleSession: async () => {
				// 真实装配跨 await：绑定发生在后续微任务之后。
				await Promise.resolve();
				return undefined;
			},
			hooks: { scheduleTrayPush: scheduleWorkflowNextTrayPush },
		});

		for (const handler of handlers.get("session_start") ?? []) {
			await handler({ reason: "start" }, fakeCtx);
		}
		await flushMicrotasks();

		expect(requireMainSessionId()).toBe(SID);
		expect(trayWidgetMocks.setWidgetDual).toHaveBeenCalledTimes(1);
		const call = trayWidgetMocks.setWidgetDual.mock.calls[0]!;
		expect(call[1]).toBe(WORKFLOW_NEXT_TRAY_VIEW_ID);
		expect(call[2]).toBeDefined();
		expect(list).toHaveBeenCalledWith(SID);
		// 绑定前不发生空帧推送（无 "projecting empty" 留痕）。
		expect(trayWidgetMocks.instance.warn).not.toHaveBeenCalled();
	});
});
