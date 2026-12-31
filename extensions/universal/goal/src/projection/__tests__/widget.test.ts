/**
 * widget.ts 测试 — projection 层渲染（TC-2）
 *
 * 覆盖：
 * - toSingleLine: 多行压缩
 * - renderStatusLine: slug 标题（fallback objective 截断）+ 状态后缀 + cancelled 短路
 * - renderWidgetLines: cancelled 短路 + 标题行 + criteria 摘要单行（Objective 全文行已移除，GAP-8；token/耗时行随 D50 预算族退役）
 * - renderTerminalStatusLine: 终态单行 + cancelled 短路
 * - updateWidget: FR-6.6 hasUI 检查 + 终态折叠 + cancelled 清除
 *
 * 用 passthrough ThemeLike（fg/bold 返回原文），断言渲染逻辑而非颜色。
 */
import { describe, expect, it } from "vitest";

import { createGoalState } from "../../engine/goal";
import type { GoalRuntimeState, GoalStatus } from "../../engine/types";
import type { ThemeLike, UiPort, GoalHistoryEntry } from "../../ports";
import { createGoalSession } from "../../session";
import { OBJECTIVE_DISPLAY_LIMIT, OBJECTIVE_TRUNCATE_KEEP } from "../../constants";
import { formatDuration, formatHistoryEntry } from "../../adapters/command-adapter";
import { escapeXmlText } from "../prompts";
import {
	renderStatusLine,
	renderTerminalStatusLine,
	renderWidgetLines,
	toSingleLine,
	updateWidget,
} from "../widget";

// ── Passthrough theme（断言渲染逻辑，不含颜色干扰）────

const theme: ThemeLike = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

// ── 辅助 ─────────────────────────────────────────────

function makeState(overrides?: Partial<GoalRuntimeState>): GoalRuntimeState {
	return {
		...createGoalState("test objective"),
		status: "active",
		...overrides,
	};
}

// ── toSingleLine ─────────────────────────────────────

describe("toSingleLine", () => {
	it("多行 → 空格分隔单行 + 去首尾空白（不折叠连续空格）", () => {
		expect(toSingleLine("hello\nworld")).toBe("hello world");
		expect(toSingleLine("a\nb\nc")).toBe("a b c");
		expect(toSingleLine("  trimmed  ")).toBe("trimmed");
	});
	it("单行原样返回（trim）", () => {
		expect(toSingleLine("  single  ")).toBe("single");
	});
});

// ── renderStatusLine ─────────────────────────────────

describe("renderStatusLine", () => {
	it("cancelled → 空字符串（短路）", () => {
		expect(renderStatusLine(makeState({ status: "cancelled" }), theme)).toBe("");
	});

	it("active 状态：标题用 slug（fallback objective）+ turn 计数", () => {
		const text = renderStatusLine(makeState({ status: "active", currentTurnIndex: 3 }), theme);
		// 无 slug 时 fallback 到 objective 截断
		expect(text).toContain("◆ test objective");
		expect(text).toContain("Turn 3"); // currentTurnIndex
	});

	it("active 状态有 slug → 标题用 slug", () => {
		const text = renderStatusLine(
			makeState({ status: "active", slug: "refactor-auth", currentTurnIndex: 2 }),
			theme,
		);
		expect(text).toContain("◆ refactor-auth");
		expect(text).not.toContain("test objective"); // slug 优先，objective 不显示
	});

	it.each([
		["blocked", "⊘ Blocked"],
		["paused", "⏸ Paused"],
		["complete", "✓ Completed"],
	])("renderStatusLine %s → 含后缀 %s", (status, suffix) => {
		expect(renderStatusLine(makeState({ status: status as GoalStatus }), theme)).toContain(suffix);
	});

	it("active 状态行不含 token/耗时段（D50 预算族退役）", () => {
		const text = renderStatusLine(makeState({ status: "active", currentTurnIndex: 1 }), theme);
		expect(text).not.toContain("tokens");
		expect(text).not.toContain("%");
	});
});

// ── renderTerminalStatusLine ─────────────────────────

describe("renderTerminalStatusLine", () => {
	it("cancelled → 空字符串", () => {
		expect(renderTerminalStatusLine(makeState({ status: "cancelled" }), theme)).toBe("");
	});
});

// ── renderWidgetLines ────────────────────────────────

describe("renderWidgetLines", () => {
	it("cancelled → 空数组", () => {
		expect(renderWidgetLines(makeState({ status: "cancelled" }), theme)).toEqual([]);
	});

	it("active → 不含 objective 全文行（精简，slug 作标题）", () => {
		const lines = renderWidgetLines(makeState({ status: "active" }), theme);
		// GAP-8: 移除 Objective 全文行（slug 已作标题）
		expect(lines.some((l) => l.includes("Objective:"))).toBe(false);
	});

	it("active 无 slug → 标题 fallback objective 截断", () => {
		const lines = renderWidgetLines(makeState({ status: "active" }), theme);
		expect(lines[0]).toContain("◆ test objective");
	});

	it("active → 不含 token/Time 行（D50 预算族退役）", () => {
		const lines = renderWidgetLines(makeState({ status: "active" }), theme);
		expect(lines.some((l) => l.includes("Token:"))).toBe(false);
		expect(lines.some((l) => l.includes("Time:"))).toBe(false);
	});

	it("有 successCriteria → 含 ✓ 摘要行", () => {
		const lines = renderWidgetLines(
			makeState({ status: "active", successCriteria: ["all tests green"] }),
			theme,
		);
		expect(lines.some((l) => l.includes("✓") && l.includes("all tests green"))).toBe(true);
	});

	it("successCriteria 多项 → 分号连接显示", () => {
		const lines = renderWidgetLines(
			makeState({ status: "active", successCriteria: ["tests pass", "tsc clean"] }),
			theme,
		);
		expect(lines.some((l) => l.includes("✓") && l.includes("tests pass; tsc clean"))).toBe(true);
	});

	it("successCriteria 超长 → 截断为 ...（OBJECTIVE_TRUNCATE_KEEP）", () => {
		const long = "x".repeat(OBJECTIVE_DISPLAY_LIMIT + 10); // > 80 字符触发截断
		const lines = renderWidgetLines(
			makeState({ status: "active", successCriteria: [long] }),
			theme,
		);
		const criteriaLine = lines.find((l) => l.includes("✓"))!;
		expect(criteriaLine).toContain("...");
		// 截断后保留前 OBJECTIVE_TRUNCATE_KEEP(77) 字符
		expect(criteriaLine).toContain("x".repeat(OBJECTIVE_TRUNCATE_KEEP));
	});

	it("无 successCriteria → 不出现 ✓ 摘要行", () => {
		const lines = renderWidgetLines(makeState({ status: "active" }), theme);
		// active 状态行无 ✓（✓ Completed 仅出现在 complete 终态行）
		expect(lines.some((l) => l.includes("✓"))).toBe(false);
	});
});

// ── updateWidget（FR-6.6 hasUI 检查 + dual payload）──

interface RecordedCall {
	method: "setWidget" | "setStatus";
	args: unknown[];
}

/** UiPort fake：记录 setWidget/setStatus 调用（setWidget 现为 dual payload 单签名）。 */
function makeUiPort(hasUI: boolean): { ui: UiPort; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const ui = {
		hasUI,
		setWidget(name: string, content: unknown) {
			calls.push({ method: "setWidget", args: [name, content] });
		},
		setStatus(name: string, text: unknown) {
			calls.push({ method: "setStatus", args: [name, text] });
		},
		notify() {},
		theme: {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		},
	} as UiPort;
	return { ui, calls };
}

describe("updateWidget (FR-6.6 hasUI guard)", () => {
	it("hasUI=false → 不调 setWidget/setStatus（headless 检查）", () => {
		const { ui, calls } = makeUiPort(false);
		const session = createGoalSession();
		session.state = makeState({ status: "active" });
		updateWidget(session, ui);
		expect(calls).toHaveLength(0); // FR-6.6
	});

	it("session.state=null → 清除 widget + status", () => {
		const { ui, calls } = makeUiPort(true);
		updateWidget(createGoalSession(), ui);
		expect(calls.some((c) => c.method === "setWidget" && c.args[1] === undefined)).toBe(true);
		expect(calls.some((c) => c.method === "setStatus" && c.args[1] === undefined)).toBe(true);
	});

	it("cancelled → 清除 widget + status", () => {
		const { ui, calls } = makeUiPort(true);
		const session = createGoalSession();
		session.state = makeState({ status: "cancelled" });
		updateWidget(session, ui);
		expect(calls.some((c) => c.method === "setWidget" && c.args[1] === undefined)).toBe(true);
		expect(calls.some((c) => c.method === "setStatus" && c.args[1] === undefined)).toBe(true);
	});

	it("终态（非 cancelled）→ setStatus 终态单行 + setWidget undefined", () => {
		const { ui, calls } = makeUiPort(true);
		const session = createGoalSession();
		session.state = makeState({ status: "complete" });
		updateWidget(session, ui);
		const statusCall = calls.find((c) => c.method === "setStatus");
		expect(statusCall!.args[1]).toEqual(expect.stringContaining("✓ Completed"));
		expect(statusCall!.args[1]).toEqual(expect.stringContaining("◆ Goal")); // renderTerminalStatusLine 前缀
		expect(calls.some((c) => c.method === "setWidget" && c.args[1] === undefined)).toBe(true);
	});

	it("active → setStatus + setWidget dual payload（text 臂正常渲染）", () => {
		const { ui, calls } = makeUiPort(true);
		const session = createGoalSession();
		session.state = makeState({ status: "active" });
		updateWidget(session, ui);
		const statusCall = calls.find((c) => c.method === "setStatus");
		expect(statusCall!.args[1]).toEqual(expect.stringContaining("◆"));
		expect(statusCall!.args[1]).toEqual(expect.stringContaining("Turn"));
		const widgetCall = calls.find((c) => c.method === "setWidget");
		const payload = widgetCall!.args[1] as { gui: unknown; text: string[] };
		// text 臂只含标题行 + criteria 摘要（无 token/耗时行——D50 预算族退役）
		expect(payload.text.length).toBeGreaterThan(0);
	});
});

// ── updateWidget dual payload（gui 臂 = projection/gui.ts buildGoalGui 信封）──

describe("updateWidget dual payload（gui 臂）", () => {
	it("active → gui 臂 v1.1 信封（group + meta，无 progress——D50 预算族退役）", () => {
		const { ui, calls } = makeUiPort(true);
		const session = createGoalSession();
		session.state = makeState({ status: "active" });
		updateWidget(session, ui);
		const widgetCall = calls.find((c) => c.method === "setWidget" && c.args[0] === "goal");
		const payload = widgetCall!.args[1] as {
			gui: {
				component: { type: string };
				meta: { title: string; progress?: unknown; icon?: string | { paths: string[] } };
			};
			text: string[];
		};
		// v1.1：gui 臂整个 GuiRenderResult（group 组合根 + meta 宿主元数据，head 由壳层渲染）
		expect(payload.gui.component.type).toBe("group");
		expect(payload.gui.meta.progress).toBeUndefined();
		// 托盘 icon 随 dual payload 的 gui 臂到达宿主（协议形状 = string key）
		expect(payload.gui.meta.icon).toBe("target");
		// text 臂同步构造（TUI 渲染行）
		expect(payload.text.length).toBeGreaterThan(0);
	});
});

// ── 纯格式化函数（原 format.test.ts，test-growth files 门并簇 2026-12：
// ── formatTokens / formatMinutes / formatDuration / formatHistoryEntry /
// ── escapeXmlText 边界覆盖 TC-format 原样搬入，test 名与断言零变化）──

function makeHistoryEntry(overrides?: Partial<GoalHistoryEntry>): GoalHistoryEntry {
	return {
		goalId: "g1",
		objective: "build the feature",
		status: "complete",
		elapsedSeconds: 90,
		timestamp: 1000,
		...overrides,
	};
}

// ── formatDuration（history 用，始终带秒；旧 entry elapsedSeconds 显示）──

describe("formatDuration", () => {
	it.each([
		["0 → 0m0s", 0, "0m0s"],
		["59 → 0m59s", 59, "0m59s"],
		["60 → 1m0s", 60, "1m0s"],
		["61 → 1m1s", 61, "1m1s"],
		["3599 → 59m59s", 3599, "59m59s"],
		["3600 → 60m0s（超过 1 小时仍按分计）", 3600, "60m0s"],
	])("%s", (_name, input, expected) => {
		expect(formatDuration(input)).toBe(expected);
	});
});

// ── formatHistoryEntry（history 单条渲染）────────────

describe("formatHistoryEntry", () => {
	it.each([
		["complete → ✓", "complete", "✓"],
		["cancelled → ✗", "cancelled", "✗"],
		["legacy 预算终态 → ?（icon 词表收敛，状态文本原样展示）", "budget_limited", "?"],
		["未知 status → ?", "active", "?"],
	])("%s", (_name, status, icon) => {
		const lines = formatHistoryEntry(makeHistoryEntry({ status, elapsedSeconds: 0 }), 0);
		expect(lines[0]).toContain(icon);
		expect(lines[1]).toContain(`| ${status}`);
	});

	it("index 从 0 起，输出序号 = index+1", () => {
		expect(formatHistoryEntry(makeHistoryEntry(), 0)[0]).toMatch(/^1\. /);
		expect(formatHistoryEntry(makeHistoryEntry(), 2)[0]).toMatch(/^3\. /);
	});

	it("有 slug → 标题用 slug（优先于 objective，不截断）", () => {
		const lines = formatHistoryEntry(
			makeHistoryEntry({ slug: "refactor-auth", objective: "long objective ignored" }),
			0,
		);
		expect(lines[0]).toContain("refactor-auth");
		expect(lines[0]).not.toContain("long objective ignored");
	});

	it("无 slug 短 objective → 标题用原 objective", () => {
		const lines = formatHistoryEntry(
			makeHistoryEntry({ objective: "short obj", slug: undefined }),
			0,
		);
		expect(lines[0]).toContain("short obj");
		expect(lines[0]).not.toContain("...");
	});

	it("无 slug 长 objective → 截断到 OBJECTIVE_TRUNCATE_KEEP + ...", () => {
		const long = "x".repeat(OBJECTIVE_DISPLAY_LIMIT + 10);
		const lines = formatHistoryEntry(
			makeHistoryEntry({ objective: long, slug: undefined }),
			0,
		);
		expect(lines[0]).toContain(`${"x".repeat(OBJECTIVE_TRUNCATE_KEEP)}...`);
		expect(lines[0]).not.toContain(`${"x".repeat(OBJECTIVE_DISPLAY_LIMIT + 10)}`);
	});

	it("详情行格式：3 空格缩进 + duration + status（旧 entry 含 elapsedSeconds）", () => {
		const lines = formatHistoryEntry(
			makeHistoryEntry({ status: "complete", elapsedSeconds: 90 }),
			0,
		);
		// formatDuration(90) = "1m30s"
		expect(lines[1]).toBe("   1m30s | complete");
	});

	it("新 entry 无 elapsedSeconds（D50）→ 详情行只含 status，不显示耗时", () => {
		const lines = formatHistoryEntry(
			makeHistoryEntry({ status: "complete", elapsedSeconds: undefined }),
			0,
		);
		expect(lines[1]).toBe("   complete");
	});

	it("输出固定 2 行（标题行 + 详情行）", () => {
		expect(formatHistoryEntry(makeHistoryEntry(), 0)).toHaveLength(2);
	});
});

// ── escapeXmlText（XML text 转义，不转义引号）────────

describe("escapeXmlText", () => {
	it.each([
		["& → &amp;", "&", "&amp;"],
		["< → &lt;", "<", "&lt;"],
		["> → &gt;", ">", "&gt;"],
		["空串 → 空串", "", ""],
		["正常文本不变", "hello world", "hello world"],
		['双引号不转义（XML text 语义，非 attribute）', '"', '"'],
		["单引号不转义", "'", "'"],
	])("%s", (_name, input, expected) => {
		expect(escapeXmlText(input)).toBe(expected);
	});

	it("混合字符全部转义", () => {
		expect(escapeXmlText("a&b<c>")).toBe("a&amp;b&lt;c&gt;");
	});

	it("& 先于 < 转义（顺序保护，避免 &lt; 的 & 被二次转义）", () => {
		// 输入 "&<"：& 先转 → "&amp;<"，再 < 转 → "&amp;&lt;"
		// 若顺序反（先 < 后 &）会得到 "&amp;&amp;lt;"（错误双重转义）
		expect(escapeXmlText("&<")).toBe("&amp;&lt;");
	});
});
