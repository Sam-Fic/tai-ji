// src/orchestration/__tests__/pending-revival-register.test.ts
//
// 复活登记（reviveEpoch 申报）的默认档守护合簇（ADR-0202）：三个发射缝的登记语义
// 与载荷形状——① NotifyHost 载荷装配（出生 / 复活 / collectRootId 归并 / pi 缺席围栏）；
// ② workflow 派发侧（成员复用汇合点 emitPendingReviveRegister，出生登记不触发）；
// ③ resume 侧（接管后 emit + OR-4 独立围栏：emit / store.save 失败不回滚接管）。
//
// 为什么合簇单文件：三个行为守护主体（workflow-dispatch-override / resume-orchestration /
// notify-reconcile）全在 fs 集成池（默认档 lcov 不可见），复活登记 emit 行需要默认档
// 触达（增量覆盖率义务）；而 test-growth 门对新增文件数 +1 硬红——三处同主题守护
// 并簇为一个文件（门恢复动作「并簇测试文件」的直译）。
//
// 替形形态（「单测只留 mock 型」红线）：PiLike / LifecycleDeps / WorkflowDispatchDeps
// 全 mock；record 流经 readFileSync 模块替身直供 JSONL 字符串（零 mkdtemp 零落盘）；
// proper-lockfile / script-syntax / dispatchRunTrigger 替身截断副作用。fold / parse /
// rebuild 走真实现（资格判定与计划计数的真实语义仍被 resume 用例穿过）。

import { afterEach, describe, expect, it, vi } from "vitest";
import { PENDING_REVIVE_EPOCH_KEY } from "@zhushanwen/extension-protocol";

import { createRecord } from "../../execution/persistence/execution-record.ts";
import type { AgentResult, ExecutionRecord } from "../../execution/domain/record-model.ts";
import { createNotifyHost, type NotifyHost, type PiLike } from "../../execution/notify/notify-host.ts";
import { WorkflowDispatch, type WorkflowDispatchDeps, type MemberReviveOutcome } from "../../execution/service/workflow-dispatch.ts";
import type { RecordStore } from "../../execution/persistence/record-store.ts";
import { resumeRun } from "../resume-run.ts";
import type { LifecycleDeps } from "../models/ports.ts";
import type { WorkerHandle } from "../worker-handle.ts";
import type { WorkflowRun } from "../models/workflow-run.ts";
import type { EnginePort, EngineRunResult } from "../../execution/engine/port.ts";
import { DEFAULT_ENGINE_ID } from "../../execution/engine/registry.ts";
import type { AgentOutcome } from "../../execution/engine/types.ts";
import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ExecutionNestingContext } from "../../execution/engine/common/nesting-guard.ts";
import type { ResolvedIdentity } from "../../execution/service/record-access.ts";
import type { StreamSink } from "../../execution/assembly/stream-sink.ts";
import type { UiRequestObservability } from "../../execution/ui/ui-request-observability.ts";
import type { ModelConfigService } from "../../execution/assembly/model-config-service.ts";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

// journal 替身：wireEventJournal 返回零落盘假体（默认档红线——测试不触真实数据目录）
vi.mock("../engine/common/event-journal-wiring.ts", () => ({
  wireEventJournal: vi.fn((input: { taskId: string }) => ({
    onEvent: vi.fn(),
    backfillHandle: vi.fn(),
    path: `<journal:${input.taskId}>`,
    close: vi.fn(async () => {}),
  })),
}));

// 成员绑定表替身：scanRunEvents 返回一条 agent-started 绑定帧（research-a → sa-revive-1），
// 使成员复用分岔命中复活分支（默认档零落盘——绑定表源与 record 流同源，这里直供帧）。
vi.mock("../persistence/run-event-journal.ts", () => ({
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
}));


// ── resume 侧替身 ──────────────────────────────────────────

// record 流替身：readFileSync 恒返回同一份 JSONL（interrupted 收尾流——resume 资格判定
// 的唯一数据源）。零真实文件 IO。
const RECORD_STREAM = [
  JSON.stringify({
    seq: 1,
    ts: 1_770_000_000_000,
    type: "run-created",
    runId: "wf-revive",
    workflowName: "test-wf",
    argsSummary: "{}",
    scriptSource: "async function execute({ agent }) { await agent('step1'); }",
  }),
  JSON.stringify({
    seq: 2,
    ts: 1_770_000_001_000,
    type: "agent-started",
    taskIndex: 0,
    agentName: "collector",
    attempt: 1,
  }),
  JSON.stringify({
    seq: 3,
    ts: 1_770_000_006_000,
    type: "agent-settled",
    taskIndex: 0,
    attempt: 1,
    outcome: "done",
    durationMs: 5_000,
    result: { content: "result-0" },
  }),
  JSON.stringify({
    seq: 4,
    ts: 1_770_000_007_000,
    type: "agent-started",
    taskIndex: 1,
    agentName: "collector",
    attempt: 1,
  }),
  JSON.stringify({
    seq: 5,
    ts: 1_770_000_008_000,
    type: "run-interrupted",
    errorCode: "crashed",
    reason: "test crash",
  }),
].join("\n");

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(() => RECORD_STREAM) };
});

// 锁替身：lock 成功返回 release（resume 锁段语义不在本用例范围——锁行为由
// resume-orchestration 集成池守护）。
vi.mock("proper-lockfile", () => ({
  lock: vi.fn(async () => vi.fn(async () => {})),
}));

// 副作用截断：run-resumed 落盘与回滚 interruptRun 都不经真实 journal；路径原语与
// v2 注册条目装配保持真实现（appendEntry 收到的条目形状仍被真实函数产出）。
vi.mock("../terminal-actions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../terminal-actions.ts")>();
  return {
    ...actual,
    dispatchRunTrigger: vi.fn(async () => {}),
    interruptRun: vi.fn(async () => {}),
  };
});

// 脚本语法闸替身：免编译（可编译性由 script-syntax 自身测试守护）。
vi.mock("../script-syntax.ts", () => ({
  checkWorkflowScriptSyntax: vi.fn(() => undefined),
  WORKER_IIFE_HOST_DECLARED_NAMES: [],
}));


// ── ① NotifyHost 载荷装配 ─────────────────────────────────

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


// ── ② workflow 派发侧（成员复用汇合点）───────────────────

const PARENT_RUN_ID = "run-pending-reg";

function makeDeps(): {
  deps: WorkflowDispatchDeps;
  emitPendingRegister: ReturnType<typeof vi.fn>;
  emitPendingReviveRegister: ReturnType<typeof vi.fn>;
} {
  const identity: ResolvedIdentity = {
    agent: "general-purpose",
    agentConfig: undefined,
    resolved: { model: undefined, thinkingLevel: undefined },
  };
  const outcome: AgentOutcome = { engineId: DEFAULT_ENGINE_ID, content: "done" };
  const engineRunResult = { handle: { data: { sessionRef: "sess-1" } }, outcome } as unknown as EngineRunResult;
  const engine = {
    id: DEFAULT_ENGINE_ID,
    capabilities: () => ({}),
    run: vi.fn(async () => engineRunResult),
  } as unknown as EnginePort;

  const record: ExecutionRecord = {
    ...createRecord("sa-pending-it", {
      agent: "general-purpose",
      mode: "background",
      task: "调研 A",
      slug: "research-a",
      startedAt: 0,
    }),
    origin: "workflow",
    parentRunId: PARENT_RUN_ID,
  };

  const emitPendingRegister = vi.fn();
  const emitPendingReviveRegister = vi.fn();
  const notifyHost = { emitPendingRegister, emitPendingReviveRegister } as unknown as NotifyHost;
  const deps: WorkflowDispatchDeps = {
    assertReady: () => {},
    getExecNesting: () => ({ depth: 0 }) as unknown as ExecutionNestingContext,
    getModelService: () =>
      ({ assertGlobalConfigReadable: () => {}, getAgentConfig: () => undefined, getGlobalConfig: () => ({ defaultEngine: "pi" }) }) as unknown as ModelConfigService,
    resolveChatEnginePort: () => engine,
    resolveIdentity: vi.fn(async () => identity),
    resolveIdentityForEngine: vi.fn(() => identity),
    createRecordForMode: () => record,
    getNotifyHost: () => notifyHost,
    getStreamSink: () => null,
    getUiObservability: () => ({ getMode: () => "tui" }) as UiRequestObservability,
    getSessionRootId: () => null,
    acquirePoolOrFinalize: vi.fn(async () => undefined),
    outcomeToAgentResult: vi.fn((): AgentResult => ({ text: "done", turns: 1, durationMs: 1, success: true, sessionId: "sess-1", toolCalls: [] })),
    settleOneShotOutcome: vi.fn(async () => {}),
    finalizeFailed: vi.fn(async (): Promise<AgentResult> => ({ text: "", turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] })),
    releaseRoundResources: vi.fn(),
    reviveMemberRecord: vi.fn((): MemberReviveOutcome => ({ kind: "missing" })),
    getModelOverride: vi.fn(() => undefined),
    rebuildRunOverride: vi.fn(async () => undefined),
  };
  return { deps, emitPendingRegister, emitPendingReviveRegister };
}


describe("workflow 派发登记（pending:register 派发侧，默认档守护）", () => {
  it("record 注册后的 pending:register 载荷三参齐：id / agent 名 / collectRootId = parentRunId（run 键归属）", async () => {
    const { deps, emitPendingRegister } = makeDeps();
    const dispatch = new WorkflowDispatch(deps);

    const opts: AgentCallOpts = { prompt: "调研 A", description: "research-a" };
    const result = await dispatch.executeWorkflowAgent(opts, PARENT_RUN_ID);

    // 派发成功走通（引擎 outcome 直映射 WorkflowAgentResult），失败分支未触发
    expect(result.content).toBe("done");
    expect(emitPendingRegister).toHaveBeenCalledTimes(1);
    expect(emitPendingRegister).toHaveBeenCalledWith(
      expect.stringMatching(/^sa-pending-it/),
      "general-purpose",
      PARENT_RUN_ID,
    );
    // 失败收尾未触发（无孤儿 record、零 finalizeFailed）
    expect(deps.finalizeFailed).not.toHaveBeenCalled();
  });

  it("复活成员（同名续写命中绑定表）：emitPendingReviveRegister 携 record 补发申报登记，出生登记不触发", async () => {
    const { deps, emitPendingRegister, emitPendingReviveRegister } = makeDeps();
    // 复活命中：reviveMemberRecord 返回既有 record（终态翻活续跑的实体）
    const revivedRecord = {
      ...createRecord("sa-revive-1", {
        agent: "general-purpose",
        mode: "background",
        task: "调研 A",
        slug: "research-a",
        startedAt: 0,
      }),
      origin: "workflow",
      parentRunId: PARENT_RUN_ID,
    };
    (deps.reviveMemberRecord as ReturnType<typeof vi.fn>).mockReturnValue({
      kind: "revived",
      record: revivedRecord,
    });
    const dispatch = new WorkflowDispatch(deps);

    const opts: AgentCallOpts = { prompt: "继续调研", description: "research-a" };
    const result = await dispatch.executeWorkflowAgent(opts, PARENT_RUN_ID);

    // 复活分支走通（引擎 outcome 直映射），登记语义：revive 补发（reviveEpoch 申报
    // 由 NotifyHost 载荷装配单点承载——这里锁「调了语义级方法且传的是复活 record」），
    // 出生登记不触发（同一 id 的第二世不走首登通道）。
    expect(result.content).toBe("done");
    expect(emitPendingReviveRegister).toHaveBeenCalledTimes(1);
    expect(emitPendingReviveRegister).toHaveBeenCalledWith(revivedRecord);
    expect(emitPendingRegister).not.toHaveBeenCalled();
  });
});


// ── ③ resume 侧 ──────────────────────────────────────────

function makeResumeDeps(): { deps: LifecycleDeps; emit: ReturnType<typeof vi.fn>; appendEntry: ReturnType<typeof vi.fn> } {
  const runs = new Map<string, WorkflowRun>();
  const appendEntry = vi.fn();
  const emit = vi.fn();
  const deps: LifecycleDeps = {
    store: { save: vi.fn(async () => {}), loadAll: vi.fn(async () => []), stateFilePath: vi.fn(() => "") },
    workerHost: {
      start: vi.fn(
        () =>
          ({
            postMessage: vi.fn(),
            terminate: vi.fn(async () => {}),
          }) as unknown as WorkerHandle,
      ),
    },
    runner: { run: vi.fn(async () => ({ content: "" })) },
    runs,
    appendEntry,
    eventBus: { emit },
    onRunDone: vi.fn(),
    log: vi.fn(),
    onResumeModelOverrideCommitted: vi.fn(),
  };
  return { deps, emit, appendEntry };
}

afterEach(() => {
  vi.restoreAllMocks();
});


describe("resume 复活登记（pending:register + reviveEpoch 申报，默认档守护）", () => {
  it("resumeRun 接管成功 → pending:register 携 reviveEpoch: true（同一 runId 的第二世）", async () => {
    const { deps, emit, appendEntry } = makeResumeDeps();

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
    const { deps, appendEntry } = makeResumeDeps();
    const emit = vi.fn(() => {
      throw new Error("eventbus gone");
    });
    (deps.eventBus as { emit: typeof emit }).emit = emit;
    // 顺带触达 store.save 的 fire-and-forget 失败回调（RunStore port 契约保形注释行——
    // save 拒绝仅 logger.error 留痕，不影响接管结果）
    (deps.store.save as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("disk full"));

    // 接管已成功（runs.set 在 emit 之前）——围栏语义 = 辅助通道失败不影响返回值
    const returned = await resumeRun("wf-revive", deps, {
      now: () => 1_770_000_100_000,
      journalDir: "/fake/state",
    });

    expect(returned).toBe("wf-revive");
    expect(emit).toHaveBeenCalledTimes(1);
    expect(deps.runs.has("wf-revive")).toBe(true);
    expect(appendEntry).toHaveBeenCalledTimes(1);
    // save 失败留痕（await 一个微任务让 .catch 回调执行）
    await Promise.resolve();
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining("store.save failed (resumeRun)"),
    );
  });
});
