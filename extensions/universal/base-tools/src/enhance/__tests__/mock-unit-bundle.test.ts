// src/__tests__/mock-unit-bundle.test.ts —— mock 轻件族合并载体（机械合并产物：同目录合并，
// vi.mock 相对路径与包名 mock 落位不变）；源文件见各节横幅。重名顶层标识符已加 _m2 后缀
// （沿 session-model-bundle 先例）。
//
// 合并依据（集成组合并分析报告 ext-base-tool-enhance §2 C 组，报告存 workspace .tmp/integration-merge-analysis/，不入库）：五成员全部零真进程（①/②
// 档进程内逻辑），pi-coding-agent mock 工厂同构——并集工厂 {createBashToolDefinition,
// getAgentDir} 服务全体（config 只需 getAgentDir，index/task-store 只需
// createBashToolDefinition，idle 两者都用；render-result 运行时图不含 pi——type-only import
// 已核实 bash-kill-tool / bash-output-tool）。logger mock 取单实例并集 {debug, warn, error}：
// config 断言 warn 逐条计数（beforeEach mockClear 前置），task-store 的淘汰留痕断言按生产方
// 首参前缀过滤计数（config 的 warn 噪声不入计数），共用 warn 实例无交叉。
//
// hook 落位：各成员原文件级 beforeEach/afterEach 原样改为成员各顶层 describe 的
// describe 级 hook（作用域等价——原文件级 hook 本就只作用于本文件用例），describe 链与
// 用例名逐字守恒（68 用例）。成员内自带的 describe 级 hook（index「two-domain」的
// beforeEach、render-result「details.summary wiring」的 afterEach）保持原位。
//
// 门控语义：五成员均已随 commit a6b9f9c41 入 test-guard/integration-fs-pool.json 池（mkdtemp
// 夹具判据），默认档不收集、TAIJI_TEST_INTEGRATION=1 真跑。本件全 mock 零真进程，掉池落入
// 默认档不违反「单测只留 mock 型」裁决（无 A 组载体的 >2s 墙钟风险）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearConfigCache } from "@zhushanwen/pi-ext-kit/config";

import { createBashOverrideToolDefinition, registerConvertedTask, resolveFgWrapScriptPath } from "../bash-tool.ts";
import { createBashKillToolDefinition } from "../bash-kill-tool.ts";
import { createBashOutputToolDefinition } from "../bash-output-tool.ts";
import {
	DEFAULT_BASE_TOOL_ENHANCE_CONFIG,
	getConfigFilePath,
	loadBaseToolEnhanceConfig,
	normalizeBaseToolEnhanceConfig,
} from "../config.ts";
import baseToolEnhanceExtension, { _resetResumeReconcileCtxForTest } from "../index.ts";
import { buildBashKillSummary, buildBashOutputSummary, renderBashToolResult } from "../render-result.ts";
import { clearExitWatchesForTest } from "../background/exit-watch.ts";
import { refreshPiReference, resetNotifyForTest } from "../background/notify.ts";
import { getRegistryPath, readRegistry, writeRegistryEntry } from "../background/registry.ts";
import { generateTaskId } from "../background/spawn-background.ts";
import {
	clearTaskStoreForTest,
	countActiveTasks,
	countEvictedUnsettledTasks,
	finalizeTask,
	getAllTasks,
	getActiveTasks,
	getTask,
	MAX_TERMINAL_TASKS,
	markKillingIntent,
	markResultSettled,
	registerSpawnedTask,
} from "../background/task-store.ts";
import type { BackgroundTask } from "../background/types.ts";

// ── 共享 hoisted mock 引用（各成员原 hoisted 块的并集；重名引用去重为单实例）──
const {
	createBashToolDefinitionMock,
	officialExecuteMock,
	agentDirRef,
	warnMock,
	debugMock,
	errorMock,
	dataDirRef,
	subagentServiceRef,
	dispatchResumeReconcileMock,
} = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
	officialExecuteMock: vi.fn(),
	agentDirRef: { dir: "/tmp/bte-fake-agent-dir" },
	warnMock: vi.fn(),
	debugMock: vi.fn(),
	errorMock: vi.fn(),
	dataDirRef: { dir: "/tmp/bte-fake-agent-dir" },
	// [A5 缺陷修复回归] 切回入口 subagent 域对账转发的单例桩——mock 包级单例访问器
	//（真单例由 subagent-workflow 装配链 session_start 时创建，本测试面只锁转发行为）。
	subagentServiceRef: { current: null as unknown },
	// [U2 修复回归] 两域（session-manager / subagent-workflow）切回对账转发 = 经
	// delivery-port 进程级注册槽派发。mock 槽派发函数锁「handler 转发面」；两域
	// 订阅行为在各自扩展包的装配测试锁（真实槽行为在 delivery-port 包锁）。
	dispatchResumeReconcileMock: vi.fn((): Array<{ domain: string; error: unknown }> => []),
}));

// logger mock 并集：config 断言「单键回退默认 + warn」的可证伪性（真实 logger 行为不在
// 验证面）；task-store 淘汰留痕断言（N4）warn 逐条可数——不得静默丢弃未读结果
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => ({ debug: debugMock, warn: warnMock, error: errorMock }),
}));

// pi mock 并集：getAgentDir → 测试临时目录（loadConfig 经 llm-shared getConfigPath 用它推导
// 路径）；registerConvertedTask（bash-tool.ts 第二登记点）经顶层 import 链引用 pi 工厂——
// 轻量 mock 隔离（只测登记表语义，不触官方工厂行为）
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
	getAgentDir: () => agentDirRef.dir,
}));

vi.mock("@zhushanwen/subagent-core", () => ({
	getSubagentService: () => subagentServiceRef.current,
}));

vi.mock("@zhushanwen/pi-notify/delivery-port", async (importOriginal) => {
	// 部分替身：bindDeliveryPort / createPiDeliveryPortHost 等保真（session_start
	// 装配链依赖），只替 dispatchResumeReconcile（本测试面的观察点）。
	const actual = await importOriginal<typeof import("@zhushanwen/pi-notify/delivery-port")>();
	return { ...actual, dispatchResumeReconcile: dispatchResumeReconcileMock };
});

// ======================================================================
// ← src/__tests__/config.test.ts（M4 配置 normalize 全矩阵 + 读时刷新热重载）
// ======================================================================

let tempDir: string;

function writeConfigFile(content: string): void {
	const path = getConfigFilePath();
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function configBeforeEach(): void {
	tempDir = mkdtempSync(join(tmpdir(), "bte-config-"));
	agentDirRef.dir = tempDir;
	warnMock.mockClear();
	clearConfigCache();
}

function configAfterEach(): void {
	rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

describe("normalizeBaseToolEnhanceConfig（键级矩阵）", () => {
	beforeEach(configBeforeEach);
	afterEach(configAfterEach);

	it("合法全量配置原样通过（含 null timeout 与正则数组）", () => {
		const config = normalizeBaseToolEnhanceConfig({
			forceBackgroundPatterns: ["sleep \\d+", "make .*"],
			disableBuiltinForcePatterns: true,
			foregroundTimeoutSeconds: 30,
			backgroundTimeoutSeconds: 600,
			idleBackgroundSec: 1800,
		});
		expect(config).toEqual({
			forceBackgroundPatterns: ["sleep \\d+", "make .*"],
			disableBuiltinForcePatterns: true,
			foregroundTimeoutSeconds: 30,
			backgroundTimeoutSeconds: 600,
			idleBackgroundSec: 1800,
		});
		expect(warnMock).not.toHaveBeenCalled();
	});

	it("零输入（undefined/null/空对象）→ 全默认值", () => {
		for (const raw of [undefined, null, {}]) {
			expect(normalizeBaseToolEnhanceConfig(raw)).toEqual(DEFAULT_BASE_TOOL_ENHANCE_CONFIG);
		}
		// null/undefined 是合法缺省，不 warn；空对象也不 warn
		expect(warnMock).not.toHaveBeenCalled();
	});

	it("根非对象（数组/字符串/数字）→ 全默认 + warn 指向路径", () => {
		expect(normalizeBaseToolEnhanceConfig(["npm test"])).toEqual(DEFAULT_BASE_TOOL_ENHANCE_CONFIG);
		expect(warnMock).toHaveBeenCalledTimes(1);
		expect(warnMock.mock.calls[0]?.[0]).toContain("not a JSON object");
		expect(warnMock.mock.calls[0]?.[0]).toContain("base-tool-enhance-ext-config.json");
	});

	it("timeout：负数/0/字符串/NaN/Infinity → 回退 null + warn", () => {
		for (const bad of [-5, 0, "10", Number.NaN, Number.POSITIVE_INFINITY]) {
			warnMock.mockClear();
			const config = normalizeBaseToolEnhanceConfig({ foregroundTimeoutSeconds: bad });
			expect(config.foregroundTimeoutSeconds).toBeNull();
			expect(warnMock).toHaveBeenCalledTimes(1);
		}
		const config2 = normalizeBaseToolEnhanceConfig({ backgroundTimeoutSeconds: -1 });
		expect(config2.backgroundTimeoutSeconds).toBeNull();
		expect(warnMock).toHaveBeenCalled();
	});

	it("timeout：换算毫秒超 int32 上限 → clamp 至 int32 毫秒对应秒数 + warn", () => {
		const config = normalizeBaseToolEnhanceConfig({ foregroundTimeoutSeconds: 1_000_000_000 });
		// int32 ms 上限 2147483647 → 2147483.647s
		expect(config.foregroundTimeoutSeconds).toBeCloseTo(2147483.647, 3);
		expect(warnMock).toHaveBeenCalledTimes(1);
		expect(warnMock.mock.calls[0]?.[0]).toContain("clamped");
		// 上限内（2147483s = 2147483000ms < int32 max）不 clamp
		expect(normalizeBaseToolEnhanceConfig({ foregroundTimeoutSeconds: 2_147_483 }).foregroundTimeoutSeconds).toBe(
			2_147_483,
		);
	});

	it("idleBackgroundSec：缺省 → 默认 600 不 warn；null → null 透传（显式关闭，N3 判据的配置侧）", () => {
		expect(normalizeBaseToolEnhanceConfig({}).idleBackgroundSec).toBe(600);
		expect(DEFAULT_BASE_TOOL_ENHANCE_CONFIG.idleBackgroundSec).toBe(600);
		expect(normalizeBaseToolEnhanceConfig({ idleBackgroundSec: null }).idleBackgroundSec).toBeNull();
		expect(warnMock).not.toHaveBeenCalled();
	});

	it("idleBackgroundSec：0/负数/字符串/NaN/Infinity → 回退默认 600 + warn（坏值不意外关闭机制，显式 null 是唯一关闭通道）", () => {
		for (const bad of [0, -5, "10", Number.NaN, Number.POSITIVE_INFINITY]) {
			warnMock.mockClear();
			const config = normalizeBaseToolEnhanceConfig({ idleBackgroundSec: bad });
			expect(config.idleBackgroundSec).toBe(600);
			expect(warnMock).toHaveBeenCalledTimes(1);
		}
	});

	it("idleBackgroundSec：整数透传；小数 floor 取整（<1 抬到 1）；clamp 上限同为整数", () => {
		expect(normalizeBaseToolEnhanceConfig({ idleBackgroundSec: 30 }).idleBackgroundSec).toBe(30);
		// wrapper --idle 只接受非负整数秒（bash 文本协议）——小数放行会让差集配置下
		// 全部 A5 前台命令 exit 64，归一化层收敛为整数
		expect(normalizeBaseToolEnhanceConfig({ idleBackgroundSec: 1.5 }).idleBackgroundSec).toBe(1);
		expect(normalizeBaseToolEnhanceConfig({ idleBackgroundSec: 0.5 }).idleBackgroundSec).toBe(1);
		const config = normalizeBaseToolEnhanceConfig({ idleBackgroundSec: 1_000_000_000 });
		// int32 ms 上限 2147483647 → 2147483.647s（与 timeout 键同款 clamp）→ floor 2147483
		expect(config.idleBackgroundSec).toBe(2147483);
		expect(warnMock).toHaveBeenCalledTimes(1);
		expect(warnMock.mock.calls[0]?.[0]).toContain("clamped");
	});

	it("forceBackgroundPatterns：非数组 → 空 + warn；缺省/null → 空且不 warn", () => {
		expect(normalizeBaseToolEnhanceConfig({ forceBackgroundPatterns: "sleep \\d+" }).forceBackgroundPatterns).toEqual(
			[],
		);
		expect(warnMock).toHaveBeenCalledTimes(1);
		warnMock.mockClear();
		expect(normalizeBaseToolEnhanceConfig({}).forceBackgroundPatterns).toEqual([]);
		expect(normalizeBaseToolEnhanceConfig({ forceBackgroundPatterns: null }).forceBackgroundPatterns).toEqual([]);
		expect(warnMock).not.toHaveBeenCalled();
	});

	it("forceBackgroundPatterns：单条坏正则仅丢弃该条，其余保留（一条坏正则不拖垮全部）", () => {
		const config = normalizeBaseToolEnhanceConfig({
			forceBackgroundPatterns: ["sleep \\d+", "([bad", "make .*", 42],
		});
		expect(config.forceBackgroundPatterns).toEqual(["sleep \\d+", "make .*"]);
		expect(warnMock).toHaveBeenCalledTimes(2); // 坏正则 + 非字符串各一条
		expect(warnMock.mock.calls[0]?.[0]).toContain("not a valid regex");
	});

	it("disableBuiltinForcePatterns：非 boolean → false + warn；boolean 原样", () => {
		expect(normalizeBaseToolEnhanceConfig({ disableBuiltinForcePatterns: true }).disableBuiltinForcePatterns).toBe(
			true,
		);
		expect(normalizeBaseToolEnhanceConfig({ disableBuiltinForcePatterns: false }).disableBuiltinForcePatterns).toBe(
			false,
		);
		const config = normalizeBaseToolEnhanceConfig({ disableBuiltinForcePatterns: "yes" });
		expect(config.disableBuiltinForcePatterns).toBe(false);
		expect(warnMock).toHaveBeenCalledTimes(1);
	});

	it("旧 maxConcurrentBackground 键已删除：残留配置按未知键忽略（不 warn、不回填）", () => {
		const config = normalizeBaseToolEnhanceConfig({ maxConcurrentBackground: 4 });
		expect(config).not.toHaveProperty("maxConcurrentBackground");
		expect(warnMock).not.toHaveBeenCalled();
	});

	it("未知键忽略（前向兼容，不 warn 不拒载）", () => {
		const config = normalizeBaseToolEnhanceConfig({ futureKey: "x", foregroundTimeoutSeconds: 5 });
		expect(config.foregroundTimeoutSeconds).toBe(5);
		expect(warnMock).not.toHaveBeenCalled();
	});
});

describe("loadBaseToolEnhanceConfig（llm-shared loadConfig 集成）", () => {
	beforeEach(configBeforeEach);
	afterEach(configAfterEach);

	it("文件不存在 → 全默认值（工具照常工作）", () => {
		expect(loadBaseToolEnhanceConfig()).toEqual(DEFAULT_BASE_TOOL_ENHANCE_CONFIG);
	});

	it("文件整体损坏（坏 JSON）→ 全默认值 + warn 指向路径", () => {
		writeConfigFile("{ not json !!!");
		const config = loadBaseToolEnhanceConfig();
		expect(config).toEqual(DEFAULT_BASE_TOOL_ENHANCE_CONFIG);
		expect(warnMock).toHaveBeenCalledTimes(1);
		expect(warnMock.mock.calls[0]?.[0]).toContain("base-tool-enhance-ext-config.json");
	});

	it("键级坏配置经 loadConfig 读取同样键级回退（normalize 永不整体拒载）", () => {
		writeConfigFile(JSON.stringify({ foregroundTimeoutSeconds: -3, idleBackgroundSec: -3 }));
		const config = loadBaseToolEnhanceConfig();
		expect(config.foregroundTimeoutSeconds).toBeNull();
		expect(config.idleBackgroundSec).toBe(600);
	});

	it("idleBackgroundSec 经 loadConfig：null 关闭透传 / 坏值回退默认 / 缺键默认 600", () => {
		writeConfigFile(JSON.stringify({ idleBackgroundSec: null }));
		expect(loadBaseToolEnhanceConfig().idleBackgroundSec).toBeNull();

		writeConfigFile(JSON.stringify({ idleBackgroundSec: 0 }));
		expect(loadBaseToolEnhanceConfig().idleBackgroundSec).toBe(600);

		rmSync(getConfigFilePath());
		expect(loadBaseToolEnhanceConfig().idleBackgroundSec).toBe(600);
	});

	it("热重载：改配置文件后（不重启、不手动刷新）再次 load 拿到新值（mtime+size 读时刷新）", () => {
		writeConfigFile(JSON.stringify({ foregroundTimeoutSeconds: 11 }));
		expect(loadBaseToolEnhanceConfig().foregroundTimeoutSeconds).toBe(11);

		// 内容变化（size 变化触发 mtime+size 缓存失效）
		writeConfigFile(JSON.stringify({ foregroundTimeoutSeconds: 222 }));
		expect(loadBaseToolEnhanceConfig().foregroundTimeoutSeconds).toBe(222);

		// 删除文件 → 回默认（缓存同样失效）
		rmSync(getConfigFilePath());
		expect(loadBaseToolEnhanceConfig()).toEqual(DEFAULT_BASE_TOOL_ENHANCE_CONFIG);
	});

	it("配置文件路径 = <agentDir>/config/base-tool-enhance-ext-config.json", () => {
		expect(getConfigFilePath()).toBe(join(tempDir, "config", "base-tool-enhance-ext-config.json"));
		writeConfigFile("{}");
		expect(existsSync(getConfigFilePath())).toBe(true);
	});
});

// ======================================================================
// ← src/__tests__/task-store.test.ts（单例任务表白盒：task_id 唯一性 / 状态机 / LRU）
// ======================================================================

const CONVERT_DATA_DIR = mkdtempSync(join(tmpdir(), "bte-taskstore-conv-"));

/** 淘汰留痕调用（按生产方首参前缀过滤，避免其他 warn 噪声混入计数；共享 warnMock 的
 * config 节 warn 噪声同样被前缀过滤隔离）。 */
function evictedWarnCalls(): unknown[][] {
	return warnMock.mock.calls.filter((call) =>
		(call[0] as string).startsWith("finished background task evicted by LRU"),
	);
}

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
	return {
		taskId: overrides.taskId ?? generateTaskId(),
		pid: overrides.pid ?? 424242,
		command: overrides.command ?? "sleep 1",
		outputFile: overrides.outputFile ?? join(mkdtempSync(join(tmpdir(), "bte-")), "out.log"),
		registryPath: overrides.registryPath ?? "/tmp/registry.json",
		startedAt: overrides.startedAt ?? Date.now(),
		state: overrides.state ?? "running",
		ownerPiPid: overrides.ownerPiPid ?? process.pid,
		sessionId: overrides.sessionId ?? "session-a",
		...overrides,
	};
}

function taskStoreAfterEach(): void {
	clearTaskStoreForTest();
	warnMock.mockClear();
}

function taskStoreAfterAll(): void {
	rmSync(CONVERT_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

describe("generateTaskId", () => {
	afterEach(taskStoreAfterEach);

	it("uses the bt- prefix with <ts>-<rand> shape", () => {
		const id = generateTaskId(1_724_589_012_000);
		expect(id).toMatch(/^bt-1724589012000-[a-z0-9]{6}$/);
	});

	it("generates unique ids across a burst (no process-local sequence)", () => {
		const ids = new Set<string>();
		const COUNT = 1000;
		for (let i = 0; i < COUNT; i++) {
			const id = generateTaskId();
			ids.add(id);
		}
		// 连续生成无碰撞：自增序列在同 ts 也不碰撞是随机段职责（禁自增，§2.3）
		expect(ids.size).toBe(COUNT);
	});

	it("uniqueness holds even with identical timestamps (rand segment disambiguates)", () => {
		const fixedTs = 1_724_589_012_999;
		const ids = new Set<string>();
		const COUNT = 500;
		for (let i = 0; i < COUNT; i++) {
			ids.add(generateTaskId(fixedTs));
		}
		expect(ids.size).toBe(COUNT);
	});
});

describe("task store state machine", () => {
	afterEach(taskStoreAfterEach);

	it("register → get → active listing", () => {
		const task = makeTask();
		registerSpawnedTask(task);
		expect(getTask(task.taskId)?.pid).toBe(task.pid);
		expect(getActiveTasks().map((t) => t.taskId)).toEqual([task.taskId]);
	});

	it("markKillingIntent transitions running → killing and records intent", () => {
		const task = makeTask();
		registerSpawnedTask(task);
		const marked = markKillingIntent(task.taskId, "killed");
		expect(marked?.state).toBe("killing");
		expect(marked?.intent).toEqual({ reason: "killed", at: expect.any(Number) });
		// killing 仍属活跃态（exit 边沿监护对象）
		expect(getActiveTasks().map((t) => t.taskId)).toEqual([task.taskId]);
	});

	it("markKillingIntent on terminal task is a no-op (undefined)", () => {
		const task = makeTask();
		registerSpawnedTask(task);
		finalizeTask(task.taskId, { exitCode: 0, reason: "natural", endedAt: Date.now() });
		expect(markKillingIntent(task.taskId, "killed")).toBeUndefined();
	});

	it("finalizeTask writes terminal fields, consumes intent, computes duration", () => {
		const task = makeTask({ startedAt: Date.now() - 1500 });
		registerSpawnedTask(task);
		markKillingIntent(task.taskId, "timeout");
		const finalized = finalizeTask(task.taskId, {
			exitCode: null,
			reason: "timeout",
			endedAt: Date.now(),
		});
		expect(finalized?.state).toBe("exited");
		expect(finalized?.reason).toBe("timeout");
		expect(finalized?.exitCode).toBeNull();
		expect(finalized?.intent).toBeUndefined();
		expect(finalized?.durationMs).toBeGreaterThanOrEqual(1500);
		expect(getActiveTasks()).toHaveLength(0);
	});

	it("finalizeTask is idempotent for terminal tasks (single ownership of terminal state)", () => {
		const task = makeTask();
		registerSpawnedTask(task);
		const first = finalizeTask(task.taskId, { exitCode: 0, reason: "natural", endedAt: Date.now() });
		const second = finalizeTask(task.taskId, { exitCode: 1, reason: "killed", endedAt: Date.now() });
		// 第二次终态化不覆盖已定终态
		expect(first?.reason).toBe("natural");
		expect(second?.reason).toBe("natural");
		expect(second?.exitCode).toBe(0);
	});
});

describe("terminal LRU eviction (cap 50)", () => {
	afterEach(taskStoreAfterEach);

	it("evicts oldest terminal entries beyond cap, keeps recent ones", () => {
		const OVERFLOW = 5;
		const total = MAX_TERMINAL_TASKS + OVERFLOW;
		const created: BackgroundTask[] = [];
		for (let i = 0; i < total; i++) {
			const task = makeTask({ startedAt: 1000 + i });
			created.push(task);
			registerSpawnedTask(task);
			finalizeTask(task.taskId, { exitCode: 0, reason: "natural", endedAt: 2000 + i });
		}
		const remaining = getAllTasks();
		expect(remaining).toHaveLength(MAX_TERMINAL_TASKS);
		// 最老的 OVERFLOW 条被淘汰
		for (let i = 0; i < OVERFLOW; i++) {
			expect(getTask(created[i].taskId)).toBeUndefined();
		}
		// 最新的 50 条保留
		for (let i = OVERFLOW; i < total; i++) {
			expect(getTask(created[i].taskId)).toBeDefined();
		}
	});

	it("active tasks are never evicted by LRU", () => {
		const active = makeTask({ startedAt: 1 });
		registerSpawnedTask(active);
		for (let i = 0; i < MAX_TERMINAL_TASKS + 10; i++) {
			const task = makeTask({ startedAt: 1000 + i });
			registerSpawnedTask(task);
			finalizeTask(task.taskId, { exitCode: 0, reason: "natural", endedAt: 2000 + i });
		}
		expect(getTask(active.taskId)).toBeDefined();
		expect(getTask(active.taskId)?.state).toBe("running");
	});

	// N4：淘汰掉「未读结果」不能静默——未读计数累加 + 逐条 warn 留痕；
	// 已读（resultSettledAt 已写）的条目被淘汰不算事实丢失，不计入。
	it("evicting an unread terminal task increments the counter and warns per task", () => {
		expect(countEvictedUnsettledTasks()).toBe(0);
		const OVERFLOW = 3;
		const created: BackgroundTask[] = [];
		for (let i = 0; i < MAX_TERMINAL_TASKS + OVERFLOW; i++) {
			const task = makeTask({ startedAt: 1000 + i });
			created.push(task);
			registerSpawnedTask(task);
			finalizeTask(task.taskId, { exitCode: 1, reason: "natural", endedAt: 2000 + i });
		}
		expect(countEvictedUnsettledTasks()).toBe(OVERFLOW);
		const evictionWarns = evictedWarnCalls();
		expect(evictionWarns).toHaveLength(OVERFLOW);
		expect(evictionWarns[0]?.[1]).toMatchObject({
			detail: { taskId: created[0].taskId, limit: MAX_TERMINAL_TASKS, evictedUnsettledTotal: 1 },
		});
	});

	it("evicting already-read terminal tasks does NOT count as a lost result", () => {
		for (let i = 0; i < MAX_TERMINAL_TASKS + 1; i++) {
			const task = makeTask({ startedAt: 1000 + i });
			registerSpawnedTask(task);
			finalizeTask(task.taskId, { exitCode: 0, reason: "natural", endedAt: 2000 + i });
			// 每条都在淘汰前被视为已处置（通知送达 / 详情读取）
			markResultSettled(task.taskId, 3000 + i);
		}
		expect(countEvictedUnsettledTasks()).toBe(0);
		expect(evictedWarnCalls()).toHaveLength(0);
	});
});

// ── 转后台登记（registerConvertedTask，foreground-idle-to-background §4.3）：第二
//    登记调用点与 spawn 登记共存于同一模块级单例表——头部不变量注释同步的行为面 ──

describe("converted registration co-resides with spawn registration", () => {
	afterEach(taskStoreAfterEach);
	afterAll(taskStoreAfterAll);

	it("registerConvertedTask lands in the same singleton table and counts toward active tasks", () => {
		const spawned = makeTask();
		registerSpawnedTask(spawned);

		const converted = registerConvertedTask({
			taskId: "bt-1700000000-conv01",
			pid: 4242424,
			command: "echo converted",
			dataDir: CONVERT_DATA_DIR,
			sessionId: "session-conv",
		}).task;

		// 两类条目同表共存（registerSpawnedTask 调用点 = spawnBackgroundTask + registerConvertedTask）
		expect(getTask(converted.taskId)?.state).toBe("running");
		expect(getActiveTasks().map((t) => t.taskId).sort()).toEqual([converted.taskId, spawned.taskId].sort());
		expect(countActiveTasks()).toBe(2);
		// 转后台条目无 child 句柄（不挂 exit-collector——转后台命令非本进程 child）
		expect(getTask(converted.taskId)?.child).toBeUndefined();
	});

	it("converted entry flows through the same state machine (killing intent → finalize)", () => {
		const converted = registerConvertedTask({
			taskId: "bt-1700000000-conv02",
			pid: 4242425,
			command: "echo conv",
			dataDir: CONVERT_DATA_DIR,
			sessionId: "session-conv",
		}).task;

		markKillingIntent(converted.taskId, "killed");
		expect(getTask(converted.taskId)?.state).toBe("killing");
		expect(countActiveTasks()).toBe(1); // killing 仍属活跃（守望/收殓监护对象）

		const finalized = finalizeTask(converted.taskId, { exitCode: null, reason: "killed", endedAt: Date.now() });
		expect(finalized?.state).toBe("exited");
		expect(finalized?.exitCode).toBeNull(); // 转后台退出码结构性不可得
		expect(countActiveTasks()).toBe(0);
	});
});

// ======================================================================
// ← src/__tests__/render-result.test.ts（bash_output / bash_kill 收起态摘要 + renderResult
//   折叠/展开；summary 从自产 JSON 文本防御性取数）
// ======================================================================

function resultOf(text: string): { content: Array<{ type: string; text?: string }>; details?: unknown } {
	return { content: [{ type: "text", text }] };
}

// ── buildBashOutputSummary ───────────────────────────

describe("buildBashOutputSummary", () => {
	it("指定 task_id → Output of task <id> · N lines", () => {
		const text = JSON.stringify({ task_id: "t1", state: "exited", output: "line1\nline2\nline3", truncated: false });
		expect(buildBashOutputSummary({ task_id: "t1" }, resultOf(text))).toBe("Output of task t1 · 3 lines");
	});

	it("output 丢失（<lost>）→ 省略行数后缀", () => {
		const text = JSON.stringify({ task_id: "t1", state: "running", output: "<lost>" });
		expect(buildBashOutputSummary({ task_id: "t1" }, resultOf(text))).toBe("Output of task t1");
	});

	it("output 空串 → 省略行数后缀", () => {
		const text = JSON.stringify({ task_id: "t1", state: "running", output: "" });
		expect(buildBashOutputSummary({ task_id: "t1" }, resultOf(text))).toBe("Output of task t1");
	});

	it("省略 task_id（列表视图）→ N background tasks / No background tasks", () => {
		const text = JSON.stringify({ tasks: [{ task_id: "a" }, { task_id: "b" }] });
		expect(buildBashOutputSummary({}, resultOf(text))).toBe("2 background tasks");
		const empty = JSON.stringify({ tasks: [] });
		expect(buildBashOutputSummary({}, resultOf(empty))).toBe("No background tasks");
	});

	it("content 非 JSON（防御）→ 兜底 Done", () => {
		expect(buildBashOutputSummary({ task_id: "t1" }, resultOf("not json"))).toBe("Done");
	});
});

// ── buildBashKillSummary ─────────────────────────────

describe("buildBashKillSummary", () => {
	it("killed=true → Killed task <id>", () => {
		const text = JSON.stringify({ killed: true, reason: "kill signal sent; poll bash_output for the final state" });
		expect(buildBashKillSummary({ task_id: "t1" }, resultOf(text))).toBe("Killed task t1");
	});

	it("killed=false → Kill failed: <reason>", () => {
		const text = JSON.stringify({ killed: false, reason: "no such task", hint: "use bash_output to list" });
		expect(buildBashKillSummary({ task_id: "t1" }, resultOf(text))).toBe("Kill failed: no such task");
	});

	it("reason 超长截 80 加省略号", () => {
		const text = JSON.stringify({ killed: false, reason: "x".repeat(100) });
		expect(buildBashKillSummary({ task_id: "t1" }, resultOf(text))).toBe(`Kill failed: ${"x".repeat(80)}…`);
	});

	it("reason 含换行 → 摘要归一单行（details.summary 单行契约）", () => {
		const text = JSON.stringify({ killed: false, reason: "no such task\ntry bash_output" });
		expect(buildBashKillSummary({ task_id: "t1" }, resultOf(text))).toBe(
			"Kill failed: no such task try bash_output",
		);
	});

	it("reason 含 emoji 超长 → 码点安全截断不劈代理对（S-3）", () => {
		// "x🎉" = 3 个 UTF-16 码元；UTF-16 slice(0,80) 会在第 80 码元处劈开 🎉 的代理对。
		// 码点口径：60 码点 ≤ 80 → 原样保留（全为完整代理对）
		const text = JSON.stringify({ killed: false, reason: "x🎉".repeat(30) });
		const summary = buildBashKillSummary({ task_id: "t1" }, resultOf(text));
		expect(summary).not.toContain("\n");
		const loneSurrogates = Array.from(summary).filter(
			(ch) => ch.length === 1 && /[\uD800-\uDFFF]/.test(ch),
		);
		expect(loneSurrogates).toHaveLength(0);

		// 超过 80 码点的 emoji 输入同样不产生孤立代理项（截 80 码点 + 省略号）
		const long = JSON.stringify({ killed: false, reason: "🎉".repeat(100) });
		const clipped = buildBashKillSummary({ task_id: "t1" }, resultOf(long));
		const loneInClipped = Array.from(clipped).filter(
			(ch) => ch.length === 1 && /[\uD800-\uDFFF]/.test(ch),
		);
		expect(loneInClipped).toHaveLength(0);
		expect(clipped).toBe(`Kill failed: ${"🎉".repeat(80)}…`);
	});

	it("content 非 JSON（防御）→ 兜底 Done", () => {
		expect(buildBashKillSummary({ task_id: "t1" }, resultOf(""))).toBe("Done");
	});
});

// ── details 形态（definition.execute 层）────────────

function makeTask_m2(taskId: string, outputFile: string): BackgroundTask {
	return {
		taskId,
		pid: 1,
		command: "echo hi",
		outputFile,
		registryPath: "/tmp/registry.json",
		startedAt: 0,
		state: "running",
		ownerPiPid: 1,
		sessionId: "s",
	} as BackgroundTask;
}

describe("bash tools details.summary wiring", () => {
	afterEach(() => {
		clearTaskStoreForTest();
	});

	it("bash_output 列表视图 details = { summary }", async () => {
		const def = createBashOutputToolDefinition() as {
			execute: (id: string, args: { task_id?: string }, s: undefined, u: unknown, ctx: { sessionManager: { getSessionId: () => string } }) => Promise<{ details: unknown }>;
		};
		const res = await def.execute("id", {}, undefined, undefined, { sessionManager: { getSessionId: () => "s" } });
		expect(res.details).toMatchObject({ summary: "No background tasks" });
	});

	it("bash_output 详情视图 → summary 带行数（单例表注册任务）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bte-output-"));
		try {
			const outputFile = join(dir, "out.log");
			writeFileSync(outputFile, "line1\nline2\nline3", "utf8");
			registerSpawnedTask(makeTask_m2("t-detail", outputFile));
			const def = createBashOutputToolDefinition() as {
				execute: (id: string, args: { task_id?: string }, s: undefined, u: unknown, ctx: { sessionManager: { getSessionId: () => string } }) => Promise<{ details: unknown }>;
			};
			const res = await def.execute("id", { task_id: "t-detail" }, undefined, undefined, {
				sessionManager: { getSessionId: () => "s" },
			});
			expect(res.details).toMatchObject({ summary: "Output of task t-detail · 3 lines" });
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		}
	});

	it("bash_kill definition 挂 renderResult", () => {
		const def = createBashKillToolDefinition() as { renderResult?: unknown };
		expect(typeof def.renderResult).toBe("function");
	});

	it("bash_output definition 挂 renderResult", () => {
		const def = createBashOutputToolDefinition() as { renderResult?: unknown };
		expect(typeof def.renderResult).toBe("function");
	});
});

// ── renderBashToolResult（TUI renderResult）──────────

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	inverse: (text: string) => text,
	strikethrough: (text: string) => text,
	getFgAnsi: (_color: string) => "",
	getBgAnsi: (_color: string) => "",
	getColorMode: () => "truecolor" as const,
	getThinkingBorderColor: () => (text: string) => text,
	getBashModeBorderColor: () => (text: string) => text,
} as unknown as Theme;

function renderedText(result: unknown, expanded: boolean): string {
	return renderBashToolResult(result, { expanded }, mockTheme)
		.render(400)
		.map((line) => line.trimEnd())
		.join("\n");
}

describe("renderBashToolResult", () => {
	it("折叠态 → details.summary 一行", () => {
		const r = { content: [{ type: "text", text: '{"killed":true}' }], details: { summary: "Killed task t1" } };
		expect(renderedText(r, false)).toBe("Killed task t1");
	});

	it("展开态 → content 纯文本（JSON 原文）", () => {
		const json = JSON.stringify({ killed: true }, null, 2);
		const r = { content: [{ type: "text", text: json }], details: { summary: "Killed task t1" } };
		expect(renderedText(r, true)).toBe(json);
	});

	it("无 summary（旧 entry）→ 折叠态回退 content 首行", () => {
		const r = { content: [{ type: "text", text: '{"killed":true}' }], details: undefined };
		expect(renderedText(r, false)).toBe('{"killed":true}');
	});
});

// ======================================================================
// ← src/__tests__/index.test.ts（入口集成：工具注册 + 审计 hook 挂载 + M3 接线）
// ======================================================================

function createMockPi() {
	return {
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		// pi 1.0.0 契约：on 返回退订函数（delivery-port 装配在 session_start 重绑时
		// dispose 旧实例兑现退订——mock 需符合真契约，否则重绑 dispose 对 undefined
		// 退订函数调用即 TypeError；maintenance-once.test.ts 同款形态）
		on: vi.fn(() => () => {}),
		appendEntry: vi.fn(),
		events: { emit: vi.fn(), on: vi.fn() },
		sendMessage: vi.fn(),
	};
}

function setupOfficialFactory() {
	createBashToolDefinitionMock.mockReset();
	createBashToolDefinitionMock.mockReturnValue({
		name: "bash",
		label: "bash",
		description: "official",
		parameters: {},
		execute: vi.fn(),
	});
}

describe("baseToolEnhanceExtension entry", () => {
	it("registers bash (override), bash_output and bash_kill tools by name", () => {
		setupOfficialFactory();
		const pi = createMockPi();

		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

		expect(pi.registerTool).toHaveBeenCalledTimes(3);
		const names = pi.registerTool.mock.calls.map((call) => (call[0] as { name: string }).name);
		expect(names).toEqual(["bash", "bash_output", "bash_kill"]);
	});

	it("mounts the tool error audit hook", () => {
		setupOfficialFactory();
		const pi = createMockPi();

		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

		expect(pi.on).toHaveBeenCalledWith("tool_execution_end", expect.any(Function));
	});

	it("registers a session_start handler (reconcile chain, M3)", () => {
		setupOfficialFactory();
		const pi = createMockPi();

		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

		expect(pi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
	});

	it("registers the __taiji_bg_reconcile__ internal command with a non-empty description", () => {
		setupOfficialFactory();
		const pi = createMockPi();

		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

		expect(pi.registerCommand).toHaveBeenCalledTimes(1);
		const [name, def] = pi.registerCommand.mock.calls[0] as [
			string,
			{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
		];
		expect(name).toBe("__taiji_bg_reconcile__");
		expect(typeof def.description).toBe("string");
		expect(def.description.length).toBeGreaterThan(0);
		expect(typeof def.handler).toBe("function");
	});
});

describe("__taiji_bg_reconcile__ command: runtime-resume trigger face", () => {
	it("handler runs the same maintenance chain as session_start (zombie settle via appendEntry on the SAME pi reference)", async () => {
		setupOfficialFactory();
		// 独立临时 dataDir（同 session_start 用例：维护链只读不扫），registry 预置终态僵尸条目。
		// 维护链 dataDir 来源 = resolveTaijiDataDir()（env，session-store-layout-inversion 域 5）
		const dataDir = mkdtempSync(join(tmpdir(), "bte-bgcmd-"));
		dataDirRef.dir = dataDir;
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
		try {
			const sessionId = "sess-bgcmd";
			writeRegistryEntry(getRegistryPath(dataDir, sessionId), {
				taskId: "bt-1700000000-bgc001",
				pid: 12345,
				command: "sleep 3600",
				outputFile: "/tmp/bgc.log",
				startedAt: 1_700_000_000_000,
				state: "orphaned",
				ownerPiPid: 1,
				sessionId,
			});
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const [, def] = pi.registerCommand.mock.calls[0] as [
				string,
				{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
			];
			// handler 返回维护链 promise（runtime 侧 fire-and-forget 消费；本测试 await 落定）
			await def.handler("", {
				sessionManager: {
					getSessionId: () => sessionId,
					// getSessionFile = undefined（no-persist mock 形态）：A1 修复后维护链
					// 新读该成员传对账第 6 参（补投判据磁盘事实源；undefined 退化内存账）
					getSessionFile: () => undefined,
					getEntries: () => [
						{
							customType: "pending:register",
							data: { id: "bt-1700000000-bgc001", type: "bash", name: "sleep 3600" },
						},
					],
				},
			});

			expect(pi.appendEntry).toHaveBeenCalledWith("pending:unregister", {
				id: "bt-1700000000-bgc001",
				reason: "cancelled",
				status: "cancelled",
			});
			expect(pi.events.emit).not.toHaveBeenCalled();
		} finally {
			const { _resetDeliveryPortForTest } = await import("@zhushanwen/pi-notify/delivery-port");
			_resetDeliveryPortForTest();
			rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
			dataDirRef.dir = "/tmp/bte-fake-agent-dir";
			vi.unstubAllEnvs();
			resetNotifyForTest();
		}
	});
});

// [A5 product-bug 修复回归] 切回入口 subagent 域对账转发（completion-signal-delivery
// V4b 入口③）：漏挂本转发 = 组 a 切回零补投的缺陷形态（RL14 三入口的扩展侧落位）。
// 转发通道 = 进程单例 SubagentService.runNotifyReconcileMaintenance（事实源与补投出口
// 在服务内装配，扩展侧无法直构 deps）；只挂本入口，session_start / agent_settled 两
// 边沿服务内已自挂（revive / agent_settled 订阅），重复转发 = 同边沿双派发。
describe("__taiji_bg_reconcile__ command: subagent-domain reconcile forward (V4b entry ③)", () => {
	it("handler forwards the subagent reconcile via the service singleton exactly once with reason=resume", async () => {
		setupOfficialFactory();
		const service = { runNotifyReconcileMaintenance: vi.fn() };
		subagentServiceRef.current = service;
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const [, def] = pi.registerCommand.mock.calls[0] as [
				string,
				{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
			];
			await def.handler("", {
				sessionManager: {
					getSessionId: () => "sid-subagent-fwd",
					getSessionFile: () => undefined,
					getEntries: () => [],
				},
			});

			expect(service.runNotifyReconcileMaintenance).toHaveBeenCalledTimes(1);
			expect(service.runNotifyReconcileMaintenance).toHaveBeenCalledWith("resume");
		} finally {
			subagentServiceRef.current = null;
		}
	});

	it("session_start / agent_settled edges do NOT forward (self-wired inside the service)", async () => {
		setupOfficialFactory();
		const service = { runNotifyReconcileMaintenance: vi.fn() };
		subagentServiceRef.current = service;
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const sessionStart = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1] as (
				event: unknown,
				ctx: unknown,
			) => Promise<void>;
			const agentSettled = pi.on.mock.calls.find((call) => call[0] === "agent_settled")?.[1] as (
				event: unknown,
				ctx: unknown,
			) => Promise<void>;
			expect(sessionStart).toBeTypeOf("function");
			expect(agentSettled).toBeTypeOf("function");
			const ctx = {
				sessionManager: {
					getSessionId: () => "sid-no-fwd",
					getSessionFile: () => undefined,
					getEntries: () => [],
				},
			};
			await sessionStart({ type: "session_start", reason: "resume" }, ctx);
			await agentSettled({}, ctx);

			expect(service.runNotifyReconcileMaintenance).not.toHaveBeenCalled();
		} finally {
			subagentServiceRef.current = null;
			vi.unstubAllEnvs();
		}
	});

	it("absent service singleton (pre-initSession window) is tolerated — handler still resolves", async () => {
		setupOfficialFactory();
		subagentServiceRef.current = null;
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const [, def] = pi.registerCommand.mock.calls[0] as [
				string,
				{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
			];
			// 单例缺席（session_start 前进程形态 / 无 subagent 域宿主）= 对账不挂（缺席
			// 语义非错误）：可选链早退，handler 不抛、bash 域维护链照常落定。
			await expect(
				def.handler("", {
					sessionManager: {
						getSessionId: () => "sid-absent",
						getSessionFile: () => undefined,
						getEntries: () => [],
					},
				}),
			).resolves.toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

// [U2 修复回归] 切回入口两域（session-manager / subagent-workflow）对账转发
// （completion-signal-delivery D8② 三入口同构的切回边沿）：漏挂本转发 = 两域
// 「切走再切回同进程」场景补投不触发（延迟至下一 agent_settled 或重启
// session_start）的缺陷形态。转发通道 = pi-delivery-port 进程级注册槽
// dispatchResumeReconcile（两域 extension load 时订阅；两域与 base-tool-enhance
// 无依赖边，槽是三方共同依赖包内的转发通道）。
describe("__taiji_bg_reconcile__ command: two-domain reconcile dispatch via delivery-port slot (D8② entry ③)", () => {
	// 共享模块 mock：调用历史每用例清零（前面用例的 handler 派发不串入计数断言）
	beforeEach(() => {
		dispatchResumeReconcileMock.mockClear();
	});

	it("handler dispatches the slot exactly once, forwarding the command ctx as-is", async () => {
		setupOfficialFactory();
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const [, def] = pi.registerCommand.mock.calls[0] as [
				string,
				{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
			];
			const ctx = {
				sessionManager: {
					getSessionId: () => "sid-two-domain-fwd",
					getSessionFile: () => undefined,
					getEntries: () => [],
				},
			};
			await def.handler("", ctx);

			expect(dispatchResumeReconcileMock).toHaveBeenCalledTimes(1);
			expect(dispatchResumeReconcileMock).toHaveBeenCalledWith(ctx);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("slot listener failures do not block the handler (per-domain fence; bash-domain maintenance chain still settles)", async () => {
		setupOfficialFactory();
		dispatchResumeReconcileMock.mockReturnValueOnce([
			{ domain: "session-manager", error: new Error("fence leak") },
		]);
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const [, def] = pi.registerCommand.mock.calls[0] as [
				string,
				{ description: string; handler: (args: string, ctx: unknown) => Promise<void> },
			];
			// 单域失败（域侧围栏漏网的防御位）不阻断其余域与 bash 域维护链：handler
			// 正常落定（失败清单由 handler 逐条 warn 留痕，不向 runtime 上抛）。
			await expect(
				def.handler("", {
					sessionManager: {
						getSessionId: () => "sid-slot-failure",
						getSessionFile: () => undefined,
						getEntries: () => [],
					},
				}),
			).resolves.toBeUndefined();
			expect(dispatchResumeReconcileMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("session_start / agent_settled edges do NOT dispatch the slot (two domains self-wire those edges)", async () => {
		setupOfficialFactory();
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			const sessionStart = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1] as (
				event: unknown,
				ctx: unknown,
			) => Promise<void>;
			const agentSettled = pi.on.mock.calls.find((call) => call[0] === "agent_settled")?.[1] as (
				event: unknown,
				ctx: unknown,
			) => Promise<void>;
			expect(sessionStart).toBeTypeOf("function");
			expect(agentSettled).toBeTypeOf("function");
			const ctx = {
				sessionManager: {
					getSessionId: () => "sid-no-slot-dispatch",
					getSessionFile: () => undefined,
					getEntries: () => [],
				},
			};
			await sessionStart({ type: "session_start", reason: "resume" }, ctx);
			await agentSettled({}, ctx);

			expect(dispatchResumeReconcileMock).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

// [Host Bridge C2 命令式控制] `background.reconcile` 延迟方法：runtime 经桥接直调的
// pi 侧提供者。契约 = 与 `__taiji_bg_reconcile__` 命令共用同一编排（runResumeReconcile
// ——三域切回对账链单一执行体，禁止第二套逻辑），本组用例锁三件事：
// ① 注册 + 与命令同链（三域转发与 bash 域 zombie 收殓效果逐字段一致）；
// ② ctx 来源 = 最近一次 session_start（延迟 handler 无 ctx 入参）；
// ③ 首个 session_start 前到达 = method_unavailable 明确失败（不静默吞，
//   runtime 侧 warn 留痕；fire-and-forget 语义不炸调用方）。
describe("background.reconcile deferred method (Host Bridge provider, same chain as the command)", () => {
	// 共享模块 mock：调用历史每用例清零（前面用例的 handler 派发不串入计数断言）
	beforeEach(() => {
		dispatchResumeReconcileMock.mockClear();
		_resetResumeReconcileCtxForTest();
	});

	/** 安装扩展并从 fake channel 取出延迟 handler（host-bridge installDeferredMethods 同款消费面）。 */
	async function mountAndFlushDeferredHandler() {
		setupOfficialFactory();
		const pi = createMockPi();
		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);
		const registerMethod = vi.fn(() => () => {});
		const { installDeferredMethods } = await import("@zhushanwen/extension-protocol/host-bridge");
		installDeferredMethods({ registerMethod } as never);
		const call = registerMethod.mock.calls.find((entry) => entry[1] === "background.reconcile");
		expect(call, "background.reconcile deferred method must be registered").toBeDefined();
		return { pi, handler: call?.[2] as (params: unknown, signal: AbortSignal) => Promise<unknown> };
	}

	it("runs the same reconcile chain as the command (three-domain forward + zombie settle on the SAME pi reference)", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "bte-bridge-"));
		dataDirRef.dir = dataDir;
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
		const service = { runNotifyReconcileMaintenance: vi.fn() };
		subagentServiceRef.current = service;
		const sessionId = "sess-bridge";
		const writeZombie = (): void =>
			writeRegistryEntry(getRegistryPath(dataDir, sessionId), {
				taskId: "bt-1700000000-brg001",
				pid: 12345,
				command: "sleep 3600",
				outputFile: "/tmp/brg.log",
				startedAt: 1_700_000_000_000,
				state: "orphaned",
				ownerPiPid: 1,
				sessionId,
			});
		try {
			const { pi, handler } = await mountAndFlushDeferredHandler();
			// ctx 唯一注入点 = session_start 边沿（延迟 handler 无 ctx 入参）；entries 预置
			// pending:register（与命令路径用例同款最小 entries 集，zombie 收殓的判据输入）
			const sessionStart = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1] as (
				event: unknown,
				ctx: unknown,
			) => Promise<void>;
			const ctx = {
				sessionManager: {
					getSessionId: () => sessionId,
					getSessionFile: () => undefined,
					getEntries: () => [
						{
							customType: "pending:register",
							data: { id: "bt-1700000000-brg001", type: "bash", name: "sleep 3600" },
						},
					],
				},
			};
			// 端口就绪形态（生产由 pi-notify 的 session_start 保证）：session_start 直跑
			// 维护链不登记待办——本次链先消费首批僵尸（与延迟 handler 的链互不干扰）
			const { bindDeliveryPort, _resetDeliveryPortForTest } = await import("@zhushanwen/pi-notify/delivery-port");
			_resetDeliveryPortForTest();
			bindDeliveryPort({
				appendEntry: () => {},
				readSessionEntries: () => [],
				sessionId: () => sessionId,
				sendMessage: () => {},
				onMessageEnd: () => () => {},
				onAgentSettled: () => () => {},
				onSessionBeforeCompact: () => () => {},
				onSessionCompact: () => () => {},
				onSessionCompactFailed: () => () => {},
				logger: { debug: () => {}, warn: () => {} },
			});
			writeZombie();
			await sessionStart({ type: "session_start", reason: "resume" }, ctx);

			// session_start 边沿已消费一次维护链；重置观察点后重写同 id 僵尸，桥接 handler
			// 必须产出与命令路径逐字段一致的收殓效果（同 appendEntry 权威路径）
			writeZombie();
			(pi.appendEntry as ReturnType<typeof vi.fn>).mockClear();

			const result = await handler({}, new AbortController().signal);

			expect(result).toEqual({ accepted: true });
			expect(service.runNotifyReconcileMaintenance).toHaveBeenCalledWith("resume");
			expect(dispatchResumeReconcileMock).toHaveBeenCalledWith(ctx);
			expect(pi.appendEntry).toHaveBeenCalledWith("pending:unregister", {
				id: "bt-1700000000-brg001",
				reason: "cancelled",
				status: "cancelled",
			});
		} finally {
			subagentServiceRef.current = null;
			const { _resetDeliveryPortForTest } = await import("@zhushanwen/pi-notify/delivery-port");
			_resetDeliveryPortForTest();
			rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
			dataDirRef.dir = "/tmp/bte-fake-agent-dir";
			vi.unstubAllEnvs();
			resetNotifyForTest();
		}
	});

	it("no session context yet (session_start has not fired) → method_unavailable, no silent skip", async () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDirRef.dir);
		try {
			const { handler } = await mountAndFlushDeferredHandler();
			await expect(handler({}, new AbortController().signal)).rejects.toMatchObject({
				code: "method_unavailable",
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("session_start chain: reconcile (M3, reap sunk into runtime by u-bte-remove)", () => {
	it("settles a zombie register via appendEntry on the SAME pi reference", async () => {
		setupOfficialFactory();
		// 独立临时 dataDir（维护链只读不扫：收殓已下沉 runtime），registry 预置终态僵尸条目。
		// 维护链 dataDir 来源 = resolveTaijiDataDir()（env，session-store-layout-inversion 域 5）
		const dataDir = mkdtempSync(join(tmpdir(), "bte-index-"));
		dataDirRef.dir = dataDir;
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
		try {
			const sessionId = "sess-index";
			writeRegistryEntry(getRegistryPath(dataDir, sessionId), {
				taskId: "bt-1700000000-idx001",
				pid: 12345,
				command: "sleep 3600",
				outputFile: "/tmp/idx.log",
				startedAt: 1_700_000_000_000,
				state: "orphaned",
				ownerPiPid: 1,
				sessionId,
			});
			const pi = createMockPi();
			baseToolEnhanceExtension(pi as unknown as ExtensionAPI);

			// 生产形态：pi-notify 的 session_start 先把投递端口绑进进程槽；本用例的维护链
			// 判定「端口就绪才直跑」（未绑定 = 登记待办由 onDeliveryPortReady 边沿触发）——
			// 直接调 session_start handler 前先绑定一个最小端口宿主。
			const { bindDeliveryPort, _resetDeliveryPortForTest } = await import("@zhushanwen/pi-notify/delivery-port");
			_resetDeliveryPortForTest();
			bindDeliveryPort({
				appendEntry: () => {},
				readSessionEntries: () => [],
				sessionId: () => sessionId,
				sendMessage: () => {},
				onMessageEnd: () => () => {},
				onAgentSettled: () => () => {},
				onSessionBeforeCompact: () => () => {},
				onSessionCompact: () => () => {},
				onSessionCompactFailed: () => () => {},
				logger: { debug: () => {}, warn: () => {} },
			});

			const handler = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1] as (
				event: unknown,
				ctx: { sessionManager: { getSessionId: () => string; getEntries: () => unknown[]; getSessionFile: () => string | undefined } },
			) => void;
			expect(handler).toBeDefined();
			// pi runner emit session_start 必带事件（SessionStartEvent.reason 必填，
			// pi 0.84.4 实装核实）——维护链入口日志消费 reason
			handler({ type: "session_start", reason: "resume" }, {
				sessionManager: {
					getSessionId: () => sessionId,
					// getSessionFile = undefined（no-persist mock 形态，同 __taiji_bg_reconcile__ 用例注）
					getSessionFile: () => undefined,
					getEntries: () => [
						{
							customType: "pending:register",
							data: { id: "bt-1700000000-idx001", type: "bash", name: "sleep 3600" },
						},
					],
				},
			});

			// handler 同步直跑对账（u-bte-remove 后无 reap await）——等待落定
			await vi.waitFor(() =>
				expect(pi.appendEntry).toHaveBeenCalledWith("pending:unregister", {
					id: "bt-1700000000-idx001",
					reason: "cancelled",
					status: "cancelled",
				}),
			);
			// 尽力补 emit 已随 ext-simplify-13 删除（恒 no-op 死路径）——对账后不得有任何
			// bus emit，appendEntry 即唯一权威路径
			expect(pi.events.emit).not.toHaveBeenCalled();
		} finally {
			rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
			dataDirRef.dir = "/tmp/bte-fake-agent-dir";
			vi.unstubAllEnvs();
			resetNotifyForTest();
		}
	});
});

// ======================================================================
// ← src/__tests__/subagent-idle-conversion.test.ts（idle 转后台 subagent 形态单测）
// ======================================================================

// 被测行为（设计开关表「idle 转后台（subagent 进程内）」行）：
//   1. subagent 形态静默命令走 A5 包装；wrapper 转后台标记返回时按登记链接管
//      （[TAIJI-FG-BG] 结果 + running 登记 + registry.json + exit-watch 守望不误判活任务）
//   2. idleBackgroundSec=null 在 subagent 形态同样回落官方原生（opt-out 不因进程形态失效）
//   3. win32 前置例外保持（包装脚本不支持 Windows，与进程形态正交；platform mock）
//   4. 并发池满时转后台登记不被拒（开关表行 4：拒绝登记 = 标记行已打印而任务不存在 +
//      孤儿进程——spawn 侧上限语义 = spawn 准入，非登记门）
//
// 用例形态判据（TEST-STRATEGY「新写测试判据」）：全部为 mock delegate + fixture 状态文件
// 的进程内逻辑（①/② 档）；「命令进程」用本进程 pid（isPidAlive 对自身恒真，确定性
// 存活信号，零子进程 spawn）；时间推进用 fake timers 控制 exit-watch tick，无真实等待窗口。

const SESSION_ID_m2 = "sess-sub-idle";
const CWD_m2 = "/tmp/bte-subagent-idle-workdir";

let dataDir_m2: string;
let mockPi_m2: ReturnType<typeof createMockPi_m2>;

// mock pi 官方工厂：前台行为是委托，execute 行为本文件按用例现场 stub（passthrough /
// 模拟 wrapper 转后台），登记链（registry / task-store / exit-watch / notify）全真。
function createMockPi_m2() {
	return {
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		on: vi.fn(),
		appendEntry: vi.fn(),
		events: { emit: vi.fn(), on: vi.fn() },
		sendMessage: vi.fn(),
	};
}

function useConfig(config: Record<string, unknown>): void {
	const dir = mkdtempSync(join(tmpdir(), "bte-subagent-idle-cfg-"));
	agentDirRef.dir = dir;
	const configPath = join(dir, "config", "base-tool-enhance-ext-config.json");
	mkdirSync(join(configPath, ".."), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function subagentEnv(on: boolean): void {
	if (on) process.env.TAIJI_AGENT_SUBAGENT = "1";
	else delete process.env.TAIJI_AGENT_SUBAGENT;
}

function setupFactory() {
	createBashToolDefinitionMock.mockReset();
	officialExecuteMock.mockReset();
	createBashToolDefinitionMock.mockImplementation((cwd: string) => ({
		name: "bash",
		label: "bash",
		description: `official for ${cwd}`,
		promptSnippet: "snippet",
		promptGuidelines: [],
		parameters: { type: "object", properties: {} },
		execute: officialExecuteMock,
	}));
}

async function executeBash(command: string, extra: Record<string, unknown> = {}) {
	const tool = createBashOverrideToolDefinition();
	return tool.execute(
		"call-sub-idle",
		{ command, ...extra },
		undefined,
		undefined,
		{ cwd: CWD_m2, sessionManager: { getSessionId: () => SESSION_ID_m2 } } as never,
	);
}

function resultText(result: unknown): string {
	const content = (result as { content: Array<{ type: string; text?: string }> }).content ?? [];
	return content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

/** 从包装命令串解析三文件路径组（bash-tool prepareForegroundWrap 协议形态）。 */
function parseWrapped(command: string): { taskId: string; log: string; statePath: string; cmdSh: string } {
	const m = command.match(
		/^'[^']+' --idle (\d+) --task-id (bt-\d+-[a-z0-9]{6}) --log '([^']+)' --state-file '([^']+)' -- '([^']+)'$/,
	);
	if (!m) throw new Error(`not a wrapped command: ${command}`);
	return { taskId: m[2]!, log: m[3]!, statePath: m[4]!, cmdSh: m[5]! };
}

/** 真 wrapper 标记行形态（bin/taiji-fg-wrap 退出 printf 同款，含 {task_id:"<id>"} 同现段）。 */
function wrapperMarkerLine(taskId: string, logPath: string): string {
	return (
		`[TAIJI-FG-BG] Command moved to background after 1s without output — still running, NOT finished (no exit code yet). ` +
		`Full log: ${logPath} Check: bash_output {task_id:"${taskId}"}; ` +
		`terminate: bash_kill {task_id:"${taskId}"}. It will notify on completion — DO NOT bash sleep while waiting.`
	);
}

/**
 * 模拟 wrapper 静默满 idleSec 转后台：真跑 fixture（bash -c 写状态文件/log，引号解析
 * 全真），命令进程用本进程 pid（isPidAlive 对自身恒真——确定性存活信号，零长驻子进程），
 * 返回文本携带 wrapper 标记行。C04-F1：wrapper 打印标记行的同一分支写状态文件
 * converted 位——fixture 同步双写（与 bin/taiji-fg-wrap 的 B3 分支同形），父侧判据源
 * 是该位而非 stdout 文本。
 */
function officialSimulatesIdleConversion(): void {
	officialExecuteMock.mockImplementation(async (_id: string, args: { command: string }) => {
		expect(args.command).toContain(resolveFgWrapScriptPath());
		const p = parseWrapped(args.command);
		writeFileSync(
			p.statePath,
			`${JSON.stringify({ pid: process.pid, pidStartTimeSec: Math.floor(Date.now() / 1000), converted: true })}\n`,
			"utf8",
		);
		writeFileSync(p.log, `${wrapperMarkerLine(p.taskId, p.log)}\nconverted command output\n`, "utf8");
		return {
			content: [{ type: "text" as const, text: wrapperMarkerLine(p.taskId, p.log) }],
			details: undefined,
		};
	});
}

function idleBeforeEach(): void {
	setupFactory();
	dataDir_m2 = mkdtempSync(join(tmpdir(), "bte-subagent-idle-data-"));
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir_m2);
	mockPi_m2 = createMockPi_m2();
	refreshPiReference(mockPi_m2 as unknown as ExtensionAPI);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
}

function idleAfterEach(): void {
	// A5 登记链路模块级状态复位（登记的任务 / 守望 timer / pending 引用）
	clearExitWatchesForTest();
	clearTaskStoreForTest();
	resetNotifyForTest();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	subagentEnv(false);
	agentDirRef.dir = "/tmp/bte-fake-agent-dir";
	clearConfigCache();
	vi.restoreAllMocks();
	rmSync(dataDir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

describe("idle-to-background in subagent form (bg-enable 枝，开关表行「idle 转后台（subagent 进程内）」)", () => {
	beforeEach(idleBeforeEach);
	afterEach(idleAfterEach);

	it("静默命令满 idleSec 转 [TAIJI-FG-BG]：标记返回一次 + running 登记 + registry.json + 守望不误判活任务", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: 1 });
		officialSimulatesIdleConversion();

		const result = await executeBash("sleep 20");

		// 结果文本：wrapper 标记原样透传（已打印 → 不重复补标记）
		const text = resultText(result);
		expect(text).toContain("[TAIJI-FG-BG]");
		expect(text).toContain("Full log:");
		expect(text.match(/\[TAIJI-FG-BG\]/g)).toHaveLength(1);
		expect(text).not.toContain("(the wrapper exited without printing its marker)");

		// 登记链：单例表 running + registry.json running 条目 + pending:register emit
		const task = getAllTasks()[0];
		expect(task).toBeDefined();
		expect(task?.state).toBe("running");
		expect(task?.command).toBe("sleep 20");
		expect(countActiveTasks()).toBe(1);
		const entry = readRegistry(getRegistryPath(dataDir_m2, SESSION_ID_m2)).get(task!.taskId);
		expect(entry?.state).toBe("running");
		expect(entry?.pid).toBe(process.pid);
		expect(mockPi_m2.events.emit).toHaveBeenCalledWith(
			"pending:register",
			expect.objectContaining({ id: task!.taskId, type: "bash" }),
		);

		// exit-watch 守望：fake timers 推进一个 tick（2s），活 pid 身份匹配 → 仍在跑，
		// 不误判终态（转后台不杀命令语义；终态只来自真实退出边沿/ESRCH）
		await vi.advanceTimersByTimeAsync(2_000);
		expect(getAllTasks()[0]?.state).toBe("running");
		expect(readRegistry(getRegistryPath(dataDir_m2, SESSION_ID_m2)).get(task!.taskId)?.state).toBe("running");
	});

	it("idleBackgroundSec=null → 官方原生回落（opt-out 在 subagent 形态被尊重，零文件零登记）", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: null });
		officialExecuteMock.mockImplementation(async (_id, args: { command: string }) => ({
			content: [{ type: "text" as const, text: `ran: ${args.command}` }],
			details: undefined,
		}));

		const result = await executeBash("sleep 3");

		const forwarded = officialExecuteMock.mock.calls[0]![1] as { command: string };
		expect(forwarded.command).toBe("sleep 3");
		expect(resultText(result)).toBe("ran: sleep 3");
		const tasksDir = dirname(getRegistryPath(dataDir_m2, SESSION_ID_m2));
		expect(existsSync(tasksDir) ? readdirSync(tasksDir) : []).toEqual([]);
		expect(getAllTasks()).toHaveLength(0);
	});

	it("win32 前置例外保持：subagent 形态 + win32 → 官方原生（platform mock，包装层不启用）", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: 1 });
		officialExecuteMock.mockImplementation(async (_id, args: { command: string }) => ({
			content: [{ type: "text" as const, text: `ran: ${args.command}` }],
			details: undefined,
		}));
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32" });

		try {
			await executeBash("dir");
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}

		const forwarded = officialExecuteMock.mock.calls[0]![1] as { command: string };
		// 命令原文透传（非包装命令串）；win32 排除与进程形态正交
		expect(forwarded.command).toBe("dir");
		expect(forwarded).toMatchObject({ timeout: undefined });
		expect(getAllTasks()).toHaveLength(0);
	});

	it("显式 timeout 在 subagent 形态保持 A3：官方原生带 timeout（超时与转后台互斥）", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: 1 });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });

		await executeBash("sleep 120", { timeout: 5 });

		expect(officialExecuteMock).toHaveBeenCalledWith(
			"call-sub-idle",
			{ command: "sleep 120", timeout: 5 },
			undefined,
			undefined,
			expect.anything(),
		);
		expect(getAllTasks()).toHaveLength(0);
	});
});

describe("idle 转后台登记计入活跃表（并发上限已删除，登记永不拒绝）", () => {
	beforeEach(idleBeforeEach);
	afterEach(idleAfterEach);

	it("已有 running 任务时转后台登记照常受理并计入活跃表", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: 1 });
		officialSimulatesIdleConversion();

		// 预填一个 running 任务（纯内存登记）
		const filler: BackgroundTask = {
			taskId: "bt-1700000000-filler0",
			pid: 4_000_000,
			// 占位任务用长驻命令而非 sleep：G3-1 ③ 的 sleep 轮询拦截会把「活跃可等待任务 +
			// 裸 sleep」拒绝，与本用例要验的登记门语义正交，不能让夹具误触新护栏
			command: "pnpm dev",
			outputFile: join(dataDir_m2, "filler.log"),
			registryPath: getRegistryPath(dataDir_m2, SESSION_ID_m2),
			startedAt: 1,
			state: "running",
			ownerPiPid: process.pid,
			sessionId: SESSION_ID_m2,
		};
		registerSpawnedTask(filler);
		expect(countActiveTasks()).toBe(1);

		const result = await executeBash("sleep 20");

		const text = resultText(result);
		expect(text).toContain("[TAIJI-FG-BG]");
		expect(countActiveTasks()).toBe(2);
		const converted = getAllTasks().find((t) => t.command === "sleep 20");
		expect(converted?.state).toBe("running");
		expect(readRegistry(getRegistryPath(dataDir_m2, SESSION_ID_m2)).get(converted!.taskId)?.state).toBe("running");
	});
});
