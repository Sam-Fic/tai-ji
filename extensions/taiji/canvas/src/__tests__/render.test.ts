// render.test.ts —— canvas 六工具共用 renderResult（pi TUI 侧）：折叠态一行摘要
// （details.summary，dim 染色）、展开态回原始 content 文本、无摘要异常形态回退。

import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { renderCanvasToolResult } from "../render.js";

// mock theme（fg 直通，便于断言纯文本；todo render.test.ts 同款）
const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function renderedText(result: unknown, expanded: boolean): string {
  return renderCanvasToolResult(result, { expanded }, mockTheme).render(400).join("\n");
}

describe("renderCanvasToolResult", () => {
  it("折叠态（expanded=false）：渲染 details.summary 一行摘要，不含原始 JSON", () => {
    const result = {
      content: [{ type: "text", text: '{"canvases":[{"canvasId":"c1"}]}' }],
      details: { summary: "Listed 1 canvases" },
    };
    const out = renderedText(result, false);
    expect(out).toContain("Listed 1 canvases");
    expect(out).not.toContain("canvasId");
  });

  it("展开态（expanded=true）：渲染 content[0] 原始文本，不含摘要", () => {
    const result = {
      content: [{ type: "text", text: '{"canvases":[{"canvasId":"c1"}]}' }],
      details: { summary: "Listed 1 canvases" },
    };
    const out = renderedText(result, true);
    expect(out).toContain('{"canvases":[{"canvasId":"c1"}]}');
    expect(out).not.toContain("Listed 1 canvases");
  });

  it("折叠态但 details 缺失（异常形态）→ 回退 content 文本", () => {
    const result = { content: [{ type: "text", text: "raw payload" }] };
    expect(renderedText(result, false)).toContain("raw payload");
  });

  it("折叠态但 summary 非字符串 / 空串 → 回退 content 文本", () => {
    const base = { content: [{ type: "text", text: "raw payload" }] };
    expect(renderedText({ ...base, details: { summary: 42 } }, false)).toContain("raw payload");
    expect(renderedText({ ...base, details: { summary: "" } }, false)).toContain("raw payload");
  });
});
