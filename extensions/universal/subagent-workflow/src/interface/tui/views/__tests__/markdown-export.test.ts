/**
 * markdown-export 单测：`s` 导出契约（api.md 面板节——仅 journal 可证明内容）。
 * 断言面：身份/lifecycle/outcome/起止/usage、逐 phase/step、seq 混排日志、
 * 脱敏（secret → ***REDACTED***）、无 Budget / 无 Prompt 段 / 无 toolCalls 虚构。
 */
import { describe, expect, it } from "vitest";

import { reduce, type WorkflowRunEvent } from "@zhushanwen/subagent-core/workflow2";

import { buildTraceMarkdown } from "../markdown-export.ts";
import { formatDuration } from "../detail-content.ts";

const T0 = 1_000;

function fixtureEvents(): WorkflowRunEvent[] {
	const base = { v: 1 as const, ts: T0 };
	return [
		{
			...base,
			seq: 1,
			type: "run.created",
			runId: "wf2-1000-export",
			mainSessionId: "root-1",
			workflowName: "export-fixture",
			slug: "exp",
			displayScriptPath: "/display-only/export-fixture.js",
			scriptSource: 'phase("work");\nawait agent({ prompt: "p", name: "n1" });',
			args: { nested: { apiKey: "should-not-leak-args" } },
			declaredPhases: ["work"],
		},
		{ ...base, seq: 2, type: "phase.entered", occurrenceIndex: 0, phase: "work" },
		{ ...base, seq: 3, type: "run.logged", level: "log", message: "started with sk-probe12345678 in line" },
		{
			...base,
			seq: 4,
			type: "step.started",
			stepIndex: 0,
			attempt: 1,
			name: "n1",
			phaseOccurrenceIndex: 0,
			phase: "work",
			callSiteId: 1,
			inputHash: "hash0",
			reuse: false,
		},
		{
			...base,
			seq: 5,
			type: "step.settled",
			stepIndex: 0,
			attempt: 1,
			outcome: "done",
			durationMs: 1500,
			usage: { input: 20, output: 10, totalTokens: 30 },
			sessionFile: "/sessions/member-0.jsonl",
			memberSubagentId: "rec-0",
			result: { ok: true, value: "report with github_pat_0123456789abcdef token inside", rawText: "report with github_pat_0123456789abcdef token inside", durationMs: 1500 },
		},
		{ ...base, seq: 6, type: "run.settled", outcome: "partially_succeeded", failedSteps: [] },
	];
}

describe("buildTraceMarkdown", () => {
	const markdown = buildTraceMarkdown(reduce(fixtureEvents()));

	it("Run 身份 / lifecycle+outcome / 起止 / usage 累计在场", () => {
		expect(markdown).toContain("# Workflow Run: export-fixture (wf2-1000-export)");
		expect(markdown).toContain("- Status: terminal (partially_succeeded)");
		expect(markdown).toContain("- Script: /display-only/export-fixture.js");
		expect(markdown).toContain("- Slug: exp");
		expect(markdown).toContain("- Started: ");
		expect(markdown).toContain("- Ended: ");
		expect(markdown).toContain("- Usage: 30 tokens (input 20 / output 10)");
	});

	it("逐 PhaseOccurrence 与逐 Step 事实行（状态/模型/时长/token/成员指针）", () => {
		expect(markdown).toContain("### Phase: work (occurrence #0");
		expect(markdown).toContain("#### [#0] n1 — done");
		expect(markdown).toContain("- Duration: ");
		expect(markdown).toContain("- Tokens: 30 (input 20 / output 10)");
		expect(markdown).toContain("- memberSubagentId: rec-0");
		expect(markdown).toContain("- sessionFile: /sessions/member-0.jsonl");
		expect(markdown).toContain("**Result (redacted, truncated):**");
		expect(markdown).toContain("report with");
	});

	it("run.logged 按 seq 混排（seq 前缀行）", () => {
		expect(markdown).toContain("## Run log (seq-ordered)");
		expect(markdown).toMatch(/\[3\] \[log\] started with/);
	});

	it("终局 settlement 段（outcome）在场", () => {
		expect(markdown).toContain("## Settlement");
		expect(markdown).toContain("- Outcome: partially_succeeded");
	});

	it("脱敏面：前缀型 token 全遮蔽（日志与步骤结果两路）", () => {
		expect(markdown).not.toContain("sk-probe12345678");
		expect(markdown).toContain("***REDACTED***");
		expect(markdown).not.toContain("github_pat_0123456789abcdef");
		// args 不进导出（非 journal 可证回显面内容）。
		expect(markdown).not.toContain("should-not-leak-args");
	});

	it("无 Budget / 无 Prompt 段 / 无 toolCalls 虚构", () => {
		expect(markdown).not.toMatch(/Budget/i);
		expect(markdown).not.toContain("**Prompt:**");
		expect(markdown).not.toContain("toolCalls");
	});
});

describe("formatDuration", () => {
	it("秒/分/缺省三档", () => {
		expect(formatDuration(undefined)).toBe("-");
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(1500)).toBe("1.5s");
		expect(formatDuration(185_000)).toBe("3m5s");
	});
});
