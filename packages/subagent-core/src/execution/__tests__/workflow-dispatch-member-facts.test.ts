// src/execution/__tests__/workflow-dispatch-member-facts.test.ts
//
// workflow-dispatch 本分支新增行为的三面回归锚：
//   1. findRunningMembers（resume 前置核实）：按成员绑定池 + **内存存活态**
//      判「仍在收敛」——绑定未命中 / 子代理不可达 / 已 idle 的名字恒排除，只收内存
//      running 子集（磁盘 stale-running 不在本查询裁决面，交派发链冷查探针）。
//   2. 同名成员 inFlight fail-fast（文案改版）：并行同名派发与 resume 重派两种成因
//      都写进恢复指引，零引擎 spawn。
//   3. record id 透传（conformance MF-6）：成功 / 池获取失败早退 / 引擎死亡 swallow
//      三条出口的结果都携带 record.id（运行日志 step 事件 subagentId 数据源）。
//
// 夹具：复用 makeDispatchPendingHarness（mock 型 harness，全部依赖直构 mock，零真实
// 引擎；vi.mock 注册约束见 harness 头注——本文件无需 vi.mock，绑定表经
// registerMemberRecord + 注入式 io 预置，进程级状态用 resetMemberReusePoolsForTest 清）。

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  clearMemberReusePool,
  foldMemberBindings,
  lookupMemberSubagentId,
  registerMemberRecord,
  resetMemberReusePoolsForTest,
  type MemberReusePoolIo,
} from "../service/member-reuse-pool.ts";
import type { WorkflowRunEvent, WorkflowRunEvent as WorkflowRunLogEvent } from "../../workflow/domain/events.ts";
import { applyEvent, replayRun } from "../../workflow/domain/apply.ts";
import { RunRepository } from "../../workflow/persistence/run-repository.ts";
import { RunActor } from "../../workflow/engine/run-actor.ts";
import type { RunLogWriter, PendingRunLogEvent } from "../../workflow/persistence/run-log-store.ts";
import { FakeWorkflowPorts } from "../../workflow/__tests__/helpers/engine-harness.ts";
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

describe("record id 透传（conformance MF-6）", () => {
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

  it("同名多次落定最后一次绑定生效（与 registerMemberRecord 覆盖换绑一致）", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-first" },
      { seq: 3, ts: 3, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "research", inputHash: "h1", model },
      { seq: 4, ts: 4, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-second" },
    ];
    expect(foldMemberBindings(events).get("research")).toBe("sa-second");
  });

  it("未落定 frontier 步只有 step.bound 无 step.settled → fold 仍恢复绑定（清池/跨进程重 fold 不丢）", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-frontier" },
      { seq: 3, ts: 3, type: "run.interrupted", reason: "user_stop" },
    ];
    expect(foldMemberBindings(events).get("research")).toBe("sa-frontier");
  });

  it("step.bound 覆盖旧绑定、step.settled 兜底再覆盖；旧 agent-started 分支兼容保留", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-bound" },
      { seq: 3, ts: 3, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-settled" },
      { seq: 4, ts: 4, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "verify", inputHash: "h1", model },
      { seq: 5, ts: 5, type: "step.bound", stepIndex: 1, attempt: 1, subagentId: "sa-verify-bound" },
    ];
    const folded = foldMemberBindings(events);
    expect(folded.get("research")).toBe("sa-settled");
    expect(folded.get("verify")).toBe("sa-verify-bound");
    const legacy = foldMemberBindings([
      { seq: 1, ts: 1, type: "agent-started", agent: "research", memberSubagentId: "sa-legacy" } as unknown as WorkflowRunLogEvent,
    ]);
    expect(legacy.get("research")).toBe("sa-legacy");
  });
});

describe("foldMemberBindings 首扫并发去重（ensureLoaded 在途 promise 共享）", () => {
  it("并发 lookup 共享同一 scan+fold promise：scanEvents 只调一次、返回同一 Map 内容、settle 后清在途槽", async () => {
    resetMemberReusePoolsForTest();
    let releaseScan: (events: WorkflowRunLogEvent[]) => void = () => {};
    const scanGate = new Promise<WorkflowRunLogEvent[]>((resolve) => {
      releaseScan = resolve;
    });
    const scanEvents = vi.fn(async () => scanGate);
    const io: MemberReusePoolIo = { scanEvents };

    const p1 = lookupMemberSubagentId("run-concurrent-scan", "research", io);
    const p2 = lookupMemberSubagentId("run-concurrent-scan", "research", io);
    expect(scanEvents).toHaveBeenCalledTimes(1);

    releaseScan([
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model: { provider: "p", modelId: "m" } },
      { seq: 2, ts: 2, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-shared" },
    ]);
    expect(await Promise.all([p1, p2])).toEqual(["sa-shared", "sa-shared"]);

    // 首扫完成后内存即缓存（不再重扫）；清池后可正常再次首扫（无残留 loadingRuns 卡死）。
    expect(await lookupMemberSubagentId("run-concurrent-scan", "research", io)).toBe("sa-shared");
    expect(scanEvents).toHaveBeenCalledTimes(1);
    await clearMemberReusePool("run-concurrent-scan", io);
    expect(await lookupMemberSubagentId("run-concurrent-scan", "research", io)).toBe("sa-shared");
    expect(scanEvents).toHaveBeenCalledTimes(2);
  });
});

describe("findRunningMembers 在途 finalize 判未释放", () => {
  it("成员记录已被 trySettleLegacyClosed 置 idle 但 hasInFlightFinalize=true → 仍计入未释放", async () => {
    const h = makeDispatchPendingHarness();
    const runId = "run-inflight-finalize";
    await registerMemberRecord(runId, "research", "sa-finalizing", emptyScanIo);
    (h.deps as { peekMemberMemory: typeof h.deps.peekMemberMemory }).peekMemberMemory = () => ({
      ...h.record,
      id: "sa-finalizing",
      status: "idle",
      stopReason: "gc",
    });
    (h.deps as { hasInFlightFinalize?: (id: string) => boolean }).hasInFlightFinalize = (id) => id === "sa-finalizing";

    expect(await h.dispatch.findRunningMembers(runId, ["research"])).toEqual(["research"]);

    (h.deps as { hasInFlightFinalize?: (id: string) => boolean }).hasInFlightFinalize = () => false;
    expect(await h.dispatch.findRunningMembers(runId, ["research"])).toEqual([]);
  });
});

function makeInMemoryWriter(nextSeq: number): RunLogWriter {
  const state = { seq: nextSeq };
  return {
    append(pending: PendingRunLogEvent): WorkflowRunEvent {
      const seq = state.seq;
      state.seq += 1;
      return { ...pending, seq, ts: 10_000 + seq } as WorkflowRunEvent;
    },
  } as unknown as RunLogWriter;
}

/** 构造带 1 个 running step 的活体 actor 并挂到 repo（纯内存 writer，零 fs）。 */
function registerLiveActor(repo: RunRepository, runId: string, stepName: string): RunActor {
  const model = { provider: "p", modelId: "m" };
  const events: WorkflowRunLogEvent[] = [
    {
      seq: 1,
      ts: 1001,
      type: "run.created",
      runId,
      mainSessionId: "0f0e0d0c-0b0a-0908-0706-050403020100",
      owner: { pid: process.pid },
      spec: { scriptSource: "export default 1;", args: {}, workspace: "/ws" },
    },
    { seq: 2, ts: 1002, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: stepName, inputHash: "h0", model },
  ];
  const run = replayRun(events);
  const actor = new RunActor({
    run,
    events: [...events],
    writer: makeInMemoryWriter(3),
    runLogPath: `/virtual/${runId}.jsonl`,
    artifactsDir: "/virtual/artifacts",
  });
  repo.registerActor(actor);
  return actor;
}

describe("step.bound 派发链发射点（成员派发拿到 subagentId 后、调引擎 run 前）", () => {
  const runId = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";

  it("新建路径：engine.run 前已 stage+commit step.bound（无 step.settled 亦可 fold 出绑定）", async () => {
    const repo = new RunRepository({ ports: new FakeWorkflowPorts("/ws") });
    const actor = registerLiveActor(repo, runId, "research-a");
    const h = makeDispatchPendingHarness();
    let boundVisibleAtEngineRun = false;
    (h.deps.resolveChatEnginePort().run as unknown as Mock).mockImplementation(async () => {
      boundVisibleAtEngineRun = actor.events.some(
        (e) => e.type === "step.bound" && e.subagentId === h.record.id && e.stepIndex === 0 && e.attempt === 1,
      );
      return { handle: { data: { sessionRef: "s" } }, outcome: { engineId: "pi", content: "ok" } };
    });

    try {
      const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), runId, undefined, undefined, undefined, 0);
      expect(boundVisibleAtEngineRun).toBe(true);
      expect(result.subagentId).toBe(h.record.id);
      expect(actor.events.some((e) => e.type === "step.settled")).toBe(false);
      expect(foldMemberBindings(actor.events).get("research-a")).toBe(h.record.id);
      // 内存 actor.run 增量与全量 replay 一致
      expect(actor.run).toEqual(replayRun(actor.events));
    } finally {
      repo.unregisterActor(actor);
    }
  });

  it("复用（revive）路径：按 revived record 的 subagentId 写 step.bound 后再调 engine.run", async () => {
    const repo = new RunRepository({ ports: new FakeWorkflowPorts("/ws") });
    const actor = registerLiveActor(repo, runId, "research-a");
    await registerMemberRecord(runId, "research-a", "sa-reused", emptyScanIo);
    const h = makeDispatchPendingHarness();
    const revived = { ...h.record, id: "sa-reused" };
    (h.deps as { resumeMemberRecord: typeof h.deps.resumeMemberRecord }).resumeMemberRecord = () => ({
      kind: "resumed",
      record: revived,
    });

    try {
      await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), runId, undefined, undefined, undefined, 0);
      const boundEvents = actor.events.filter((e) => e.type === "step.bound");
      expect(boundEvents).toHaveLength(1);
      expect(boundEvents[0]).toMatchObject({ stepIndex: 0, attempt: 1, subagentId: "sa-reused" });
      expect(foldMemberBindings(actor.events).get("research-a")).toBe("sa-reused");
    } finally {
      repo.unregisterActor(actor);
    }
  });

  it("actor 已关闭时停止本次派发：不硬写 step.bound、走 finalizeAborted 复用中断语义、零引擎 spawn", async () => {
    const repo = new RunRepository({ ports: new FakeWorkflowPorts("/ws") });
    const actor = registerLiveActor(repo, runId, "research-a");
    actor.close();
    const h = makeDispatchPendingHarness();

    try {
      await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), runId, undefined, undefined, undefined, 0);
      expect(actor.events.some((e) => e.type === "step.bound")).toBe(false);
      expect(h.deps.finalizeAborted).toHaveBeenCalledWith(h.record);
      expect((h.deps.resolveChatEnginePort().run as unknown as Mock).mock.calls).toHaveLength(0);
    } finally {
      repo.unregisterActor(actor);
    }
  });

  it("applyEvent 对活体增量同步也写入 step.subagentId（与 step.bound 发射同一事实链）", () => {
    const next = applyEvent(
      replayRun([
        { seq: 1, ts: 1, type: "run.created", runId, mainSessionId: "s", owner: { pid: 1 }, spec: { scriptSource: "", args: {}, workspace: "/" } },
        { seq: 2, ts: 2, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "n", inputHash: "h", model: { provider: "p", modelId: "m" } },
      ]),
      { seq: 3, ts: 3, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-x" },
    );
    expect(next.steps[0]?.subagentId).toBe("sa-x");
  });
});
