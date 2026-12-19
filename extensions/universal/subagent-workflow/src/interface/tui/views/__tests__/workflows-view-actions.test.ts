/**
 * 面板动作编排与命令解析单测：
 * - invokeAbortWithNotify：失败显式 notify（不静默），成功零 notify（无乐观改写面）
 * - resolveRunTarget：精确 > 唯一前缀 > 歧义（只报候选）> 零匹配（api.md 命令契约）
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reduce, type WorkflowRun, type WorkflowRunEvent } from "@zhushanwen/subagent-core/workflow2";

import { invokeAbortWithNotify, openWorkflowsRunPanel, type WorkflowPanelEnginePort } from "../WorkflowsView.ts";
import type { Workflow2JournalSubscriber } from "../../../../workflow2/engine-assembly.ts";
import { exportTraceToFile } from "../markdown-export.ts";
import { resolveRunTarget } from "../../../../workflow2/commands.ts";

// 导出落盘另有 markdown-export 套件；面板用例只断言「以当前折叠视图 + 归属会话调用导出」
vi.mock("../markdown-export.ts", () => ({ exportTraceToFile: vi.fn() }));

describe("invokeAbortWithNotify", () => {
	it("失败路径：notify(error) 携带可操作 message，不静默", async () => {
		const notify = vi.fn();
		invokeAbortWithNotify("wf2-1", async () => {
			throw new Error("run_not_active: already terminal");
		}, notify);
		await vi.waitFor(() => {
			expect(notify).toHaveBeenCalledTimes(1);
		});
		const [message, type] = notify.mock.calls[0] as [string, string];
		expect(message).toContain("Abort failed");
		expect(message).toContain("run_not_active");
		expect(type).toBe("error");
	});

	it("成功路径：零 notify（界面更新交给 run.settled 提交事件）", async () => {
		const notify = vi.fn();
		let resolveAbort: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			resolveAbort = resolve;
		});
		invokeAbortWithNotify("wf2-2", () => gate, notify);
		resolveAbort();
		await vi.waitFor(() => {
			expect(notify).not.toHaveBeenCalled();
		});
	});
});

describe("resolveRunTarget（runId|前缀解析）", () => {
	const rows = [
		{ runId: "wf2-100-alpha", name: "first" },
		{ runId: "wf2-200-beta", name: "second" },
		{ runId: "wf2-300-gamma", name: "third" },
	];

	it("精确匹配优先于前缀", () => {
		const resolved = resolveRunTarget(rows, "wf2-100-alpha");
		expect(resolved).toEqual({ kind: "exact", row: rows[0] });
	});

	it("唯一前缀命中", () => {
		expect(resolveRunTarget(rows, "wf2-200")).toEqual({ kind: "prefix", row: rows[1] });
	});

	it("歧义前缀只报候选集（不擅自选择）", () => {
		const resolved = resolveRunTarget(rows, "wf2-");
		expect(resolved.kind).toBe("ambiguous");
		if (resolved.kind === "ambiguous") expect(resolved.candidates).toHaveLength(3);
	});

	it("零匹配", () => {
		expect(resolveRunTarget(rows, "wf2-999").kind).toBe("missing");
	});
});

// ── 面板组件（openWorkflowsRunPanel：订阅先于事实读、事件推进、导航/动作/滚动、关闭退订）────

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
const RUN_ID = "wf2-1797174961944-bb57f5fb0c5c";

type PanelView = { render(width: number): string[]; handleInput(data: string): void; invalidate(): void };
type PanelFactory = (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => PanelView;

const theme = {
  bg: (_c: string, t: string) => t,
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
  underline: (t: string) => t,
};

function events(settled: boolean): WorkflowRunEvent[] {
  const base = { v: 1 as const, ts: Date.now() - 5000 };
  const frames: WorkflowRunEvent[] = [
    { ...base, seq: 1, type: "run.created", runId: RUN_ID, mainSessionId: ROOT_SESSION_ID, workflowName: "panel-flow", displayScriptPath: "/x.js", scriptSource: 'phase("Review");\nconst a = await agent({ prompt: "agg", name: "aggregate" });\nconst h = await agent({ prompt: "fwd", name: "forward-step" });', args: {} },
    { ...base, seq: 2, type: "phase.entered", occurrenceIndex: 0, phase: "Review" },
    { ...base, seq: 3, type: "step.started", stepIndex: 0, attempt: 1, name: "aggregate", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 2, inputHash: "h", reuse: false },
    { ...base, seq: 4, type: "step.started", stepIndex: 1, attempt: 1, name: "forward-step", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 1, inputHash: "h2", reuse: false },
    { ...base, seq: 5, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", durationMs: 5, sessionFile: "/data/sa-1.jsonl" },
  ];
  if (settled) frames.push({ ...base, seq: 6, type: "run.settled", outcome: "done" });
  return frames;
}

function mountPanel(opts: { view?: WorkflowRun; statusViewThrows?: boolean; rows?: number } = {}) {
  const view = opts.view ?? reduce(events(false));
  let factory: PanelFactory | undefined;
  const done = vi.fn();
  const notify = vi.fn();
  const requestRender = vi.fn();
  const unsubscribe = vi.fn();
  let subscriber: Workflow2JournalSubscriber | undefined;
  const engine: WorkflowPanelEnginePort = {
    statusView: vi.fn(() => {
      if (opts.statusViewThrows === true) throw new Error("stream_corrupted: seq gap");
      return { view };
    }),
    abortRun: vi.fn(async () => {}),
  };
  const tui = { terminal: { columns: 120, rows: opts.rows ?? 24 }, requestRender };
  const ctx = {
    mode: "tui",
    ui: {
      notify,
      custom: async (f: PanelFactory) => {
        factory = f;
      },
    },
  } as unknown as ExtensionContext;

  const opened = openWorkflowsRunPanel({
    engine,
    subscribeJournal: (s: Workflow2JournalSubscriber) => {
      subscriber = s;
      return unsubscribe;
    },
    mainSessionId: ROOT_SESSION_ID,
    runId: RUN_ID,
    ctx,
  });
  const panel = async (): Promise<PanelView> => {
    await opened;
    if (factory === undefined) throw new Error("ui.custom factory not captured");
    return factory(tui, theme, undefined, done);
  };
  return { panel, done, notify, requestRender, unsubscribe, engine, tui, subscriber: () => subscriber };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("openWorkflowsRunPanel（面板组件黑盒）", () => {
  it("渲染：L0 帧按终端行数 pad 满屏并缓存（同尺寸复用同一数组）；invalidate / 行数变化后重渲染", async () => {
    const h = mountPanel({ rows: 30 });
    const view = await h.panel();
    const first = view.render(120);
    expect(first).toHaveLength(30);
    expect(first.join("\n")).toContain("panel-flow");
    expect(view.render(120)).toBe(first);
    view.invalidate();
    expect(view.render(120)).not.toBe(first);
    h.tui.terminal.rows = 20;
    expect(view.render(120)).toHaveLength(20);
    expect(h.requestRender).not.toHaveBeenCalled(); // 主动 render 不触发 requestRender
  });

  it("导航：enter 下钻 L1/L2，escape 逐级返回，L0 escape 关闭并退订；关闭后输入/事件不再生效", async () => {
    const h = mountPanel({ rows: 40 }); // 够高的终端：L2 详情（含成员快照行）全量可见
    const view = await h.panel();
    view.handleInput("\r");
    expect(view.render(120).join("\n")).toContain("aggregate");
    view.handleInput("\r");
    // L2：高亮行与详情行同一步（列表序 = 卡实例序，组件「当前步骤」与渲染同序源）
    const entry = view.render(120).join("\n");
    expect(entry).toContain("❯ #1 forward-step");
    expect(entry).toContain("Detail · step #1");
    expect(entry).not.toContain("session: /data/sa-1.jsonl");
    // 切到 aggregate：进入时按 sessionFile 事实读一次成员快照（路径不存在 → 不可读标注，不伪造内容）
    view.handleInput("\x1b[B");
    const detail = view.render(120).join("\n");
    expect(detail).toContain("❯ #0 aggregate");
    expect(detail).toContain("Detail · step #0");
    expect(detail).toContain("session: /data/sa-1.jsonl");
    expect(detail).toMatch(/unreadable: ENOENT/);
    view.handleInput("\x1b[A");
    expect(view.render(120).join("\n")).toContain("Detail · step #1");
    view.handleInput("\x1b[B");
    // L2 滚动键 PgUp/PgDn/Home/End 全走一遍（内容不超视口时 offset 收敛 0，不抛）
    view.handleInput("\x1b[5~");
    view.handleInput("\x1b[6~");
    view.handleInput("\x1b[H");
    view.handleInput("\x1b[F");
    expect(view.render(120).join("\n")).toMatch(/unreadable: ENOENT/);
    view.handleInput("\x1b");
    view.handleInput("\x1b");
    view.handleInput("\x1b");
    expect(h.done).toHaveBeenCalledTimes(1);
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    h.requestRender.mockClear();
    view.handleInput("\r");
    expect(h.requestRender).not.toHaveBeenCalled();
  });

  it("动作：running 视图按 a → engine.abortRun(归属会话, runId)；终态视图按 a 不调；s → 导出当前折叠视图", async () => {
    const running = mountPanel();
    const view = await running.panel();
    view.handleInput("a");
    expect(running.engine.abortRun).toHaveBeenCalledTimes(1);
    expect(running.engine.abortRun).toHaveBeenCalledWith(ROOT_SESSION_ID, RUN_ID, "aborted via /workflows panel");
    await vi.waitFor(() => expect(running.notify).not.toHaveBeenCalled());
    view.handleInput("s");
    expect(exportTraceToFile).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({ runId: RUN_ID }) }), expect.anything(), ROOT_SESSION_ID);

    const terminal = mountPanel({ view: reduce(events(true)) });
    const terminalView = await terminal.panel();
    terminalView.handleInput("a");
    expect(terminal.engine.abortRun).not.toHaveBeenCalled();
  });

  it("abort 失败 → notify(error) 可操作文案（不静默）", async () => {
    const h = mountPanel();
    vi.mocked(h.engine.abortRun).mockRejectedValueOnce(new Error("run_not_active"));
    const view = await h.panel();
    view.handleInput("a");
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
    expect(h.notify.mock.calls[0]![0]).toContain("Abort failed: run_not_active");
    expect(h.notify.mock.calls[0]![1]).toBe("error");
  });

  it("journal 事件：同 run 的新 seq 视图推进并 requestRender；异 run / 异会话忽略；关闭后到达的事件不再推进", async () => {
    const h = mountPanel();
    const view = await h.panel();
    const before = view.render(120).join("\n");
    const settledView = reduce(events(true));
    h.subscriber()!({ mainSessionId: ROOT_SESSION_ID, runId: "wf2-1797174969999-zzzzzzzzzzzz", journalPath: "/j.jsonl", event: { type: "run.settled" } as never, view: settledView });
    expect(h.requestRender).not.toHaveBeenCalled();
    h.subscriber()!({ mainSessionId: "other-session", runId: RUN_ID, journalPath: "/j.jsonl", event: { type: "run.settled" } as never, view: settledView });
    expect(h.requestRender).not.toHaveBeenCalled();

    h.subscriber()!({ mainSessionId: ROOT_SESSION_ID, runId: RUN_ID, journalPath: "/j.jsonl", event: events(true).at(-1) as WorkflowRunEvent, view: settledView });
    expect(h.requestRender).toHaveBeenCalledTimes(1);
    // 终局提交后步骤收敛（I4：在途 forward-step → cancelled）——帧内容随事件推进
    const after = view.render(120).join("\n");
    expect(after).not.toBe(before);
    expect(after).toContain("cancelled");

    view.handleInput("\x1b"); // L0 escape → 关闭
    h.requestRender.mockClear();
    h.subscriber()!({ mainSessionId: ROOT_SESSION_ID, runId: RUN_ID, journalPath: "/j.jsonl", event: events(true).at(-1) as WorkflowRunEvent, view: settledView });
    expect(h.requestRender).not.toHaveBeenCalled();
  });

  it("事实读失败（journal 不可读）→ notify(error) + 关闭 + 退订，返回空视图；重复打开先关前一面板", async () => {
    const first = mountPanel();
    await first.panel();
    const second = mountPanel({ statusViewThrows: true });
    const view = await second.panel();
    expect(first.unsubscribe).toHaveBeenCalledTimes(1); // 后开面板关闭前一个
    expect(first.done).toHaveBeenCalledTimes(1);
    expect(second.notify).toHaveBeenCalledTimes(1);
    expect(second.notify.mock.calls[0]![0]).toContain(`Cannot open workflow run ${RUN_ID}: stream_corrupted: seq gap`);
    expect(second.unsubscribe).toHaveBeenCalledTimes(1);
    // 不可读：返回只含 render/invalidate 的空壳视图（无输入面），不留死面板
    expect(view.render(120)).toEqual([]);
    expect((view as { handleInput?: unknown }).handleInput).toBeUndefined();
    view.invalidate();
  });
});
