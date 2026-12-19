/**
 * workflow2 TUI 面板视图单测（panel-model / panel-render / panel-nav 三模块，原三个
 * 测试文件并入一处，test-growth files 棘轮）：
 *
 * - panel-model：折叠视图 → 共享画布派生的面板模型装配 + seq 去重缓冲。事件夹具走
 *   共享 reduce()（与引擎同一折叠实现，不手工捏视图）；骨架直调共享
 *   parseCallSiteSkeleton（禁手填坐标）。断言面：
 *   · 批量同卡分组（同 callSiteId 多实例 → 一卡 ×N，双卡分裂 bug 的构造性消除）
 *   · 同名主调/重试不窜列（异 callSiteId 各自一卡一实例）
 *   · helper 转发点跨 caller phase 列各一张卡（E25；实例按 I10 强归属落列）
 *   · 未归属实例显式虚拟分组（零伪造静态卡）
 *   · JournalViewBuffer：订阅先于读的 seq 去重（api.md 数据通道第 1-3 条）
 * - renderPanelFrame 渲染冒烟（真视图渲染链：模型+导航态+主题桩 → 终端行）：
 *   断言框线/卡概览/零 * 零 L:col（B19③ 的 TUI 侧预演断言）。
 * - panel-nav：三级导航按键裁决、clamp（伪节点消除）与 L2 滚动收敛。matchesKey 以
 *   最小映射注入（与 pi-tui 语义同形），不依赖 SDK mock。
 */
import { describe, expect, it } from "vitest";

import { reduce, type WorkflowRunEvent } from "@zhushanwen/subagent-core/workflow2";

import { buildPanelModel, JournalViewBuffer, parsePanelSkeleton, seqOrderedLogs } from "../panel-model.ts";
import { renderPanelFrame } from "../panel-render.ts";
import {
	applyPanelScroll,
	clampPanelNav,
	clampPanelScroll,
	initialPanelNavState,
	processPanelKey,
	type PanelNavKeyId,
} from "../panel-nav.ts";
import type { ThemeLike } from "../../../format/format.ts";

// ── panel-model：模型装配 + seq 去重 ─────────────────────────────────────

/** 夹具脚本：helper 转发（源码 1 个调用点，运行 2 实例）+ 同名主调/重试对（RFL 同形段模式的最小化身）。 */
const SCRIPT_SOURCE = `
async function forwardOnce() {
  return await agent({ prompt: "fwd", name: "forward-step" });
}
phase("Review");
const a = await agent({ prompt: "agg round", name: "aggregate" });
const b = await agent({ prompt: "agg retry", name: "aggregate" });
const h = await forwardOnce();
phase("Fix");
const h2 = await forwardOnce();
`;

const T0 = 1_000;
/** 事件夹具：4 步（agg a/b + forward×2）+ 1 个未归属步；Review→Fix 两 occurrence。 */
function fixtureEvents(): WorkflowRunEvent[] {
	const base = { v: 1 as const, ts: T0 };
	return [
		{
			...base,
			seq: 1,
			type: "run.created",
			runId: "wf2-1000-abc",
			mainSessionId: "root-1",
			workflowName: "panel-fixture",
			displayScriptPath: "/display-only/panel-fixture.js",
			scriptSource: SCRIPT_SOURCE,
			args: {},
		},
		{ ...base, seq: 2, type: "phase.entered", occurrenceIndex: 0, phase: "Review" },
		{ ...base, seq: 3, type: "step.started", stepIndex: 0, attempt: 1, name: "aggregate", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 2, inputHash: "h0", reuse: false },
		{ ...base, seq: 4, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", durationMs: 100, usage: { input: 10, output: 5, totalTokens: 15 }, result: { ok: true, value: "agg-a ok", rawText: "agg-a ok", durationMs: 100 } },
		{ ...base, seq: 5, type: "step.started", stepIndex: 1, attempt: 1, name: "aggregate", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 3, inputHash: "h1", reuse: false },
		{ ...base, seq: 6, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", durationMs: 120, usage: { input: 11, output: 6, totalTokens: 17 }, result: { ok: true, value: "agg-b ok", rawText: "agg-b ok", durationMs: 120 } },
		{ ...base, seq: 7, type: "step.started", stepIndex: 2, attempt: 1, name: "forward-step", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 1, inputHash: "h2", reuse: false },
		{ ...base, seq: 8, type: "step.settled", stepIndex: 2, attempt: 1, outcome: "done", durationMs: 80, usage: { input: 4, output: 2, totalTokens: 6 }, result: { ok: true, value: "fwd-review ok", rawText: "fwd-review ok", durationMs: 80 } },
		{ ...base, seq: 9, type: "phase.entered", occurrenceIndex: 1, phase: "Fix" },
		{ ...base, seq: 10, type: "step.started", stepIndex: 3, attempt: 1, name: "forward-step", phaseOccurrenceIndex: 1, phase: "Fix", callSiteId: 1, inputHash: "h3", reuse: false },
		{ ...base, seq: 11, type: "step.settled", stepIndex: 3, attempt: 1, outcome: "done", durationMs: 90, usage: { input: 5, output: 3, totalTokens: 8 }, result: { ok: true, value: "fwd-fix ok", rawText: "fwd-fix ok", durationMs: 90 } },
		{ ...base, seq: 12, type: "run.logged", level: "log", message: "mid-run diagnostic", phaseOccurrenceIndex: 1, phase: "Fix" },
		{ ...base, seq: 13, type: "step.started", stepIndex: 4, attempt: 1, name: "opaque-step", inputHash: "h4", reuse: false },
		{ ...base, seq: 14, type: "run.settled", outcome: "done" },
	];
}

describe("buildPanelModel", () => {
	const events = fixtureEvents();
	const view = reduce(events);
	const skeleton = parsePanelSkeleton(view);
	const model = buildPanelModel(view, skeleton);

	it("骨架来自首帧源码：3 个 agent 调用点 + callerPhases 采集", () => {
		expect(skeleton.parsed).toBe(true);
		expect(skeleton.callSites).toHaveLength(3);
		const forwardSite = skeleton.callSites.find((site) => site.literalValue === "forward-step");
		expect(forwardSite?.phase).toBeNull();
		expect(forwardSite?.callerPhases).toEqual(["Review", "Fix"]);
	});

	it("Review/Fix 两列（同 cycle）；未归属实例成显式虚拟分组", () => {
		expect(model.occurrences.map((occ) => occ.phase)).toEqual(["Review", "Fix", "(unattributed)"]);
		expect(model.occurrences[0]?.cycle).toBe(1);
		expect(model.occurrences[1]?.cycle).toBe(1);
		expect(model.unattributedStepIndices).toEqual([4]);
	});

	it("同名主调/重试各一卡一实例（同列同名塌缩消双卡）；转发点跨两列各一张卡（E25）", () => {
		const review = model.occurrences[0];
		expect(review).toBeDefined();
		const cards = review?.cards ?? [];
		// 共享派生对同列同名静态点做塌缩消歧（首个保留可读名，后续追加 callSiteId）——
		// 旧「双卡分裂」bug 的构造性消除落在共享派生，TUI 与 GUI 同源。
		const aggCards = cards.filter((card) => card.title === "aggregate" || card.title === "aggregate #3");
		expect(aggCards.map((card) => card.title).sort()).toEqual(["aggregate", "aggregate #3"].sort());
		expect(aggCards.map((card) => card.instances.map((instance) => instance.stepIndex)).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))).toEqual([[0], [1]]);
		const fwdCards = cards.filter((card) => card.title === "forward-step");
		expect(fwdCards).toHaveLength(1);
		expect(fwdCards[0]?.instances.map((instance) => instance.stepIndex)).toEqual([2]);

		const fix = model.occurrences[1];
		const fixCards = fix?.cards ?? [];
		const fixFwd = fixCards.filter((card) => card.title === "forward-step");
		expect(fixFwd).toHaveLength(1);
		expect(fixFwd[0]?.instances.map((instance) => instance.stepIndex)).toEqual([3]);
		expect(fixCards.some((card) => card.title === "aggregate")).toBe(false);
	});

	it("未归属虚拟列只列实例、零静态卡；token 三级合计正确", () => {
		const unattributed = model.occurrences[2];
		expect(unattributed?.cards).toHaveLength(0);
		expect(unattributed?.stepIndices).toEqual([4]);
		expect(model.totalTokens).toBe(46);
		expect(model.stepCount).toBe(5);
		expect(model.settledCount).toBe(5);
	});

	it("run.settled 已收敛：零 running 残留（终局僵尸 bug 的折叠侧消除）", () => {
		for (const step of model.stepByIndex.values()) {
			expect(step.status).not.toBe("running");
		}
	});
});

describe("JournalViewBuffer（订阅先于读的 seq 去重）", () => {
	const viewOf = (seq: number) => reduce(fixtureEvents().filter((event) => event.seq <= seq));

	it("订阅与读取之间到达的事件：seq 较新的视图胜出", () => {
		const buffer = new JournalViewBuffer();
		buffer.offer({ event: { seq: 6, type: "step.settled" } as never, view: viewOf(6) });
		const baseline = buffer.takeBaseline(viewOf(4));
		expect(baseline.seq).toBe(6);
		expect(buffer.drain()).toBeUndefined();
	});

	it("基线更新时缓冲中旧事件不回灌", () => {
		const buffer = new JournalViewBuffer();
		buffer.offer({ event: { seq: 3, type: "step.started" } as never, view: viewOf(3) });
		const baseline = buffer.takeBaseline(viewOf(5));
		expect(baseline.seq).toBe(5);
		expect(buffer.drain()).toBeUndefined();
	});

	it("后续提交取最新；重复/陈旧 seq 去重", () => {
		const buffer = new JournalViewBuffer();
		const baseline = buffer.takeBaseline(viewOf(4));
		expect(baseline.seq).toBe(4);
		buffer.offer({ event: { seq: 5, type: "step.settled" } as never, view: viewOf(5) });
		buffer.offer({ event: { seq: 5, type: "step.settled" } as never, view: viewOf(5) });
		buffer.offer({ event: { seq: 7, type: "run.logged" } as never, view: viewOf(7) });
		const drained = buffer.drain();
		expect(drained?.seq).toBe(7);
		expect(buffer.drain()).toBeUndefined();
		// 已应用 seq 之后的迟到事件被丢弃。
		buffer.offer({ event: { seq: 4, type: "step.started" } as never, view: viewOf(4) });
		expect(buffer.drain()).toBeUndefined();
	});
});

describe("seqOrderedLogs", () => {
	it("日志按 seq 升序（导出「按 seq 混排」的顺序保证）", () => {
		const view = reduce(fixtureEvents());
		const seqs = seqOrderedLogs(view).map((entry) => entry.seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
		// seq 12 是夹具里唯一 run.logged 日志事件，断言它在场证明日志条目真被提取（升序断言对空数组空洞成立）。
		expect(seqs).toContain(12);
	});
});

// ── renderPanelFrame 渲染冒烟（原 render-frame.test.ts 并入）──────────────

const theme: ThemeLike = {
	bg: (_c, t) => t,
	fg: (_c, t) => t,
	bold: (t) => t,
	underline: (t) => t,
};

/** 渲染夹具脚本（1 helper + 2 调用点，比模型夹具小一档）。 */
const RENDER_SCRIPT = `
async function forwardOnce() {
  return await agent({ prompt: "fwd", name: "forward-step" });
}
phase("Review");
const a = await agent({ prompt: "agg", name: "aggregate" });
const h = await forwardOnce();
`;

function renderEvents(): WorkflowRunEvent[] {
	const base = { v: 1 as const, ts: 1000 };
	return [
		{ ...base, seq: 1, type: "run.created", runId: "wf2-1-1", mainSessionId: "root", workflowName: "render-fx", displayScriptPath: "/x.js", scriptSource: RENDER_SCRIPT, args: {} },
		{ ...base, seq: 2, type: "phase.entered", occurrenceIndex: 0, phase: "Review" },
		{ ...base, seq: 3, type: "step.started", stepIndex: 0, attempt: 1, name: "aggregate", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 2, inputHash: "h", reuse: false },
		{ ...base, seq: 4, type: "step.started", stepIndex: 1, attempt: 1, name: "forward-step", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 1, inputHash: "h2", reuse: false },
	];
}

describe("renderPanelFrame 冒烟", () => {
	const view = reduce(renderEvents());
	const model = buildPanelModel(view, parsePanelSkeleton(view));

	it("L0 帧：框线 + phase + 卡概览在场，零 * 零 L:col", () => {
		const lines = renderPanelFrame(model, initialPanelNavState(), theme, 120, 30, undefined);
		const text = lines.join("\n");
		expect(text).toContain("╭");
		expect(text).toContain("╰");
		expect(text).toContain("render-fx");
		expect(text).toContain("Review");
		expect(text).toContain("aggregate");
		expect(text).not.toMatch(/L\d+:\d+/);
		const boxLines = lines.filter((l) => l.includes("╭") || l.includes("│") || l.includes("╰"));
		for (const line of boxLines) expect(line).not.toContain("*");
	});

	it("L1/L2 帧：步骤列表与详情渲染不抛、含步骤名", () => {
		const l1 = renderPanelFrame(model, { ...initialPanelNavState(), level: 1, occIdx: 0, stepIdx: 0 }, theme, 120, 30, undefined);
		expect(l1.join("\n")).toContain("aggregate");
		const l2 = renderPanelFrame(model, { ...initialPanelNavState(), level: 2, occIdx: 0, stepIdx: 0 }, theme, 120, 30, undefined);
		expect(l2.join("\n")).toContain("Detail");
	});
});

// ── panel-nav：三级导航按键裁决 / clamp / 滚动（原 panel-nav.test.ts 并入）──

/** 最小按键映射（\x1b[A 等 legacy 序列 + 命名字面量）。 */
function makeMatchesKey(mapping: Record<string, PanelNavKeyId>) {
	return (data: string, key: PanelNavKeyId): boolean => mapping[data] === key;
}

const NAV_SHAPE = { occurrenceCount: 3, stepCountOf: (occIdx: number) => (occIdx === 2 ? 0 : 4) };

describe("processPanelKey：三级导航", () => {
	const matchesKey = makeMatchesKey({ "\x1b[A": "up", "\x1b[B": "down", "\r": "enter", "\x1b": "escape", "\x03": "ctrl+c", "\x1b[5~": "pageUp", "\x1b[6~": "pageDown" });

	it("up/down 在 L0 移动 occurrence 并重置步骤选择；边界截停", () => {
		const state = initialPanelNavState();
		state.occIdx = 1;
		state.stepIdx = 3;
		const down = processPanelKey("\x1b[B", state, NAV_SHAPE, matchesKey);
		expect(down.state.occIdx).toBe(2);
		expect(down.state.stepIdx).toBe(0);
		// occurrence 2 无步骤：继续 down 边界截停。
		const again = processPanelKey("\x1b[B", down.state, NAV_SHAPE, matchesKey);
		expect(again.state.occIdx).toBe(2);
	});

	it("enter：L0→L1→L2；空 occurrence 不下钻", () => {
		const state = initialPanelNavState();
		const l1 = processPanelKey("\r", state, NAV_SHAPE, matchesKey);
		expect(l1.state.level).toBe(1);
		const l2 = processPanelKey("\r", l1.state, NAV_SHAPE, matchesKey);
		expect(l2.state.level).toBe(2);
		// 空列（occurrence 2）在 L0 不下钻。
		const empty = { ...state, occIdx: 2 };
		const blocked = processPanelKey("\r", empty, NAV_SHAPE, matchesKey);
		expect(blocked.state.level).toBe(0);
	});

	it("escape/ctrl+c：L0 关闭，下层逐级返回并清展开/滚动", () => {
		const deep = { ...initialPanelNavState(), level: 2 as const, expanded: true, scrollOffset: 40, followTail: false };
		const up = processPanelKey("\x1b", deep, NAV_SHAPE, matchesKey);
		expect(up.state.level).toBe(1);
		expect(up.state.expanded).toBe(false);
		expect(up.state.scrollOffset).toBe(0);
		const atRoot = processPanelKey("\x03", { ...initialPanelNavState(), level: 0 }, NAV_SHAPE, matchesKey);
		expect(atRoot.action).toEqual({ kind: "close" });
	});

	it("a / s 动作键裁决；无步骤列表边界", () => {
		const state = { ...initialPanelNavState(), level: 1 as const, occIdx: 0, stepIdx: 1 };
		expect(processPanelKey("a", state, NAV_SHAPE, matchesKey).action).toEqual({ kind: "abort" });
		expect(processPanelKey("s", state, NAV_SHAPE, matchesKey).action).toEqual({ kind: "export" });
	});

	it("L2 滚动键返回 scroll 动作（数值收敛交 applyPanelScroll）", () => {
		const state = { ...initialPanelNavState(), level: 2 as const, stepIdx: 0 };
		const result = processPanelKey("\x1b[5~", state, NAV_SHAPE, matchesKey);
		expect(result.action).toEqual({ kind: "scroll", key: "pageUp" });
	});
});

describe("clampPanelNav：选择随最新折叠视图收敛（不保留伪节点）", () => {
	it("occIdx/stepIdx 越界 clamp 到现存节点", () => {
		const state = { ...initialPanelNavState(), occIdx: 5, stepIdx: 9 };
		const clamped = clampPanelNav(state, NAV_SHAPE);
		expect(clamped.occIdx).toBe(2);
		expect(clamped.stepIdx).toBe(0);
	});

	it("折叠后 occurrence 数为 0：全零归位", () => {
		const clamped = clampPanelNav({ ...initialPanelNavState(), occIdx: 1, stepIdx: 2 }, { occurrenceCount: 0, stepCountOf: () => 0 });
		expect(clamped.occIdx).toBe(0);
		expect(clamped.stepIdx).toBe(0);
	});
});

describe("applyPanelScroll / clampPanelScroll", () => {
	it("PgUp 停止钉底；PgDn 到底恢复跟随；Home/End 边界", () => {
		const state = { scrollOffset: 100, followTail: true };
		expect(applyPanelScroll("pageUp", state, 10, 200)).toEqual({ scrollOffset: 90, followTail: false });
		expect(applyPanelScroll("pageDown", { scrollOffset: 185, followTail: false }, 10, 200)).toEqual({ scrollOffset: 190, followTail: true });
		expect(applyPanelScroll("home", state, 10, 200).scrollOffset).toBe(0);
		const end = applyPanelScroll("end", state, 10, 200);
		expect(end).toEqual({ scrollOffset: 190, followTail: true });
	});

	it("内容不足一屏：offset 恒 0；负 offset 收敛", () => {
		expect(applyPanelScroll("end", { scrollOffset: 0, followTail: false }, 20, 5)).toEqual({ scrollOffset: 0, followTail: true });
		expect(clampPanelScroll(-5, false, 20, 5)).toEqual({ scrollOffset: 0, followTail: false });
		expect(clampPanelScroll(999, true, 20, 5)).toEqual({ scrollOffset: 0, followTail: true });
	});
});
