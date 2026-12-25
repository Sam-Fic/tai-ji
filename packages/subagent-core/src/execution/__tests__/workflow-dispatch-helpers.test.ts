// workflow-dispatch-helpers.test.ts — workflow 域派发 helper 纯映射单测。
//
// helpers 是 executeWorkflowAgent 抽出的纯映射/盖章单点（M3 语义逐项复刻），本文件
// 逐导出锁形态：盖章缺省保留、outcome 直映射条件字段透传、字段存在性查表、prompt
// 卫生判定、调用方标签与 slug 截断、forkSource → forkFromSessionFile 键名换源。
// 编排接线（helpers 的调用点语义）归 workflow-dispatch 既有测试与真机探针。

import { describe, expect, it } from "vitest";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import { SLUG_MAX_LENGTH } from "../../shared/run-vocabulary.ts";
import type { AgentOutcome } from "../engine/types.ts";
import {
	agentLabelOf,
	isDegeneratePrompt,
	outcomeToWorkflowResult,
	present,
	restampRecordModel,
	workflowCallToExecuteOptions,
} from "../service/workflow-dispatch-helpers.ts";

const modelInfo = { id: "glm-5.1", name: "GLM", provider: "router-openai", reasoning: true };

const stampRecord = (over: Record<string, unknown>) =>
	({ model: "legacy/old-model", thinkingLevel: "low", ...over }) as Parameters<typeof restampRecordModel>[0];

const minimalOutcome = (): AgentOutcome =>
	({
		content: "done",
		engineId: "pi",
	}) as AgentOutcome;

describe("restampRecordModel（record.model/thinkingLevel 盖章单点）", () => {
	it("解析产物缺席 → 保留原盖章（防误清历史事实）", () => {
		const record = stampRecord({});
		restampRecordModel(record, { model: undefined, thinkingLevel: "high" });
		expect(record.model).toBe("legacy/old-model");
		expect(record.thinkingLevel).toBe("low");
	});

	it("解析命中 → model = provider/id 留痕词形 + thinkingLevel 同步覆盖", () => {
		const record = stampRecord({});
		restampRecordModel(record, { model: modelInfo, thinkingLevel: "high" });
		expect(record.model).toBe("router-openai/glm-5.1");
		expect(record.thinkingLevel).toBe("high");
	});
});

describe("outcomeToWorkflowResult（AgentOutcome → workflow SubagentResult 直映射）", () => {
	it("最小 outcome → 基础字段直映射，可选条件字段全缺位", () => {
		const result = outcomeToWorkflowResult(minimalOutcome(), undefined);
		expect(result).toEqual({ content: "done", parsedOutput: undefined, usage: undefined, durationMs: undefined, error: undefined, sessionId: undefined, sessionFile: undefined, worktreePath: undefined, toolCalls: undefined });
		expect("failureKind" in result).toBe(false);
		expect("failure" in result).toBe(false);
		expect("subagentId" in result).toBe(false);
	});

	it("全量 outcome → workflow 消费方依赖字段逐项透传（usage/sessionFile/failureKind/failure/subagentId/stderrTeePath/engineStopReason/retryAttempts/promptDisposition）", () => {
		const outcome = {
			...minimalOutcome(),
			failureKind: "engine_error",
			failure: { retryable: false, class: "engine", kind: "crashed" },
			parsedOutput: { ok: true },
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 3, turns: 1 },
			durationMs: 42,
			error: "oops: detail",
			sessionId: "sess-1",
			sessionFile: "/tmp/sess-1.jsonl",
			worktreePath: "/tmp/wt",
			stderrTeePath: "/tmp/stderr.jsonl",
			engineStopReason: "stop",
			retryAttempts: 2,
			promptDisposition: "taken_over",
			toolCalls: [],
		} as unknown as AgentOutcome;
		const result = outcomeToWorkflowResult(outcome, "sa-123");
		expect(result).toMatchObject({
			content: "done",
			failureKind: "engine_error",
			failure: outcome.failure,
			parsedOutput: { ok: true },
			usage: outcome.usage,
			durationMs: 42,
			error: "oops: detail",
			sessionId: "sess-1",
			sessionFile: "/tmp/sess-1.jsonl",
			subagentId: "sa-123",
			worktreePath: "/tmp/wt",
			stderrTeePath: "/tmp/stderr.jsonl",
			engineStopReason: "stop",
			retryAttempts: 2,
			promptDisposition: "taken_over",
			toolCalls: [],
		});
	});
});

describe("present（字段存在性查表）", () => {
	it("undefined → 空对象（键缺位）", () => {
		expect(present(undefined, (v) => ({ model: v }))).toEqual({});
	});
	it("有值（含 falsy）→ project 产出键值片段", () => {
		expect(present(false, (v) => ({ fork: v }))).toEqual({ fork: false });
		expect(present("m", (v) => ({ model: v }))).toEqual({ model: "m" });
	});
});

describe("isDegeneratePrompt（派发前 fail-fast 判据）", () => {
	it.each([undefined, null, 42, "", "   \n\t "])("非字符串 / 空串 / 纯空白 → true（%s）", (p) => {
		expect(isDegeneratePrompt(p)).toBe(true);
	});
	it("非空字符串 → false", () => {
		expect(isDegeneratePrompt("do the thing")).toBe(false);
	});
});

describe("agentLabelOf（slug / 报错归因同一口径）", () => {
	it("description 优先", () => {
		expect(agentLabelOf({ prompt: "p", description: "desc", agent: "worker" } as AgentCallOpts)).toBe("desc");
	});
	it("description 缺席回落 agent", () => {
		expect(agentLabelOf({ prompt: "p", agent: "worker" } as AgentCallOpts)).toBe("worker");
	});
	it("双缺 → unknown", () => {
		expect(agentLabelOf({ prompt: "p" } as AgentCallOpts)).toBe("unknown");
	});
});

describe("workflowCallToExecuteOptions（AgentCallOpts → ExecuteOptions 正向映射）", () => {
	it("全量 opts → 逐字段映射 + forkSource 换名 forkFromSessionFile", () => {
		const opts = {
			prompt: "do it",
			description: "plan review",
			agent: "worker",
			model: "router-openai/glm-5.1",
			thinkingLevel: "high",
			skillPath: "/tmp/skill.md",
			appendSystemPrompt: ["be terse"],
			schema: { type: "object" },
			maxTurns: 5,
			graceTurns: 1,
			fork: true,
			forkSource: "/tmp/parent.jsonl",
			worktree: true,
			cwd: "/tmp/cwd",
		} as AgentCallOpts;
		expect(workflowCallToExecuteOptions(opts)).toEqual({
			task: "do it",
			slug: "plan review",
			agent: "worker",
			model: "router-openai/glm-5.1",
			thinkingLevel: "high",
			skillPath: "/tmp/skill.md",
			appendSystemPrompt: ["be terse"],
			schema: { type: "object" },
			maxTurns: 5,
			graceTurns: 1,
			fork: true,
			forkFromSessionFile: "/tmp/parent.jsonl",
			worktree: true,
			cwd: "/tmp/cwd",
		});
	});

	it("超长标签 → slug 按 SLUG_MAX_LENGTH 截断（task 保留原文）", () => {
		const long = "x".repeat(SLUG_MAX_LENGTH + 10);
		const opts = { prompt: "p", description: long } as AgentCallOpts;
		const mapped = workflowCallToExecuteOptions(opts);
		expect(mapped.slug).toBe(long.slice(0, SLUG_MAX_LENGTH));
		expect(mapped.slug.length).toBe(SLUG_MAX_LENGTH);
		expect(mapped.task).toBe("p");
	});

	it("可选字段缺位 → ExecuteOptions 对应键缺位（scene/timeoutMs 等 worker 层独有字段不入映射）", () => {
		const mapped = workflowCallToExecuteOptions({ prompt: "p" } as AgentCallOpts);
		expect(mapped).toEqual({ task: "p", slug: "unknown" });
		expect("agent" in mapped).toBe(false);
		expect("forkFromSessionFile" in mapped).toBe(false);
	});
});
