// src/__tests__/subagent-guard.test.ts
//
// subagent-guard 判据钉值（ext-simplify-17 D4 重锚定后）：
//   - TAIJI_AGENT_SUBAGENT === "1" 命中（引擎 spawn 链恒注入的现行标记）
//   - 其他值 / 缺失不命中（顶层会话不误降级，background 正常后台化）
//
// [HISTORICAL] 对照（D4 重锚前的旧行为）：旧判据查 PI_SUBAGENT_* 身份键族两枚、
// 任一存在即命中——该键族已无写入方，旧判据实际恒 false（降级从未生效）。旧键
// 不命中的钉值在 ext-guards predicates 测试（谓词实现方领地），此处只钉 bte
// 消费方的现行语义。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 断言 #7（A6 判定）需要经 bash override 的 execute 走真实判定链——pi 工厂 mock 隔离
const { createBashToolDefinitionMock, officialExecuteMock, spawnBackgroundTaskMock, agentDirRef } = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
	officialExecuteMock: vi.fn(),
	spawnBackgroundTaskMock: vi.fn(),
	agentDirRef: { dir: "/tmp/bte-fake-agent-dir" },
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
	getAgentDir: () => agentDirRef.dir,
}));
// spawnBackgroundTask mock（路由断言层）：background 分支的路由正确性在此钉死，
// spawn 真链路（含 exit 边沿守望）归 background-lifecycle.test.ts 门控域——本文件
// 若真 spawn 会在单测层引入真子进程 + 异步收尾泄漏（vi.mock 局部替换，
// resolveBackgroundTimeoutSec 纯函数保持真实现）
vi.mock("../background/spawn-background.ts", async (importOriginal) => {
	const orig = await importOriginal<typeof import("../background/spawn-background.ts")>();
	return { ...orig, spawnBackgroundTask: spawnBackgroundTaskMock };
});

import { clearConfigCache } from "@zhushanwen/pi-llm-shared";

import { createBashOverrideToolDefinition } from "../bash-tool.ts";
import { resetNotifyForTest } from "../background/notify.ts";
import { clearTaskStoreForTest, getAllTasks } from "../background/task-store.ts";
import { isSubagentProcess } from "../background/subagent-guard.ts";

describe("isSubagentProcess（subagent-guard，D4 重锚后）", () => {
	it("TAIJI_AGENT_SUBAGENT=1 命中（引擎链 subagent 标记，idle 前置例外消费前提）", () => {
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "1" })).toBe(true);
	});

	it("值非 \"1\" 不命中", () => {
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "0" })).toBe(false);
		expect(isSubagentProcess({ TAIJI_AGENT_SUBAGENT: "" })).toBe(false);
	});

	it("缺失不命中（顶层会话 → background 正常后台化，guard 不误命中）", () => {
		expect(isSubagentProcess({})).toBe(false);
	});
});

// ── 断言 #7（foreground-idle-to-background）：subagent 内 idle 路径不包装不登记──
//    （矩阵 A6 前置例外）。白名单/background 已随 subagent-bash-bg 事故裁决放开
//    （与主进程同语义，断言迁至 bash-tool.test.ts subagent 形态用例），本文件只钉
//    idle 三元与 guard 判据本身──

describe("A6: subagent in-process mechanisms all off (断言 #7)", () => {
	const dataDir = mkdtempSync(join(tmpdir(), "bte-subguard-"));
	const configTempDirs: string[] = [];

	function useConfig(config: Record<string, unknown>): void {
		const dir = mkdtempSync(join(tmpdir(), "bte-subguard-cfg-"));
		configTempDirs.push(dir);
		agentDirRef.dir = dir;
		const configPath = join(dir, "config", "base-tool-enhance-ext-config.json");
		mkdirSync(join(configPath, ".."), { recursive: true });
		writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		clearConfigCache();
	}

	function setupFactory() {
		createBashToolDefinitionMock.mockReset();
		officialExecuteMock.mockReset();
		spawnBackgroundTaskMock.mockReset();
		createBashToolDefinitionMock.mockImplementation((_cwd: string) => ({
			name: "bash",
			label: "bash",
			description: `official for ${_cwd}`,
			promptSnippet: "snippet",
			promptGuidelines: [],
			parameters: { type: "object", properties: {} },
			execute: officialExecuteMock,
		}));
		officialExecuteMock.mockImplementation(async (_id: string, args: { command: string }) => ({
			content: [{ type: "text" as const, text: `ran: ${args.command}` }],
			details: undefined,
		}));
	}

	beforeEach(() => {
		setupFactory();
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
	});

	afterEach(() => {
		clearTaskStoreForTest();
		resetNotifyForTest();
		agentDirRef.dir = "/tmp/bte-fake-agent-dir";
		for (const dir of configTempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		}
		delete process.env.TAIJI_AGENT_SUBAGENT;
		clearConfigCache();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	async function execute(command: string, extra: Record<string, unknown> = {}) {
		const tool = createBashOverrideToolDefinition();
		return tool.execute(
			"call-sub",
			{ command, ...extra },
			undefined,
			undefined,
			{ cwd: "/tmp/bte-subguard-workdir", sessionManager: { getSessionId: () => "sess-sub" } } as never,
		);
	}

	it("subagent + no timeout → native execution with ORIGINAL command (no wrapper, no registration)", async () => {
		process.env.TAIJI_AGENT_SUBAGENT = "1";

		await execute("sleep 30");

		// 官方委托收到命令原文（非包装命令串）——A6 不包装
		expect(officialExecuteMock).toHaveBeenCalledWith(
			"call-sub",
			{ command: "sleep 30", timeout: undefined },
			undefined,
			undefined,
			expect.anything(),
		);
		expect(officialExecuteMock.mock.calls[0]![1] as { command: string }).toMatchObject({ command: "sleep 30" });
		// 不登记（A6 不包装不登记）
		expect(getAllTasks()).toHaveLength(0);
	});

	it("subagent + background:true → 后台分支（与主进程同语义，D14 降级退役）", async () => {
		process.env.TAIJI_AGENT_SUBAGENT = "1";
		spawnBackgroundTaskMock.mockReturnValue({
			ok: true,
			task: {
				taskId: "bt-sub-0001",
				pid: 9999,
				command: "sleep 0.05",
				outputFile: "/tmp/x/bt-sub-0001.log",
				registryPath: "/tmp/x/registry.json",
				startedAt: 1,
				state: "running",
				ownerPiPid: process.pid,
				sessionId: "sess-sub",
			},
		});

		const result = await execute("sleep 0.05", { background: true });

		const text = (result as { content: Array<{ type: string; text?: string }> }).content[0]?.text ?? "";
		// 立即返回后台启动回执（含 task_id），非前台同步输出（guard 真 env 判定 → 路由不再降级）
		expect(text).toContain("task_id: bt-sub-0001");
		expect(text).not.toContain("ran: sleep 0.05");
		expect(officialExecuteMock).not.toHaveBeenCalled();
		expect(spawnBackgroundTaskMock).toHaveBeenCalledTimes(1);
		expect(getAllTasks()).toHaveLength(0);
	});

	it("对照（非 subagent）: 同命令无超时 → A5 包装（判定差异即 subagent 降级的边界）", async () => {
		await execute("sleep 30");

		const forwarded = officialExecuteMock.mock.calls[0]![1] as { command: string };
		// A5 包装形态（含 wrapper 路径与 --task-id）——与 subagent 用例的原文透传形成对照
		expect(forwarded.command).toContain("--task-id bt-");
		expect(forwarded.command).toContain("--idle");
	});
});

