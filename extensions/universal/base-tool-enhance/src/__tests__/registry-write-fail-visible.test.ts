// src/__tests__/registry-write-fail-visible.test.ts —— BG3-02 登记失败 fail-visible 行为锁
//
// prune-attacks card03 probe1：同 sessionId 目录多写者竞争（无任何崩溃的正常并发）下，
// writeRegistryEntry 锁冲突（ELOCKED）返回 {success:false} 曾被登记路径静默吞掉——
// spawn 工具结果照常返回 task_id，模型以「登记已落盘」：bash_output 历史 / 重启后
// 记录 / runtime reaper 收殓三通道同时静默缺失（实测 4 写者 × 25 条丢 25-41 条）。
//
// 修复 = 登记路径（spawnBackgroundTask / registerConvertedTask）消费写失败并显式上抛
// 到模型可见结果（ADR-0122⑧ 失败显式上报；不做自动重试——时间平抑红线）。
//
// 注入形态：vi.mock @zhushanwen/pi-file-lock 让 withFileLockSync 抛 ELOCKED（锁冲突
// 注入点 = registry.ts 锁壳），登记链其余全真（内存表 / pending emit / 守望挂接）。
// 用例形态判据（TEST-STRATEGY「新写测试判据」）：进程内逻辑 + 锁壳 stub，零真实并发
// 进程、零真实等待窗口；真实并发场景由 prune-attacks 攻击探针（E2E 形态）承载。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// mock pi 官方工厂（bte 模块图依赖，登记链不受影响）
const { createBashToolDefinitionMock, officialExecuteMock, agentDirRef } = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
	officialExecuteMock: vi.fn(),
	agentDirRef: { dir: "/tmp/bte-fake-agent-dir" },
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
	getAgentDir: () => agentDirRef.dir,
}));

// BG3-02 注入点：锁壳必败（锁冲突）。withFileLockSync 抛带 code 的 ELOCKED 错误，
// 形态对齐 pi-file-lock 真实抛错（file-lock.ts 包装层文案不影响本路径——registry.ts
// 直接 catch withFileLockSync 抛出的错误）。
const { withFileLockSyncMock } = vi.hoisted(() => ({
	withFileLockSyncMock: vi.fn(() => {
		throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" });
	}),
}));
vi.mock("@zhushanwen/pi-file-lock", () => ({
	withFileLockSync: withFileLockSyncMock,
}));

import { clearConfigCache } from "@zhushanwen/pi-llm-shared";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createBashOverrideToolDefinition, registerConvertedTask } from "../bash-tool.ts";
import { getRegistryPath } from "../background/registry.ts";
import { clearExitWatchesForTest } from "../background/exit-watch.ts";
import { refreshPiReference, resetNotifyForTest } from "../background/notify.ts";
import { clearTaskStoreForTest, countActiveTasks, getAllTasks } from "../background/task-store.ts";
import { spawnBackgroundTask } from "../background/spawn-background.ts";
import { resolveFgWrapScriptPath } from "../bash-tool.ts";

const SESSION_ID = "sess-regfail";

let dataDir: string;
let cwd: string;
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

function setupFactory() {
	createBashToolDefinitionMock.mockReset();
	officialExecuteMock.mockReset();
	createBashToolDefinitionMock.mockImplementation((_cwd: string) => ({
		name: "bash",
		label: "bash",
		description: `official for ${_cwd}`,
		promptSnippet: "snippet",
		promptGuidelines: [],
		parameters: { type: "object", properties: {} },
		execute: officialExecuteMock,
	}));
}

function resultText(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (result.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

beforeEach(() => {
	setupFactory();
	dataDir = mkdtempSync(join(tmpdir(), "bte-regfail-data-"));
	cwd = mkdtempSync(join(tmpdir(), "bte-regfail-cwd-"));
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
	mockPi = createMockPi();
	refreshPiReference(mockPi as unknown as ExtensionAPI);
});

afterEach(() => {
	clearExitWatchesForTest();
	clearTaskStoreForTest();
	resetNotifyForTest();
	vi.unstubAllEnvs();
	agentDirRef.dir = "/tmp/bte-fake-agent-dir";
	clearConfigCache();
	vi.restoreAllMocks();
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("BG3-02: registry write failure is surfaced to the model-visible result", () => {
	it("spawnBackgroundTask carries registryWriteError on lock conflict (entry not silently dropped)", () => {
		const result = spawnBackgroundTask({
			command: "sleep 30",
			cwd,
			dataDir,
			sessionId: SESSION_ID,
			maxConcurrent: 8,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// 任务本体照常登记（内存表 + 守望——bash_output/bash_kill 全程可用）
		expect(result.task.taskId).toMatch(/^bt-\d+-[a-z0-9]{6}$/);
		expect(countActiveTasks()).toBe(1);
		// 写失败显式带出（不再静默 {success:false}）
		expect(result.registryWriteError).toBeDefined();
		expect(result.registryWriteError).toContain("Lock file is already being held");
	});

	it("background:true tool result surfaces the failure explicitly (isError + guidance, task_id still usable)", async () => {
		const tool = createBashOverrideToolDefinition();
		const ctx = { cwd, sessionManager: { getSessionId: () => SESSION_ID } };
		const result = await tool.execute("call-bg", { command: "sleep 30", background: true }, undefined, undefined, ctx as never);

		const text = resultText(result as { content?: Array<{ type: string; text?: string }> });
		expect(text).toContain("REGISTRY WRITE FAILED");
		expect(text).toContain("Do NOT spawn it again");
		// task_id 行仍在（任务可管理），协议行结构不因失败行缺失
		expect(text).toContain("Background task started:");
		expect(text).toMatch(/task_id: bt-\d+-[a-z0-9]{6}/);
		// 失败显式标记（模型不再把「task_id 已返回」读成「登记已落盘」）
		expect((result as { isError?: boolean }).isError).toBe(true);
	});

	it("registerConvertedTask carries registryWriteError and the A5 settle path appends the visible failure note", async () => {
		// 直接登记面：converted 登记返回写失败
		const registered = registerConvertedTask({
			taskId: "bt-1700000000-rfail1",
			pid: 4242424,
			command: "echo converted",
			dataDir,
			sessionId: SESSION_ID,
		});
		expect(registered.task.state).toBe("running");
		expect(registered.registryWriteError).toBeDefined();

		clearTaskStoreForTest();
		clearExitWatchesForTest();

		// A5 收尾路径：mock 官方 execute 真跑 fixture wrapper（写活状态文件、无 converted
		// 位——B5 形态），登记写失败经结果文本显式上报
		const tasksDir = dirname(getRegistryPath(dataDir, SESSION_ID));
		mkdirSync(tasksDir, { recursive: true });
		const fixturePath = join(tasksDir, "fixture-regfail.sh");
		writeFileSync(
			fixturePath,
			[
				"#!/bin/bash",
				'TASK_ID=""; LOG=""; STATE_FILE=""; CMD_SH=""',
				'while [ $# -gt 0 ]; do',
				'  case "$1" in',
				'    --task-id) TASK_ID="$2"; shift 2;;',
				'    --log) LOG="$2"; shift 2;;',
				'    --state-file) STATE_FILE="$2"; shift 2;;',
				'    --idle) shift 2;;',
				'    --) shift; break;;',
				'    *) shift;;',
				"  esac",
				"done",
				'CMD_SH="$1"',
				'echo "fixture" > "$LOG"',
				'sleep 30 & printf \'{"pid":%d,"pidStartTimeSec":%d}\\n\' "$!" "$(date +%s)" > "$STATE_FILE"',
				"exit 0",
			].join("\n"),
			{ mode: 0o755 },
		);
		chmodSync(fixturePath, 0o755);
		officialExecuteMock.mockImplementation(async (_id: string, args: { command: string }) => {
			const fixtureCommand = args.command.replace(
				`'${resolveFgWrapScriptPath()}'`,
				`'${fixturePath}'`,
			);
			const { spawn } = await import("node:child_process");
			await new Promise<void>((resolve, reject) => {
				const child = spawn("bash", ["-c", fixtureCommand], { stdio: "ignore" });
				child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`fixture exited ${code}`))));
				child.on("error", reject);
			});
			return { content: [{ type: "text" as const, text: "ran fixture" }], details: undefined };
		});

		const tool = createBashOverrideToolDefinition();
		const ctx = { cwd, sessionManager: { getSessionId: () => SESSION_ID } };
		const result = await tool.execute("call-conv", { command: "echo wrapped" }, undefined, undefined, ctx as never);
		const text = resultText(result as { content?: Array<{ type: string; text?: string }> });
		// B5 补标记（无 converted 位）+ 登记失败行同在
		expect(text).toContain("[TAIJI-FG-BG]");
		expect(text).toContain("REGISTRY WRITE FAILED");
		expect(text).toContain("Lock file is already being held");
	});

	it("non-registration write paths keep the degrade semantics (no throw, entry stays as-is)", () => {
		// 契约边界：非登记路径（kill/timeout/收殓）的降级语义不因 BG3-02 收紧——
		// 这里仅锁 mock 下 spawn 链全链不抛（写失败已在上两用例断言），确保「显式上报」
		// 不升级为「阻断主流程」。
		const result = spawnBackgroundTask({
			command: "true",
			cwd,
			dataDir,
			sessionId: SESSION_ID,
			maxConcurrent: 8,
		});
		expect(result.ok).toBe(true);
		expect(getAllTasks().length).toBeGreaterThan(0);
	});
});
