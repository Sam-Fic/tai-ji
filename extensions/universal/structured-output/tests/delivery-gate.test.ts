// tests/delivery-gate.test.ts —— G3 交付门禁行为锁（subagent-bash-bg delivery-gate）
//
// 覆盖四条裁决面：
// ① workflow 变体在有活跃后台任务时拒绝交付（isError + 文案含 bash_output / bash_kill
//   指引 + 活跃任务清单），且 details 不承载交付数据（extractParsedOutput 跳过
//   isError 调用，被拒交付结构上不产生 parsedOutput）；
// ② 活跃任务清空后放行（解除动作验证：收取完成或显式终止后同 schema 交付成功）；
// ③ 槽缺席（bte 未装）放行——fail-closed 会打断独立安装组合；
// ④ 日常变体（双参数自报形态）不受门禁影响——有活跃任务照常工作。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	_resetBackgroundTaskQueryForTest,
	getActiveBackgroundTaskQuery,
	setActiveBackgroundTaskQuery,
	type ActiveBackgroundTaskQuery,
} from "@zhushanwen/extension-protocol";

import { checkBackgroundTaskDeliveryGate } from "../src/delivery-gate.js";
import { createDailyToolDefinition, createWorkflowToolDefinition } from "../src/tool-definition.js";

const OBJECT_SCHEMA = JSON.stringify({
	type: "object",
	properties: { name: { type: "string" } },
	required: ["name"],
});

function makeQuery(taskIds: string[]): ActiveBackgroundTaskQuery {
	return {
		listActiveBackgroundTasks: () =>
			taskIds.map((taskId) => ({ taskId, state: "running" as const })),
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

describe("delivery gate — workflow variant (G3)", () => {
	beforeEach(() => {
		_resetBackgroundTaskQueryForTest();
	});
	afterEach(() => {
		_resetBackgroundTaskQueryForTest();
	});

	it("rejects with isError + guidance when active tasks exist", async () => {
		setActiveBackgroundTaskQuery(makeQuery(["bt-1", "bt-2"]));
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

	it("passes once active tasks are cleared (release leg)", async () => {
		setActiveBackgroundTaskQuery(makeQuery(["bt-1"]));
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		// 解除动作（收取完成或 bash_kill 显式终止）后活跃清单为空 → 同 schema 交付成功
		setActiveBackgroundTaskQuery(makeQuery([]));
		const result = await def.execute("call-gate-2", { name: "x" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});

	it("passes when the slot is absent (bte not installed)", async () => {
		expect(getActiveBackgroundTaskQuery()).toBeUndefined();
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-gate-3", { name: "x" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ name: "x" });
	});

	it("gate check lists task states in the message", () => {
		setActiveBackgroundTaskQuery({
			listActiveBackgroundTasks: () => [
				{ taskId: "bt-run", state: "running" },
				{ taskId: "bt-kill", state: "killing" },
			],
		});
		const message = checkBackgroundTaskDeliveryGate();
		expect(message).toBeDefined();
		expect(message).toContain("bt-run (running)");
		expect(message).toContain("bt-kill (killing)");
	});

	it("gate check passes (undefined) on absent slot or empty active list", () => {
		expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
		setActiveBackgroundTaskQuery(makeQuery([]));
		expect(checkBackgroundTaskDeliveryGate()).toBeUndefined();
	});
});

describe("delivery gate — daily variant unaffected (G3 boundary)", () => {
	beforeEach(() => {
		_resetBackgroundTaskQueryForTest();
	});
	afterEach(() => {
		_resetBackgroundTaskQueryForTest();
	});

	it("daily variant works with active tasks present (gate only mounts on workflow variant)", async () => {
		setActiveBackgroundTaskQuery(makeQuery(["bt-1"]));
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
		_resetBackgroundTaskQueryForTest();
	});
	afterEach(() => {
		_resetBackgroundTaskQueryForTest();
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
		setActiveBackgroundTaskQuery(makeQuery(["bt-landed-before-delivery"]));
		const def = createWorkflowToolDefinition(OBJECT_SCHEMA);
		const result = await def.execute("call-seq-1", { name: "tests all passed" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("bt-landed-before-delivery");
	});
});
