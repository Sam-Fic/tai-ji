// session-lifecycle-tree-gate.test.ts — 树导航运行态门（branch-sandbox-resume B7②）。
//
// 被测单元 = session-lifecycle.ts 的 registerTreeNavigationGate + collectRunningWorkflowRunIds
// （模块私有，唯一装配通道是 setupSessionLifecycle；经真实 bootstrap + 事件派发驱动）：
// - 本会话磁盘折叠存在 running workflow run → 拦截树导航（{ cancel: true }）；
// - 无 run / 全部非 running → 放行（undefined）；
// - 单 journal 读失败 → 保守跳过（门是撤回背壑不是恢复侧）；
// - sid 非法（runs 目录解析失败）→ 放行；
// - 门幂等：同一 runner 只注册一次（module 级 flag）。
// 布景 = 真磁盘 journal（TAIJI_AGENT_DATA_DIR tmp 树）；双 Service 经单例槽注入 fake
// （与 index-session-start.test.ts 同款 harness）。
//
// 独立 sid：装配会话与门派发会话用不同 sid（装配维护轮不触碰门侧布景树）。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, resolvePiWorkflowRunsDir, setModelConfigService, setSubagentService } from "@zhushanwen/subagent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { setupSessionLifecycle } from "../session-lifecycle.ts";
import { _resetWorkflow2AssemblyForTest, processSlot } from "../workflow2/assembly-slot.ts";
import { setupWorkflow2Lifecycle } from "../workflow2/lifecycle.ts";

/** 装配会话 sid（bootstrap 的维护轮作用域）。 */
const ASSEMBLY_SID = "08b93006-e35d-4ecf-0d18-cc37c5f9a055";
/** 门派发会话 sid（布景树；与装配 sid 分离，维护轮互不触碰）。 */
const GATE_SID = "08b93006-e35d-4ecf-0d18-cc37c5f9a066";

const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
const gateRunsDir = join(dataDir, "ext-sessions", GATE_SID, "workflow", "runs");

type TreeGateCtx = { sessionManager: { getSessionId(): string } };
type TreeGateHandler = (event: unknown, ctx: TreeGateCtx) => Promise<{ cancel: boolean } | undefined>;

let gateHandler: TreeGateHandler;

function fakePiCapturing(): { pi: ExtensionAPI; handlers: Map<string, Array<(...args: never[]) => unknown>> } {
	const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
	const pi = {
		appendEntry: () => {
			/* fake */
		},
		events: { emit: vi.fn(), on: () => {} },
		on: (event: string, handler: (...args: never[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		sendMessage: () => {
			/* fake */
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

function fakeCtx(sid: string, mode: "tui" | "rpc" = "rpc"): ExtensionContext {
	const ui = mode === "rpc" ? { setWidget: vi.fn() } : undefined;
	return {
		cwd: dataDir,
		mode,
		modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => false },
		model: undefined,
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => sid,
			getSessionFile: () => join(dataDir, "ext-sessions", sid, "session.jsonl"),
			getEntries: () => [],
		},
		ui,
	} as unknown as ExtensionContext;
}

function resetLifecycleSlots(): void {
	for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
		const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
		if (slot) slot.current = null;
	}
}

/** 一次真实 bootstrap（门注册；双 Service fake 注入 default 装配的 existing 分支）。 */
function injectServiceFakes(): void {
	setSubagentService({
		initSession: vi.fn(),
		recoverManifestTmpFiles: vi.fn(async () => ({ deleted: 0, recovered: 0 })),
		getStreamSink: () => null,
		dispose: vi.fn(),
	} as never);
	setModelConfigService({
		initModel: vi.fn(),
		reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
	} as never);
}

async function bootstrapOnce(): Promise<{ handlers: Map<string, Array<(...args: never[]) => unknown>> }> {
	injectServiceFakes();
	const { pi, handlers } = fakePiCapturing();
	await setupSessionLifecycle(pi, fakeCtx(ASSEMBLY_SID), {
		worktreeManager: { scan: vi.fn(async () => {}) },
	});
	return { handlers };
}

function seedJournal(runId: string, events: Array<Record<string, unknown>> | string): void {
	mkdirSync(gateRunsDir, { recursive: true });
	const body =
		typeof events === "string"
			? events
			: `${events.map((e) => JSON.stringify({ v: 1, ts: 1700000000000, ...e })).join("\n")}\n`;
	writeFileSync(join(gateRunsDir, `${runId}.jsonl`), body, "utf8");
}

function createdEvent(runId: string): Record<string, unknown> {
	return { seq: 1, type: "run.created", runId, rootSessionId: GATE_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} };
}

beforeAll(async () => {
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	const { handlers } = await bootstrapOnce();
	const gate = handlers.get("session_before_tree") ?? [];
	if (gate.length !== 1) throw new Error(`session_before_tree gate not registered exactly once (got ${gate.length})`);
	gateHandler = gate[0] as TreeGateHandler;
});

beforeEach(() => {
	rmSync(gateRunsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	resetLifecycleSlots();
	_resetWorkflow2AssemblyForTest();
	rmSync(gateRunsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterAll(() => {
	resetLifecycleSlots();
});

describe("session_before_tree 树导航运行态门", () => {
	it("无 runs 目录（从未发起 run）→ 放行 undefined", async () => {
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("磁盘折叠存在 running run → 拦截 { cancel: true }", async () => {
		const runId = "wf2-1797174960000-a1b2c3d4e5f6";
		seedJournal(runId, [createdEvent(runId)]);
		const verdict = await gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } });
		expect(verdict).toEqual({ cancel: true });
	});

	it("run 已终局（非 running）→ 放行", async () => {
		const runId = "wf2-1797174960000-a1b2c3d4e5f6";
		seedJournal(runId, [createdEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("单 journal 损坏 → 保守跳过（其余 running run 仍拦截）", async () => {
		seedJournal("wf2-1797174960000-a1b2c3d4e5f6", "not-json{{{");
		const goodId = "wf2-1797174961000-b2c3d4e5f6a1";
		seedJournal(goodId, [createdEvent(goodId)]);
		const verdict = await gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } });
		expect(verdict).toEqual({ cancel: true });
	});

	it("只有损坏 journal → 放行（不可读 ≠ 在途）", async () => {
		seedJournal("wf2-1797174960000-a1b2c3d4e5f6", "not-json{{{");
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("sid 非法（runs 目录解析失败）→ 放行（catch 臂）", async () => {
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => "../evil" } })).resolves.toBeUndefined();
		// 布景自检：合法 sid 的 runsDir 推导与 seed 路径同源
		seedJournal("wf2-1797174960000-a1b2c3d4e5f6", [createdEvent("wf2-1797174960000-a1b2c3d4e5f6")]);
		expect(resolvePiWorkflowRunsDir(GATE_SID)).toBe(gateRunsDir);
	});

	it("门幂等：同一 runner 进程内重复 bootstrap 不重复注册", async () => {
		const { handlers } = await bootstrapOnce();
		expect(handlers.get("session_before_tree") ?? []).toHaveLength(0);
	});

	it("workflow2 缺省 assembleSession（无 deps 注入）接通真实 session 装配", async () => {
		// workflow2/lifecycle.ts 的缺省依赖链（deps 未注入时）= setupSessionLifecycle 真实
		// bootstrap——单例槽 fake 承接双 Service；workflow2 装配槽注入 fake 引擎承接
		// startupSweep / reconcile / 托盘投影。派发走通即锁缺省接线不断裂。
		injectServiceFakes();
		processSlot().assembly = {
			engine: {
				markHealthy: vi.fn(),
				markUnhealthy: vi.fn(),
				interruptRun: vi.fn(async () => {}),
				activeRunIds: vi.fn(() => []),
				redeliverSettlement: vi.fn(() => false),
				listSummaries: vi.fn(() => []),
			} as never,
			rootSessionId: undefined,
		};
		const { pi, handlers } = fakePiCapturing();
		setupWorkflow2Lifecycle(pi);
		const starts = handlers.get("session_start") ?? [];
		expect(starts.length).toBeGreaterThan(0);
		for (const handler of starts) {
			await (handler as (event: unknown, ctx: ExtensionContext) => Promise<void>)(
				{ type: "session_start", reason: "startup" },
				fakeCtx(ASSEMBLY_SID),
			);
		}
		// 缺省链跑完：workflow2 装配槽 rootSessionId 已绑定
		expect(processSlot().assembly?.rootSessionId).toBe(ASSEMBLY_SID);
		await new Promise<void>((resolve) => queueMicrotask(resolve));
	});
});
