// src/__tests__/reap-stale-task-logs.test.ts —— reapStaleTaskLogs 接线契约（C-ext-05）
//
// reapStaleTaskLogs（bash-tool.ts）是 session_start（index.ts）与「建新前台日志前」
// （bash-tool.ts runWrappedForegroundExecute）两个事件边沿共用的残留 .log 清理接线，
// 本分支唯一的破坏性 fs unlink 路径。保护集回归时它会静默误删他进程活跃日志（无
// 回执、无人报错）——本文件锁定保护集并集契约（2026-12-13 dev-merge-gates
// branch-review dmg-r1-3 补测试）：
//
//   保护集 = 本进程内存非终态任务 outputFile ∪ registry 非终态条目 outputFile（跨进程）
//
// 回归形态 ↔ 断言对应：
//   - 保护集只算内存表（漏并集 registry 侧）→ 「registry 非终态保护」用例红
//   - 误把终态条目纳入保护集 → 「registry 终态不保护」用例红
//   - registry 不可读时按空表视图继续删 → 「不可读零删除」用例红
//   - session_start 接线断开（清理不再触发）→ 「session_start 边沿」用例红
//
// 时间纪律（ADR-0190）：reapStaleTaskLogs 内部 now = Date.now()（调用点事件边沿取墙
// 钟，不可注入）——测试用 utimesSync 把夹具 mtime 钉在真实墙钟 -8 天（超 LOG_MAX_AGE_MS
// 的 7 天保留期）与 +0 天两侧，无任何真实等待窗口。
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock, officialBashFactoryMock, reconcileMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	officialBashFactoryMock: vi.fn(),
	reconcileMock: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: officialBashFactoryMock,
}));
vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
}));
// 对账维护链 spy（session_start handler 的另一半；本文件只断言清理链，对账编排面
// 归 maintenance-once.test.ts）
vi.mock("../background/pending-reconcile.ts", () => ({
	reconcilePendingEntries: reconcileMock,
}));

import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";

import {
	clearTaskStoreForTest,
	registerSpawnedTask,
} from "../background/task-store.ts";
import { writeRegistryEntry } from "../background/registry.ts";
import type { BackgroundTaskState, RegistryEntry } from "../background/types.ts";
// 直调真实实现（不经 mock）——保护集契约本体；session_start 边沿用例经 index.ts
// handler 触发同一实现（接线存在性断言）
import { reapStaleTaskLogs } from "../bash-tool.ts";
import baseToolEnhanceExtension from "../index.ts";

const SID = "sid-reapwiring";
const OTHER_PI_PID = 999_999; // 模拟「同 session 目录的另一 pi 进程」（桌面附着形态）
const AGED_OFFSET_MS = 8 * 24 * 60 * 60 * 1000; // 8 天前 > LOG_MAX_AGE_MS（7 天）

let dataDir = "";

function freshDir(): { tasksDir: string; registryPath: string } {
	dataDir = mkdtempSync(join(tmpdir(), "bte-reap-wiring-"));
	const tasksDir = join(dataDir, "ext-sessions", SID, "background-tasks");
	mkdirSync(tasksDir, { recursive: true });
	return { tasksDir, registryPath: join(tasksDir, "registry.json") };
}

function createLog(tasksDir: string, name: string, mtimeMs: number): string {
	const path = join(tasksDir, name);
	writeFileSync(path, "log body\n", "utf8");
	utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
	return path;
}

function agedLog(tasksDir: string, name: string): string {
	return createLog(tasksDir, name, Date.now() - AGED_OFFSET_MS);
}

function freshLog(tasksDir: string, name: string): string {
	return createLog(tasksDir, name, Date.now());
}

/** 内存单例表注入（Source ① 侧：本进程 spawn 形态，与 spawn-background 登记同构）。 */
function spawnInMemoryTask(registryPath: string, taskId: string, outputFile: string, state: BackgroundTaskState): void {
	registerSpawnedTask({
		taskId,
		pid: 900_001,
		command: `cmd ${taskId}`,
		outputFile,
		registryPath,
		startedAt: Date.now(),
		state,
		ownerPiPid: process.pid,
		sessionId: SID,
	});
}

/** registry 条目写入（Source ② 侧：走真实写链——锁内 RMW + 原子写，读侧兼容即真实兼容）。 */
function writeEntry(registryPath: string, taskId: string, outputFile: string, state: BackgroundTaskState, ownerPiPid: number): void {
	const entry: RegistryEntry = {
		taskId,
		pid: 800_001,
		command: `cmd ${taskId}`,
		outputFile,
		startedAt: Date.now(),
		state,
		ownerPiPid,
		sessionId: SID,
	};
	const write = writeRegistryEntry(registryPath, entry);
	expect(write.success).toBe(true);
}

beforeEach(() => {
	clearTaskStoreForTest();
	officialBashFactoryMock.mockReset();
	officialBashFactoryMock.mockReturnValue({
		name: "bash",
		label: "bash",
		description: "official",
		parameters: {},
		execute: vi.fn(),
	});
	reconcileMock.mockReset();
	loggerMock.debug.mockClear();
	loggerMock.warn.mockClear();
	loggerMock.error.mockClear();
});

afterEach(() => {
	clearTaskStoreForTest();
	vi.unstubAllEnvs();
	if (dataDir !== "") {
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		dataDir = "";
	}
});

describe("reapStaleTaskLogs 保护集并集契约（本分支唯一破坏性 unlink 路径）", () => {
	it("保护集 = 内存非终态 ∪ registry 非终态（跨进程并集）：两侧活跃日志零误删，无主超龄日志删除", () => {
		const { tasksDir, registryPath } = freshDir();
		const memLog = agedLog(tasksDir, "mem-active.log");
		const crossLog = agedLog(tasksDir, "cross-active.log");
		const orphanLog = agedLog(tasksDir, "orphan-old.log");
		const fresh = freshLog(tasksDir, "fresh-unreferenced.log");
		spawnInMemoryTask(registryPath, "bt-mem-1", memLog, "running");
		// registry 侧 running 条目 + 他进程 ownerPiPid：内存表没有它，漏并集即误删
		writeEntry(registryPath, "bt-cross-1", crossLog, "running", OTHER_PI_PID);

		reapStaleTaskLogs(dataDir, SID);

		expect(existsSync(memLog)).toBe(true);
		expect(existsSync(crossLog)).toBe(true);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(orphanLog)).toBe(false);
	});

	it("killing 属非终态照样保护；终态条目（exited/orphaned）不进保护集，超龄日志照删", () => {
		const { tasksDir, registryPath } = freshDir();
		const killingLog = agedLog(tasksDir, "killing-active.log");
		const exitedLog = agedLog(tasksDir, "exited-old.log");
		const orphanedLog = agedLog(tasksDir, "orphaned-old.log");
		writeEntry(registryPath, "bt-killing-1", killingLog, "killing", OTHER_PI_PID);
		writeEntry(registryPath, "bt-exited-1", exitedLog, "exited", OTHER_PI_PID);
		writeEntry(registryPath, "bt-orphaned-1", orphanedLog, "orphaned", OTHER_PI_PID);

		reapStaleTaskLogs(dataDir, SID);

		expect(existsSync(killingLog)).toBe(true);
		expect(existsSync(exitedLog)).toBe(false);
		expect(existsSync(orphanedLog)).toBe(false);
	});

	it("registry 不可读（被置换为目录）：warn 留痕后本次零删除，超龄无主日志也保留", () => {
		const { tasksDir, registryPath } = freshDir();
		const orphanLog = agedLog(tasksDir, "orphan-old.log");
		// protocol 读原语对非常规文件形态 fail-visible 上抛（prune-attacks card05 P6a）：
		// 保护集立不起来就不删——不按空表视图继续
		mkdirSync(registryPath);

		reapStaleTaskLogs(dataDir, SID);

		expect(existsSync(orphanLog)).toBe(true);
		expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("Stale task log cleanup skipped"));
	});
});

describe("session_start 边沿接线（index.ts → reapStaleTaskLogs）", () => {
	function getSessionStartHandler(pi: { on: ReturnType<typeof vi.fn> }) {
		const handler = pi.on.mock.calls.find((call) => call[0] === "session_start")?.[1];
		expect(handler).toBeTypeOf("function");
		return handler as (event: SessionStartEvent, ctx: unknown) => Promise<void>;
	}

	it("session_start 派发触发清理链，保护集并集语义在边沿上同样生效", async () => {
		const { tasksDir, registryPath } = freshDir();
		const crossLog = agedLog(tasksDir, "cross-active.log");
		const orphanLog = agedLog(tasksDir, "orphan-old.log");
		writeEntry(registryPath, "bt-cross-1", crossLog, "running", OTHER_PI_PID);
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);

		const pi = { on: vi.fn(() => () => {}), registerTool: vi.fn(), registerCommand: vi.fn(), appendEntry: vi.fn(), sendMessage: vi.fn() };
		baseToolEnhanceExtension(pi as unknown as ExtensionAPI);
		const handler = getSessionStartHandler(pi);
		await handler(
			{ type: "session_start", reason: "startup" },
			{ sessionManager: { getSessionId: () => SID, getEntries: () => [], getSessionFile: () => undefined } },
		);

		// dataDir 经 resolveTaijiDataDir()（env）进入、sessionId 经 ctx.sessionManager
		// 进入——两路任一断线都会退化为清错目录/零触发，orphan 未删即接线断开
		expect(existsSync(crossLog)).toBe(true);
		expect(existsSync(orphanLog)).toBe(false);
		expect(loggerMock.warn).not.toHaveBeenCalled();
	});
});
