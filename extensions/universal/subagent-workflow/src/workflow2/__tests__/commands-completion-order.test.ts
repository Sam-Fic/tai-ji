/**
 * /workflows 二级补全排序（card-07-A12；api.md 命令节声明）。
 *
 * api.md：二级补全按 `running` → `interrupted` → `terminal` 分组、组内 createdAt 倒序。
 * 引擎 listSummaries 只承诺 runId 倒序（runId 内嵌毫秒时间戳 = createdAt），生命周期分组
 * 必须由命令层补——本用例锁该声明，引擎边界用 mock 提供任意返回序。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

const { listSummaries } = vi.hoisted(() => ({
	listSummaries: vi.fn<() => Array<Record<string, unknown>>>(() => []),
}));

vi.mock("../engine-assembly.ts", () => ({
	getWorkflow2Assembly: () => ({ engine: { listSummaries }, rootSessionId: "01a26ff7-7cba-77c1-b1f8-8fcf7d103167" }),
	requireRootSessionId: () => "01a26ff7-7cba-77c1-b1f8-8fcf7d103167",
}));

import { registerWorkflow2Commands } from "../commands.ts";

type Completion = { value: string; label: string; description: string };

/** 捕获 /workflows 的 getArgumentCompletions（假 pi 只留本用例消费面）。 */
function workflowsCompletions(): (prefix: string) => Completion[] | null {
	let handler: ((prefix: string) => Completion[] | null) | undefined;
	const pi = {
		registerCommand: (name: string, opts: { getArgumentCompletions?: (prefix: string) => Completion[] | null }) => {
			if (name === "workflows") handler = opts.getArgumentCompletions;
		},
	} as unknown as ExtensionAPI;
	registerWorkflow2Commands(pi);
	if (handler === undefined) throw new Error("/workflows getArgumentCompletions not registered");
	return handler;
}

describe("/workflows 二级补全排序", () => {
	it("running → interrupted → terminal 分组，组内 createdAt（runId 内嵌时间戳）倒序", () => {
		listSummaries.mockReturnValue([
			{ runId: "wf2-1797174960000-oldterminal", lifecycle: "terminal", name: "old-terminal" },
			{ runId: "wf2-1797174962000-interrupted", lifecycle: "interrupted", name: "mid" },
			{ runId: "wf2-1797174961000-running", lifecycle: "running", name: "live" },
			{ runId: "wf2-1797174963000-newterminal", lifecycle: "terminal", name: "new-terminal" },
		]);

		const completions = workflowsCompletions()("abort ");
		expect(completions).not.toBeNull();
		expect(completions!.map((c) => c.value)).toEqual([
			"abort wf2-1797174961000-running",
			"abort wf2-1797174962000-interrupted",
			"abort wf2-1797174963000-newterminal",
			"abort wf2-1797174960000-oldterminal",
		]);
	});

	it("一级补全仍是 abort / resume（无前缀时才提供）", () => {
		const completions = workflowsCompletions()("");
		expect(completions?.map((c) => c.value)).toEqual(["abort ", "resume "]);
	});
});
