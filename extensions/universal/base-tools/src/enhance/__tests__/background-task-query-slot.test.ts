// src/__tests__/background-task-query-slot.test.ts —— G3 交付门禁数据源装配行为锁
//（subagent-bash-bg delivery-gate）：default(pi) 装配向进程级槽注册后台任务查询实现
//（契约 = extension-protocol background-task-query-slot），查询反映模块级单例表两态：
// 活跃（running/killing）+ 终态未收取（exited/orphaned ∧ resultSettledAt 缺省）
//（D1-1 扩面）；重复 load 同槽覆盖幂等。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createBashToolDefinitionMock } = vi.hoisted(() => ({
	createBashToolDefinitionMock: vi.fn(),
}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: createBashToolDefinitionMock,
}));

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	_resetBackgroundTaskQueryForTest,
	getActiveBackgroundTaskQuery,
} from "@zhushanwen/extension-protocol";

import { clearTaskStoreForTest, finalizeTask, markKillingIntent, markResultSettled, registerSpawnedTask, type BackgroundTask } from "../background/task-store.ts";
import baseToolEnhanceExtension from "../index.ts";

function createMockPi() {
	return {
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		on: vi.fn(() => () => {}),
		appendEntry: vi.fn(),
		events: { emit: vi.fn(), on: vi.fn() },
		sendMessage: vi.fn(),
	};
}

function setupOfficialFactory(): void {
	createBashToolDefinitionMock.mockReset();
	createBashToolDefinitionMock.mockReturnValue({
		name: "bash",
		label: "bash",
		description: "official",
		parameters: {},
		execute: vi.fn(),
	});
}

function makeTask(taskId: string, state: BackgroundTask["state"], startedAt: number): BackgroundTask {
	return {
		taskId,
		pid: 42420 + startedAt,
		command: "sleep 5",
		outputFile: `/tmp/${taskId}.log`,
		registryPath: `/tmp/registry-${taskId}.json`,
		startedAt,
		state,
		ownerPiPid: process.pid,
		sessionId: "sess-slot-test",
	};
}

describe("assembly registers the active background task query slot (G3)", () => {
	beforeEach(() => {
		setupOfficialFactory();
		clearTaskStoreForTest();
		_resetBackgroundTaskQueryForTest();
	});
	afterEach(() => {
		clearTaskStoreForTest();
		_resetBackgroundTaskQueryForTest();
	});

	it("default(pi) assembly mounts the query on the process-level slot", () => {
		expect(getActiveBackgroundTaskQuery()).toBeUndefined();
		baseToolEnhanceExtension(createMockPi() as unknown as ExtensionAPI);
		expect(getActiveBackgroundTaskQuery()).not.toBeUndefined();
	});

	it("query reflects the singleton table active state (running/killing counted, terminal excluded)", () => {
		baseToolEnhanceExtension(createMockPi() as unknown as ExtensionAPI);
		const query = getActiveBackgroundTaskQuery()!;
		expect(query.listActiveBackgroundTasks()).toHaveLength(0);

		registerSpawnedTask(makeTask("bt-a", "running", 1));
		registerSpawnedTask(makeTask("bt-b", "running", 2));
		expect(query.listActiveBackgroundTasks().map((t) => t.taskId).sort()).toEqual(["bt-a", "bt-b"]);
		expect(query.listActiveBackgroundTasks().every((t) => t.state === "running")).toBe(true);

		// killing 是活跃瞬态：bash_kill 发令后仍计入（交付门禁对象）
		markKillingIntent("bt-a", "killed");
		expect(query.listActiveBackgroundTasks()).toHaveLength(2);
		const killing = query.listActiveBackgroundTasks().find((t) => t.taskId === "bt-a");
		expect(killing?.state).toBe("killing");

		// 终态化后移出活跃面——但未收取 → 进未收取面（D1-1）
		finalizeTask("bt-a", { exitCode: 0, reason: "killed", endedAt: 100 });
		expect(query.listActiveBackgroundTasks().map((t) => t.taskId)).toEqual(["bt-b"]);
		expect(query.listUnsettledCompletedTasks().map((t) => t.taskId)).toEqual(["bt-a"]);
	});

	// D1-1：终态但从未收取的条目必须仍可被门禁看见（exit 1 自然退出后立即交付的形态）
	it("terminal task stays on the uncollected query until bash_output detail reads it", () => {
		baseToolEnhanceExtension(createMockPi() as unknown as ExtensionAPI);
		const query = getActiveBackgroundTaskQuery()!;
		registerSpawnedTask(makeTask("bt-failed", "running", 1));
		finalizeTask("bt-failed", { exitCode: 1, reason: "natural", endedAt: 100 });

		expect(query.listActiveBackgroundTasks()).toEqual([]);
		expect(query.listUnsettledCompletedTasks()).toEqual([{ taskId: "bt-failed", state: "exited" }]);

		// 收取事实（bash_output 详情读取写入 resultSettledAt）后两面皆空 → 交付放行
		markResultSettled("bt-failed", 123);
		expect(query.listUnsettledCompletedTasks()).toEqual([]);
	});

	it("re-assembly (session replacement reload) overwrites the same slot idempotently", () => {
		baseToolEnhanceExtension(createMockPi() as unknown as ExtensionAPI);
		const first = getActiveBackgroundTaskQuery()!;
		baseToolEnhanceExtension(createMockPi() as unknown as ExtensionAPI);
		const second = getActiveBackgroundTaskQuery()!;
		expect(second).not.toBe(first);
		// 新闭包仍反映同一单例表事实源
		registerSpawnedTask(makeTask("bt-c", "running", 3));
		expect(second.listActiveBackgroundTasks().map((t) => t.taskId)).toEqual(["bt-c"]);
	});
});
