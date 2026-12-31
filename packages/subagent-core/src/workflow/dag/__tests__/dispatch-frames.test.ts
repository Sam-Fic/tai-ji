import { describe, expect, it } from "vitest";
import { compileFrameHelpers, type WorkerStackFrameSource } from "../dispatch-frames.ts";

const { probeScriptFrameOffset, selectScriptDispatchFrames } = compileFrameHelpers();

/** 伪帧工厂（V8/JSC CallSite 最小面；functionName 仅 JSC 列公式消费）。 */
function frame(
  fileName: string | null,
  line: number | null,
  column: number | null,
  functionName: string | null = null,
): WorkerStackFrameSource {
  return {
    getFileName: () => fileName,
    getLineNumber: () => line,
    getColumnNumber: () => column,
    getFunctionName: () => functionName,
  };
}

describe("selectScriptDispatchFrames · 栈帧 → 脚本体坐标链", () => {
  it("Node 形态（fileName=null、帧列=callee 起始+1）：只保留体帧，行归一（−lineOffset）列原值，保持内→外序", () => {
    const sites = [
      frame(null, 14, 17), // 捕获 helper 内的脚本帧（内层）
      frame(null, 12, 3), // 外层脚本帧
      frame("[worker eval]", 211, 17), // prelude facade 帧 → 排除
      frame("node:internal/async_hooks", 63, 14), // node 内部帧 → 排除
      frame(null, 99, 1), // 超出脚本体区间 → 排除
      frame(null, 0, 1), // wrapper 行（lineOffset 之内）→ 排除
    ];
    // 脚本 10 行，lineOffset = 11（帧行 12..21 → 脚本 1..10）
    expect(selectScriptDispatchFrames(sites, 11, "callee-start", 10)).toEqual([
      { line: 3, column: 17 },
      { line: 1, column: 3 },
    ]);
  });

  it("Bun 体帧形态（file:///blob:）按 callee-start 归一：列原值即 acorn 起始+1 时可用", () => {
    // 仅当宿主帧列恰好等于起始+1（V8 公式）时启用；Bun 1.3.8 实测列非线性漂移，
    // 探针判定不匹配即禁用——本用例钉「谓词切换后 V8 数值仍成立」的通路。
    const sites = [
      frame("file:///blob:00000000-0000-0000-0000-000000000000", 7, 10, "agent"), // 内层脚本帧（体帧）
      frame("file:///blob:00000000-0000-0000-0000-000000000000", 6, 3, "dispatchReviewer"), // 外层 helper 调用体帧
      frame("blob:00000000-0000-0000-0000-000000000000", 21, 18), // eval 源 facade 帧（裸 blob:）→ 排除
    ];
    expect(selectScriptDispatchFrames(sites, 3, "callee-start", 10)).toEqual([
      { line: 4, column: 10 },
      { line: 3, column: 3 },
    ]);
  });

  it("无脚本体帧返回 undefined（调用方不造键——dispatchChain 如实缺席）", () => {
    expect(selectScriptDispatchFrames([frame("[worker eval]", 5, 1)], 3, "callee-start", 10)).toBeUndefined();
    expect(selectScriptDispatchFrames([], 3, "callee-start", 10)).toBeUndefined();
  });
});

describe("probeScriptFrameOffset · wrapper 偏移启动探针（双宿主）", () => {
  const newFunctionLike = (_argName: string, _body: string) => (marker: () => void) => marker();

  it("Node 形态（体帧 fileName=null、帧列=起始+1=1）→ lineOffset=3 + callee-start", () => {
    const fakeCapture = (): readonly WorkerStackFrameSource[] => [
      frame("module.js", 10, 5),
      frame("module.js", 16, 17),
      frame(null, 4, 1),
      frame("module.js", 19, 9),
    ];
    expect(probeScriptFrameOffset(newFunctionLike, fakeCapture)).toEqual({
      lineOffset: 3,
      columnFormula: "callee-start",
    });
  });

  it("未知宿主（体帧列非 V8 起始+1，如 Bun/JSC）如实禁用 → undefined", () => {
    const fakeCapture = (): readonly WorkerStackFrameSource[] => [
      frame("blob:00000000-0000-0000-0000-000000000000", 4, 18),
      frame("blob:00000000-0000-0000-0000-000000000000", 10, 16),
      frame("file:///blob:00000000-0000-0000-0000-000000000000", 4, 12),
    ];
    expect(probeScriptFrameOffset(newFunctionLike, fakeCapture)).toBeUndefined();
  });

  it("探针失败形态如实返回 undefined：无体帧 / 行列缺失 / 未知列公式 / 构造抛错", () => {
    expect(probeScriptFrameOffset(newFunctionLike, () => [frame("module.js", 1, 1)])).toBeUndefined();
    expect(probeScriptFrameOffset(newFunctionLike, () => [frame(null, null, 1)])).toBeUndefined();
    // 未知宿主：体帧列非 1（V8 起始+1）
    expect(probeScriptFrameOffset(newFunctionLike, () => [frame(null, 4, 5)])).toBeUndefined();
    const throwing = (_a: string, _b: string) => () => {
      throw new Error("no eval in this host");
    };
    expect(probeScriptFrameOffset(throwing, () => [])).toBeUndefined();
  });
});

describe("prelude 接线（生成源码文本断言）", () => {
  it("prelude 注入捕获函数原文（字符串单源）+ 探针 + 行数常量", async () => {
    const { buildDispatchFramePrelude } = await import("../../sandbox/causal-context.ts");
    const prelude = buildDispatchFramePrelude(42);
    // 字符串单源注入：宿主侧与 worker 侧同一份判定源码（禁止手抄第二份）
    expect(prelude).toContain("function probeScriptFrameOffset");
    expect(prelude).toContain("function selectScriptDispatchFrames");
    expect(prelude).toContain("const __scriptLineCount = 42");
    expect(prelude).toContain("const __captureDispatchChain");
  });

  it("worker 生成源码：facade 入口捕获 dispatchChain；settle 只在 ok 信封推进 cause", async () => {
    const { buildWorkerScript } = await import("../../sandbox/worker-script-builder.ts");
    const source = buildWorkerScript({
      scriptSource: "return 1;",
      args: {},
      ctx: { runId: "wf-12345678-1234-4234-8234-123456789abc", createdAt: 0, workspace: "/ws" },
    });
    expect(source).toContain('const __chain = __captureDispatchChain()');
    expect(source).toContain("frame.dispatchChain = dispatchChain");
    // causal 写侧退役：ALS 因果 store / causedByCallIds 发射不再进生成源码
    expect(source).not.toContain("__causal");
    expect(source).not.toContain("causedByCallIds");
  });
});
