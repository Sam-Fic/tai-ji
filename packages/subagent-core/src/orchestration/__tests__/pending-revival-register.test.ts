// src/orchestration/__tests__/pending-revival-register.test.ts
//
// 复活登记（ADR-0202）三个发射缝的默认档守护合簇。覆盖面与分工：
//   ① NotifyHost 载荷装配（本文件底部）——出生/复活登记的 pending:register 载荷
//     形状：reviveEpoch 申报键必须单条承载在登记事件自身上（拆两条会被 listener
//     的重复注册门吞掉）、collectRootId = record.parentRunId 归并约定单点、pi 缺席
//     窗口 best-effort 静默；
//   ② workflow 派发侧（成员复用汇合点 tryReviveWorkflowMember）——同名续写命中
//     绑定表后语义级 emitPendingReviveRegister 携复活 record 补发，出生登记通道
//     不触发；出生登记本身由 execution/__tests__/workflow-dispatch-pending-register
//     守护（harness 共享：./../../execution/__tests__/helpers/）；
//   ③ resume 侧——resumeRun 接管后 eventBus.emit 携 reviveEpoch: true，且 OR-4
//     独立围栏成立：登记 emit / store.save 失败均不回滚已完成的接管。
//
// 放默认档的原因：三个行为守护主体（workflow-dispatch-override / resume-orchestration /
// notify-reconcile）都在 fs 集成池登记表内、默认档 lcov 不可见，而复活登记 emit 行
// 必须有默认档触达（增量覆盖率义务）。三处合簇为一个文件是 test-growth 门「新增
// 文件数 +1 硬红」约束下的并簇决定。
//
// 替形形态：PiLike / LifecycleDeps / WorkflowDispatchDeps 全 mock；resume 的 record
// 流经 readFileSync 模块替身直供 JSONL（零真实文件 IO）；proper-lockfile / dispatch
// 副作用 / 脚本语法闸替身截断外围。fold / parse / rebuild 走真实现——资格判定与
// 恢复计划计数的真实语义仍被 resume 用例穿过。

import { afterEach, describe, expect, it, vi } from "vitest";
import { PENDING_REVIVE_EPOCH_KEY } from "@zhushanwen/extension-protocol";

import { createRecord } from "../../execution/persistence/execution-record.ts";
import { createNotifyHost, type PiLike } from "../../execution/notify/notify-host.ts";
import type { ExecutionRecord } from "../../execution/domain/record-model.ts";
import {
  makeDispatchPendingHarness,
  makeWorkflowRecord,
  PARENT_RUN_ID,
} from "../../execution/__tests__/helpers/workflow-dispatch-pending-harness.ts";
import { resumeRun } from "../resume-run.ts";
import type { LifecycleDeps } from "../models/ports.ts";
import type { WorkerHandle } from "../worker-handle.ts";
import type { WorkflowRun } from "../models/workflow-run.ts";

const loggerTap = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerTap }));

// 派发侧替身：journal 假体（零落盘）+ 绑定表帧（research-a → sa-revive-1，使成员
// 复用分岔命中复活分支）。run-event-journal 必须 spread actual——resume 用例仍需同
// 模块的 resolveRunEventJournal / 路径原语真实现（整模块替换会把 terminal-actions
// 的 re-export 顶成 undefined）。
const journalStub = { onEvent: vi.fn(), backfillHandle: vi.fn(), close: vi.fn(async () => {}) };
vi.mock("../../execution/engine/common/event-journal-wiring.ts", () => ({
  wireEventJournal: vi.fn((input: { taskId: string }) => ({
    path: `<journal:${input.taskId}>`,
    ...journalStub,
  })),
}));
vi.mock("../../execution/persistence/run-event-journal.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../execution/persistence/run-event-journal.ts")>();
  return {
    ...actual,
    scanRunEvents: vi.fn(async () => [
      {
        seq: 2,
        ts: 1_770_000_000_000,
        type: "agent-started",
        taskIndex: 0,
        agentName: "research-a",
        attempt: 1,
        memberRecordId: "sa-revive-1",
      },
    ]),
  };
});

// resume 侧替身：proper-lockfile 放行锁段（锁行为由集成池守护）；run-resumed 落盘
// 与回滚 interruptRun 截断（不经真实 journal）；路径原语与 v2 注册条目装配保持真
// 实现（appendEntry 收到的条目形状仍由真实函数产出）；脚本语法闸免编译。
vi.mock("proper-lockfile", () => ({
  lock: vi.fn(async () => vi.fn(async () => {})),
}));
vi.mock("../terminal-actions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../terminal-actions.ts")>();
  return {
    ...actual,
    interruptRun: vi.fn(async () => {}),
    dispatchRunTrigger: vi.fn(async () => {}),
  };
});
vi.mock("../script-syntax.ts", () => ({
  checkWorkflowScriptSyntax: vi.fn(() => undefined),
  WORKER_IIFE_HOST_DECLARED_NAMES: [],
}));

// record 流替身：readFileSync 恒返回同一份 JSONL（2 settled + 1 in-flight +
// run-interrupted——resume 资格判定的唯一数据源）。
const RECORD_STREAM = [
  {
    seq: 1,
    ts: 1_770_000_000_000,
    type: "run-created",
    runId: "wf-revive",
    workflowName: "test-wf",
    argsSummary: "{}",
    scriptSource: "async function execute({ agent }) { await agent('step1'); }",
  },
  { seq: 2, ts: 1_770_000_001_000, type: "agent-started", taskIndex: 0, agentName: "collector", attempt: 1 },
  {
    seq: 3,
    ts: 1_770_000_006_000,
    type: "agent-settled",
    taskIndex: 0,
    attempt: 1,
    outcome: "done",
    durationMs: 5_000,
    result: { content: "result-0" },
  },
  { seq: 4, ts: 1_770_000_007_000, type: "agent-started", taskIndex: 1, agentName: "collector", attempt: 1 },
  { seq: 5, ts: 1_770_000_008_000, type: "run-interrupted", errorCode: "crashed", reason: "test crash" },
]
  .map((frame) => JSON.stringify(frame))
  .join("\n");

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(() => RECORD_STREAM) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ══ ① NotifyHost 载荷装配 ═══════════════════════════════════════════════════

function makePi(): { pi: PiLike; emitted: Array<{ channel: string; data: unknown }> } {
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const pi: PiLike = {
    appendEntry: vi.fn(),
    events: {
      emit: vi.fn((channel: string, data: unknown) => {
        emitted.push({ channel, data });
      }),
    },
    sendMessage: vi.fn(),
  };
  return { pi, emitted };
}

function makeRecord(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    ...createRecord("sa-payload", {
      agent: "general-purpose",
      mode: "background",
      task: "t",
      slug: "payload",
      startedAt: 0,
    }),
    ...overrides,
  };
}

describe("NotifyHost pending 登记载荷装配（默认档守护）", () => {
  it("出生登记：pending:register 载荷无复活申报键（首登形态不含 reviveEpoch）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingRegister("sa-new", "worker", "run-1");

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.channel).toBe("pending:register");
    expect(emitted[0]!.data).toMatchObject({ id: "sa-new", type: "subagent", collectRootId: "run-1" });
    expect(PENDING_REVIVE_EPOCH_KEY in (emitted[0]!.data as object)).toBe(false);
  });

  it("复活登记：单条事件携带 reviveEpoch: true 申报 + collectRootId = parentRunId（归并约定单点）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingReviveRegister(makeRecord({ parentRunId: "run-2" }));

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.channel).toBe("pending:register");
    // 申报必须在登记事件自身上（世代判据按「该 id 第 n 条 register」计数，
    // 拆两条会被 listener 的重复注册门吞掉）
    expect(emitted[0]!.data).toMatchObject({
      id: expect.stringMatching(/^sa-payload/),
      type: "subagent",
      collectRootId: "run-2",
      [PENDING_REVIVE_EPOCH_KEY]: true,
    });
  });

  it("复活登记：无 parentRunId 的 record 不带 collectRootId（直落形态载荷最小化）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });

    host.emitPendingReviveRegister(makeRecord());

    const data = emitted[0]!.data as Record<string, unknown>;
    expect("collectRootId" in data).toBe(false);
    expect(data[PENDING_REVIVE_EPOCH_KEY]).toBe(true);
  });

  it("pi 缺席（session null 窗口）→ 静默跳过不抛错（best-effort 通道）", () => {
    const host = createNotifyHost({ getPi: () => null, getIsIdle: () => undefined });
    expect(() => host.emitPendingReviveRegister(makeRecord())).not.toThrow();
    expect(() => host.emitPendingRegister("sa-x")).not.toThrow();
  });
});

// ══ ② workflow 派发侧（成员复用汇合点）═════════════════════════════════════

describe("复活成员派发登记（tryReviveWorkflowMember 汇合点，默认档守护）", () => {
  it("同名续写命中绑定表：emitPendingReviveRegister 携 record 补发申报登记，出生登记不触发", async () => {
    const { deps, dispatch, emitPendingRegister, emitPendingReviveRegister } =
      makeDispatchPendingHarness();
    // 复活命中：reviveMemberRecord 返回既有 record（终态翻活续跑的实体）
    const revivedRecord = makeWorkflowRecord("sa-revive-1");
    (deps.reviveMemberRecord as ReturnType<typeof vi.fn>).mockReturnValue({
      kind: "revived",
      record: revivedRecord,
    });

    const result = await dispatch.executeWorkflowAgent(
      { prompt: "继续调研", description: "research-a" },
      PARENT_RUN_ID,
    );

    // 复活分支走通（引擎 outcome 直映射），登记语义：revive 补发（reviveEpoch 申报
    // 由 NotifyHost 载荷装配单点承载——这里锁「调了语义级方法且传的是复活 record」），
    // 出生登记不触发（同一 id 的第二世不走首登通道）。
    expect(result.content).toBe("done");
    expect(emitPendingReviveRegister).toHaveBeenCalledTimes(1);
    expect(emitPendingReviveRegister).toHaveBeenCalledWith(revivedRecord);
    expect(emitPendingRegister).not.toHaveBeenCalled();
  });
});

// ══ ③ resume 侧 ═════════════════════════════════════════════════════════════

function makeResumeHarness(): {
  deps: LifecycleDeps;
  emit: ReturnType<typeof vi.fn>;
  appendEntry: ReturnType<typeof vi.fn>;
} {
  const emit = vi.fn();
  const appendEntry = vi.fn();
  const deps = {
    // store.save 须是 vi.fn（围栏用例注入 reject）；其余 mock 面本组用例不断言，
    // 直接箭头替形（与 resume 族其它测试文件的逐字段 vi.fn 形态刻意区分——jscpd
    // 重复块降噪，语义不变）。
    store: { save: vi.fn(async () => {}), loadAll: async () => [] as const, stateFilePath: () => "" },
    workerHost: {
      start: vi.fn((): WorkerHandle => ({ postMessage: () => {}, terminate: async () => {} }) as unknown as WorkerHandle),
    },
    runner: { run: async () => ({ content: "" }) },
    runs: new Map<string, WorkflowRun>(),
    appendEntry,
    eventBus: { emit },
    onRunDone: () => {},
    log: () => {},
    onResumeModelOverrideCommitted: () => {},
  } as unknown as LifecycleDeps;
  return { deps, emit, appendEntry };
}

function adoptOnce(deps: LifecycleDeps, emit: ReturnType<typeof vi.fn>): void {
  (deps.eventBus as { emit: typeof emit }).emit = emit;
}

describe("resume 复活登记（pending:register + reviveEpoch 申报，默认档守护）", () => {
  it("resumeRun 接管成功 → pending:register 携 reviveEpoch: true（同一 runId 的第二世）", async () => {
    const { deps, emit, appendEntry } = makeResumeHarness();

    const returned = await resumeRun("wf-revive", deps, {
      now: () => 1_770_000_100_000,
      journalDir: "/fake/state",
    });

    expect(returned).toBe("wf-revive");
    // 复活登记：id = runId、type = workflow、reviveEpoch: true 申报——差集按世代抵消
    // 把 resume 中的 run 重新计入活跃（否则早先注销 entry 永久抵消本世，goal 防线
    // 读到空差集放行 continuation）。
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      "pending:register",
      expect.objectContaining({ id: "wf-revive", type: "workflow", reviveEpoch: true }),
    );
    // 接管完成：run 进活体表 + worker 接管 + v2 注册条目补写
    expect(deps.runs.has("wf-revive")).toBe(true);
    expect(deps.workerHost.start).toHaveBeenCalledTimes(1);
    expect(appendEntry).toHaveBeenCalledTimes(1);
  });

  it("复活登记 emit 失败不回滚接管（OR-4 独立围栏——run 已 adopted，辅助面失败仅留痕）", async () => {
    const { deps, appendEntry } = makeResumeHarness();
    const boom = vi.fn(() => {
      throw new Error("eventbus gone");
    });
    adoptOnce(deps, boom);
    // 顺带触达 store.save 的 fire-and-forget 失败回调（RunStore port 契约保形注释行——
    // save 拒绝仅 logger.error 留痕，不影响接管结果）
    (deps.store.save as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("disk full"));

    // 接管已成功（runs.set 在 emit 之前）——围栏语义 = 辅助通道失败不影响返回值
    const returned = await resumeRun("wf-revive", deps, {
      now: () => 1_770_000_100_000,
      journalDir: "/fake/state",
    });

    expect(returned).toBe("wf-revive");
    expect(boom).toHaveBeenCalledTimes(1);
    expect(deps.runs.has("wf-revive")).toBe(true);
    expect(appendEntry).toHaveBeenCalledTimes(1);
    // save 失败留痕（await 一个微任务让 .catch 回调执行）
    await Promise.resolve();
    expect(loggerTap.error).toHaveBeenCalledWith(
      expect.stringContaining("store.save failed (resumeRun)"),
    );
  });
});
