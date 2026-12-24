// 测试框架：vitest
// 运行命令：pnpm -C extensions/universal/pending-notifications test
//
// collect_results 工具单测（result-collect 设计 §3.1③ 工具面；设计 §5 拆分依据：
// 工具面独立可测——mock port 句柄）。
//
// 测试策略：
// - vi.mock("@zhushanwen/pi-delivery-port") 全模块 mock：工具经进程级槽消费投递端口，
//   测试注入 mock handle（collectArm/consume/collectRelease/onCollectArrival 四方法 +
//   存量面），与 u-p-port 实装解耦（不加载 delivery-port.ts 真实模块）
// - mock 手法与 pending-notifications.test.ts 同款：最小 mock ExtensionAPI /
//   ExtensionContext，共享 entries 数组 = session JSONL 的单测层镜像（appendEntry
//   mock 同步入账）
// - 覆盖（任务书目标 6）：lifetime 排除生效 / 跨 session 残留反向断言 / 未知 id
//   errors / 第四态返回形态；另覆盖 sequential 声明、abort 正常返回、
//   in-push-pipeline note、快照重收、port 缺席降级、kind 落盘透传、等待中同步到达
//   的 outcome 回填（一致性修复 U1：managed 合批「deliver 先于注销」同步段时序）

/* eslint-disable taste/no-unsafe-cast -- 测试 mock 构造（pending-notifications.test.ts:15 同款）：最小 mock ExtensionAPI/ExtensionContext 无法逐字段满足真实接口，cast 真值由测试断言兜底（mock 被被测代码真实调用，行为不符即红） */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	_resetDeliveryPortForTest,
	bindDeliveryPort,
	type DeliveryPortHost,
} from "@zhushanwen/pi-delivery-port";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import pendingNotificationsExtension from "../index";
import { computeCollectWaitKeys, countActiveFromEntries, resolveCollectRootIds } from "../state";

// ── delivery-port 模块 mock：默认只接管 getDeliveryPort 槽访问器，保留真实实现
//    供「真实 port + 真实 listener」集成用例直接 bindDeliveryPort 驱动。 ──

const portMocks = vi.hoisted(() => ({
	getDeliveryPort: vi.fn<() => unknown>(),
}));

vi.mock("@zhushanwen/pi-delivery-port", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/pi-delivery-port")>();
	return { ...actual, getDeliveryPort: portMocks.getDeliveryPort };
});

// ── Mock 工具（与 pending-notifications.test.ts 同款手法） ──────────────

interface HandlerRegistry { // oe-exempt:20261016:test:测试 mock 类型单实现为测试基建常态（pending-notifications.test.ts 存量同款类型未登记为历史遗留）
	sessionStart: ((event: unknown, ctx: ExtensionContext) => void | Promise<void>) | undefined;
	pendingRegister: ((data: unknown) => void) | undefined;
	pendingUnregister: ((data: unknown) => void) | undefined;
}

interface MockSessionEntry { // oe-exempt:20261016:test:测试 mock 类型单实现为测试基建常态（pending-notifications.test.ts 存量同款类型未登记为历史遗留）
	customType: string;
	data: Record<string, unknown>;
}

interface MockPort { // oe-exempt:20261016:test:测试 mock 类型单实现为测试基建常态（pending-notifications.test.ts 存量同款类型未登记为历史遗留）
	collectArm: ReturnType<typeof vi.fn>;
	consume: ReturnType<typeof vi.fn>;
	collectRelease: ReturnType<typeof vi.fn>;
	onCollectArrival: ReturnType<typeof vi.fn>;
	deliver: ReturnType<typeof vi.fn>;
	recover: ReturnType<typeof vi.fn>;
	metrics: ReturnType<typeof vi.fn>;
	flush: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	notifyPendingUnregistered: ReturnType<typeof vi.fn>;
}

interface MockSetup { // oe-exempt:20261016:test:测试 mock 类型单实现为测试基建常态（pending-notifications.test.ts 存量同款类型未登记为历史遗留）
	pi: ExtensionAPI;
	handlers: HandlerRegistry;
	entries: MockSessionEntry[];
	appendEntryMock: ReturnType<typeof vi.fn>;
	registerToolMock: ReturnType<typeof vi.fn>;
	port: MockPort;
}

function createMockPort(): MockPort {
	return {
		collectArm: vi.fn(() => []),
		consume: vi.fn(() => []),
		collectRelease: vi.fn(),
		onCollectArrival: vi.fn(() => vi.fn()),
		deliver: vi.fn(),
		recover: vi.fn(() => 0),
		metrics: vi.fn(() => ({ settleRejected: 0, recoveryReplays: 0 })),
		flush: vi.fn(),
		dispose: vi.fn(),
		notifyPendingUnregistered: vi.fn(),
	};
}

function createMockSetup(): MockSetup {
	const handlers: HandlerRegistry = {
		sessionStart: undefined,
		pendingRegister: undefined,
		pendingUnregister: undefined,
	};
	// P1 单测层镜像：appendEntry mock 同步入账共享 entries
	const entries: MockSessionEntry[] = [];
	const appendEntryMock = vi.fn((customType: string, data: Record<string, unknown>) => {
		entries.push({ customType, data });
	});
	const registerToolMock = vi.fn();
	const port = createMockPort();
	portMocks.getDeliveryPort.mockReturnValue(port);

	const pi = {
		appendEntry: appendEntryMock,
		registerTool: registerToolMock,
		sendMessage: vi.fn(),
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) => {
			if (event === "session_start") handlers.sessionStart = handler;
		}),
		events: {
			emit: vi.fn(),
			on: vi.fn((channel: string, handler: (data: unknown) => void) => {
				if (channel === "pending:register") handlers.pendingRegister = handler;
				if (channel === "pending:unregister") handlers.pendingUnregister = handler;
			}),
		},
	} as unknown as ExtensionAPI;

	return { pi, handlers, entries, appendEntryMock, registerToolMock, port };
}

function createMockCtx(setup: MockSetup, sessionId = "sess-current"): ExtensionContext {
	return {
		sessionManager: {
			getEntries: () => setup.entries as unknown[],
			getSessionId: () => sessionId,
		},
	} as unknown as ExtensionContext;
}

function fireSessionStart(setup: MockSetup, sessionId?: string): void {
	if (!setup.handlers.sessionStart) throw new Error("session_start handler not registered");
	void setup.handlers.sessionStart({ type: "session_start", reason: "resume" }, createMockCtx(setup, sessionId));
}

interface CollectToolDef { // oe-exempt:20261016:test:测试 mock 类型单实现为测试基建常态（pending-notifications.test.ts 存量同款类型未登记为历史遗留）
	executionMode?: string;
	description?: string;
	execute: (
		toolCallId: string,
		p: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<{
		content: Array<{ type: string; text: string }>;
		details: {
			collected: Array<Record<string, unknown>>;
			stillOpen: Array<{ id: string; note?: string }>;
			errors?: Array<{ id: string; reason: string }>;
		};
	}>;
}

function getCollectTool(setup: MockSetup): CollectToolDef {
	const call = setup.registerToolMock.mock.calls.find(
		(c) => (c[0] as { name: string }).name === "collect_results",
	);
	if (!call) throw new Error("collect_results tool not registered");
	return call[0] as CollectToolDef;
}

async function runCollect(
	setup: MockSetup,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): ReturnType<CollectToolDef["execute"]> {
	return getCollectTool(setup).execute("collect-call-id", params, signal, undefined, createMockCtx(setup));
}

// ── 共享 fixtures ───────────────────────────────────

const NOW = 1_700_000_000_000;

function makeRegisterEntry(id: string, extra: Record<string, unknown> = {}): MockSessionEntry {
	return {
		customType: "pending:register",
		data: {
			id,
			type: "workflow",
			name: `op-${id}`,
			registeredAt: NOW,
			sessionId: "sess-current",
			...extra,
		},
	};
}

// ────────────────────────────────────────────────────
// state.ts：缺省等待键集 + 曾注册集（collect 工具侧纯函数）
// ────────────────────────────────────────────────────

describe("computeCollectWaitKeys（collect_results 缺省等待集，工具侧减法）", () => {
	it("lifetime 债权排除生效：kind=lifetime 的 session register 不入缺省集，其余照常", () => {
		const entries = [
			makeRegisterEntry("sm-life", { type: "session", kind: "lifetime" }),
			makeRegisterEntry("sm-send", { type: "session" }),
			makeRegisterEntry("bt-1", { type: "bash" }),
		];
		expect(computeCollectWaitKeys(entries, "sess-current")).toEqual(["sm-send", "bt-1"]);
	});

	it("升级边沿：无 kind 的旧 session register（send 债权缺省语义）不排除", () => {
		const entries = [makeRegisterEntry("sm-legacy", { type: "session" })];
		expect(computeCollectWaitKeys(entries, "sess-current")).toEqual(["sm-legacy"]);
	});

	it("[跨 session 残留反向断言] sessionId ≠ 当前的继承注册不入缺省集；本 session 计入", () => {
		// fork 继承的父级注册残留：不滤则子 session 缺省 collect 恒挂继承残留（设计 §3.1③）
		const entries = [
			makeRegisterEntry("parent-bg", { sessionId: "sess-old" }),
			makeRegisterEntry("own-bg"),
		];
		expect(computeCollectWaitKeys(entries, "sess-current")).toEqual(["own-bg"]);
	});

	it("entry 缺 sessionId 的旧形态条目视为本 session（不过滤，宁放行不误逐）", () => {
		const legacy: MockSessionEntry = {
			customType: "pending:register",
			data: { id: "old-1", type: "subagent", name: "o", registeredAt: NOW },
		};
		expect(computeCollectWaitKeys([legacy], "sess-current")).toEqual(["old-1"]);
	});

	it("currentSessionId 空串回退（session_start 未到）：不过滤", () => {
		const entries = [makeRegisterEntry("a", { sessionId: "s-other" }), makeRegisterEntry("b")];
		expect(computeCollectWaitKeys(entries, "")).toEqual(["a", "b"]);
	});

	it("workflow run + 多 member 归并到 run，并对收集根去重", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			makeRegisterEntry("member-2", { type: "subagent", collectRootId: "run-1" }),
			makeRegisterEntry("bash-1", { type: "bash" }),
		];
		expect(computeCollectWaitKeys(entries, "sess-current")).toEqual(["run-1", "bash-1"]);
	});

	it("resolveCollectRootIds：显式 member 归并到 run，普通 id 保持并去重", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			makeRegisterEntry("bash-1", { type: "bash" }),
		];
		expect(
			resolveCollectRootIds(entries, ["member-1", "bash-1", "run-1", "member-1"], "sess-current"),
		).toEqual(["run-1", "bash-1"]);
	});

	it("resolveCollectRootIds：member 与根均可已注销，只要首见 register 仍存在", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			{ customType: "pending:unregister", data: { id: "member-1", reason: "completed" } },
			{ customType: "pending:unregister", data: { id: "run-1", reason: "completed" } },
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["run-1"]);
	});

	it("resolveCollectRootIds：跨 session member 不映射，缺 sessionId 旧条目放行", () => {
		const entries = [
			makeRegisterEntry("parent-run", { sessionId: "sess-old" }),
			makeRegisterEntry("parent-member", { type: "subagent", collectRootId: "parent-run", sessionId: "sess-old" }),
			makeRegisterEntry("legacy-run"),
			{
				customType: "pending:register",
				data: { id: "legacy-member", type: "subagent", collectRootId: "legacy-run" },
			},
		];
		expect(
			resolveCollectRootIds(entries, ["parent-member", "legacy-member"], "sess-current"),
		).toEqual(["parent-member", "legacy-run"]);
	});

	it("resolveCollectRootIds：collectRootId 指向不存在的根时保留成员 id", () => {
		const entries = [makeRegisterEntry("member-1", { type: "subagent", collectRootId: "missing-run" })];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
	});

	it("resolveCollectRootIds：非 subagent 成员即使带根也不映射", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "workflow", collectRootId: "run-1" }),
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
	});

	it("resolveCollectRootIds：根不是 workflow 时保留成员 id", () => {
		const entries = [
			makeRegisterEntry("run-1", { type: "bash" }),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
	});

	it("resolveCollectRootIds：根跨 session 时保留成员 id", () => {
		const entries = [
			makeRegisterEntry("run-1", { sessionId: "sess-old" }),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
	});

	it("resolveCollectRootIds：member 的 sessionId 显式非 string 时拒绝映射", () => {
		for (const sessionId of [42, null, {}]) {
			const entries = [
				makeRegisterEntry("run-1"),
				makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1", sessionId }),
			];
			expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
		}
	});

	it("resolveCollectRootIds：根的 sessionId 显式非 string 时拒绝映射", () => {
		for (const sessionId of [42, null, {}]) {
			const entries = [
				makeRegisterEntry("run-1", { sessionId }),
				makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			];
			expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
		}
	});

	it("resolveCollectRootIds：重复 member register 首条无根时，后续条目不得补位", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent" }),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["member-1"]);
	});

	it("resolveCollectRootIds：重复 member register 首条有根时，后续条目不得覆盖", () => {
		const entries = [
			makeRegisterEntry("run-1"),
			makeRegisterEntry("run-2"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-2" }),
		];
		expect(resolveCollectRootIds(entries, ["member-1"], "sess-current")).toEqual(["run-1"]);
	});

	it("computeCollectWaitKeys 复用校验：坏根与跨 session 根均不映射", () => {
		const entries = [
			makeRegisterEntry("missing-root-member", { type: "subagent", collectRootId: "missing-run" }),
			makeRegisterEntry("wrong-root", { type: "bash" }),
			makeRegisterEntry("wrong-root-member", { type: "subagent", collectRootId: "wrong-root" }),
			makeRegisterEntry("foreign-root", { sessionId: "sess-old" }),
			makeRegisterEntry("foreign-root-member", { type: "subagent", collectRootId: "foreign-root" }),
		];
		expect(computeCollectWaitKeys(entries, "sess-current")).toEqual([
			"missing-root-member",
			"wrong-root",
			"wrong-root-member",
			"foreign-root-member",
		]);
	});

	it("collectRootId 仅透传非空 string；空串与非 string 保持原 id", () => {
		const entries = [
			makeRegisterEntry("empty-root", { collectRootId: "" }),
			makeRegisterEntry("bad-root", { collectRootId: 42 }),
		];
		expect(resolveCollectRootIds(entries, ["empty-root", "bad-root"], "sess-current")).toEqual([
			"empty-root",
			"bad-root",
		]);
		expect(countActiveFromEntries(entries).entries.every((entry) => entry.collectRootId === undefined)).toBe(true);
	});

	it("[共享函数缺省语义不动] countActiveFromEntries 仍计 lifetime 为活跃（goal/subagent-workflow 零变化）", () => {
		// 排除只发生在 computeCollectWaitKeys（工具侧减法）——countActiveFromEntries
		// 缺省语义不变是任务书机械判据③与设计 §3.4 排除归属显式约定的锁定范围。
		const entries = [makeRegisterEntry("sm-life", { type: "session", kind: "lifetime" })];
		expect(countActiveFromEntries(entries).ids).toEqual(["sm-life"]);
	});
});

// scanPendingFields（终局回填字段视图）的用例已随 MF-2-1 单点收敛移至 protocol：
// packages/extension-protocol/src/pending-entries.test.ts「字段映射视图」describe
// （register 首见 type + 注销 status 词表成员判定，同一规则供本包回填与
// delivery-port 快照基线消费）。

// ────────────────────────────────────────────────────
// collect_results 工具（mock port 注入）
// ────────────────────────────────────────────────────

describe("collect_results tool", () => {
	let setup: MockSetup;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		setup = createMockSetup();
		pendingNotificationsExtension(setup.pi);
		fireSessionStart(setup);
	});

	afterEach(() => {
		portMocks.getDeliveryPort.mockReset();
		vi.useRealTimers();
	});

	it("工具注册形态：name=collect_results、executionMode=sequential", () => {
		const tool = getCollectTool(setup);
		expect(tool.executionMode).toBe("sequential");
		expect(tool.description).toBeTruthy();
	});

	it("无 ids 且无活跃 pending → 立即空返回，端口零触达（等待集为空不进入等待）", async () => {
		const res = await runCollect(setup, {});

		expect(res.details.collected).toEqual([]);
		expect(res.details.stillOpen).toEqual([]);
		expect(res.details.errors).toBeUndefined();
		expect(portMocks.getDeliveryPort).not.toHaveBeenCalled();
	});

	it("缺省集 = 活跃 − lifetime 债权 − 跨 session 残留：collectArm 只收到本 session 非 lifetime 键", async () => {
		setup.entries.push(
			makeRegisterEntry("sm-life", { type: "session", kind: "lifetime" }),
			makeRegisterEntry("parent-bg", { sessionId: "sess-old" }),
			makeRegisterEntry("own-1"),
		);

		await runCollect(setup, {});

		expect(setup.port.collectArm).toHaveBeenCalledWith(["own-1"]);
	});

	it("缺省集将 workflow run 与多个 member 归并，collectArm 只收到 runId", async () => {
		setup.entries.push(
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
			makeRegisterEntry("member-2", { type: "subagent", collectRootId: "run-1" }),
		);
		setup.port.collectArm.mockReturnValue([
			{ id: "run-1", state: "ready", entry: { type: "workflow", outcome: "completed", content: "aggregated" } },
		]);

		const res = await runCollect(setup, {});

		expect(setup.port.collectArm).toHaveBeenCalledWith(["run-1"]);
		expect(res.details.collected).toEqual([
			{ id: "run-1", type: "workflow", outcome: "completed", content: "aggregated" },
		]);
	});

	it("显式 member id 归并到 run，collectArm 只收到 runId", async () => {
		setup.entries.push(
			makeRegisterEntry("run-1"),
			makeRegisterEntry("member-1", { type: "subagent", collectRootId: "run-1" }),
		);
		setup.port.collectArm.mockReturnValue([
			{ id: "run-1", state: "ready", entry: { type: "workflow", outcome: "completed", content: "aggregated" } },
		]);

		const res = await runCollect(setup, { ids: ["member-1"] });

		expect(setup.port.collectArm).toHaveBeenCalledWith(["run-1"]);
		expect(res.details.collected[0].id).toBe("run-1");
	});

	it("只有 lifetime 债权时缺省 collect 立即空返回（排除后等待集为空，不挂满超时）", async () => {
		setup.entries.push(makeRegisterEntry("sm-life", { type: "session", kind: "lifetime" }));

		const res = await runCollect(setup, {});

		expect(res.details).toEqual({ collected: [], stillOpen: [] });
		expect(setup.port.collectArm).not.toHaveBeenCalled();
	});

	it("快照 ready 合并进 collected（已完成收取，读侧快照；无等待则不订阅到达回调）", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", outcome: "completed", content: "done!" } },
		]);

		const res = await runCollect(setup, {});

		expect(res.details.collected).toEqual([
			{ id: "w-1", type: "workflow", outcome: "completed", content: "done!" },
		]);
		expect(res.details.stillOpen).toEqual([]);
		expect(setup.port.onCollectArrival).not.toHaveBeenCalled();
		// 快照收取不写新终局（读侧快照），但等待集登记须解散
		expect(setup.port.consume).toHaveBeenCalled();
		expect(setup.port.collectRelease).toHaveBeenCalled();
	});

	it("同 id 合并：快照占位（无载荷）+ consume 真载荷 → 真载荷胜出并继承 type/outcome", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", note: "placeholder" } },
		]);
		setup.port.consume.mockReturnValue([{ id: "w-1", content: "real payload", outcome: "completed" }]);

		const res = await runCollect(setup, {});

		const item = res.details.collected.find((c) => c.id === "w-1")!;
		expect(item.content).toBe("real payload");
		expect(item.outcome).toBe("completed");
		expect(item.note).toBeUndefined();
		expect(res.details.collected.filter((c) => c.id === "w-1")).toHaveLength(1);
	});

	it("同 id 合并：快照真载荷 + consume 纯占位 → 真载荷保留并吸收后到 type/outcome", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", content: "snap payload" } },
		]);
		setup.port.consume.mockReturnValue([{ id: "w-1", outcome: "completed", note: "late placeholder" }]);

		const res = await runCollect(setup, {});

		const items = res.details.collected.filter((c) => c.id === "w-1");
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: "w-1", type: "workflow", content: "snap payload", outcome: "completed" });
		expect(items[0]!.note).toBeUndefined();
	});

	it("同 id 合并：双真载荷 → 后到非空字段覆盖 / 补齐 type/outcome/content/details/note", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", content: "old", details: { phase: 1 } } },
		]);
		setup.port.consume.mockReturnValue([
			{ id: "w-1", content: "new", details: { phase: 2 }, note: "updated" },
		]);

		const res = await runCollect(setup, {});

		const items = res.details.collected.filter((c) => c.id === "w-1");
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: "w-1", type: "workflow", content: "new", details: { phase: 2 }, note: "updated" });
	});

	it("in-push-pipeline → stillOpen 附 note（不收取不等待）", async () => {
		setup.entries.push(makeRegisterEntry("w-2"));
		setup.port.collectArm.mockReturnValue([{ id: "w-2", state: "in-push-pipeline" }]);

		const res = await runCollect(setup, {});

		expect(res.details.collected).toEqual([]);
		expect(res.details.stillOpen).toEqual([
			{ id: "w-2", note: expect.stringContaining("push pipeline") },
		]);
		expect(setup.port.collectRelease).toHaveBeenCalled();
	});

	it("第四态 unregistered-no-entry 返回形态：outcome=注销 status + note、无 content、不虚构载荷", async () => {
		setup.entries.push(makeRegisterEntry("sm-1"));
		setup.port.collectArm.mockReturnValue([
			{
				id: "sm-1",
				state: "unregistered-no-entry",
				entry: { type: "session", outcome: "cancelled", note: "settled via unregister entry, no payload" },
			},
		]);

		const res = await runCollect(setup, {});

		expect(res.details.collected).toEqual([
			{ id: "sm-1", type: "session", outcome: "cancelled", note: "settled via unregister entry, no payload" },
		]);
		expect("content" in res.details.collected[0]).toBe(false);
	});

	it("到达等待路径：collectArm 等待 → 到达回调 consume → 全键到齐返回 collected 并解散等待集", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([{ id: "w-1", state: "waiting" }]);

		const promise = runCollect(setup, {});
		// execute 同步段已跑到 await（collectArm + onCollectArrival 订阅完成）
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		const unsubscribe = setup.port.onCollectArrival.mock.results[0].value as ReturnType<typeof vi.fn>;
		// 端口 consume 的真实返回形态（MF-1-6）：只含 {id, content, details}——type/outcome
		// 由工具侧终局回填（register entry 在册 → type；注销不在册 → outcome 缺省）
		setup.port.consume.mockReturnValueOnce([
			{ id: "w-1", content: "payload" },
		]);

		arrivalCb();
		const res = await promise;

		expect(res.details.collected).toEqual([
			{ id: "w-1", type: "workflow", content: "payload" },
		]);
		expect(res.details.stillOpen).toEqual([]);
		expect(setup.port.collectRelease).toHaveBeenCalledTimes(1);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("[同步到达 outcome 回填] 等待中到达的条目：consume 时点注销未落盘 outcome 取空，返回组装前从注销 entry 回填（U1）", async () => {
		// 时序镜像（managed flushBatch，watch-coordinator.ts:323-329）：deliver（到达
		// 回调在 deliver 栈内同步触发 pullArrived→consume，此刻注销 entry 未落盘）→
		// 同步段后半 unregisterPending 落盘 → await 恢复后回填生效。
		setup.entries.push(makeRegisterEntry("sm-1", { type: "session" }));
		setup.port.collectArm.mockReturnValue([{ id: "sm-1", state: "waiting" }]);

		const promise = runCollect(setup, {});
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		// 端口 consume 的真实返回形态：载荷在、type/outcome 取不到（注销尚未落盘——
		// register 已落盘但本用例镜像 deliver 栈内时点，mock 按最简形态不给 type）
		setup.port.consume.mockReturnValueOnce([
			{ id: "sm-1", content: "2 queued messages done", details: { fulfills: 2 } },
		]);

		arrivalCb(); // deliver 同步栈前半：consume 取走载荷，outcome 缺失
		setup.handlers.pendingUnregister!({ id: "sm-1", reason: "completed" }); // 同步栈后半：注销落盘（listener 走 mapReasonToStatus）

		const res = await promise;

		expect(res.details.collected).toEqual([
			{ id: "sm-1", type: "session", outcome: "completed", content: "2 queued messages done", details: { fulfills: 2 } },
		]);
		// 注销 entry 已由真实 listener 落盘（回填源在本 session entries 现算）
		expect(
			setup.entries.some((e) => e.customType === "pending:unregister" && e.data.id === "sm-1"),
		).toBe(true);
	});

	it("[outcome 回填反向断言] 注销 entry 不在册的收取条目 outcome 保持 undefined（不虚构终态）", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([{ id: "w-1", state: "waiting" }]);

		const promise = runCollect(setup, {});
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		setup.port.consume.mockReturnValueOnce([
			{ id: "w-1", content: "payload without unregister" },
		]);

		arrivalCb();
		const res = await promise;

		expect(res.details.collected).toEqual([
			{ id: "w-1", type: "workflow", outcome: undefined, content: "payload without unregister" },
		]);
	});

	it("[结清五值回填 §3.3.6] 注销 reason 事实经结清解析回填 outcome：completed/failed/cancelled/lost/no_result 分别可达", async () => {
		// 回填权威 = 结清视图（reason 事实 → resolveSettlementReason），不经
		// mapReasonToStatus 旧映射——lost/no_result 在旧 status 副档恒落 unknown，
		// 本用例五值逐一可达即锁定断层修复（真 listener 落盘 → 全链路回填）。
		const cases: Array<[string, string]> = [
			["ok-1", "completed"],
			["ok-2", "failed"],
			["ok-3", "cancelled"],
			["ok-4", "lost"],
			["ok-5", "no_result"],
		];
		for (const [id] of cases) setup.entries.push(makeRegisterEntry(id));
		setup.port.collectArm.mockReturnValue(cases.map(([id]) => ({ id, state: "waiting" })));

		const promise = runCollect(setup, { ids: cases.map(([id]) => id) });
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		// 真实 listener 落盘注销 entry：reason 事实 + mapReasonToStatus 的 status 副档
		// （lost/no_result 的 status 落 unknown——旧映射通道下 outcome 恒 unknown 的缺陷形态）
		for (const [id, reason] of cases) setup.handlers.pendingUnregister!({ id, reason });
		// 端口 consume 真实返回形态（MF-1-6）：只含载荷，type/outcome 归回填
		setup.port.consume.mockReturnValueOnce(cases.map(([id]) => ({ id, content: `payload-${id}` })));

		arrivalCb();
		const res = await promise;

		expect(res.details.collected).toEqual(
			cases.map(([id, outcome]) => ({
				id,
				type: "workflow",
				outcome,
				content: `payload-${id}`,
			})),
		);
	});

	it("[畸形 data 兜底 §3.3.6] 结清视图缺位（reason 非 string）取 legacy status 副档，与端口快照通道同规则", async () => {
		// 两通道统一填充规则（结清优先 + legacy status 兜底）：注销 entry 的 reason
		// 非 string 是畸形 data（结清视图不入，pending-entries.ts absorbUnregisterEntry），
		// status 合法在册——回填取 status 值，与端口快照通道（collectFieldsFor 同款
		// `??` 形态）对同一 id 产出一致；reason 合法时结清视图优先（兜底不触发）；
		// 两视图皆缺位保持 undefined（诚实缺省）。status 值经真 listener 落盘契约同源
		// （mapReasonToStatus 映射产物），此处直插 entry 镜像落盘形态。
		setup.entries.push(
			makeRegisterEntry("ok-1"),
			makeRegisterEntry("mf-1"),
			makeRegisterEntry("nil-1"),
			{ customType: "pending:unregister", data: { id: "ok-1", reason: "completed", status: "completed" } },
			{ customType: "pending:unregister", data: { id: "mf-1", reason: 42, status: "cancelled" } },
			{ customType: "pending:unregister", data: { id: "nil-1", reason: 42, status: "not-a-status" } },
		);
		setup.port.collectArm.mockReturnValue(
			["ok-1", "mf-1", "nil-1"].map((id) => ({ id, state: "waiting" })),
		);

		const promise = runCollect(setup, { ids: ["ok-1", "mf-1", "nil-1"] });
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		setup.port.consume.mockReturnValueOnce(
			["ok-1", "mf-1", "nil-1"].map((id) => ({ id, content: `payload-${id}` })),
		);

		arrivalCb();
		const res = await promise;

		expect(res.details.collected).toEqual([
			{ id: "ok-1", type: "workflow", outcome: "completed", content: "payload-ok-1" },
			{ id: "mf-1", type: "workflow", outcome: "cancelled", content: "payload-mf-1" },
			{ id: "nil-1", type: "workflow", outcome: undefined, content: "payload-nil-1" },
		]);
	});

	it("abort 捕获后正常 return（禁抛错路径）：已收部分返回、未收进 stillOpen", async () => {
		setup.entries.push(makeRegisterEntry("w-1"), makeRegisterEntry("w-2"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "waiting" },
			{ id: "w-2", state: "waiting" },
		]);
		const controller = new AbortController();

		const promise = runCollect(setup, {}, controller.signal);
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		setup.port.consume
			.mockReturnValueOnce([{ id: "w-1", content: "partial" }])
			.mockReturnValue([]);

		arrivalCb(); // w-1 到达
		controller.abort(); // 用户打断
		const res = await promise; // 不抛错即通过

		expect(res.details.collected).toEqual([{ id: "w-1", type: "workflow", content: "partial" }]);
		expect(res.details.stillOpen).toEqual([{ id: "w-2" }]);
		expect(setup.port.collectRelease).toHaveBeenCalledTimes(1);
	});

	it("调用前已 aborted 的 signal：直接返回、不订阅到达回调", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([{ id: "w-1", state: "waiting" }]);
		const controller = new AbortController();
		controller.abort();

		const res = await runCollect(setup, {}, controller.signal);

		expect(res.details.stillOpen).toEqual([{ id: "w-1" }]);
		expect(setup.port.onCollectArrival).not.toHaveBeenCalled();
		expect(setup.port.collectRelease).toHaveBeenCalledTimes(1);
	});

	it("未知 id → errors 逐条列出、不阻断已知子集（collectArm 收全量键，unknown 态由端口定态回流）", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "waiting" },
			{ id: "ghost", state: "unknown" },
		]);

		const promise = runCollect(setup, { ids: ["w-1", "ghost", "ghost"] });
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		setup.port.consume.mockReturnValueOnce([{ id: "w-1", content: "ok" }]);

		arrivalCb();
		const res = await promise;

		// 已知子集照常等待并收取；显式 ids 全量（去重）交端口定态（MF-1-5：未知判定单点在端口）
		expect(setup.port.collectArm).toHaveBeenCalledWith(["w-1", "ghost"]);
		expect(res.details.collected).toEqual([{ id: "w-1", type: "workflow", content: "ok" }]);
		// 未知 id 去重后逐条列出
		expect(res.details.errors).toEqual([
			{ id: "ghost", reason: expect.stringContaining("unknown id") },
		]);
		expect(res.content[0].text).toContain("ghost");
	});

	it("全部 ids 未知 → 立即返回 errors（collectArm 定态全 unknown，不进入等待）", async () => {
		setup.port.collectArm.mockReturnValue([
			{ id: "ghost-a", state: "unknown" },
			{ id: "ghost-b", state: "unknown" },
		]);

		const res = await runCollect(setup, { ids: ["ghost-a", "ghost-b"] });

		expect(res.details.collected).toEqual([]);
		expect(res.details.stillOpen).toEqual([]);
		expect(res.details.errors).toHaveLength(2);
		// 未知键不登记等待集：不订阅到达回调、不挂满超时
		expect(setup.port.onCollectArrival).not.toHaveBeenCalled();
		expect(setup.port.collectArm).toHaveBeenCalledWith(["ghost-a", "ghost-b"]);
	});

	it("已完结 id（register+unregister 在册）不算未知 → collectArm 收键（第四态/快照收取入口）", async () => {
		setup.entries.push(
			makeRegisterEntry("done-1"),
			{ customType: "pending:unregister", data: { id: "done-1", reason: "completed", status: "completed" } },
		);
		setup.port.collectArm.mockReturnValue([
			{
				id: "done-1",
				state: "unregistered-no-entry",
				entry: { type: "workflow", outcome: "completed", note: "no payload" },
			},
		]);

		const res = await runCollect(setup, { ids: ["done-1"] });

		expect(setup.port.collectArm).toHaveBeenCalledWith(["done-1"]);
		expect(res.details.errors).toBeUndefined();
		expect(res.details.collected).toEqual([
			{ id: "done-1", type: "workflow", outcome: "completed", note: "no payload" },
		]);
	});

	it("重复收取 = 快照重收：同 id 二次 collect 再次返回原载荷（工具侧无拒绝分支）", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", outcome: "completed", content: "payload" } },
		]);

		const first = await runCollect(setup, { ids: ["w-1"] });
		const second = await runCollect(setup, { ids: ["w-1"] });

		expect(first.details.collected).toEqual(second.details.collected);
	});

	it("port 缺席（槽未装配）→ 正常返回不可用文案 + 不抛错", async () => {
		portMocks.getDeliveryPort.mockReturnValue(undefined);
		setup.entries.push(makeRegisterEntry("w-1"));

		const res = await runCollect(setup, {});

		expect(res.details.collected).toEqual([]);
		expect(res.details.stillOpen).toEqual([]);
		expect(res.content[0].text).toContain("unavailable");
	});

	it("content 文本承载收取载荷（collected content 随文本到达 agent）", async () => {
		setup.entries.push(makeRegisterEntry("w-1"));
		setup.port.collectArm.mockReturnValue([
			{ id: "w-1", state: "ready", entry: { type: "workflow", outcome: "completed", content: "result body" } },
		]);

		const res = await runCollect(setup, {});

		expect(res.content[0].text).toContain("w-1");
		expect(res.content[0].text).toContain("result body");
	});

	it("唤醒回调复评只收 unregistered-no-entry：in-push-pipeline / unknown 不进 collected，已在 collected 的 id 不重复推", async () => {
		setup.entries.push(makeRegisterEntry("w-a"), makeRegisterEntry("w-b"), makeRegisterEntry("w-c"));
		setup.port.collectArm
			.mockReturnValueOnce([
				{ id: "w-a", state: "waiting" },
				{ id: "w-b", state: "waiting" },
			])
			.mockReturnValueOnce([
				{ id: "w-a", state: "unregistered-no-entry", entry: { outcome: "aborted" } },
				{ id: "w-b", state: "in-push-pipeline" },
				{ id: "w-c", state: "unknown" },
			]);
		const controller = new AbortController();

		const promise = runCollect(setup, { ids: ["w-a", "w-b"] }, controller.signal);
		const arrivalCb = setup.port.onCollectArrival.mock.calls[0][0] as () => void;
		// consume 已返回 w-a（如合批展开重叠），复评快照又报 w-a 第四态 → 不得重复推
		setup.port.consume.mockReturnValueOnce([{ id: "w-a", content: "already-arrived" }]);

		arrivalCb();
		expect(setup.port.collectArm).toHaveBeenLastCalledWith(["w-b"]);
		controller.abort();
		const res = await promise;

		expect(res.details.collected).toEqual([{ id: "w-a", type: "workflow", content: "already-arrived" }]);
		expect(res.details.collected.map((c) => c.id)).not.toContain("w-c");
	});

	it("注销 listener 落盘失败（stale context）时不唤醒 collect，也不抛错", () => {
		setup.entries.push(makeRegisterEntry("w-fail"));
		setup.appendEntryMock.mockImplementationOnce(() => {
			throw new Error("stale context");
		});

		expect(() => setup.handlers.pendingUnregister!({ id: "w-fail", reason: "interrupted" })).not.toThrow();
		expect(setup.port.notifyPendingUnregistered).not.toHaveBeenCalled();
		expect(setup.entries.some((e) => e.customType === "pending:unregister")).toBe(false);
	});
});

// ────────────────────────────────────────────────────
// 真实 delivery port + 真实 pending-notifications listener 集成（注销唤醒顺序契约）
// ────────────────────────────────────────────────────

describe("collect_results 注销唤醒集成（真实 port + 真实 listener）", () => {
	function dataRecord(value: unknown): Record<string, unknown> {
		return typeof value === "object" && value !== null ? { ...(value as Record<string, unknown>) } : {};
	}

	function setupRealPort() {
		_resetDeliveryPortForTest();
		const setup = createMockSetup();
		pendingNotificationsExtension(setup.pi);
		fireSessionStart(setup, "sess-current");
		const sent: string[] = [];
		const host: DeliveryPortHost = {
			appendEntry: (customType, data) => {
				// 与 pi.appendEntry 同栈同步入账同一 entries 数组（listener 与 port 读同一事实源）
				setup.entries.push({ customType, data: dataRecord(data) });
			},
			readSessionEntries: () => setup.entries,
			sessionId: () => "sess-current",
			sendMessage: (message) => {
				sent.push(message.content);
			},
			onMessageEnd: () => () => {},
			onAgentSettled: () => () => {},
			onSessionBeforeCompact: () => () => {},
			onSessionCompact: () => () => {},
			onSessionCompactFailed: () => () => {},
			logger: { warn: () => {}, debug: () => {} },
		};
		const port = bindDeliveryPort(host);
		portMocks.getDeliveryPort.mockReturnValue(port);
		return { setup, port, sent };
	}

	function deliverBatch(port: ReturnType<typeof bindDeliveryPort>, id: string, keys: string[], content: string) {
		return port.deliver(
			{
				id,
				payload: {
					kind: "custom",
					customType: "managed-session-notify",
					content,
					display: true,
					details: { notifyId: id, reason: "completed", fulfills: keys.length, label: "managed" },
				},
			},
			{ collectKey: keys },
		);
	}

	afterEach(() => {
		_resetDeliveryPortForTest();
		portMocks.getDeliveryPort.mockReset();
	});

	it("进入等待后 interrupted 注销落盘 → 立即按第四态结清返回（outcome 非空、stillOpen 为空）", async () => {
		const { setup, port } = setupRealPort();
		setup.handlers.pendingRegister!({ id: "run-stop", type: "workflow", name: "wf-stop" });

		let settled = false;
		const promise = runCollect(setup, { ids: ["run-stop"] }).then((res) => {
			settled = true;
			return res;
		});
		await Promise.resolve();
		expect(settled).toBe(false); // 确认已进入等待态

		setup.handlers.pendingUnregister!({ id: "run-stop", reason: "interrupted" });
		const res = await promise; // 无 abort、无投递到达，纯注销事件即返回

		expect(res.details.collected).toHaveLength(1);
		expect(res.details.collected[0]?.id).toBe("run-stop");
		expect(res.details.collected[0]?.type).toBe("workflow");
		expect(res.details.collected[0]?.outcome).toBeTruthy();
		expect(res.details.stillOpen).toEqual([]);
		// 再 arm 一次不应残留等待集（collectRelease 已清）：同键二次 collect 直接快照返回
		const second = await runCollect(setup, { ids: ["run-stop"] });
		expect(second.details.collected[0]?.outcome).toBeTruthy();
		expect(port.collectArm(["run-stop"])[0]?.state).toBe("unregistered-no-entry");
	});

	it("时序 a：unregister 先触发 arrival 收第四态占位 → 同同步轮稍后 deliver 真条目进 buffer → 末尾 consume 合并为唯一真载荷条目（无占位假 note）", async () => {
		const { setup, port, sent } = setupRealPort();
		setup.handlers.pendingRegister!({ id: "run-late", type: "workflow", name: "wf-late" });

		const promise = runCollect(setup, { ids: ["run-late"] });
		await Promise.resolve(); // 确认已进入等待段

		// 同一同步轮：先注销（唤醒回调收第四态占位并 resolve 等待器），后 deliver（collectRelease
		// 尚未执行，等待键仍在 → 真条目挂起进 collectBuffer，由工具恢复末尾的最终 consume 收走）。
		setup.handlers.pendingUnregister!({ id: "run-late", reason: "completed" });
		expect(deliverBatch(port, "ntf-late", ["run-late"], "LATE_REAL_RESULT").kind).toBe("accepted");

		const res = await promise;

		expect(res.details.collected).toHaveLength(1);
		const entry = res.details.collected[0];
		expect(entry?.id).toBe("run-late");
		expect(entry?.content).toBe("LATE_REAL_RESULT");
		expect(entry?.details).toMatchObject({ notifyId: "ntf-late", fulfills: 1 });
		expect(entry?.type).toBe("workflow");
		expect(entry?.outcome).toBe("completed");
		expect(entry).not.toHaveProperty("note");
		expect(res.details.stillOpen).toEqual([]);
		expect(res.content[0]?.text).toContain("LATE_REAL_RESULT");
		expect(res.content[0]?.text).not.toContain("无独立载荷快照");
		expect(sent).toEqual([]);
	});

	it("时序 b：deliver 先落 outbox 被挂起消费、unregister 后到 → 直接得唯一真条目，不出现 unregistered-no-entry 占位", async () => {
		const { setup, port, sent } = setupRealPort();
		setup.handlers.pendingRegister!({ id: "run-early", type: "workflow", name: "wf-early" });

		const promise = runCollect(setup, { ids: ["run-early"] });
		await Promise.resolve();

		// 标准生产顺序（先投递后注销）：deliver 栈内同步 suspend → pullArrived → consume 真载荷即结清。
		expect(deliverBatch(port, "ntf-early", ["run-early"], "EARLY_REAL_RESULT").kind).toBe("accepted");
		setup.handlers.pendingUnregister!({ id: "run-early", reason: "completed" });

		const res = await promise;

		expect(res.details.collected).toHaveLength(1);
		const entry = res.details.collected[0];
		expect(entry?.id).toBe("run-early");
		expect(entry?.content).toBe("EARLY_REAL_RESULT");
		expect(entry?.details).toMatchObject({ notifyId: "ntf-early", fulfills: 1 });
		expect(entry?.type).toBe("workflow");
		expect(entry?.outcome).toBe("completed");
		expect(entry).not.toHaveProperty("note");
		expect(res.details.stillOpen).toEqual([]);
		expect(res.content[0]?.text).toContain("EARLY_REAL_RESULT");
		expect(res.content[0]?.text).not.toContain("无独立载荷快照");
		expect(sent).toEqual([]);
	});

	it("时序 c：只注销永不投递的真实无投递中断 → 返回唯一第四态占位正常结清不挂死", async () => {
		const { setup } = setupRealPort();
		setup.handlers.pendingRegister!({ id: "run-never", type: "workflow", name: "wf-never" });

		const promise = runCollect(setup, { ids: ["run-never"] });
		await Promise.resolve();
		setup.handlers.pendingUnregister!({ id: "run-never", reason: "interrupted" });

		const res = await promise;

		expect(res.details.collected).toHaveLength(1);
		const entry = res.details.collected[0];
		expect(entry?.id).toBe("run-never");
		expect(entry?.type).toBe("workflow");
		expect(entry?.outcome).toBeTruthy();
		expect(entry?.note).toEqual(expect.stringContaining("无独立载荷快照"));
		expect(entry?.content).toBeUndefined();
		expect(entry?.details).toBeUndefined();
		expect(res.details.stillOpen).toEqual([]);
	});

	it("混合场景：A 注销无投递、B 正常投递到达，全收齐后返回；collectRelease 后无残留等待键且后续投递不被截留", async () => {
		const { setup, port, sent } = setupRealPort();
		setup.handlers.pendingRegister!({ id: "run-a", type: "workflow", name: "wf-a" });
		setup.handlers.pendingRegister!({ id: "run-b", type: "workflow", name: "wf-b" });

		let settled = false;
		const promise = runCollect(setup, { ids: ["run-a", "run-b"] }).then((res) => {
			settled = true;
			return res;
		});
		await Promise.resolve();

		// A 先注销：唤醒复评只结清 A，B 未结清 → 工具不提前返回
		setup.handlers.pendingUnregister!({ id: "run-a", reason: "interrupted" });
		await Promise.resolve();
		expect(settled).toBe(false);

		// B 走正常投递：命中剩余等待集挂起 → 唤醒 consume 收 B（合批展开不丢 A 已收状态）
		expect(deliverBatch(port, "ntf-b", ["run-b"], "B result payload").kind).toBe("accepted");
		const res = await promise;

		expect(res.details.stillOpen).toEqual([]);
		expect(res.details.collected.map((c) => c.id).sort()).toEqual(["run-a", "run-b"]);
		const aEntry = res.details.collected.find((c) => c.id === "run-a");
		const bEntry = res.details.collected.find((c) => c.id === "run-b");
		expect(aEntry?.outcome).toBeTruthy();
		expect(bEntry?.content).toBe("B result payload");
		expect(sent).toHaveLength(0); // B 已被 collect 收取，未走 push 注入

		// 后续对同键的投递不再被残留等待集挂起（直接经 push 通道 sendMessage 出站）
		setup.handlers.pendingRegister!({ id: "run-b", type: "workflow", name: "wf-b2", resumed: true });
		expect(deliverBatch(port, "ntf-b-later", ["run-b"], "later push").kind).toBe("accepted");
		expect(sent).toEqual(["later push"]);
	});
});

// ────────────────────────────────────────────────────
// kind 读取链写侧落点（pending:register listener 落盘透传）
// ────────────────────────────────────────────────────

describe("pending:register kind 透传（lifetime 标记落盘）", () => {
	let setup: MockSetup;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		setup = createMockSetup();
		pendingNotificationsExtension(setup.pi);
		fireSessionStart(setup);
	});

	afterEach(() => {
		portMocks.getDeliveryPort.mockReset();
		vi.useRealTimers();
	});

	it("register event 带 kind=lifetime → 落盘 entry data 透传 kind；读取侧归一化回读", () => {
		setup.handlers.pendingRegister!({ id: "sm-life", type: "session", name: "ms", kind: "lifetime" });

		const regCall = setup.appendEntryMock.mock.calls.find((c) => c[0] === "pending:register");
		expect(regCall).toBeDefined();
		expect(regCall![1]).toMatchObject({ id: "sm-life", kind: "lifetime" });

		// 读取链闭环：normalizeRegisterEntry 白名单透传后工具侧可读到 kind
		const res = countActiveFromEntries(setup.entries as unknown[]);
		expect(res.entries[0].kind).toBe("lifetime");
	});

	it("register event 不带 kind → 落盘 entry 无 kind 键（非 managed 注册零字段增量）", () => {
		setup.handlers.pendingRegister!({ id: "w-1", type: "workflow", name: "op" });

		const regCall = setup.appendEntryMock.mock.calls.find((c) => c[0] === "pending:register");
		expect("kind" in regCall![1]).toBe(false);
	});

	it("register event kind 值不在白名单（如未来新值）→ 不透传（缺省 send 债权语义）", () => {
		setup.handlers.pendingRegister!({ id: "w-x", type: "session", name: "ms", kind: "future-kind" });

		const regCall = setup.appendEntryMock.mock.calls.find((c) => c[0] === "pending:register");
		expect("kind" in regCall![1]).toBe(false);
	});
});
