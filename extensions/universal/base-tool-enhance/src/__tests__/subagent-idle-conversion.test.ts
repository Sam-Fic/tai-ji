// src/__tests__/subagent-idle-conversion.test.ts —— idle 转后台 subagent 形态单测
// （subagent-bash-bg bg-enable 枝：idle 三元 subagent 项移除后的语义钉）。
//
// 被测行为（设计开关表「idle 转后台（subagent 进程内）」行 + maxConcurrentBackground 行）：
//   1. subagent 形态静默命令走 A5 包装；wrapper 转后台标记返回时按登记链接管
//      （[TAIJI-FG-BG] 结果 + running 登记 + registry.json + exit-watch 守望不误判活任务）
//   2. idleBackgroundSec=null 在 subagent 形态同样回落官方原生（opt-out 不因进程形态失效）
//   3. win32 前置例外保持（包装脚本不支持 Windows，与进程形态正交；platform mock）
//   4. 并发池满时转后台登记不被拒（开关表行 4：拒绝登记 = 标记行已打印而任务不存在 +
//      孤儿进程——spawn 侧上限语义 = spawn 准入，非登记门）
//
// 用例形态判据（TEST-STRATEGY「新写测试判据」）：全部为 mock delegate + fixture pidfile
// 的进程内逻辑（①/② 档）；「命令进程」用本进程 pid（isPidAlive 对自身恒真，确定性
// 存活信号，零子进程 spawn）；时间推进用 fake timers 控制 exit-watch tick，无真实等待窗口。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// mock pi 官方工厂：前台行为是委托，execute 行为本文件按用例现场 stub（passthrough /
// 模拟 wrapper 转后台），登记链（registry / task-store / exit-watch / notify）全真。
const { createBashToolDefinitionMock, officialExecuteMock, agentDirRef } = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
	officialExecuteMock: vi.fn(),
	agentDirRef: { dir: "/tmp/bte-fake-agent-dir" },
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
	getAgentDir: () => agentDirRef.dir,
}));

import { clearConfigCache } from "@zhushanwen/pi-llm-shared";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createBashOverrideToolDefinition, resolveFgWrapScriptPath } from "../bash-tool.ts";
import { clearExitWatchesForTest } from "../background/exit-watch.ts";
import { refreshPiReference, resetNotifyForTest } from "../background/notify.ts";
import { getRegistryPath, readRegistry } from "../background/registry.ts";
import { clearTaskStoreForTest, countActiveTasks, getAllTasks, registerSpawnedTask } from "../background/task-store.ts";
import type { BackgroundTask } from "../background/types.ts";

const SESSION_ID = "sess-sub-idle";
const CWD = "/tmp/bte-subagent-idle-workdir";

let dataDir: string;
let mockPi: ReturnType<typeof createMockPi>;

function createMockPi() {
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

function setupFactory(): void {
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
		{ cwd: CWD, sessionManager: { getSessionId: () => SESSION_ID } } as never,
	);
}

function resultText(result: unknown): string {
	const content = (result as { content: Array<{ type: string; text?: string }> }).content ?? [];
	return content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

/** 从包装命令串解析三文件路径组（bash-tool prepareForegroundWrap 协议形态）。 */
function parseWrapped(command: string): { taskId: string; log: string; pidfile: string; cmdSh: string } {
	const m = command.match(
		/^'[^']+' --idle (\d+) --task-id (bt-\d+-[a-z0-9]{6}) --log '([^']+)' --pidfile '([^']+)' -- '([^']+)'$/,
	);
	if (!m) throw new Error(`not a wrapped command: ${command}`);
	return { taskId: m[2]!, log: m[3]!, pidfile: m[4]!, cmdSh: m[5]! };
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
 * 模拟 wrapper 静默满 idleSec 转后台：真跑 fixture（bash -c 写 pidfile/log，引号解析
 * 全真），命令进程用本进程 pid（isPidAlive 对自身恒真——确定性存活信号，零长驻子进程），
 * 返回文本携带 wrapper 标记行。C04-F1：wrapper 打印标记行的同一分支写 pidfile
 * converted 位——fixture 同步双写（与 bin/taiji-fg-wrap 的 B3 分支同形），父侧判据源
 * 是该位而非 stdout 文本。
 */
function officialSimulatesIdleConversion(): void {
	officialExecuteMock.mockImplementation(async (_id: string, args: { command: string }) => {
		expect(args.command).toContain(resolveFgWrapScriptPath());
		const p = parseWrapped(args.command);
		writeFileSync(
			p.pidfile,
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

beforeEach(() => {
	setupFactory();
	dataDir = mkdtempSync(join(tmpdir(), "bte-subagent-idle-data-"));
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
	mockPi = createMockPi();
	refreshPiReference(mockPi as unknown as ExtensionAPI);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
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
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("idle-to-background in subagent form (bg-enable 枝，开关表行「idle 转后台（subagent 进程内）」)", () => {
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
		const entry = readRegistry(getRegistryPath(dataDir, SESSION_ID)).get(task!.taskId);
		expect(entry?.state).toBe("running");
		expect(entry?.pid).toBe(process.pid);
		expect(mockPi.events.emit).toHaveBeenCalledWith(
			"pending:register",
			expect.objectContaining({ id: task!.taskId, type: "bash" }),
		);

		// exit-watch 守望：fake timers 推进一个 tick（2s），活 pid 身份匹配 → 仍在跑，
		// 不误判终态（转后台不杀命令语义；终态只来自真实退出边沿/ESRCH）
		await vi.advanceTimersByTimeAsync(2_000);
		expect(getAllTasks()[0]?.state).toBe("running");
		expect(readRegistry(getRegistryPath(dataDir, SESSION_ID)).get(task!.taskId)?.state).toBe("running");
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
		const tasksDir = dirname(getRegistryPath(dataDir, SESSION_ID));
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

describe("idle 转后台不过并发门（开关表行「maxConcurrentBackground」列注）", () => {
	it("池满（活跃任务 ≥ 上限）时转后台登记仍受理：拒绝登记 = 标记行已打印而任务不存在", async () => {
		subagentEnv(true);
		useConfig({ idleBackgroundSec: 1, maxConcurrentBackground: 1 });
		officialSimulatesIdleConversion();

		// 预填一个 running 任务占满池（纯内存登记，spawn 侧上限语义已由
		// background-lifecycle 门控组覆盖——此处只验登记门不存在的现行语义）
		const filler: BackgroundTask = {
			taskId: "bt-1700000000-filler0",
			pid: 4_000_000,
			command: "sleep 999",
			outputFile: join(dataDir, "filler.log"),
			registryPath: getRegistryPath(dataDir, SESSION_ID),
			startedAt: 1,
			state: "running",
			ownerPiPid: process.pid,
			sessionId: SESSION_ID,
		};
		registerSpawnedTask(filler);
		expect(countActiveTasks()).toBe(1);

		const result = await executeBash("sleep 20");

		// 池满不拒：转后台登记照常受理（countActiveTasks 2 > max 1）
		const text = resultText(result);
		expect(text).toContain("[TAIJI-FG-BG]");
		expect(countActiveTasks()).toBe(2);
		const converted = getAllTasks().find((t) => t.command === "sleep 20");
		expect(converted?.state).toBe("running");
		expect(readRegistry(getRegistryPath(dataDir, SESSION_ID)).get(converted!.taskId)?.state).toBe("running");
	});
});
