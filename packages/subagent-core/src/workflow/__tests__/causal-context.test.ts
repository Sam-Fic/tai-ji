import { describe, expect, it } from "vitest";

import { buildDispatchFramePrelude } from "../sandbox/causal-context.ts";
import { buildWorkerScript } from "../sandbox/worker-script-builder.ts";

describe("buildDispatchFramePrelude", () => {
  it("注入 dispatchChain 帧捕获接线（探针 + 字符串单源助手 + 行数常量）", () => {
    const prelude = buildDispatchFramePrelude(42);
    // 字符串单源注入：宿主侧与 worker 侧同一份判定源码（禁止手抄第二份）
    expect(prelude).toContain("function probeScriptFrameOffset");
    expect(prelude).toContain("function selectScriptDispatchFrames");
    expect(prelude).toContain("const __scriptLineCount = 42");
    expect(prelude).toContain("const __captureDispatchChain");
  });

  it("causal 写侧退役：prelude 不再注入 ALS 因果 store（__causal* / async_hooks 全缺席）", () => {
    const prelude = buildDispatchFramePrelude(1);
    expect(prelude).not.toContain("__causal");
    expect(prelude).not.toContain("AsyncLocalStorage");
    expect(prelude).not.toContain("node:async_hooks");
  });
});

describe("worker 生成源码 causal 写侧退役", () => {
  it("call 帧不再携带 causedByCallIds，ALS 状态全部缺席，dispatchChain 捕获保留", () => {
    const source = buildWorkerScript({
      scriptSource: "return 1;",
      args: {},
      ctx: { runId: "wf-12345678-1234-4234-8234-123456789abc", createdAt: 0, workspace: "/ws" },
    });
    expect(source).not.toContain("__causal");
    expect(source).not.toContain("causedByCallIds");
    expect(source).not.toContain("node:async_hooks");
    expect(source).toContain('const __chain = __captureDispatchChain()');
    expect(source).toContain("frame.dispatchChain = dispatchChain");
  });
});
