/**
 * renderPanelFrame 渲染冒烟（真视图渲染链：模型+导航态+主题桩 → 终端行）。
 * 断言框线/卡概览/零 * 零 L:col（B19③ 的 TUI 侧预演断言）。
 */
import { describe, expect, it } from "vitest";

import { reduce, type WorkflowRunEvent } from "@zhushanwen/subagent-core/workflow2";
import { buildPanelModel, parsePanelSkeleton } from "../panel-model.ts";
import { renderPanelFrame } from "../panel-render.ts";
import { initialPanelNavState } from "../panel-nav.ts";
import type { ThemeLike } from "../../../format/format.ts";

const theme: ThemeLike = {
  bg: (_c, t) => t,
  fg: (_c, t) => t,
  bold: (t) => t,
  underline: (t) => t,
};

const SCRIPT = `
async function forwardOnce() {
  return await agent({ prompt: "fwd", name: "forward-step" });
}
phase("Review");
const a = await agent({ prompt: "agg", name: "aggregate" });
const h = await forwardOnce();
`;

function events(): WorkflowRunEvent[] {
  const base = { v: 1 as const, ts: 1000 };
  return [
    { ...base, seq: 1, type: "run.created", runId: "wf2-1-1", rootSessionId: "root", workflowName: "render-fx", displayScriptPath: "/x.js", scriptSource: SCRIPT, args: {} },
    { ...base, seq: 2, type: "phase.entered", occurrenceIndex: 0, phase: "Review" },
    { ...base, seq: 3, type: "step.started", stepIndex: 0, attempt: 1, name: "aggregate", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 2, inputHash: "h", reuse: false },
    { ...base, seq: 4, type: "step.started", stepIndex: 1, attempt: 1, name: "forward-step", phaseOccurrenceIndex: 0, phase: "Review", callSiteId: 1, inputHash: "h2", reuse: false },
  ];
}

describe("renderPanelFrame 冒烟", () => {
  const view = reduce(events());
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
