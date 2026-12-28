// tests/delivery-gate.test.ts —— G3 交付门禁行为锁（subagent-bash-bg delivery-gate）
//
// W7 合包后门禁数据源 = 包内 task-store 单例表直调（不再经 extension-protocol 进程级槽）。
// 覆盖四条裁决面：
// ① workflow 变体在有活跃后台任务时拒绝交付（isError + 文案含收取指引 + 任务清单），
//   且 details 不承载交付数据（extractParsedOutput 跳过 isError 调用，被拒交付结构上
//   不产生 parsedOutput）；
// ② 活跃任务清空后放行（解除动作验证：收取完成或显式终止后同 schema 交付成功）；
// ③ 无任务登记（bashEnhance 关闭 / 独立形态未装 bte 的同构形态）放行；
// ④ 日常变体（双参数自报形态）不受门禁影响——有活跃任务照常工作。
//
// D1-1（终态未收取也算未收集）：后台任务最常见的终局是自己跑完（含 exit 1）而不是
// 被 kill；任务结束后输出从未被读过时交付同样建立在不存在的「已完成事实」上，
// 故门禁判据 = 活跃 ∪ 终态未收取，两条腿各有独立断言。
// D1-3（指引可操作）：门禁唯一运行场景是 workflow subagent 进程，那里 bash_output /
// bash_kill 是 deferred 工具（不进模型工具表）——文案主线必须是完成通知通道，
// codemode `tools.bash_output` 才是可执行入口。
// N1/N2（解除通道自洽）：通知送达与 bash_kill 显式放弃都写同一个处置事实
// （resultSettledAt），测试侧以「处置后未收取面清空 → 放行」的同一形态验证；
// N3（文案长度）：整条必须塞进 steer 的 500 字符截断预算，否则可执行指令在回灌时被切掉；
// N4（容量淘汰）：淘汰事实经 countEvictedUnsettledTasks 暴露，有可处置任务时写进文案、
// 无任务时 stderr 留痕一次。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	MAX_TERMINAL_TASKS,
	clearTaskStoreForTest,
	countEvictedUnsettledTasks,
	finalizeTask,
	getUnsettledTerminalTasks,
	markResultSettled,
	registerSpawnedTask,
} from "../src/enhance/background/task-store.ts";
import type { BackgroundTask } from "../src/enhance/background/types.ts";
import {
	_resetEvictionWarningForTest,
	checkBackgroundTaskDeliveryGate,
	STEER_SAFE_MESSAGE_CHARS,
} from "../src/structured-output/delivery-gate.js";
import { createDailyToolDefinition, createWorkflowToolDefinition } from "../src/structured-output/tool-definition.js";

const OBJECT_SCHEMA = JSON.stringify({
	type: "object",
	properties: { name: { type: "string" } },
	required: ["name"],
});

let taskSeq = 0;

function makeTask(taskId: string, state: BackgroundTask["state"]): BackgroundTask {
	taskSeq += 1;
	return {
		taskId,
		pid: 42000 + taskSeq,
		command: "sleep 5",
		outputFile: `/tmp/${taskId}.log`,
		registryPath: `/tmp/registry-${taskId}.json`,
		startedAt: taskSeq,
		state,
		ownerPiPid: process.pid,
		sessionId: "sess-gate-test",
		endedAt: state === "exited" || state === "orphaned" ? taskSeq : undefined,
	};
}

/** 活跃任务桩（running / killing）。 */
function seedActive(entries: Array<[string, BackgroundTask["state"]]>): void {
	for (const [taskId, state] of entries) registerSpawnedTask(makeTask(taskId, state));
}

/** 终态未收取桩（exited / orphaned 且无 resultSettledAt）。 */
function seedUnsettled(ids: string[], state: "exited" | "orphaned" = "exited"): void {
	for (const id of ids) registerSpawnedTask(makeTask(id, state));
}

let endedSeq = 0;

/** 造 n 条容量淘汰：先放 n 条旧 unsettled 终态，再用提升 endedAt 的 settled 条目撑过 LRU 上限。 */
function seedEvictions(unsettledEvicted: number): void {
	for (let i = 0; i < unsettledEvicted; i++) {
		const task = makeTask(`bt-lru-unsettled-${endedSeq}`, "running");
		registerSpawnedTask(task);
		finalizeTask(task.taskId, { exitCode: 0, reason: "exited", endedAt: endedSeq++ });
	}
	for (let i = 0; i < MAX_TERMINAL_TASKS; i++) {
		const settled = makeTask(`bt-lru-settled-${endedSeq}`, "running");
		registerSpawnedTask(settled);
		finalizeTask(settled.taskId, { exitCode: 0, reason: "exited", endedAt: endedSeq++ });
		markResultSettled(settled.taskId);
	}
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

describe("delivery gate — workflow variant (G3)", () => {
	beforeEach(() => {
		clearTaskStoreForTest();
		_resetEvictionWarningForTest();
	});
	afterEach(() => {
		clearTaskStoreForTest();
		_resetEvictionWarningForTest();
	});

	it("rejects with isError + guidance when active tasks exist", async () => {
		seedActive([
			["bt-1", "running"],
			["bt-2", "running"],
		]);
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-gate-1", { name: "x" });
		expect(result.isError).toBe(true);
		const text = textOf(result);
		expect(text).toContain("bash_output");
		expect(text).toContain("bash_kill");
		// 活跃任务清单在场（模型可据此逐个收敛）
		expect(text).toContain("bt-1");
		expect(text).toContain("bt-2");
		// 被拒交付不产生结构化产出（extractParsedOutput 跳过 isError 调用的前提面）
		expect(result.details).toBeUndefined();
	});

	// D1-1：任务已结束但结果从未被读过 —— 与「还在跑」同等拒绝
	it("rejects with isError when a finished task's result was never collected", async () => {
		seedUnsettled(["bt-done"]);
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-gate-d1", { name: "tests all passed" });
		expect(result.isError).toBe(true);
		const text = textOf(result);
		expect(text).toContain("bt-done");
		expect(text).toContain("finished but never read");
		expect(result.details).toBeUndefined();
	});

	it("passes once the finished task's result has been collected", async () => {
		seedUnsettled(["bt-done"]);
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		// 收取动作（bash_output 详情读取）写入 resultSettledAt 事实 → 未收取面清空
		markResultSettled("bt-done");
		const result = await def.execute("call-gate-d1b", { name: "x" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});

	it("passes once active tasks are cleared (release leg)", async () => {
		seedActive([["bt-1", "running"]]);
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		// 解除动作（收取完成或 bash_kill 显式终止）后活跃清单为空 → 同 schema 交付成功
		clearTaskStoreForTest();
		const result = await def.execute("call-gate-2", { name: "x" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});

	it("passes when no background task is registered (no bte tasks / bashEnhance off)", async () => {
		expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-gate-3", { name: "x" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});

	it("gate check lists task states in the message", () => {
		seedActive([["bt-run", "running"]]);
		seedUnsettled(["bt-done"]);
		const message = checkBackgroundTaskDeliveryGate();
		expect(message).toBeDefined();
		expect(message).toContain("bt-run (running)");
		// 未收取终态条目单独标注（模型能区分「还在跑」与「跑完没读」）
		expect(message).toContain("bt-done (exited, result not collected)");
	});

	it("lists at most two task ids, then counts the rest (N3 budget guard)", () => {
		seedActive([
			["bt-run", "running"],
			["bt-kill", "killing"],
		]);
		seedUnsettled(["bt-done"]);
		const message = checkBackgroundTaskDeliveryGate() ?? "";
		expect(message).toContain("bt-run (running), bt-kill (killing)");
		expect(message).toContain("+1 more");
		expect(message).not.toContain("bt-done");
	});

	// D1-3：指引必须可操作 —— 主线是完成通知，可执行入口是 codemode tools.bash_output
	it("guidance is actionable in the workflow subagent process (notification first, codemode reach)", () => {
		seedUnsettled(["bt-done"]);
		const message = checkBackgroundTaskDeliveryGate() ?? "";
		expect(message).toContain("completion notification");
		expect(message).toContain("counts as collected");
		expect(message).toContain("tools.bash_output");
		expect(message).toContain("tools.bash_kill");
	});

	// N3：turn_end steer 按 500 字符截断——整条文案必须塞得进，否则可执行指令被切掉
	it(`guidance fits the steer truncation budget (<= ${STEER_SAFE_MESSAGE_CHARS} chars)`, () => {
		const MANY = 12;
		seedActive(Array.from({ length: MANY }, (_, i) => [`bt-running-${i}`, "running" as const] as [string, BackgroundTask["state"]]));
		seedUnsettled(Array.from({ length: MANY }, (_, i) => `bt-finished-${i}`));
		const message = checkBackgroundTaskDeliveryGate() ?? "";
		expect(message.length).toBeLessThanOrEqual(STEER_SAFE_MESSAGE_CHARS);
		// 截断预算内同时保住：可执行入口 + 真实 taskId + 收敛方向
		expect(message).toContain("tools.bash_output");
		expect(message).toContain("bt-running-0");
		expect(message).toContain("+22 more");
	});

	// N4：终态 LRU 淘汰掉的未读结果不在门禁视野里，但也不能静默
	it("evicted-unread count is surfaced in the message when other tasks still block delivery", () => {
		seedEvictions(3);
		expect(countEvictedUnsettledTasks()).toBe(3);
		seedUnsettled(["bt-done"]);
		const message = checkBackgroundTaskDeliveryGate() ?? "";
		expect(message).toContain("3 unread result(s) evicted from memory");
	});

	it("evicted-unread count alone does not block delivery but leaves a stderr trace once", () => {
		const writes: string[] = [];
		const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			writes.push(String(chunk));
			return true;
		});
		try {
			seedEvictions(2);
			expect(countEvictedUnsettledTasks()).toBe(2);
			// 已不可读 → 不构成继续拒绝的理由（模型无从收敛）
			expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
			expect(writes.join("")).toContain("2 finished background result(s) were evicted");
			// 单次留痕（不是轮询，也不是每次调用刷一条）
			expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
			expect(writes).toHaveLength(1);
			// 累计数增长 → 补一条（持续淘汰不被首次留痕淹没）
			seedEvictions(7);
			expect(countEvictedUnsettledTasks()).toBe(9);
			expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
			expect(writes).toHaveLength(2);
			expect(writes[1]).toContain("9 finished background result(s) were evicted");
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("gate check passes (undefined) on empty task lists", () => {
		expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
		seedActive([]);
		expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
	});
});

describe("delivery gate — daily variant unaffected (G3 boundary)", () => {
	beforeEach(() => {
		clearTaskStoreForTest();
	});
	afterEach(() => {
		clearTaskStoreForTest();
	});

	it("daily variant works with active tasks present (gate only mounts on workflow variant)", async () => {
		seedActive([["bt-1", "running"]]);
		const def = createDailyToolDefinition();
		const result = await def.execute("call-daily-gate", {
			schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			data: { name: "x" },
		});
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});
});

// BG1-02（prune-attacks card01 probe2）：pi 1.0.0 agent 默认 toolExecution="parallel"，
// 同一条 assistant message 并行发出 bash {background:true} 与 structured_output 时，
// 交付门禁的同步前缀（活跃=0 放行）会在 bash 的 spawnBackgroundTask 登记前的交错窗口
// 跑完 → 交付成功且任务 running（攻击探针进程内实测复现）。修复 = workflow 变体声明
// executionMode:"sequential"：pi agent-loop executeToolCalls 对同批任一 sequential
// 工具走 executeToolCallsSequential（any-sequential 语义，pi 实装核
// node_modules @earendil-works/pi-agent-core dist/agent-loop.js）——bash 先行则登记
// 先于门禁检查，拒绝成立，并行交错窗口结构性关闭。
describe("sequential execution declaration (BG1-02 parallel-window closure)", () => {
	beforeEach(() => {
		clearTaskStoreForTest();
	});
	afterEach(() => {
		clearTaskStoreForTest();
	});

	/** pi agent-loop 同款判定（executeToolCalls 的 hasSequentialToolCall 抠出，语义镜像）。 */
	function piBatchGoesSequential(toolCalls: string[], tools: Array<{ name: string; executionMode?: string }>): boolean {
		return toolCalls.some((name) => tools.find((t) => t.name === name)?.executionMode === "sequential");
	}

	it("workflow variant declares executionMode sequential (scheduler serializes the batch)", () => {
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		expect(def.executionMode).toBe("sequential");
	});

	it("pi scheduling predicate: a batch containing workflow structured_output runs sequentially even beside bash", () => {
		const workflowDef = createWorkflowToolDefinition(OBJECT_SCHEMA) as unknown as { name: string; executionMode?: string };
		const bashDef = { name: "bash" }; // bash override 不声明 sequential —— any-sequential 由本工具单独触发
		expect(piBatchGoesSequential(["bash", "structured_output"], [bashDef, workflowDef])).toBe(true);
		// 对照：无 sequential 声明的批次（回归锚——谓词镜像不恒真）
		expect(piBatchGoesSequential(["bash"], [bashDef])).toBe(false);
	});

	it("sequential semantics close the interleave window: registration landed before execute → gate rejects", async () => {
		// 顺序语义下 bash（同批先序）的 spawnBackgroundTask 登记先于 structured_output
		// execute 的同步前缀门禁检查——攻击探针的「不 await execute 先跑门禁，在其 await
		// 点期间登记」交错形态不可达：门禁检查看到的是登记后的活跃表 → 拒绝。
		seedActive([["bt-landed-before-delivery", "running"]]);
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-seq-1", { name: "tests all passed" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("bt-landed-before-delivery");
	});
});
