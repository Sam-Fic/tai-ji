// derive 单测——派生字段公式（设计 §8.2）。
//
// 断言面：
// - deriveWorkflowName：合法 @pi-meta 取 name（不 collapse）、解析失败回落 runId；
// - deriveTerminal：三终态 / 两非终态表驱动；
// - createdAtOf：首事件 ts；空事件流抛错；
// - deriveElapsed / deriveStepDurationMs / deriveStepTotalTokens；
// - deriveStepCost：每 1M token 单价、cache 分项缺价按 0、usage / pricing 缺失 → undefined、不四舍五入；
// - sumSettledUsage：含历史 attempt、含 failed、缺失 usage 跳过、cache 键只在出现时带出；
// - addTokenCounters：纯函数不可变累加（input/output 必加，cache 按出现累加）。

import { describe, expect, it } from "vitest";

import type { StepSettledEvent, WorkflowRunEvent } from "../domain/events.ts";
import type { RunStatus, Step, TokenCounters, WorkflowRun } from "../domain/types.ts";
import {
  addTokenCounters,
  createdAtOf,
  deriveElapsed,
  deriveStepCost,
  deriveStepDurationMs,
  deriveStepTotalTokens,
  deriveTerminal,
  deriveWorkflowName,
  sumSettledUsage,
  type ModelPricing,
} from "../domain/derive.ts";

const VALID_META_SOURCE = [
  "// header",
  "/* @pi-meta",
  "name: \"my  workflow\"",
  "description: does things",
  "phases:",
  "  - draft",
  "*/",
  "export default async function main() {}",
].join("\n");

function settledEvent(
  seq: number,
  stepIndex: number,
  opts: { attempt?: number; outcome?: "done" | "failed"; usage?: TokenCounters } = {},
): StepSettledEvent {
  return {
    seq,
    ts: seq * 10,
    type: "step.settled",
    stepIndex,
    attempt: opts.attempt ?? 1,
    outcome: opts.outcome ?? "done",
    ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
  };
}

function makeStep(over: Partial<Step> = {}): Step {
  return {
    stepIndex: 0,
    kind: "agent",
    attempt: 1,
    name: "step-0",
    inputHash: "h",
    status: "done",
    startedAt: 1_000,
    model: { provider: "p", modelId: "m" },
    ...over,
  };
}

function makeRun(over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    runId: "wf-1",
    mainSessionId: "sess-1",
    spec: { scriptSource: "", args: {}, workspace: "/ws" },
    status: "running",
    steps: [],
    seq: 1,
    lastEventTs: 2_000,
    ...over,
  };
}

describe("deriveWorkflowName", () => {
  it("合法 @pi-meta：取 meta.name 且不 collapse（保留内部空白）", () => {
    expect(deriveWorkflowName(VALID_META_SOURCE, "wf-fallback")).toBe("my  workflow");
  });

  it("无 meta 块 / 解析失败 / 类型校验失败：回落 runId", () => {
    const noMeta = "export default async function main() {}";
    const badYaml = "/* @pi-meta\nname: [unclosed\n*/\n";
    const missingDescription = "/* @pi-meta\nname: x\nphases:\n  - a\n*/\n";
    for (const source of [noMeta, badYaml, missingDescription, ""]) {
      expect(deriveWorkflowName(source, "wf-fallback"), source).toBe("wf-fallback");
    }
  });
});

describe("deriveTerminal", () => {
  it("三终态 true，两非终态 false", () => {
    const table: Array<[RunStatus, boolean]> = [
      ["completed", true],
      ["failed", true],
      ["cancelled", true],
      ["running", false],
      ["interrupted", false],
    ];
    for (const [status, expected] of table) {
      expect(deriveTerminal(status), status).toBe(expected);
    }
  });
});

describe("createdAtOf / deriveElapsed", () => {
  it("createdAtOf 取首事件 ts", () => {
    const events: WorkflowRunEvent[] = [
      {
        seq: 1,
        ts: 1234,
        type: "run.created",
        runId: "wf-1",
        mainSessionId: "sess-1",
        owner: { pid: 1 },
        spec: { scriptSource: "", args: {}, workspace: "/ws" },
      },
      { seq: 2, ts: 9999, type: "run.interrupted", reason: "user_stop" },
    ];
    expect(createdAtOf(events)).toBe(1234);
  });

  it("createdAtOf 空事件流抛错（需要非空事件流）", () => {
    expect(() => createdAtOf([])).toThrow(/non-empty event stream/);
  });

  it("deriveElapsed = run.lastEventTs - createdAt", () => {
    expect(deriveElapsed(makeRun({ lastEventTs: 5_500 }), 1_000)).toBe(4_500);
    expect(deriveElapsed(makeRun({ lastEventTs: 1_000 }), 1_000)).toBe(0);
  });
});

describe("deriveStepDurationMs", () => {
  it("settledAt 存在：settledAt - startedAt", () => {
    expect(deriveStepDurationMs(makeStep({ startedAt: 100, settledAt: 350 }))).toBe(250);
    expect(deriveStepDurationMs(makeStep({ startedAt: 100, settledAt: 100 }))).toBe(0);
  });

  it("settledAt 缺失：undefined", () => {
    expect(deriveStepDurationMs(makeStep({ status: "running" }))).toBeUndefined();
    expect(deriveStepDurationMs(makeStep({ status: "cancelled", settledAt: undefined }))).toBeUndefined();
  });
});

describe("deriveStepTotalTokens", () => {
  it("input + output + 可选 cache 分项", () => {
    expect(deriveStepTotalTokens({ input: 10, output: 20 })).toBe(30);
    expect(deriveStepTotalTokens({ input: 10, output: 20, cacheRead: 5 })).toBe(35);
    expect(deriveStepTotalTokens({ input: 10, output: 20, cacheWrite: 7 })).toBe(37);
    expect(deriveStepTotalTokens({ input: 10, output: 20, cacheRead: 5, cacheWrite: 7 })).toBe(42);
    expect(deriveStepTotalTokens({ input: 0, output: 0 })).toBe(0);
  });

  it("usage 缺失 → undefined", () => {
    expect(deriveStepTotalTokens(undefined)).toBeUndefined();
  });
});

describe("deriveStepCost", () => {
  const pricing: ModelPricing = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  it("按每 1M token 单价计算且不四舍五入", () => {
    const usage: TokenCounters = { input: 1_000_000, output: 2_000_000, cacheRead: 500_000, cacheWrite: 400_000 };
    expect(deriveStepCost(usage, pricing)).toBe(3 + 30 + 0.15 + 1.5);
    // 小量不取整：1 token × 3 单价 / 1e6 = 0.000003
    expect(deriveStepCost({ input: 1, output: 0 }, { input: 3, output: 15 })).toBe(0.000003);
  });

  it("cacheRead / cacheWrite 缺对应单价时该分项按 0 计（不阻断其余分项）", () => {
    const usage: TokenCounters = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };
    expect(deriveStepCost(usage, { input: 2, output: 4 })).toBe(6);
    expect(deriveStepCost(usage, { input: 2, output: 4, cacheRead: 1 })).toBe(7);
    expect(deriveStepCost(usage, { input: 2, output: 4, cacheWrite: 1 })).toBe(7);
  });

  it("usage 或 pricing 缺失 → undefined（不产假 0）", () => {
    expect(deriveStepCost(undefined, pricing)).toBeUndefined();
    expect(deriveStepCost({ input: 10, output: 20 }, undefined)).toBeUndefined();
    expect(deriveStepCost(undefined, undefined)).toBeUndefined();
  });
});

describe("sumSettledUsage", () => {
  it("Σ 全部 step.settled.usage（含历史 attempt 与 failed 步；缺失 usage 跳过）", () => {
    const events: WorkflowRunEvent[] = [
      settledEvent(1, 0, { attempt: 1, outcome: "failed", usage: { input: 100, output: 10 } }),
      settledEvent(2, 0, { attempt: 2, outcome: "done", usage: { input: 200, output: 20 } }),
      settledEvent(3, 1, { outcome: "done" }),
      { seq: 4, ts: 40, type: "model.overridden", model: { provider: "p", modelId: "m" } },
      settledEvent(5, 2, { outcome: "done", usage: { input: 300, output: 30 } }),
    ];
    expect(sumSettledUsage(events)).toEqual({ input: 600, output: 60 });
  });

  it("cache 键：出现过的才带出；缺失一侧按 0 计", () => {
    const events: WorkflowRunEvent[] = [
      settledEvent(1, 0, { usage: { input: 1, output: 2 } }),
      settledEvent(2, 1, { usage: { input: 3, output: 4, cacheRead: 5 } }),
      settledEvent(3, 2, { usage: { input: 6, output: 7, cacheRead: 8, cacheWrite: 9 } }),
      settledEvent(4, 3, { usage: { input: 10, output: 11 } }),
    ];
    expect(sumSettledUsage(events)).toEqual({
      input: 20,
      output: 24,
      cacheRead: 13,
      cacheWrite: 9,
    });
  });

  it("空事件流 / 无 usage 事件 → {input:0, output:0}（不带 cache 键）", () => {
    expect(sumSettledUsage([])).toEqual({ input: 0, output: 0 });
    const events: WorkflowRunEvent[] = [settledEvent(1, 0)];
    const total = sumSettledUsage(events);
    expect(total).toEqual({ input: 0, output: 0 });
    expect("cacheRead" in total).toBe(false);
    expect("cacheWrite" in total).toBe(false);
  });
});

describe("addTokenCounters", () => {
  it("纯函数不可变累加：入参不被修改，返回新对象", () => {
    const total: TokenCounters = { input: 10, output: 20, cacheRead: 5 };
    const add: TokenCounters = { input: 1, output: 2, cacheWrite: 3 };
    const totalSnapshot = structuredClone(total);
    const addSnapshot = structuredClone(add);

    const sum = addTokenCounters(total, add);
    expect(sum).toEqual({ input: 11, output: 22, cacheRead: 5, cacheWrite: 3 });
    expect(sum).not.toBe(total);
    expect(total).toEqual(totalSnapshot);
    expect(add).toEqual(addSnapshot);
  });

  it("add 缺失（undefined）：input/output 原样，cache 键保持", () => {
    const total: TokenCounters = { input: 10, output: 20, cacheWrite: 3 };
    const sum = addTokenCounters(total, undefined);
    expect(sum).toEqual({ input: 10, output: 20, cacheWrite: 3 });
    expect(sum).not.toBe(total);
  });

  it("cache 只在任一侧出现时带出对应键（不写 cacheRead: 0 假事实）", () => {
    const plain = addTokenCounters({ input: 1, output: 2 }, { input: 3, output: 4 });
    expect(plain).toEqual({ input: 4, output: 6 });
    expect("cacheRead" in plain).toBe(false);
    expect("cacheWrite" in plain).toBe(false);

    const onlyRead = addTokenCounters({ input: 1, output: 2 }, { input: 3, output: 4, cacheRead: 5 });
    expect(onlyRead).toEqual({ input: 4, output: 6, cacheRead: 5 });
    expect("cacheWrite" in onlyRead).toBe(false);
  });

  it("与 sumSettledUsage 同口径（运行期累加 ≡ 事件流累计）", () => {
    const usages: TokenCounters[] = [
      { input: 1, output: 2, cacheRead: 3 },
      { input: 4, output: 5, cacheWrite: 6 },
      { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 },
    ];
    const events: WorkflowRunEvent[] = usages.map((usage, i) => settledEvent(i + 1, i, { usage }));
    let incremental: TokenCounters = { input: 0, output: 0 };
    for (const usage of usages) {
      incremental = addTokenCounters(incremental, usage);
    }
    expect(incremental).toEqual(sumSettledUsage(events));
    expect(incremental).toEqual({ input: 12, output: 15, cacheRead: 12, cacheWrite: 16 });
  });
});
