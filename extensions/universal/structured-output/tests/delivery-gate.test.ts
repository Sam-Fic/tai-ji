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
		countActiveBackgroundTasks: () => taskIds.length,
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
			countActiveBackgroundTasks: () => 2,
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
