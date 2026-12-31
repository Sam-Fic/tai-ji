// src/__tests__/bash-tool.test.ts —— M1 前台委托回归 + M2 background 分支接入 +
// M4 白名单强制后台（D3/D13）与双模式 timeout 注入 + subagent 形态同语义
// （subagent-bash-bg 事故裁决：D14 静默降级退役，白名单/background 不再区分进程形态）
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// mock pi 官方工厂：前台行为是委托（方案 B），测试断言「透传侧」而非真实 spawn
// 行为——真实行为由 pi 上游保证 + 探针 P2 实测。
const { createBashToolDefinitionMock, officialExecuteMock, agentDirRef } = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
	officialExecuteMock: vi.fn(),
	// 可变 agentDir：M4 配置用例按需切到临时目录写 <agentDir>/config/*.json
	agentDirRef: { dir: "/tmp/bte-fake-agent-dir" },
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
	getAgentDir: () => agentDirRef.dir,
}));

// mock spawn-background：background 分支的生命周期由 background-lifecycle.test.ts
// 真实测，这里只断言「分支路由正确 + 参数传递正确」。resolveBackgroundTimeoutSec
// 镜像真实实现（显式 > 配置默认 > 不限，M4 双参数签名）。
const { spawnBackgroundTaskMock, resolveTimeoutMock, isSubagentMock } = vi.hoisted(() => ({
	spawnBackgroundTaskMock: vi.fn(),
	resolveTimeoutMock: vi.fn((sec: number | undefined, defaultSec?: number) => {
		if (sec === undefined) return defaultSec;
		if (!Number.isFinite(sec) || sec <= 0) {
			throw new Error("Invalid timeout: must be a finite number of seconds");
		}
		return sec;
	}),
	isSubagentMock: vi.fn(() => false),
}));
vi.mock("../background/spawn-background.ts", async (importOriginal) => {
	const orig = await importOriginal<typeof import("../background/spawn-background.ts")>();
	return {
		...orig,
		spawnBackgroundTask: spawnBackgroundTaskMock,
		resolveBackgroundTimeoutSec: resolveTimeoutMock,
	};
});
vi.mock("../background/subagent-guard.ts", () => ({
	isSubagentProcess: isSubagentMock,
}));

import { clearConfigCache } from "@zhushanwen/pi-ext-kit/config";

import { createBashOverrideToolDefinition } from "../bash-tool.ts";
import { clearExitWatchesForTest } from "../background/exit-watch.ts";
import { clearTaskStoreForTest, getAllTasks } from "../background/task-store.ts";
import { resetNotifyForTest } from "../background/notify.ts";

// M4：临时 agentDir 生命周期——写配置用例切 agentDirRef，afterEach 统一还原 + 清缓存
const configTempDirs: string[] = [];

/**
 * 空闲转后台（M1）成为无超时前台命令的默认路径后，任何无超时 execute 都会经 A5 改写
 * （prepareForegroundWrap 落盘 cmd.sh / 收尾清理）——dataDir 全局 stub 到本用例专属
 * tmp，防落盘真实目录；用例内自 stub（background 分支的 /tmp/bte-fake-agent-dir）优先。
 */
let fgDataDir: string;

/** 切到全新临时 agentDir 并写入配置文件（loadBaseToolEnhanceConfig 读时刷新即生效）。 */
function useConfig(config: Record<string, unknown>): void {
	const dir = mkdtempSync(join(tmpdir(), "bte-bashtool-cfg-"));
	configTempDirs.push(dir);
	agentDirRef.dir = dir;
	const configPath = join(dir, "config", "base-tool-enhance-ext-config.json");
	mkdirSync(join(configPath, ".."), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

beforeEach(() => {
	fgDataDir = mkdtempSync(join(tmpdir(), "bte-bashtool-fg-"));
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", fgDataDir);
});

afterEach(() => {
	for (const dir of configTempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
	agentDirRef.dir = "/tmp/bte-fake-agent-dir";
	// A5 改写/登记链路的模块级状态复位（走 A5 的用例可能登记任务/挂守望）
	clearExitWatchesForTest();
	clearTaskStoreForTest();
	resetNotifyForTest();
	expect(getAllTasks()).toHaveLength(0);
	rmSync(fgDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	clearConfigCache();
	// background 分支的 dataDir 来源是 env（resolveTaijiDataDir），逐用例 stub 后在此还原
	vi.unstubAllEnvs();
});

function createOfficialFactoryResult(cwd: string) {
	return {
		name: "bash",
		label: "bash",
		description: `official description for ${cwd}`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: ["You can inspect PI_* environment variables for current model and session details."],
		parameters: { type: "object", properties: {} },
		execute: officialExecuteMock,
	};
}

function setupFactory() {
	createBashToolDefinitionMock.mockReset();
	officialExecuteMock.mockReset();
	spawnBackgroundTaskMock.mockReset();
	resolveTimeoutMock.mockClear();
	isSubagentMock.mockReset();
	isSubagentMock.mockReturnValue(false);
	resolveTimeoutMock.mockImplementation((sec: number | undefined, defaultSec?: number) => {
		if (sec === undefined) return defaultSec;
		if (!Number.isFinite(sec) || sec <= 0) {
			throw new Error("Invalid timeout: must be a finite number of seconds");
		}
		return sec;
	});
	createBashToolDefinitionMock.mockImplementation((_cwd: string) => createOfficialFactoryResult(_cwd));
}

const CWD = "/tmp/bte-workdir";

function createCtx() {
	return { cwd: CWD, sessionManager: { getSessionId: () => "sess-1" } };
}

describe("createBashOverrideToolDefinition", () => {
	it("overrides the builtin bash tool by name and passes through official label", () => {
		setupFactory();
		const tool = createBashOverrideToolDefinition();
		expect(tool.name).toBe("bash");
		expect(tool.label).toBe("bash");
	});

	it("extends the official schema with optional background (command required, timeout/background optional)", () => {
		setupFactory();
		const tool = createBashOverrideToolDefinition();
		// typebox JSON Schema 形态：Optional 键不进 required
		expect(tool.parameters.type).toBe("object");
		const params = tool.parameters as unknown as {
			required: string[];
			properties: Record<string, { type: string }>;
		};
		expect(params.required).toEqual(["command"]);
		expect(params.properties.command?.type).toBe("string");
		expect(params.properties.timeout?.type).toBe("number");
		expect(params.properties.background?.type).toBe("boolean");
	});

	it("rewrites description to cover background usage (task_id / bash_output / bash_kill / whitelist / timeout)", () => {
		setupFactory();
		const tool = createBashOverrideToolDefinition();
		expect(tool.description).not.toContain("official description");
		expect(tool.description).toContain("background: true");
		expect(tool.description).toContain("task_id");
		expect(tool.description).toContain("bash_output");
		expect(tool.description).toContain("bash_kill");
		// 白名单自动转后台 + timeout 显式值被尊重（除白名单强转后台例外）
		expect(tool.description).toContain("whitelist");
		expect(tool.description).toContain("timeout in seconds");
		// 自动通知契约（"DO NOT bash sleep" 统一话术是 background-bash-notify 主线主张——
		// 实测大量 agent bash sleep 空等后加的硬契约，删改必须红灯）
		expect(tool.description).toContain("Completion is auto-notified");
		expect(tool.description).toContain("DO NOT bash sleep");
	});

	it("description covers the idle-to-background mechanism (M1: no-timeout default, marker ≠ completion, G8 mitigation)", () => {
		setupFactory();
		const tool = createBashOverrideToolDefinition();
		// 机制段存在（设了超时不转后台 / 未设静默 600s 可配 / 标记非完成无退出码）
		expect(tool.description).toContain("Idle-to-background");
		expect(tool.description).toContain("NO timeout");
		expect(tool.description).toContain("600s (configurable)");
		expect(tool.description).toContain("NOT completion");
		expect(tool.description).toContain("no exit code yet");
		// 先查输出再决策 + 勿空等轮询（DO NOT bash sleep 同款约束）
		expect(tool.description).toContain("Read the captured output");
		expect(tool.description).toContain("DO NOT bash sleep or busy-wait");
		// G8 零成本缓解：持续输出/无限循环类命令引导自带 timeout 或显式 background
		expect(tool.description).toContain("while loops");
		expect(tool.description).toContain("pass an explicit timeout");
	});

	it("passes through official promptSnippet/promptGuidelines (system-prompt parity)", () => {
		setupFactory();
		const tool = createBashOverrideToolDefinition();
		expect(tool.promptSnippet).toBe("Execute bash commands (ls, grep, find, etc.)");
		expect(tool.promptGuidelines).toEqual([
			"You can inspect PI_* environment variables for current model and session details.",
		]);
	});

	it("passes through official renderCall/renderResult (TUI render parity, pi 0.84.1 fields)", () => {
		setupFactory();
		const renderCall = vi.fn();
		const renderResult = vi.fn();
		createBashToolDefinitionMock.mockImplementation(() => ({
			...createOfficialFactoryResult("render-probe"),
			renderCall,
			renderResult,
		}));
		const tool = createBashOverrideToolDefinition();
		// 引用级相等证明 delegate 的 render 闭包原样透传（未覆写未丢弃）——官方
		// renderCall（命令格式化）/ renderResult（elapsed 计时/富结果组件）是 TUI
		// 渲染范围，独立 pi 用户安装本包后不降级为通用组件
		expect(tool.renderCall).toBe(renderCall);
		expect(tool.renderResult).toBe(renderResult);
	});

	it("delegates execute to the official factory execute with recognized fields only (background stripped)", async () => {
		setupFactory();
		const expectedResult = { content: [{ type: "text" as const, text: "hi" }], details: undefined };
		officialExecuteMock.mockResolvedValue(expectedResult);

		const tool = createBashOverrideToolDefinition();
		const ctx = createCtx();
		const signal = new AbortController().signal;
		const onUpdate = vi.fn();

		const result = await tool.execute(
			"call-1",
			{ command: "echo hi", timeout: 30 },
			signal,
			onUpdate,
			ctx as never,
		);

		// 前台委托：全部参数透传，返回值透传；background 是本包增量字段，不进官方入参
		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
		expect(officialExecuteMock).toHaveBeenCalledWith(
			"call-1",
			{ command: "echo hi", timeout: 30 },
			signal,
			onUpdate,
			ctx,
		);
		expect(result).toBe(expectedResult);
		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
	});

	it("delegates without timeout when absent (undefined preserved; idle-to-background disabled)", async () => {
		// M1 语义变更：无超时默认走 A5 包装（injector-foreground-branch.test.ts 承载）；
		// 本用例保留「timeout undefined 透传」的 D4 语义断言——机制关闭（N3）时回归现状
		setupFactory();
		useConfig({ idleBackgroundSec: null });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();

		await tool.execute("call-2", { command: "ls" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledWith(
			"call-2",
			{ command: "ls", timeout: undefined },
			undefined,
			undefined,
			expect.anything(),
		);
	});

	it("builds the delegate with ctx.cwd (authoritative) and caches per cwd", async () => {
		setupFactory();
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();

		// load 时刻初始 delegate 用 process.cwd()
		expect(createBashToolDefinitionMock).toHaveBeenCalledTimes(1);
		expect(createBashToolDefinitionMock).toHaveBeenCalledWith(process.cwd());

		// execute 的 ctx.cwd 与缓存不一致 → 以 ctx.cwd 重建（无超时 → A5 包装路径，
		// ctx 需含 sessionManager；只断言工厂重建次数，与 session id 无关）
		await tool.execute("c1", { command: "ls" }, undefined, undefined, {
			cwd: "/tmp/alt",
			sessionManager: { getSessionId: () => "sess-cwd-1" },
		} as never);
		expect(createBashToolDefinitionMock).toHaveBeenCalledWith("/tmp/alt");
		expect(createBashToolDefinitionMock).toHaveBeenCalledTimes(2);

		// 同 cwd 复用缓存（不再新建）
		await tool.execute("c2", { command: "ls" }, undefined, undefined, {
			cwd: "/tmp/alt",
			sessionManager: { getSessionId: () => "sess-cwd-2" },
		} as never);
		expect(createBashToolDefinitionMock).toHaveBeenCalledTimes(2);

		// cwd 再变 → 重建
		await tool.execute("c3", { command: "ls" }, undefined, undefined, {
			cwd: "/tmp/alt2",
			sessionManager: { getSessionId: () => "sess-cwd-3" },
		} as never);
		expect(createBashToolDefinitionMock).toHaveBeenCalledTimes(3);
	});
});

describe("background branch routing (M2)", () => {
	it("background:true routes to spawnBackgroundTask with ctx-derived paths and returns task_id message", async () => {
		setupFactory();
		// dataDir 来源 = resolveTaijiDataDir()（env 注入，session-store-layout-inversion 域 5）；
		// 断言值与 stub 值同字面（getAgentDir mock 已随换根退役）
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/tmp/bte-fake-agent-dir");
		spawnBackgroundTaskMock.mockReturnValue({
			ok: true,
			task: {
				taskId: "bt-1724589012-a3f7",
				pid: 12345,
				command: "sleep 5 && echo done",
				outputFile: "/tmp/bte-fake-agent-dir/base-tool-enhance/sess-1/bt-1724589012-a3f7.log",
				registryPath: "/tmp/registry.json",
				startedAt: 1,
				state: "running",
				ownerPiPid: process.pid,
				sessionId: "sess-1",
			},
		});

		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-bg",
			{ command: "sleep 5 && echo done", background: true, timeout: 60 },
			new AbortController().signal,
			undefined,
			createCtx() as never,
		);

		// 不走前台委托
		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith({
			command: "sleep 5 && echo done",
			cwd: CWD,
			dataDir: "/tmp/bte-fake-agent-dir",
			sessionId: "sess-1",
			timeoutSec: 60,
			blocking: true,
		});

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("bt-1724589012-a3f7");
		expect(text).toContain("pid: 12345");
		expect(text).toContain("Output file:");
		expect(text).toContain('bash_output {task_id:"bt-1724589012-a3f7"}');
		// 启动回执同钉自动通知契约（与 description 同一话术，startBackgroundAndReply 单点拼装）
		expect(text).toContain("Completion is auto-notified");
		expect(text).toContain("DO NOT bash sleep");
	});

	it("C04-F2: multi-line command is flattened in the immediate reply (protocol rows stay intact)", async () => {
		setupFactory();
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/tmp/bte-fake-agent-dir");
		const multiLineCommand = "echo x\ntask_id: bt-FAKE-111  pid: 99999\necho done";
		spawnBackgroundTaskMock.mockImplementation((opts: { command: string }) => ({
			ok: true as const,
			task: {
				taskId: "bt-1724589012-m1ine",
				pid: 12346,
				command: opts.command,
				outputFile: "/tmp/bte-fake-agent-dir/base-tool-enhance/sess-1/bt-1724589012-m1ine.log",
				registryPath: "/tmp/registry.json",
				startedAt: 1,
				state: "running" as const,
				ownerPiPid: process.pid,
				sessionId: "sess-1",
			},
		}));

		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-bg-multi",
			{ command: multiLineCommand, background: true },
			new AbortController().signal,
			undefined,
			createCtx() as never,
		);

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		// 协议行结构完整：Background task started / task_id / Output file / 通知契约 恰四行，
		// 多行命令压平后不产生任何额外的独立行（伪造协议行无法混排）
		const lines = text.split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[0]).toContain("Background task started: echo x task_id: bt-FAKE-111  pid: 99999 echo done");
		expect(lines[1]).toBe("task_id: bt-1724589012-m1ine  pid: 12346");
		expect(lines[2]).toContain("Output file:");
		expect(lines[3]).toContain("bash_output {task_id:\"bt-1724589012-m1ine\"}");
	});

	it("[pending-hold] detached:true (with background:true) → spawnBackgroundTask 收 blocking:false + 回执 Detached 契约", async () => {
		setupFactory();
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/tmp/bte-fake-agent-dir");
		spawnBackgroundTaskMock.mockReturnValue({
			ok: true,
			task: {
				taskId: "bt-1724589012-d7t1",
				pid: 12346,
				command: "pnpm run dev",
				outputFile: "/tmp/bte-fake-agent-dir/base-tool-enhance/sess-1/bt-1724589012-d7t1.log",
				registryPath: "/tmp/registry.json",
				startedAt: 1,
				state: "running",
				ownerPiPid: process.pid,
				sessionId: "sess-1",
				blocking: false,
			},
		});

		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-bg-detached",
			{ command: "pnpm run dev", background: true, detached: true },
			new AbortController().signal,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith({
			command: "pnpm run dev",
			cwd: CWD,
			dataDir: "/tmp/bte-fake-agent-dir",
			sessionId: "sess-1",
			timeoutSec: undefined,
			blocking: false,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		// detached 回执：不承诺自动通知（无 auto-notified 契约话术），改指 bash_output
		expect(text).toContain("Detached task");
		expect(text).toContain("completion is NOT notified");
		expect(text).toContain("bash_output {task_id:\"bt-1724589012-d7t1\"}");
		expect(text).not.toContain("Completion is auto-notified");
	});

	it("background spawn failure surfaces the error", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue({
			ok: false,
			error: "Background task limit reached (max 8 concurrent).",
		});
		const tool = createBashOverrideToolDefinition();
		await expect(
			tool.execute("call-bg-err", { command: "x", background: true }, undefined, undefined, createCtx() as never),
		).rejects.toThrow(/limit reached/);
	});

	// subagent-bash-bg 事故裁决（D14 静默降级退役）：subagent 形态显式 background:true
	// 与主进程同语义——立即返回后台启动回执，不再静默降级为无超时前台同步等待
	it("subagent process: explicit background:true routes to background branch (same semantics as main)", async () => {
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/tmp/bte-fake-agent-dir");
		spawnBackgroundTaskMock.mockReturnValue({
			ok: true,
			task: {
				taskId: "bt-1724589012-a3f7",
				pid: 12345,
				command: "sleep 5 && echo done",
				outputFile: "/tmp/bte-fake-agent-dir/base-tool-enhance/sess-1/bt-1724589012-a3f7.log",
				registryPath: "/tmp/registry.json",
				startedAt: 1,
				state: "running",
				ownerPiPid: process.pid,
				sessionId: "sess-1",
			},
		});

		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-sub-bg",
			{ command: "sleep 5 && echo done", background: true },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("bt-1724589012-a3f7");
		expect(text).toContain("pid: 12345");
		expect(text).toContain("Output file:");
		expect(text).not.toContain("Forced to background");
	});
});

// ──────────────────────── M4：白名单强制后台 + timeout 注入 ────────────────────────

function makeSpawnedTask(command: string) {
	return {
		ok: true as const,
		task: {
			taskId: "bt-1724589012-ffff",
			pid: 4242,
			command,
			outputFile: "/tmp/bte-fake-agent-dir/base-tool-enhance/sess-1/bt-1724589012-ffff.log",
			registryPath: "/tmp/registry.json",
			startedAt: 1,
			state: "running" as const,
			ownerPiPid: process.pid,
			sessionId: "sess-1",
		},
	};
}

function resultText(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
	return content[0]?.type === "text" ? (content[0].text ?? "") : "";
}

describe("whitelist force-background routing (M4, D3/D13)", () => {
	it("force-test 命中（background 缺省）→ 强制后台，result 注明 pattern 命中", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("call-f1", { command: "npm test" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		// [pending-hold] test 组命中 = 要结果的命令 → blocking（引擎收割门计数）
		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ blocking: true }));
		const text = resultText(result);
		expect(text).toContain("task_id: bt-1724589012-ffff");
		expect(text).toContain("Forced to background");
		expect(text).toContain("matched force-background whitelist pattern 'test' (npm test)");
		// 未带显式 timeout 时无「忽略」注记
		expect(text).not.toContain("Ignored explicit timeout");
	});

	it("[pending-hold] 内置 longrun 组命中（pnpm run dev）→ detached：blocking:false + 回执注记", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockImplementation((opts: { command: string; blocking?: boolean }) => ({
			ok: true as const,
			task: {
				taskId: "bt-1724589012-1rng",
				pid: 12347,
				command: opts.command,
				outputFile: "/tmp/out/bt-1724589012-1rng.log",
				registryPath: "/tmp/registry.json",
				startedAt: 1,
				state: "running" as const,
				ownerPiPid: process.pid,
				sessionId: "sess-1",
				blocking: opts.blocking,
			},
		}));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("call-f-longrun", { command: "pnpm run dev" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		// longrun 组（无自然退出点，完成无人等）→ detached：不进 pending 体系、不阻塞收割
		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ blocking: false }));
		const text = resultText(result);
		expect(text).toContain("Detached (longrun)");
		expect(text).toContain("Detached task");
		expect(text).not.toContain("Completion is auto-notified");
	});

	it("D3：白名单命中无视显式 background:false", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npx vitest run"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-f2",
			{ command: "npx vitest run", background: false },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(resultText(result)).toContain("Forced to background");
	});

	it("D13：命中时忽略 LLM 显式 timeout（无配置默认 → 不限）且 result 注明", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-f3",
			{ command: "npm test", timeout: 120 },
			undefined,
			undefined,
			createCtx() as never,
		);

		// 显式 120 被忽略、无配置默认 → timeoutSec undefined（不限）
		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: undefined }));
		const text = resultText(result);
		expect(text).toContain("Ignored explicit timeout 120s");
		expect(text).toContain("unlimited");
	});

	it("D13 + 配置默认：忽略显式 120，取 backgroundTimeoutSeconds=300 并注明", async () => {
		setupFactory();
		useConfig({ backgroundTimeoutSeconds: 300 });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-f4",
			{ command: "npm test", timeout: 120 },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: 300 }));
		const text = resultText(result);
		expect(text).toContain("Ignored explicit timeout 120s");
		expect(text).toContain("300s (config default)");
	});

	it("disableBuiltinForcePatterns:true → 白名单不命中，走前台委托", async () => {
		setupFactory();
		useConfig({ disableBuiltinForcePatterns: true });
		officialExecuteMock.mockResolvedValue({ content: [{ type: "text", text: "fg" }], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("call-f5", { command: "npm test" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("用户正则命中 → 强制后台且 result 引用用户 pattern 字面量", async () => {
		setupFactory();
		useConfig({ disableBuiltinForcePatterns: true, forceBackgroundPatterns: ["sleep \\d+"] });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 999"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("call-f6", { command: "sleep 999" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(resultText(result)).toContain("matched force-background whitelist user pattern 'sleep \\d+'");
	});

	it("非命中 + 显式 background:true → 正常显式后台分支（非 forced 注记）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-f7",
			{ command: "sleep 5", background: true },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		const text = resultText(result);
		expect(text).toContain("task_id: bt-1724589012-ffff");
		expect(text).not.toContain("Forced to background");
	});

	// subagent 形态白名单命中 → 强制后台（与主进程同语义，D14 白名单降级退役）
	it("subagent 形态白名单命中 → 强制后台 + 忽略显式 timeout", async () => {
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"call-f8",
			{ command: "npm test", background: true, timeout: 120 },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		const text = resultText(result);
		expect(text).toContain("Forced to background");
		expect(text).toContain("task_id: bt-1724589012-ffff");
		// 显式 timeout 忽略文案在 subagent 形态同样在场（无配置默认 → 不限）
		expect(text).toContain("Ignored explicit timeout 120s");
		expect(text).toContain("unlimited");
	});
});

describe("timeout injection dual-mode (M4, 优先级 LLM 显式 > 配置默认 > 不限)", () => {
	it("前台：未填 timeout + foregroundTimeoutSeconds=42 → 注入官方委托", async () => {
		setupFactory();
		useConfig({ foregroundTimeoutSeconds: 42 });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t1", { command: "ls" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledWith("t1", { command: "ls", timeout: 42 }, undefined, undefined, expect.anything());
	});

	// subagent 形态后台 timeout 与主进程同优先级（显式 > 配置默认 > 不限）
	it("subagent：background:true 显式 9 优先于配置默认 45", async () => {
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		useConfig({ backgroundTimeoutSeconds: 45 });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-sub-bg-1",
			{ command: "sleep 5", background: true, timeout: 9 },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: 9 }));
		expect(officialExecuteMock).not.toHaveBeenCalled();
	});

	it("subagent：background:true 未填 timeout + 配置默认 45 → 注入 spawn", async () => {
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		useConfig({ backgroundTimeoutSeconds: 45 });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-sub-bg-2",
			{ command: "sleep 5", background: true },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: 45 }));
	});

	it("subagent × G3：前台 timeout 注入与进程形态正交（无 background + 未填 → 配置默认照常注入）", async () => {
		// 锁行为：前台注入路径不区分进程形态（bash-tool.ts G3 语义保留）——subagent
		// 内长命令仍受全局前台默认超时挂死保护
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		useConfig({ foregroundTimeoutSeconds: 42 });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-sub-fg",
			{ command: "sleep 30" },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).toHaveBeenCalledWith(
			"t-sub-fg",
			{ command: "sleep 30", timeout: 42 },
			undefined,
			undefined,
			expect.anything(),
		);
	});

	// subagent-bash-bg 裁决（idle 半句退役）：subagent 形态无超时白名单未命中 →
	// A5 包装（与主进程同语义），不再三元短路官方原生
	it("subagent idle 与主进程同语义：无超时白名单未命中 → A5 包装命令串（idle 三元 subagent 项已移除）", async () => {
		setupFactory();
		isSubagentMock.mockReturnValue(true);
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-sub-a6",
			{ command: "ls" },
			undefined,
			undefined,
			createCtx() as never,
		);

		// 包装形态：delegate 收到 wrapper 命令串（非原文），--idle 取默认 600；
		// 收尾无标记无转换状态文件 → B2 清理零登记
		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		const wrapped = (officialExecuteMock.mock.calls[0]![1] as { command: string }).command;
		expect(wrapped).toContain("taiji-fg-wrap");
		expect(wrapped).toContain("--idle 600");
		expect(wrapped).toContain("--task-id bt-");
		expect(getAllTasks()).toHaveLength(0);
	});

	it("前台：显式 7 优先于配置默认 42", async () => {
		setupFactory();
		useConfig({ foregroundTimeoutSeconds: 42 });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t2", { command: "ls", timeout: 7 }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledWith("t2", { command: "ls", timeout: 7 }, undefined, undefined, expect.anything());
	});

	it("前台：均未配置 → 不注入（idle 关闭时 timeout undefined = pi 原生不限时，D4）", async () => {
		// M1 语义变更：无超时默认走 A5 包装（timeout 同为 undefined 透传）——本用例在
		// 机制关闭形态下保留「不注入」断言；A5 形态断言见 injector-foreground-branch
		setupFactory();
		useConfig({ idleBackgroundSec: null });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t3", { command: "ls" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledWith("t3", { command: "ls", timeout: undefined }, undefined, undefined, expect.anything());
	});

	it("后台：未填 timeout + backgroundTimeoutSeconds=45 → 注入 spawn", async () => {
		setupFactory();
		useConfig({ backgroundTimeoutSeconds: 45 });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t4", { command: "sleep 5", background: true }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: 45 }));
	});

	it("后台：显式 9 优先于配置默认 45", async () => {
		setupFactory();
		useConfig({ backgroundTimeoutSeconds: 45 });
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t5", { command: "sleep 5", background: true, timeout: 9 }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: 9 }));
	});

	it("后台：均未配置 → 不限（timeoutSec undefined）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t6", { command: "sleep 5", background: true }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutSec: undefined }));
	});

	it("后台 spawn 不再传并发上限（maxConcurrentBackground 已删除）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("sleep 5"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t7", { command: "sleep 5", background: true }, undefined, undefined, createCtx() as never);

		const callArg = spawnBackgroundTaskMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
		expect(callArg).toBeDefined();
		expect(callArg).not.toHaveProperty("maxConcurrent");
	});

});

// ───────────── G3-1 护栏接线（execute 级误伤矩阵）─────────────
// 三个子模块（force-patterns 单文件排除 / 项目级配置、log-retention、sleep-poll-guard）
// 各有纯函数单测；本组只锁「接线」：execute 入口的分支顺序、拒绝回执形态、B2 保留落盘。
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { registerSpawnedTask } from "../background/task-store.ts";

/** 本 worktree 根（含 .git 文件 + configs/base-tool-enhance.json）：项目级配置经真实文件加载。 */
const WORKTREE_ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
/** 必然不存在的 pid（远大于各平台 pid 上限，kill -0 恒 ESRCH）：B2 形态的死进程。 */
const DEAD_PID = 999999999;

function createCtxAt(cwd: string) {
	return { cwd, sessionManager: { getSessionId: () => "sess-1" } };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

/**
 * 官方 execute 桩：按包装命令串里的 --state-file / --log 路径写「pid 已死、未转换」状态文件
 * 与日志文件（真实场景由 wrapper 写；B2 正常完成形态）。
 */
function officialExecuteWritesDeadState() {
	officialExecuteMock.mockImplementation(async (_id: string, args: { command: string }) => {
		const statePath = /--state-file '([^']+)'/.exec(args.command)?.[1];
		if (statePath !== undefined) {
			writeFileSync(statePath, JSON.stringify({ pid: DEAD_PID, pidStartTimeSec: 0 }), "utf8");
		}
		const logPath = /--log '([^']+)'/.exec(args.command)?.[1];
		if (logPath !== undefined) writeFileSync(logPath, "full output\n", "utf8");
		return { content: [{ type: "text", text: "ok" }], details: undefined };
	});
}

function tasksDirEntries(): string[] {
	const dir = join(fgDataDir, "ext-sessions", "sess-1", "background-tasks");
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

describe("G3-1 护栏接线：白名单 / 项目配置 / 截断管道 / sleep 轮询 / 日志保留", () => {
	it("单文件测试运行留在前台（内置条目命中后被必选后置谓词放行）", async () => {
		setupFactory();
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-single", { command: "npx vitest run src/foo.test.ts" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("项目级白名单经真实 configs/base-tool-enhance.json 生效：quality-gates.mjs 转后台", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("node scripts/quality-gates.mjs --base main"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-g31-project",
			{ command: "node scripts/quality-gates.mjs --base main" },
			undefined,
			undefined,
			createCtxAt(WORKTREE_ROOT) as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(officialExecuteMock).not.toHaveBeenCalled();
	});

	it("项目级白名单：tree-plant.mjs 无子命令（静态门，秒级）留在前台", async () => {
		setupFactory();
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-project-miss", { command: "node tree-plant.mjs gates" }, undefined, undefined, createCtxAt(WORKTREE_ROOT) as never);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("强制后台路径拒绝尾随截断管道（零执行返错 + 一步替代）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("pnpm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-pipe", { command: "pnpm test | tail -20" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
		const text = textOf(result);
		expect(text).toContain("Refused");
		expect(text).toContain("WITHOUT the pipe");
	});

	it("强制后台路径放行带 tee 落盘的管道（完整输出已有持久化面）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("pnpm test"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-tee", { command: "pnpm test | tee out.log | tail -5" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
	});

	it("sleep 轮询拦截：无可等待活跃任务时裸 sleep 放行", async () => {
		setupFactory();
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-sleep-ok", { command: "sleep 30" }, undefined, undefined, createCtx() as never);

		expect(result.isError).toBeUndefined();
		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("sleep 轮询拦截：本会话有活跃后台任务时裸 sleep 拒绝（不执行、给替代动作）", async () => {
		setupFactory();
		registerSpawnedTask({ ...makeSpawnedTask("npm run build").task });
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-sleep-no", { command: "sleep 30" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).not.toHaveBeenCalled();
		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
		const text = textOf(result);
		expect(text).toContain("End this turn");
		expect(text).toContain("bash_output");
		expect(text).toContain("bt-1724589012-ffff");
		expect(text).toContain("collect_results");
	});

	it("sleep 轮询拦截：dev server（builtin-longrun）活跃不算可等待任务", async () => {
		setupFactory();
		registerSpawnedTask({ ...makeSpawnedTask("pnpm dev").task });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-sleep-dev", { command: "sleep 30" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("[pending-hold] sleep 轮询拦截：显式 detached 任务（blocking:false）不算可等待——任意命令形态均排除", async () => {
		setupFactory();
		// 自定义服务命令不命中内置 longrun 正则——blocking 字段是权威判据
		const task = makeSpawnedTask("python server.py").task as { blocking?: boolean };
		task.blocking = false;
		registerSpawnedTask(task);
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-sleep-detached", { command: "sleep 30" }, undefined, undefined, createCtx() as never);

		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("[pending-hold] sleep 轮询拦截：blocking 任务在册仍拒绝 sleep 轮询（过滤只放行 detached）", async () => {
		setupFactory();
		const task = makeSpawnedTask("pnpm test") as { task: { blocking?: boolean } };
		task.task.blocking = true;
		registerSpawnedTask(task.task);
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-sleep-blocking", { command: "sleep 30" }, undefined, undefined, createCtx() as never);

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(text).toContain("Rejected");
	});

	it("sleep 轮询拦截：读其他文件的就绪循环放行", async () => {
		setupFactory();
		registerSpawnedTask({ ...makeSpawnedTask("npm run build").task });
		officialExecuteMock.mockResolvedValue({ content: [], details: undefined });
		const tool = createBashOverrideToolDefinition();
		await tool.execute(
			"t-g31-ready",
			{ command: "for i in $(seq 30); do sleep 1; grep -q READY /tmp/srv.log && break; done" },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(officialExecuteMock).toHaveBeenCalledTimes(1);
	});

	it("sleep 轮询拦截：轮询本会话后台任务日志的循环拒绝", async () => {
		setupFactory();
		registerSpawnedTask({ ...makeSpawnedTask("npm run build").task });
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"t-g31-poll",
			{ command: "while true; do sleep 5; tail -n 5 background-tasks/bt-1.log; done" },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
	});

	it("B2 截断管道且未 tee：保留 <taskId>.log 并在回执附路径，其余两件照删、零登记", async () => {
		setupFactory();
		officialExecuteWritesDeadState();
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-retain", { command: "echo hi | tail -1" }, undefined, undefined, createCtx() as never);

		const text = textOf(result);
		expect(text).toContain("Output log retained:");
		const retained = /Output log retained: (\S+\.log)/.exec(text)?.[1];
		expect(retained).toBeDefined();
		expect(existsSync(retained!)).toBe(true);
		expect(readFileSync(retained!, "utf8")).toBe("full output\n");
		expect(tasksDirEntries()).toEqual([retained!.split("/").pop()]);
		expect(getAllTasks()).toHaveLength(0);
	});

	it("B2 无截断管道：三文件照旧全清，回执不附路径", async () => {
		setupFactory();
		officialExecuteWritesDeadState();
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-clean", { command: "echo hi" }, undefined, undefined, createCtx() as never);

		expect(textOf(result)).toBe("ok");
		expect(tasksDirEntries()).toEqual([]);
	});

	it("B2 带 tee 落盘：不保留日志", async () => {
		setupFactory();
		officialExecuteWritesDeadState();
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute("t-g31-tee-clean", { command: "echo hi | tee out.log | tail -1" }, undefined, undefined, createCtx() as never);

		expect(textOf(result)).toBe("ok");
		expect(tasksDirEntries()).toEqual([]);
	});
});

describe("G3-1 护栏接线：审查修复回归", () => {
	it("强制后台路径不把 || 控制符当截断管道（合法回退分支照常转后台）", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("pnpm test"));
		const tool = createBashOverrideToolDefinition();
		const result = await tool.execute(
			"t-g31-orpipe",
			{ command: "pnpm test || grep error /tmp/x.log" },
			undefined,
			undefined,
			createCtx() as never,
		);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(result.isError).toBeUndefined();
	});

	it("单文件谓词只看命中段：全量套件 + 另一段 cat 测试文件仍转后台", async () => {
		setupFactory();
		spawnBackgroundTaskMock.mockReturnValue(makeSpawnedTask("npx vitest run"));
		const tool = createBashOverrideToolDefinition();
		await tool.execute("t-g31-seg", { command: "npx vitest run && cat src/foo.test.ts" }, undefined, undefined, createCtx() as never);

		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(officialExecuteMock).not.toHaveBeenCalled();
	});
});
