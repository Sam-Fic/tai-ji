// src/execution/__tests__/workflow-dispatch-member-facts.test.ts
//
// workflow-dispatch 本分支新增行为的三面回归锚：
//   1. findRunningMembers（resume 前置核实）：按成员绑定池 + **内存存活态**
//      判「仍在收敛」——绑定未命中 / 子代理不可达 / 已 idle 的名字恒排除，只收内存
//      running 子集（磁盘 stale-running 不在本查询裁决面，交派发链冷查探针）。
//   2. 同名成员 inFlight fail-fast（文案改版）：并行同名派发与 resume 重派两种成因
//      都写进恢复指引，零引擎 spawn。
//   3. 子代理 id 透传（conformance MF-6）：成功 / 池获取失败早退 / 引擎死亡 swallow
//      三条出口的结果都携带 record.id（运行日志 step 事件 subagentId 数据源）。
//
// 夹具：复用 makeDispatchPendingHarness（mock 型 harness，全部依赖直构 mock，零真实
// 引擎；vi.mock 注册约束见 harness 头注——本文件无需 vi.mock，绑定表经
// registerMemberRecord + 注入式 io 预置，进程级状态用 resetMemberReusePoolsForTest 清）。

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  foldMemberBindings,
  registerMemberRecord,
  resetMemberReusePoolsForTest,
  type MemberReusePoolIo,
} from "../service/member-reuse-pool.ts";
import type { WorkflowRunEvent as WorkflowRunLogEvent } from "../../workflow/domain/events.ts";
import { makeDispatchPendingHarness, pendingRegisterOpts } from "./helpers/workflow-dispatch-pending-harness.ts";
import type { SubagentResult } from "../domain/subagent-model.ts";

/** 注入式空事件流（绑定表经 registerMemberRecord 直写内存表，scan 仅走首载惰性路径）。 */
const emptyScanIo: MemberReusePoolIo = { scanEvents: async () => [] };

/** 失败形态的 SubagentResult 基线（S1 cancelled 早退同款形状）。 */
function failedResult(text: string): SubagentResult {
  return { text, turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] };
}

afterEach(() => {
  resetMemberReusePoolsForTest();
  vi.clearAllMocks();
});

describe("findRunningMembers（resume 前置核实）", () => {
  it("只收「绑定命中 + 内存 running」子集：idle / 子代理不可达 / 绑定未命中恒排除", async () => {
    const h = makeDispatchPendingHarness();
    const runId = "run-find-running";
    await registerMemberRecord(runId, "running-member", "sa-running", emptyScanIo);
    await registerMemberRecord(runId, "idle-member", "sa-idle", emptyScanIo);
    await registerMemberRecord(runId, "lost-member", "sa-lost", emptyScanIo);

    const base = h.record;
    (h.deps as { peekMemberMemory: typeof h.deps.peekMemberMemory }).peekMemberMemory = vi.fn(
      (subagentId: string) => {
        if (subagentId === "sa-running") return { ...base, id: "sa-running", status: "running" as const };
        if (subagentId === "sa-idle") return { ...base, id: "sa-idle", status: "idle" as const };
        return undefined;
      },
    );

    const running = await h.dispatch.findRunningMembers(
      runId,
      ["running-member", "idle-member", "lost-member", "unbound-name"],
    );
    expect(running).toEqual(["running-member"]);
  });

  it("step 0 创建的在跑成员（record.stepIndex=0）在 step 5 同名 frontier 查询中判未释放；成员释放后不再返回", async () => {
    const h = makeDispatchPendingHarness();
    const runId = "run-cross-step-frontier";
    await registerMemberRecord(runId, "reviewer", "sa-reviewer", emptyScanIo);
    const base = h.record;
    const memberRecord = {
      ...base,
      id: "sa-reviewer",
      parentRunId: runId,
      stepIndex: 0,
      status: "running" as "running" | "idle",
      stopReason: undefined as (typeof h.record)["stopReason"],
    };
    let currentMemory: typeof memberRecord | undefined = memberRecord;
    (h.deps as { peekMemberMemory: typeof h.deps.peekMemberMemory }).peekMemberMemory = vi.fn(
      (subagentId: string) => (subagentId === "sa-reviewer" ? currentMemory : undefined),
    );

    // step 5 frontier 查询传同名 name（findRunningMembers 签名按 names 查，不受记录 stepIndex=0 限制）
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual(["reviewer"]);

    // 带停因的 running（回合落定展示态）不算在途
    memberRecord.stopReason = "completed";
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);

    // 释放形态二：status 翻 idle
    memberRecord.stopReason = undefined;
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual(["reviewer"]);
    memberRecord.status = "idle";
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);

    // 释放形态三：记录移出内存（archive）或复用池清空后 fold 无在跑绑定
    memberRecord.status = "running";
    currentMemory = undefined;
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);
  });

  it("零绑定池（首派 run）→ 恒空数组（零误判，不越权猜测磁盘态）", async () => {
    const h = makeDispatchPendingHarness();
    const running = await h.dispatch.findRunningMembers("run-empty-pool", ["anything"]);
    expect(running).toEqual([]);
  });
});

describe("同名成员 inFlight fail-fast（文案改版：两种成因入指引）", () => {
  it("revive 命中 inFlight → reject，恢复指引覆盖并行同名与 resume 重派，零引擎 spawn", async () => {
    const h = makeDispatchPendingHarness();
    await registerMemberRecord("run-inflight", "research-a", "sa-live", emptyScanIo);
    (h.deps as { resumeMemberRecord: typeof h.deps.resumeMemberRecord }).resumeMemberRecord = vi.fn(() => ({
      kind: "inFlight" as const,
      record: h.record,
    }));

    await expect(
      h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-inflight"),
    ).rejects.toThrow(/still running.*parallel same-name dispatch.*resume redispatch/s);

    // fail-fast 先于执行核：pending 未登记、零引擎 spawn。
    expect(h.emitPendingRegister).not.toHaveBeenCalled();
    const engine = h.deps.resolveChatEnginePort();
    expect((engine.run as unknown as Mock).mock.calls).toHaveLength(0);
  });
});

describe("子代理 id 透传（conformance MF-6）", () => {
  it("成功出口：结果携带 record.id（outcomeToWorkflowResult subagentId 字段）", async () => {
    const h = makeDispatchPendingHarness();
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-ok");
    expect(result.subagentId).toBe(h.record.id);
    expect(h.deps.settleOneShotTurn).toHaveBeenCalledWith(h.record, expect.anything(), false);
  });

  it("池获取失败早退：失败结果同样携带 record.id，引擎零 spawn", async () => {
    const h = makeDispatchPendingHarness();
    const failure = failedResult("pool queue aborted");
    (h.deps as { acquirePoolOrFinalize: typeof h.deps.acquirePoolOrFinalize }).acquirePoolOrFinalize = vi.fn(
      async () => failure,
    );
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-pool-fail");
    expect(result.subagentId).toBe(h.record.id);
    const engine = h.deps.resolveChatEnginePort();
    expect((engine.run as unknown as Mock).mock.calls).toHaveLength(0);
  });

  it("引擎死亡出口：swallow 合成 failed 结果携带 record.id（finalizeFailed 接线）", async () => {
    const h = makeDispatchPendingHarness();
    const engine = h.deps.resolveChatEnginePort();
    (engine.run as unknown as Mock).mockRejectedValue(new Error("engine crashed (mf6)"));
    vi.mocked(h.deps.finalizeFailed).mockResolvedValue(failedResult("synthesized failure"));
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-crash");
    expect(result.subagentId).toBe(h.record.id);
    expect(h.deps.finalizeFailed).toHaveBeenCalledWith(h.record, expect.any(Error));
  });
});

describe("foldMemberBindings 新域事件形状（step.started / step.settled 关联重建）", () => {
  const model = { provider: "p", modelId: "m" };

  it("step.settled 的 subagentId 经对应 step.started 的 stepIndex 关联回 name", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-research" },
      { seq: 3, ts: 3, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "verify", inputHash: "h1", model },
      { seq: 4, ts: 4, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-verify" },
    ];
    expect([...foldMemberBindings(events)]).toEqual([
      ["research", "sa-research"],
      ["verify", "sa-verify"],
    ]);
  });

  it("同名多次落定保持首绑不换绑（与旧 agent-started 首派建绑语义一致）", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-first" },
      { seq: 3, ts: 3, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "research", inputHash: "h1", model },
      { seq: 4, ts: 4, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-second" },
    ];
    expect(foldMemberBindings(events).get("research")).toBe("sa-first");
  });
});
