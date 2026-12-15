// format-branches.test.ts — format.ts workflow 视图差异段的分支补支（mock 型单测）。
//
// 被测单元 = interface/format/format.ts 两处防御/回退分支：
// - statusColorToken 的 default 臂（显式联合之外的 status 文本 → muted 中性档），
//   经 statusDotStr 公共出口驱动；
// - buildPhaseGroups 的推导回退臂（未注入 phase 折叠派生视图 / 派生视图无该行 →
//   「组内全部节点 completed」推导兜底）与派生视图权威臂（settledAt 有无即真值）。
import { describe, expect, it } from "vitest";

import type { ExecutionTraceNode } from "@zhushanwen/subagent-core";

import { buildPhaseGroups, statusDotStr, type StatusText, type ThemeLike } from "../format.ts";

/** 无 ANSI theme 桩：fg 输出 `token:text` 便于断言色档。 */
const theme: ThemeLike = {
	bg: (_c, t) => t,
	fg: (token, text) => `${token}:${text}`,
	bold: (t) => t,
	underline: (t) => t,
};

function node(overrides: Partial<ExecutionTraceNode>): ExecutionTraceNode {
	return {
		stepIndex: 0,
		agent: "/abs/agent.md",
		task: "do it",
		model: "p/m",
		status: "completed",
		...overrides,
	} as ExecutionTraceNode;
}

describe("statusDotStr 色档映射", () => {
	it("显式联合内：running → warning、failed → error、cancelled → muted", () => {
		expect(statusDotStr("running", theme)).toBe("warning:●");
		expect(statusDotStr("failed", theme)).toBe("error:●");
		expect(statusDotStr("cancelled", theme)).toBe("muted:●");
	});

	it("联合外未知 status → default 臂 muted（新词表未接时中性降档）", () => {
		const unknown = "queued" as StatusText;
		expect(statusDotStr(unknown, theme)).toBe("muted:●");
	});
});

describe("buildPhaseGroups phase 完成判定", () => {
	it("未注入派生视图 → 推导兜底：全 completed 即 settled，否则 running", () => {
		const groups = buildPhaseGroups([
			node({ stepIndex: 0, phase: "p1", status: "completed" }),
			node({ stepIndex: 1, phase: "p1", status: "completed" }),
			node({ stepIndex: 2, phase: "p2", status: "running" }),
			node({ stepIndex: 3, status: "completed" }),
		]);
		expect(groups).toHaveLength(3);
		const p1 = groups.find((g) => g.name === "p1");
		expect(p1?.doneCount).toBe(2);
		expect(p1?.nodes).toHaveLength(2);
		expect(p1?.settled).toBe(true);
		expect(groups.find((g) => g.name === "p2")?.settled).toBe(false);
		// (default) 组映射为空名（NO_PHASE → ""）
		expect(groups.find((g) => g.name === "")?.doneCount).toBe(1);
	});

	it("派生视图在场 → settledAt 有无为权威（running 行不回落推导）", () => {
		const nodes = [node({ stepIndex: 0, phase: "p1", status: "completed" }), node({ stepIndex: 1, phase: "p1", status: "completed" })];
		// 全 completed 组：派生视图行 settledAt 缺席 → running（推导会误判 settled）
		const running = buildPhaseGroups(nodes, { p1: { startedAt: "2026-01-01T00:00:00Z" } });
		expect(running[0]?.settled).toBe(false);
		// settledAt 在场 → settled（即使组内节点含非 completed 也不回落推导）
		const mixed = [node({ stepIndex: 0, phase: "p1", status: "completed" }), node({ stepIndex: 1, phase: "p1", status: "running" })];
		const settled = buildPhaseGroups(mixed, { p1: { startedAt: "2026-01-01T00:00:00Z", settledAt: "2026-01-01T00:01:00Z" } });
		expect(settled[0]?.settled).toBe(true);
		// 派生视图无该 phase 行 → 该组回落推导兜底
		const fallback = buildPhaseGroups(nodes, { other: { startedAt: "2026-01-01T00:00:00Z" } });
		expect(fallback[0]?.settled).toBe(true);
	});
});
