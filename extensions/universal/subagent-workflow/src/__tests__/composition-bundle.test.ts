// composition-bundle.test.ts — 组合根 / 会话装配 seam / 格式化差异段（bundle 合并）。
//
// test-growth 文件数棘轮（用户裁决「减量不 accept」）：原 session-lifecycle-tree-gate /
// index-engine-awareness / format-branches 三文件合并为本文件，用例全集不变。三域互不
// 共享状态：树导航门走独立 sid 布景树（ASSEMBLY_SID / GATE_SID），engine-awareness 走
// 模块级 Map 的独立 sid，format 是纯函数零状态。
//
// ── 域 C1（session-lifecycle-tree-gate）：树导航运行态门（branch-sandbox-resume B7②）──
// 被测单元 = session-lifecycle.ts 的 registerTreeNavigationGate + collectRunningWorkflowRunIds
// （模块私有，唯一装配通道是 setupSessionLifecycle；经真实 bootstrap + 事件派发驱动）：
// - 本会话磁盘折叠存在 running workflow run → 拦截树导航（{ cancel: true }）；
// - 无 run / 全部非 running → 放行（undefined）；
// - 单 journal 读失败 → 保守跳过（门是撤回背壑不是恢复侧）；
// - sid 非法（runs 目录解析失败）→ 放行；
// - 门幂等：同一 runner 只注册一次（module 级 flag）。
// 布景 = 真磁盘 journal（TAIJI_AGENT_DATA_DIR tmp 树）；双 Service 经单例槽注入 fake
// （与 index-session-start.test.ts 同款 harness）。装配会话与门派发会话用不同 sid
// （装配维护轮不触碰门侧布景树）。
//
// ── 域 C2（index-engine-awareness）：组合根 engine-awareness 接线 ──
// 被测单元 = src/index.ts（组合根）setupEngineAwarenessInjector 的 per-session
// lastEngine 存取接线：模块级 Map 分区的 getLastEngine/setLastEngine 闭包（装配
// 参数箭头体）+ before_agent_start 链尾返回 systemPrompt 追加段。
// ModelConfigService 经单例槽注入 fake；readConfig 读真 agent dir（mock getAgentDir
// 固定路径 → 三态 absent，不写盘）。模块级 lastEngineBySid 跨用例存活，每用例换 sid。
//
// ── 域 C3（format-branches）：format.ts workflow 视图差异段的分支补支 ──
// statusColorToken 的 default 臂（显式联合之外的 status 文本 → muted 中性档）经
// statusDotStr 公共出口驱动；buildPhaseGroups 的推导回退臂（未注入 phase 折叠派生
// 视图 / 派生视图无该行 → 「组内全部节点 completed」推导兜底）与派生视图权威臂
// （settledAt 有无即真值）。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, resolvePiWorkflowRunsDir, setModelConfigService, setSubagentService } from "@zhushanwen/subagent-core";
import type { ExecutionTraceNode } from "@zhushanwen/subagent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { setupSessionLifecycle } from "../session-lifecycle.ts";
import { _resetWorkflow2AssemblyForTest, processSlot } from "../workflow2/assembly-slot.ts";
import { setupWorkflow2Lifecycle } from "../workflow2/lifecycle.ts";
import subagentsWorkflowExtension from "../index.ts";
import { buildPhaseGroups, statusDotStr, type StatusText, type ThemeLike } from "../interface/format/format.ts";

/** global-setup 钉好的测试数据根（C-proc-26 白名单内，测试可写）。 */
const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";

// ═══ 域 C1 helpers：树导航门 ═══

/** 装配会话 sid（bootstrap 的维护轮作用域）。 */
const ASSEMBLY_SID = "08b93006-e35d-4ecf-0d18-cc37c5f9a055";
/** 门派发会话 sid（布景树；与装配 sid 分离，维护轮互不触碰）。 */
const GATE_SID = "08b93006-e35d-4ecf-0d18-cc37c5f9a066";

const gateRunsDir = join(dataDir, "ext-sessions", GATE_SID, "workflow", "runs");

type TreeGateCtx = { sessionManager: { getSessionId(): string } };
type TreeGateHandler = (event: unknown, ctx: TreeGateCtx) => Promise<{ cancel: boolean } | undefined>;

let gateHandler: TreeGateHandler;

function gateFakePiCapturing(): { pi: ExtensionAPI; handlers: Map<string, Array<(...args: never[]) => unknown>> } {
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

function gateFakeCtx(sid: string, mode: "tui" | "rpc" = "rpc"): ExtensionContext {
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

/** 一次真实 bootstrap（门注册；双 Service fake 注入 default 装配的 existing 分支）。 */
async function bootstrapOnce(): Promise<{ handlers: Map<string, Array<(...args: never[]) => unknown>> }> {
	injectServiceFakes();
	const { pi, handlers } = gateFakePiCapturing();
	await setupSessionLifecycle(pi, gateFakeCtx(ASSEMBLY_SID), {
		worktreeManager: { scan: vi.fn(async () => {}) },
	});
	return { handlers };
}

function gateSeedJournal(runId: string, events: Array<Record<string, unknown>> | string): void {
	mkdirSync(gateRunsDir, { recursive: true });
	const body =
		typeof events === "string"
			? events
			: `${events.map((e) => JSON.stringify({ v: 1, ts: 1700000000000, ...e })).join("\n")}\n`;
	writeFileSync(join(gateRunsDir, `${runId}.jsonl`), body, "utf8");
}

function gateCreatedEvent(runId: string): Record<string, unknown> {
	return { seq: 1, type: "run.created", runId, rootSessionId: GATE_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} };
}

// ═══ 域 C2 helpers：engine-awareness 接线 ═══

type BeforeAgentStartEvent = {
	systemPrompt?: string;
};

type BeforeAgentStartHandler = (event: BeforeAgentStartEvent, ctx: ExtensionContext) => { systemPrompt: string } | undefined;

function resetModelServiceSlot(): void {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
}

function captureBeforeAgentStart(): BeforeAgentStartHandler {
	let handler: BeforeAgentStartHandler | undefined;
	const pi = {
		on: (event: string, fn: (...args: never[]) => unknown) => {
			if (event === "before_agent_start") handler = fn as BeforeAgentStartHandler;
		},
		appendEntry: () => {
			/* fake */
		},
		sendMessage: () => {
			/* fake */
		},
		registerTool: () => {
			/* fake */
		},
		registerCommand: () => {
			/* fake */
		},
		registerMessageRenderer: () => {
			/* fake */
		},
		events: { emit: vi.fn(), on: () => {} },
	} as unknown as ExtensionAPI;
	subagentsWorkflowExtension(pi);
	if (handler === undefined) throw new Error("before_agent_start handler not registered");
	return handler;
}

function awarenessFakeCtx(sid: string): ExtensionContext {
	return {
		mode: "rpc",
		sessionManager: { getSessionId: () => sid },
	} as unknown as ExtensionContext;
}

// ═══ 域 C3 helpers：format 分支 ═══

/** 无 ANSI theme 桩：fg 输出 `token:text` 便于断言色档。 */
const theme: ThemeLike = {
	bg: (_c, t) => t,
	fg: (token, text) => `${token}:${text}`,
	bold: (t) => t,
	underline: (t) => t,
};

function traceNode(overrides: Partial<ExecutionTraceNode>): ExecutionTraceNode {
	return {
		stepIndex: 0,
		agent: "/abs/agent.md",
		task: "do it",
		model: "p/m",
		status: "completed",
		...overrides,
	} as ExecutionTraceNode;
}

// ═══ 合并钩子（域间无共享状态；beforeAll 仅 C1 需要一次性门注册）═══

beforeAll(async () => {
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	const { handlers } = await bootstrapOnce();
	const gate = handlers.get("session_before_tree") ?? [];
	if (gate.length !== 1) throw new Error(`session_before_tree gate not registered exactly once (got ${gate.length})`);
	gateHandler = gate[0] as TreeGateHandler;
});

beforeEach(() => {
	rmSync(gateRunsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	resetModelServiceSlot();
	setModelConfigService({
		applyGlobalConfig: vi.fn(),
		getGlobalConfig: vi.fn(() => ({ version: 1, defaultEngine: "pi", maxConcurrent: 6 })),
	} as never);
});

afterEach(() => {
	resetLifecycleSlots();
	resetModelServiceSlot();
	_resetWorkflow2AssemblyForTest();
	rmSync(gateRunsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterAll(() => {
	resetLifecycleSlots();
});

// ═══ 域 C1 用例：树导航运行态门（原 session-lifecycle-tree-gate.test.ts）═══
describe("session_before_tree 树导航运行态门", () => {
	it("无 runs 目录（从未发起 run）→ 放行 undefined", async () => {
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("磁盘折叠存在 running run → 拦截 { cancel: true }", async () => {
		const runId = "wf2-1797174960000-a1b2c3d4e5f6";
		gateSeedJournal(runId, [gateCreatedEvent(runId)]);
		const verdict = await gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } });
		expect(verdict).toEqual({ cancel: true });
	});

	it("run 已终局（非 running）→ 放行", async () => {
		const runId = "wf2-1797174960000-a1b2c3d4e5f6";
		gateSeedJournal(runId, [gateCreatedEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("单 journal 损坏 → 保守跳过（其余 running run 仍拦截）", async () => {
		gateSeedJournal("wf2-1797174960000-a1b2c3d4e5f6", "not-json{{{");
		const goodId = "wf2-1797174961000-b2c3d4e5f6a1";
		gateSeedJournal(goodId, [gateCreatedEvent(goodId)]);
		const verdict = await gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } });
		expect(verdict).toEqual({ cancel: true });
	});

	it("只有损坏 journal → 放行（不可读 ≠ 在途）", async () => {
		gateSeedJournal("wf2-1797174960000-a1b2c3d4e5f6", "not-json{{{");
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => GATE_SID } })).resolves.toBeUndefined();
	});

	it("sid 非法（runs 目录解析失败）→ 放行（catch 臂）", async () => {
		await expect(gateHandler({}, { sessionManager: { getSessionId: () => "../evil" } })).resolves.toBeUndefined();
		// 布景自检：合法 sid 的 runsDir 推导与 seed 路径同源
		gateSeedJournal("wf2-1797174960000-a1b2c3d4e5f6", [gateCreatedEvent("wf2-1797174960000-a1b2c3d4e5f6")]);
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
		const { pi, handlers } = gateFakePiCapturing();
		setupWorkflow2Lifecycle(pi);
		const starts = handlers.get("session_start") ?? [];
		expect(starts.length).toBeGreaterThan(0);
		for (const handler of starts) {
			await (handler as (event: unknown, ctx: ExtensionContext) => Promise<void>)(
				{ type: "session_start", reason: "startup" },
				gateFakeCtx(ASSEMBLY_SID),
			);
		}
		// 缺省链跑完：workflow2 装配槽 rootSessionId 已绑定
		expect(processSlot().assembly?.rootSessionId).toBe(ASSEMBLY_SID);
		await new Promise<void>((resolve) => queueMicrotask(resolve));
	});
});

// ═══ 域 C2 用例：engine-awareness 接线（原 index-engine-awareness.test.ts）═══
describe("组合根 engine-awareness 接线", () => {
	it("before_agent_start：基线化边沿走模块级 Map（getLastEngine/setLastEngine 闭包），systemPrompt 追加引擎段", () => {
		const sid = "09c04117-f46e-4df0-be29-dd48d6fa0766";
		const handler = captureBeforeAgentStart();
		const first = handler({ systemPrompt: "BASE" }, awarenessFakeCtx(sid));
		// 未基线化 → setLastEngine 写模块级 Map；返回追加段（含 base 原文）
		expect(first).toBeDefined();
		expect(first?.systemPrompt).toContain("BASE");
		expect(first?.systemPrompt.length).toBeGreaterThan("BASE".length);
		expect(first?.systemPrompt).toContain("<current_subagent_engine>");

		// 同 sid 第二回合：getLastEngine 闭包读 Map 命中（unchanged 边沿）→ 恒在段仍追加
		const second = handler({ systemPrompt: "BASE" }, awarenessFakeCtx(sid));
		expect(second?.systemPrompt).toContain("<current_subagent_engine>");
	});

	it("缺 ModelConfigService / 非字符串 systemPrompt → fail-safe 返回 undefined", () => {
		const sid = "09c04117-f46e-4df0-be29-dd48d6fa0767";
		const handler = captureBeforeAgentStart();
		resetModelServiceSlot();
		expect(handler({ systemPrompt: "BASE" }, awarenessFakeCtx(sid))).toBeUndefined();
	});
});

// ═══ 域 C3 用例：format 分支（原 format-branches.test.ts）═══
describe("statusDotStr 色档映射", () => {
	it("显式联合内：running → warning、failed → error、cancelled → muted", () => {
		expect(statusDotStr("running", theme)).toBe("warning:●");
		expect(statusDotStr("failed", theme)).toBe("error:●");
		expect(statusDotStr("cancelled", theme)).toBe("muted:●");
	});

	it("联合外未知 status → default 臂 muted（新词表未接时中性降档）", () => {
		const unknown = "queued" as StatusText;
		expect(statusDotStr(unknown, theme)).toBe("muted:●");
	});
});

describe("buildPhaseGroups phase 完成判定", () => {
	it("未注入派生视图 → 推导兜底：全 completed 即 settled，否则 running", () => {
		const groups = buildPhaseGroups([
			traceNode({ stepIndex: 0, phase: "p1", status: "completed" }),
			traceNode({ stepIndex: 1, phase: "p1", status: "completed" }),
			traceNode({ stepIndex: 2, phase: "p2", status: "running" }),
			traceNode({ stepIndex: 3, status: "completed" }),
		]);
		expect(groups).toHaveLength(3);
		const p1 = groups.find((g) => g.name === "p1");
		expect(p1?.doneCount).toBe(2);
		expect(p1?.nodes).toHaveLength(2);
		expect(p1?.settled).toBe(true);
		expect(groups.find((g) => g.name === "p2")?.settled).toBe(false);
		// (default) 组映射为空名（NO_PHASE → ""）
		expect(groups.find((g) => g.name === "")?.doneCount).toBe(1);
	});

	it("派生视图在场 → settledAt 有无为权威（running 行不回落推导）", () => {
		const nodes = [traceNode({ stepIndex: 0, phase: "p1", status: "completed" }), traceNode({ stepIndex: 1, phase: "p1", status: "completed" })];
		// 全 completed 组：派生视图行 settledAt 缺席 → running（推导会误判 settled）
		const running = buildPhaseGroups(nodes, { p1: { startedAt: "2026-01-01T00:00:00Z" } });
		expect(running[0]?.settled).toBe(false);
		// settledAt 在场 → settled（即使组内节点含非 completed 也不回落推导）
		const mixed = [traceNode({ stepIndex: 0, phase: "p1", status: "completed" }), traceNode({ stepIndex: 1, phase: "p1", status: "running" })];
		const settled = buildPhaseGroups(mixed, { p1: { startedAt: "2026-01-01T00:00:00Z", settledAt: "2026-01-01T00:01:00Z" } });
		expect(settled[0]?.settled).toBe(true);
		// 派生视图无该 phase 行 → 该组回落推导兜底
		const fallback = buildPhaseGroups(nodes, { other: { startedAt: "2026-01-01T00:00:00Z" } });
		expect(fallback[0]?.settled).toBe(true);
	});
});
