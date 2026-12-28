/**
 * buildGoalGui 测试 — v1.1 meta head 架构。
 *
 * 覆盖：
 * - 内容根 = group（透明组合容器）：stats-line（status/turn，no-ask 生效时补项）+ list-tree（criteria）
 * - meta：title=slug、状态点语义（done/failed/idle/running）、托盘 icon（显式 'target' key）
 *   （D50：token 进度/tokens 统计项已随预算族退役，meta 无 progress）
 * - successCriteria 逐行 list-tree（不压扁/不截断/无 icon/不编号）
 */
import { describe, expect, it } from "vitest";

import { buildGoalGui } from "../projection/gui";
import { createGoalState } from "../engine/goal";
import type { GoalRuntimeState, GoalStatus } from "../engine/types";

function makeState(overrides: Partial<GoalRuntimeState> = {}): GoalRuntimeState {
	return {
		...createGoalState("test"),
		...overrides,
	};
}

/** 从 group children 中按 type 取组件（每个类型至多一个）。 */
function findChildComp(
	gui: ReturnType<typeof buildGoalGui>,
	type: string,
): { type: string; props: Record<string, unknown> } {
	if (gui.component.type !== "group") throw new Error(`root 应为 group，实际 ${gui.component.type}`);
	const children = gui.component.props.children as { type: string; props: Record<string, unknown> }[];
	const found = children.find((c) => c.type === type);
	if (!found) throw new Error(`children 中无 ${type} 组件`);
	return found;
}

describe("buildGoalGui（v1.1 meta head 架构）", () => {
	it("内容根 = group(stats-line + list-tree)，无 card（卡壳/head 归宿主壳层）", () => {
		const gui = buildGoalGui(
			makeState({
				currentTurnIndex: 3,
				successCriteria: ["all tests green"],
			}),
		);
		expect(gui.v).toBe(1);
		expect(gui.component.type).toBe("group");
		const stats = findChildComp(gui, "stats-line");
		expect(stats.props.items).toContainEqual(expect.objectContaining({ label: "status", value: "active" }));
		expect(stats.props.items).toContainEqual(expect.objectContaining({ label: "turn", value: "3" }));
		expect(findChildComp(gui, "list-tree")).toBeDefined();
		// 无 progress-bar（D50：token 进度已退役）
		expect(() => findChildComp(gui, "progress-bar")).toThrow();
	});

	it("meta：title=slug、status=running、无 progress（D50 预算族退役）", () => {
		const gui = buildGoalGui(
			makeState({
				slug: "fix-auth",
			}),
		);
		expect(gui.meta).toEqual({
			icon: "target",
			title: "fix-auth",
			status: "running",
		});
	});

	it("meta.icon 推显式 'target' key（协议形状 string；badge 不推）", () => {
		const gui = buildGoalGui(makeState({ slug: "fix-auth" }));
		// 协议形状：string（宿主按 lucide 名解析）或 { paths }（自定义形状）。
		// goal 只用 key 形态——与宿主内置 widgetKey 映射（'goal'→Target）同款，
		// 宿主改映射表也不会换掉 goal 图标。
		expect(gui.meta!.icon).toBe("target");
		// badge 留空：非托管态无徽标
		expect(gui.meta!.badge).toBeUndefined();
	});

	// ── no-ask 托管呈现（F3）──

	it("no-ask 生效（active + noAsk）→ meta.badge = 'no-ask' + stats-line 含 no-ask 项", () => {
		const gui = buildGoalGui(makeState({ noAsk: true }));
		expect(gui.meta!.badge).toBe("no-ask");
		const stats = findChildComp(gui, "stats-line");
		const items = stats.props.items as Array<{ label: string; value: string }>;
		const noAskItem = items.find((i) => i.label === "no-ask");
		expect(noAskItem).toBeDefined();
		expect(noAskItem!.value).toBe("on");
	});

	it("no-ask 非生效（noAsk 缺席 / paused + noAsk）→ 不推 badge、stats-line 无 no-ask 项", () => {
		const offGui = buildGoalGui(makeState());
		expect(offGui.meta!.badge).toBeUndefined();
		const pausedGui = buildGoalGui(
			makeState({ status: "paused", noAsk: true }),
		);
		expect(pausedGui.meta!.badge).toBeUndefined();
		for (const gui of [offGui, pausedGui]) {
			const stats = findChildComp(gui, "stats-line");
			const labels = (stats.props.items as { label?: string }[]).map((i) => i.label);
			expect(labels).not.toContain("no-ask");
		}
	});

	it.each([
		["complete", "done"],
		["blocked", "failed"],
		["cancelled", "failed"],
		["paused", "idle"],
	])("status %s → meta.status %s", (status, metaStatus) => {
		const gui = buildGoalGui(
			makeState({ status: status as GoalStatus }),
		);
		expect(gui.meta!.status).toBe(metaStatus);
	});

	it("stats-line 不含 tokens 项（D50 预算族退役）", () => {
		const gui = buildGoalGui(makeState({ currentTurnIndex: 5 }));
		const stats = findChildComp(gui, "stats-line");
		const labels = (stats.props.items as { label?: string }[]).map((i) => i.label);
		expect(labels).not.toContain("tokens");
	});

	it("slug 缺省 → meta.title 用 goalId 前 8 字符", () => {
		const state = makeState({ slug: undefined });
		expect(buildGoalGui(state).meta!.title).toBe(state.goalId.slice(0, 8));
	});

	it.each([
		["cancelled", "danger"],
		["blocked", "danger"],
		["paused", "warn"],
	])("status %s → stats-line status severity %s（S#2）", (status, severity) => {
		const gui = buildGoalGui(makeState({ status: status as GoalStatus }));
		const stats = findChildComp(gui, "stats-line");
		const items = stats.props.items as Array<{ label: string; severity?: string }>;
		const statusItem = items.find((i) => i.label === "status")!;
		expect(statusItem.severity).toBe(severity);
	});

	// ── successCriteria 逐行 list-tree ──

	it("多行 successCriteria → list-tree 每行一条纯文本 item（用户报障场景）", () => {
		const gui = buildGoalGui(
			makeState({
				successCriteria: ["输出 Node.js 版本号", "输出 extensions 目录下的子目录列表"],
			}),
		);
		const tree = findChildComp(gui, "list-tree");
		// 无 icon（所有行同 icon 是无信息量装饰）、不编号（criteria 文本常自带编号）
		expect(tree.props.numbered).toBeUndefined();
		expect(tree.props.items).toEqual([
			{ label: "输出 Node.js 版本号", depth: 0 },
			{ label: "输出 extensions 目录下的子目录列表", depth: 0 },
		]);
	});

	it("超 80 字符的 criteria 行不截断；空行过滤；无 criteria → 无 list-tree", () => {
		const longLine = "x".repeat(120);
		const longGui = buildGoalGui(makeState({ successCriteria: [longLine] }));
		expect(findChildComp(longGui, "list-tree").props.items).toEqual([{ label: longLine, depth: 0 }]);

		const gapGui = buildGoalGui(makeState({ successCriteria: ["a", "b"] }));
		expect(findChildComp(gapGui, "list-tree").props.items).toHaveLength(2);

		const noneGui = buildGoalGui(makeState({ successCriteria: undefined }));
		expect(() => findChildComp(noneGui, "list-tree")).toThrow();
	});
});
