/**
 * lifecycle — runWorkflow/abortRun/terminateRunningRuns/evict 测试。
 *
 * 用真实 WorkflowRun（含真实状态机 + I1/I2 不变式检查）+ mock RunRuntime（释放副作用
 * 可控）+ mock LifecycleDeps（store/workerHost/eventBus 可观察）。这样能真正测到
 * transition/assignRuntime/releaseRuntime 的状态机逻辑，而非全 mock 聚合根。
 *
 * 覆盖：
 * - runWorkflow：spec → 创建 run + workerHost.start + store.save + emit pending:register
 * - abortRun：done no-op / running→done + 直落 pending:unregister
 * - terminateRunningRuns：session 切换/关闭时仅 running 被终止（done,failed 落盘）
 *（scheduleTimeBudget 时间预算套件已随 run 级墙钟预算机制删除。）
 * - evictDoneRunsBeyondCap：done run 内存淘汰白名单/排序/tie
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  abortRun,
  evictDoneRunsBeyondCap,
  MAX_RETAINED_DONE_RUNS,
  runWorkflow,
  terminateRunningRuns,
} from "../lifecycle.ts";
import { ArgsValidationError } from "../args-validator.ts";
import { WorkflowScriptSyntaxError } from "../script-syntax.ts";
import { WorkflowScriptLintError } from "../lifecycle.ts";
import { createRunEventJournal } from "../run-events.ts";
import { getLogger } from "../../core/logger.ts";
import { AgentCall } from "../models/agent-call.ts";
import type { ExecutionTraceNode } from "../models/types.ts";
import {
  resetWorkflowWindowEngineStatesForTest,
  resolveWorkflowWindowEnginePort,
  setWorkflowWindowEngineGateway,
} from "../../execution/engine/routing.ts";
import type { EnginePort } from "../../execution/engine/port.ts";
import { projectRunRegistryState } from "../run-registry.ts";
import {
  dispatchRunCreated,
  dispatchRunTrigger,
  isRunSettled,
  noteRebuiltSettlement,
  settledRecordOf,
  setRunEventJournalDirForTest,
} from "../terminal-actions.ts";
import { Budget } from "../models/budget.ts";
import { RunRuntime } from "../models/run-runtime.ts";
import { Trace } from "../models/trace.ts";
import type { RunSpec } from "../models/run-spec.ts";
import type { LifecycleDeps } from "../models/ports.ts";
import { WorkflowRun } from "../models/workflow-run.ts";

// ── helpers ──────────────────────────────────────────────────

/** 构造一个最小 RunSpec（满足 WorkflowRun 构造的字段需求）。
 *
 * 默认 scriptSource 必须是方言合法脚本（gate D-L：runWorkflow 发起位对 scriptSource
 * lint，无派发点会触发 legacy-entry-point error）——mock 测试不真执行脚本文本，
 * 但文本本身要过发起闸。 */
function makeSpec(opts: {
  budgetTokens?: number;
  parameters?: Record<string, unknown>;
  args?: Record<string, unknown>;
} = {}): RunSpec {
  return {
    scriptSource: `await agent({ prompt: "do something", description: "step" });`,
    args: opts.args ?? {},
    parameters: opts.parameters,
    scriptName: "test-wf",
    scriptPath: "/fake/test.js",
    budgetTokens: opts.budgetTokens,
  };
}

/**
 * 构造一个 status="running" 的真实 WorkflowRun，注入 mock RunRuntime。
 *
 * 流程：new WorkflowRun（status=running，I1 构造期跳过）→ assignRuntime
 * （注入 runtime，恢复 I1）。mock runtime 的 worker.terminate / controller.abort /
 * release 均可观察。
 */
/** flush microtask 队列多次，让 void .then().catch() + async 链跑完。
 *
 * 注意：fake timers 下 setTimeout(resolve,0) 也会被拦截，故用 Promise.resolve()
 * 走原生 microtask 队列（不被 fake timers 拦截）。 */
async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

function makeRunningRealRun(
  runId: string,
): { run: WorkflowRun; terminate: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> } {
  const spec = makeSpec();
  const run = new WorkflowRun(
    runId,
    spec,
    {
      budget: new Budget({ maxTokens: 1000 }),
      calls: new Map(),
      trace: new Trace(),
      errorLogs: [],
    },
    { startedAt: new Date().toISOString() },
  );
  const terminate = vi.fn(async () => {});
  const controller = new AbortController();
  const abort = vi.spyOn(controller, "abort");
  const worker = { terminate, postMessage: vi.fn() } as unknown as ConstructorParameters<typeof RunRuntime>[0];
  const runtime = new RunRuntime(worker as never, controller);
  run.assignRuntime(runtime);
  return { run, terminate, abort };
}

/** LifecycleDeps mock：store/workerHost/eventBus/onRunDone/log 可观察。 */
function makeDeps(): LifecycleDeps & {
  store: { save: ReturnType<typeof vi.fn>; loadAll: ReturnType<typeof vi.fn> };
  workerHost: { start: ReturnType<typeof vi.fn> };
  eventBus: { emit: ReturnType<typeof vi.fn> };
  appendEntry: ReturnType<typeof vi.fn>;
  onRunDone: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
} {
  return {
    store: { save: vi.fn(async () => {}), loadAll: vi.fn(async () => []) },
    workerHost: { start: vi.fn(() => ({ postMessage: vi.fn(), terminate: vi.fn(async () => {}) })) },
    runner: { run: vi.fn(async () => ({})) },
    runs: new Map(),
    eventBus: { emit: vi.fn() },
    appendEntry: vi.fn(),
    onRunDone: vi.fn(),
    log: vi.fn(),
  } as unknown as ReturnType<typeof makeDeps>;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ── scheduleTimeBudget ───────────────────────────────────────


/** [W2/V1] 六态机引导：journal 首帧（run-created）写入 journal 记录——finalizeRun/abortRun 等
 *  活体终局入口的六态机裁决要求 created→dispatched 已在链上（生产链路由
 *  runWorkflow 正点发射承接；直测终局入口的用例经本 helper 补齐同一引导）。 */
async function seedRunCreated(run: WorkflowRun): Promise<void> {
  await dispatchRunCreated(run);
}

// ── runWorkflow ──────────────────────────────────────────────

describe("runWorkflow", () => {
  it("spec → 创建 run + 启动 worker + store.save + emit pending:register", async () => {
    const deps = makeDeps();
    const spec = makeSpec();

    const runId = await runWorkflow(spec, deps);

    expect(runId).toMatch(/^wf-/);
    // run 注册到 deps.runs
    expect(deps.runs.has(runId)).toBe(true);
    const run = deps.runs.get(runId)!;
    // 活体 run（未终局）且 runtime 已绑定
    expect(isRunSettled(run)).toBe(false);
    expect(run.runtime).toBeDefined();
    // workerHost.start 被调
    expect(deps.workerHost.start).toHaveBeenCalledTimes(1);
    // store.save 持久化
    expect(deps.store.save).toHaveBeenCalledTimes(1);
    // pending:register 通知
    expect(deps.eventBus.emit).toHaveBeenCalledWith("pending:register", {
      id: runId,
      type: "workflow",
      name: "test-wf",
    });
  });

  it("创建即活体：runs.set 在 assignRuntime 后（绑定窗口对外不可见）", async () => {
    const deps = makeDeps();
    // worker.start 被调时探测 runs 注册状态——证明 runs.set 在 assignRuntime 之后
    let runsSizeAtWorkerStart = -1;
    vi.spyOn(deps.workerHost, "start").mockImplementation(() => {
      runsSizeAtWorkerStart = deps.runs.size;
      return { postMessage: vi.fn(), terminate: vi.fn(async () => {}) };
    });

    const runId = await runWorkflow(makeSpec(), deps);

    // worker.start 执行时 run 尚未注册（绑定窗口不外泄）
    expect(runsSizeAtWorkerStart).toBe(0);
    // 完成后已注册，runtime 已注入
    expect(deps.runs.has(runId)).toBe(true);
    const run = deps.runs.get(runId)!;
    expect(run.runtime).toBeDefined();
    // save 落盘的是 runtime 已绑定的聚合
    const savedRun = deps.store.save.mock.calls[0]![0] as WorkflowRun;
    expect(savedRun).toBe(run);
    expect(savedRun.runtime).toBeDefined();
  });

  it("worker.start 抛错 → runWorkflow 拒绝且 runs 无孤儿注册", async () => {
    const deps = makeDeps();
    deps.workerHost.start = vi.fn(() => {
      throw new Error("worker boot failed");
    });

    await expect(
      runWorkflow(makeSpec(), deps),
    ).rejects.toThrow("worker boot failed");

    // 既有行为不回归：runs Map 无该 runId 条目（abortRun not found 语义保持）
    expect(deps.runs.size).toBe(0);
  });

  it("signal 已 abort → fail fast（抛错，不创建 run）", async () => {
    const deps = makeDeps();
    const spec = makeSpec();
    const controller = new AbortController();
    controller.abort();

    await expect(runWorkflow(spec, deps, controller.signal)).rejects.toThrow(
      "aborted before start",
    );
    expect(deps.runs.size).toBe(0);
    expect(deps.workerHost.start).not.toHaveBeenCalled();
  });

  it("gate D-L 发起位：R-A 违规 scriptSource → WorkflowScriptLintError 含 ruleId 与行号，不触 spawn（V1-3）", async () => {
    const deps = makeDeps();
    const spec = makeSpec({
      args: {},
    });
    const badSpec = {
      ...spec,
      scriptSource: 'const fn = agent;\nawait agent({ prompt: "x", description: "d" });\n',
    };

    await expect(runWorkflow(badSpec, deps)).rejects.toThrow(WorkflowScriptLintError);

    // zero side effects：不触 spawn、不落 store、不注册 run（validateRunArgs 同
    // chokepoint 契约——createRunningRun 之前拒绝）
    expect(deps.workerHost.start).not.toHaveBeenCalled();
    expect(deps.store.save).not.toHaveBeenCalled();
    expect(deps.runs.size).toBe(0);

    // 错误文案含 ruleId 与行号（V1-3 契约：主 agent 可归因自纠正）
    const err = await runWorkflow(badSpec, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowScriptLintError);
    expect((err as WorkflowScriptLintError).message).toContain("R-A");
    expect((err as WorkflowScriptLintError).message).toMatch(/L\d+/);
  });

  it("gate D-L 发起位：空 scriptSource 跳过 lint（旧格式 record 无文本，同语法闸边界）", async () => {
    const deps = makeDeps();
    const emptySpec = { ...makeSpec(), scriptSource: "" };

    // 空 payload 不触发 entry-point error（无文本可查边界与 assertWorkflowScriptSyntax 一致）
    const runId = await runWorkflow(emptySpec, deps);
    expect(runId).toMatch(/^wf-/);
    expect(deps.workerHost.start).toHaveBeenCalledTimes(1);
  });

  it("TC8: 参数校验失败 → throw ArgsValidationError + zero side effects（E9）", async () => {
    const deps = makeDeps();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const spec = makeSpec({
      parameters: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
      args: {},
    });

    await expect(runWorkflow(spec, deps, controller.signal)).rejects.toThrow(ArgsValidationError);
    expect(deps.runs.size).toBe(0);
    expect(deps.workerHost.start).not.toHaveBeenCalled();
    expect(deps.store.save).not.toHaveBeenCalled();
    expect(deps.eventBus.emit).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();
    expect(deps.log).not.toHaveBeenCalled(); // 校验在 deps.log 前 throw（无日志痕迹）
  });
});

// ── abortRun ─────────────────────────────────────────────────

describe("abortRun", () => {
  it("[W2/V1] running run → 终局(cancelled)：releaseRuntime + 直落 pending:unregister", async () => {
    const { run, terminate } = makeRunningRealRun("wf-abort-1");
    const deps = makeDeps();
    deps.runs.set("wf-abort-1", run);
    await seedRunCreated(run);

    await abortRun("wf-abort-1", deps, "user cancelled");

    // [W2/V1] 终局断言换源（终局经注册表判定——[D6(a)] 聚合不持状态字段）
    expect(isRunSettled(run)).toBe(true);
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "cancelled" });
    expect(run.state.error).toBe("user cancelled");
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(run.runtime).toBeUndefined();
    expect(deps.appendEntry).toHaveBeenCalledWith("pending:unregister", {
      id: "wf-abort-1",
      reason: "aborted",
      status: "aborted",
    });
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
  });

  it("done 状态 no-op（不重复 abort）", async () => {
    const { run } = makeRunningRealRun("wf-abort-2");
    // [W2/V1] 终局判定源 = 终局记录注册表：注入终局事实（生产经 dispatch 链 note）
    noteRebuiltSettlement("wf-abort-2", { outcome: "done", settledAt: Date.now() });
    const deps = makeDeps();
    deps.runs.set("wf-abort-2", run);

    await abortRun("wf-abort-2", deps, "late abort");

    // 终局事实未被覆盖（outcome=done 映射 reason completed）
    expect(settledRecordOf("wf-abort-2")).toMatchObject({ outcome: "done" });
    expect(deps.onRunDone).not.toHaveBeenCalled();
  });

  it("[B-4] eventBus listener 抛错 → abortRun 不向调用方抛错、onRunDone 仍执行", async () => {
    const { run, terminate } = makeRunningRealRun("wf-abort-fence");
    const deps = makeDeps();
    await seedRunCreated(run);
    deps.eventBus.emit = vi.fn(() => {
      throw new Error("listener exploded");
    });
    deps.runs.set("wf-abort-fence", run);

    // 旧实现裸调 emit：listener 抛错 → 异常上抛给 tool 调用方 + 跳过 onRunDone
    await expect(abortRun("wf-abort-fence", deps, "abort with broken bus")).resolves.toBeUndefined();

    // abort 成功语义保持：终局写入 journal 记录/terminate 照常完成
    expect(isRunSettled(run)).toBe(true);
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "cancelled" });
    expect(terminate).toHaveBeenCalledTimes(1);
    // 独立围栏：onRunDone 不被 emit 故障跳过
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
  });

  it("自定义 doneReason（time_limited）", async () => {
    const { run } = makeRunningRealRun("wf-abort-3");
    const deps = makeDeps();
    deps.runs.set("wf-abort-3", run);
    await seedRunCreated(run);

    await abortRun("wf-abort-3", deps, "timeout", "time_limited");

    // [W2/V1] reason 细分经终局记录联合派生（failed + time_limited）
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "time_limited" });
    expect(run.state.error).toBe("timeout");
  });

  it("runId 不存在 → 抛错", async () => {
    const deps = makeDeps();
    await expect(abortRun("wf-missing", deps)).rejects.toThrow("not found");
  });
});

// ── terminateRunningRuns ─────────────────────────────────────

describe("terminateRunningRuns", () => {
  /** 断言某 run 的 record 流末帧 = run-interrupted(terminated)（[D11] 统一中断语义）。 */
  async function expectInterruptedFrame(runId: string): Promise<void> {
    const events = await createRunEventJournal(journalDirOfTest()).scan(runId);
    const last = events.at(-1);
    expect(last?.type).toBe("run-interrupted");
    expect((last as { errorCode?: string }).errorCode).toBe("terminated");
  }

  function journalDirOfTest(): string {
    return terminateJournalDir!;
  }

  let terminateJournalDir: string | undefined;

  beforeEach(() => {
    terminateJournalDir = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-terminate-"));
    setRunEventJournalDirForTest(terminateJournalDir);
  });

  afterEach(() => {
    setRunEventJournalDirForTest(undefined);
    if (terminateJournalDir !== undefined) {
      fs.rmSync(terminateJournalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      terminateJournalDir = undefined;
    }
  });

  it("多 run 中仅未终局 run 被中断（已终局 run 不动；[W2/V1] 判据换源；[D11] 统一中断）", async () => {
    const { run: running1 } = makeRunningRealRun("wf-term-1");
    const { run: running2 } = makeRunningRealRun("wf-term-2");
    const { run: doneRun } = makeRunningRealRun("wf-term-done");
    await seedRunCreated(running1);
    await seedRunCreated(running2);
    // [D6(a) 第 1 步] 终局判定源 = 终局记录注册表：生产里 done run 的条目由活体
    // dispatch 链 note，fixture 手工注入等价事实——否则该 run 会被判未终局并进入
    // 中断收编。
    noteRebuiltSettlement("wf-term-done", { outcome: "done", settledAt: Date.now() });
    const deps = makeDeps();
    deps.runs.set("wf-term-1", running1);
    deps.runs.set("wf-term-2", running2);
    deps.runs.set("wf-term-done", doneRun);

    await terminateRunningRuns(deps, "Session switched: run terminated");

    // running 全部转 interrupted 暂停态（非 failed 终局——打断不记失败）
    expect(isRunSettled(running1)).toBe(false);
    expect(isRunSettled(running2)).toBe(false);
    await expectInterruptedFrame("wf-term-1");
    await expectInterruptedFrame("wf-term-2");
    // 已终局 run 不被重写（终局事实保持注册表条目原样：outcome=done 映射 reason completed）
    expect(isRunSettled(doneRun)).toBe(true);
    expect(settledRecordOf("wf-term-done")).toMatchObject({ outcome: "done" });
  });

  it("中断零终局副作用：不落 pending:unregister、不调 onRunDone（[D11] interruptRun 零终局 coda）", async () => {
    const { run: r1 } = makeRunningRealRun("wf-term-3");
    const { run: r2 } = makeRunningRealRun("wf-term-4");
    const deps = makeDeps();
    await seedRunCreated(r1);
    await seedRunCreated(r2);
    deps.runs.set("wf-term-3", r1);
    deps.runs.set("wf-term-4", r2);

    await terminateRunningRuns(deps, "Session shutdown: run terminated");

    // 中断非终局：pending 通知登记保留（resume 后终局时仍可通知），不幽灵注销
    expect(deps.appendEntry).not.toHaveBeenCalledWith("pending:unregister", expect.anything());
    // 对齐 session_start 恢复先例：主 agent 已离开本 session，不发完成通知
    expect(deps.onRunDone).not.toHaveBeenCalled();
  });

  it("state.error = reason、run-interrupted(terminated) 落 record、releaseRuntime 解绑（store 不再写）", async () => {
    const { run, terminate } = makeRunningRealRun("wf-term-5");
    const deps = makeDeps();
    await seedRunCreated(run);
    deps.runs.set("wf-term-5", run);

    await terminateRunningRuns(deps, "Session switched: run terminated");

    expect(run.state.error).toBe("Session switched: run terminated");
    await expectInterruptedFrame("wf-term-5");
    expect(run.runtime).toBeUndefined();
    expect(terminate).toHaveBeenCalledTimes(1);
    // [D11] 中断路径不经 finalizeRun——record 直写（journal.append），无 store.save
    expect(deps.store.save).not.toHaveBeenCalled();
  });

  it("重复 terminate 让位：已 interrupted 的 run 不重复落帧，其余 run 照常中断（批量收尾健壮性）", async () => {
    const { run: a } = makeRunningRealRun("wf-term-fence-a");
    const { run: b, terminate: terminateB } = makeRunningRealRun("wf-term-fence-b");
    const deps = makeDeps();
    await seedRunCreated(a);
    await seedRunCreated(b);
    deps.runs.set("wf-term-fence-a", a);
    deps.runs.set("wf-term-fence-b", b);
    // runA 预先中断一次（模拟崩溃收编先行/重复 terminate 语境）
    const { interruptRun } = await import("../terminal-actions.ts");
    await interruptRun("wf-term-fence-a", { errorCode: "terminated", reason: "prior interrupt" });

    await expect(terminateRunningRuns(deps, "Session switched: run terminated")).resolves.toBeUndefined();

    // runA 无重复帧（恰好 1 条 run-interrupted），runB 正常中断（让位不炸批量）
    const events = await createRunEventJournal(terminateJournalDir!).scan("wf-term-fence-a");
    expect(events.filter((e) => e.type === "run-interrupted")).toHaveLength(1);
    await expectInterruptedFrame("wf-term-fence-b");
    expect(terminateB).toHaveBeenCalledTimes(1);
  });

  // [D15 回调围栏回归] 中断条目宿主回调（appendInterruptedEntry → 宿主
  // resolveCurrentPi().appendEntry）在 reload/替换窗口抛 assertActive 时，
  // interruptRun 必须就地围栏消化——修复前该抛错穿透到 terminateRunningRuns 的
  // 单 run try 块，排在后面的三步收尾（closeOutInFlightCalls / releaseRuntime /
  // disposeWorkflowWindowEngineState）全部被跳过：record 已 interrupted 但执行
  // 资源继续活着。
  it("中断条目宿主回调抛错不吞收尾链：三步收尾仍执行、中断帧已落、错误留痕", async () => {
    const runId = "wf-term-entry-throw";
    const { run, terminate } = makeRunningRealRun(runId);
    // 在途 call（running 态）——第一步 closeOutInFlightCalls 的收尾对象
    const traceNode: ExecutionTraceNode = {
      stepIndex: 1, agent: "worker", task: "in-flight", model: "test", status: "running",
    };
    run.state.trace.append(traceNode);
    const call = new AgentCall(1, { prompt: "test task", agent: "worker" }, traceNode);
    call.markRunning();
    run.state.calls.set(1, call);
    await seedRunCreated(run);
    // 引擎窗口实例——第三步 disposeWorkflowWindowEngineState 的可观察对象
    //（经 gateway 注入缝登记 per-window 实例，dispose 计数即收尾证据）
    const disposedPorts: EnginePort[] = [];
    setWorkflowWindowEngineGateway({
      processModelOf: () => "per-window",
      createPort: () => {
        const port = {
          dispose: () => {
            disposedPorts.push(port);
            return Promise.resolve();
          },
        } as unknown as EnginePort;
        return port;
      },
    });
    resolveWorkflowWindowEnginePort(runId, "pw");
    const errorSpy = vi.spyOn(getLogger("run-event-dispatch"), "error");

    const deps = makeDeps();
    // 宿主回调抛错（pi reload 切换窗口的 assertActive 形态）
    deps.appendEntry.mockImplementation(() => {
      throw new Error("assertActive: session was replaced");
    });
    deps.runs.set(runId, run);

    try {
      await terminateRunningRuns(deps, "Session switched: run terminated");

      // 三步收尾仍执行（修复前全部被跳过）
      expect(call.status).toBe("done"); // ① closeOutInFlightCalls：在途 call 收尾取消
      expect(call.result?.error).toContain("Cancelled");
      expect(run.runtime).toBeUndefined(); // ② releaseRuntime：worker 解绑停机
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(disposedPorts).toHaveLength(1); // ③ disposeWorkflowWindowEngineState
      // 中断帧已落（journal 事实源不受回调失败影响）
      await expectInterruptedFrame(runId);
      // 错误留痕（含 runId 的 error 级日志）
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`workflow-record interrupted entry append failed (runId=${runId})`),
      );
    } finally {
      errorSpy.mockRestore();
      resetWorkflowWindowEngineStatesForTest();
    }
  });
});

// ── evictDoneRunsBeyondCap ────────────────────────────────────

/**
 * 构造可重新加载的 WorkflowRun 快照（对齐 crash-recovery.test.ts makeRun 模式）。
 *
 * [D6(a) 第 1 步] 终局判定源 = 终局记录注册表：done 形态必须同时注入注册表条目
 * （生产 = 壳重建点 noteRebuiltSettlement 把 run-settled 帧事实带进消费方）；
 * settledAt 缺省取快照 completedAt（重新加载 run 的条目 = run-settled 帧时序）。
 *
 * @param runId run 标识
 * @param opts.completedAt 完成时刻 ISO 串（缺省=缺失场景，模拟旧格式/异常快照）
 * @param opts.status fixture 建模选择器（默认 done；running 用于白名单验证——
 *   仅决定是否注入注册表条目，聚合快照不持生命周期轴）
 * @param opts.settledAt 注册表排序键覆盖（缺省 = completedAt；用于锁定「排序键 =
 *   注册表 settledAt，meta.completedAt 不参与」的换源语义）
 */
function makeEvictableRun(
  runId: string,
  opts: { completedAt?: string; status?: "running" | "done"; settledAt?: number } = {},
): WorkflowRun {
  const status = opts.status ?? "done";
  const run = WorkflowRun.reconstruct(
    runId,
    {
      scriptSource: "async function execute() {}",
      args: {},
      scriptName: "test",
      scriptPath: "/fake/test.js",
    },
    {
      ...(status === "done" ? { reason: "completed" as const } : {}),
      budget: new Budget({ maxTokens: 1000 }),
      calls: new Map(),
      trace: new Trace(),
      errorLogs: [],
    },
    {
      startedAt: opts.completedAt ?? "2026-08-15T00:00:00.000Z",
      ...(opts.completedAt !== undefined ? { completedAt: opts.completedAt } : {}),
    },
  );
  if (status === "done") {
    noteRebuiltSettlement(runId, {
      outcome: "done",
      settledAt:
        opts.settledAt ?? (opts.completedAt !== undefined ? Date.parse(opts.completedAt) : 0),
    });
  }
  return run;
}

/** ISO 基准时刻（过去时刻），isoAt(n) = 基准 + n 分钟。 */
const EVICT_T0 = Date.parse("2020-01-01T00:00:00.000Z");
function isoAt(min: number): string {
  return new Date(EVICT_T0 + min * 60_000).toISOString();
}

describe("evictDoneRunsBeyondCap（done run 内存淘汰，K=MAX_RETAINED_DONE_RUNS）", () => {
  it("W3TC1: 状态白名单——仅 done 可淘汰，running 永不删", () => {
    const runs = new Map<string, WorkflowRun>();
    runs.set("wf-done-1", makeEvictableRun("wf-done-1", { completedAt: isoAt(1) }));
    runs.set("wf-done-2", makeEvictableRun("wf-done-2", { completedAt: isoAt(2) }));
    runs.set("wf-done-3", makeEvictableRun("wf-done-3", { completedAt: isoAt(3) }));
    runs.set("wf-run-1", makeEvictableRun("wf-run-1", { status: "running" }));
    runs.set("wf-run-2", makeEvictableRun("wf-run-2", { status: "running" }));

    const evicted = evictDoneRunsBeyondCap(runs, 2);

    // 3 done 超保留数 2 → 淘汰最旧 1 个
    expect(evicted).toBe(1);
    // running 全部仍在 Map（白名单外，即使 completedAt 缺失也不参与排序淘汰）
    for (const id of ["wf-run-1", "wf-run-2"]) {
      expect(runs.has(id)).toBe(true);
    }
    // done 仅剩 t2/t3 两个（t1 最旧被淘汰）
    expect(runs.has("wf-done-1")).toBe(false);
    expect(runs.has("wf-done-2")).toBe(true);
    expect(runs.has("wf-done-3")).toBe(true);
    expect(runs.size).toBe(4);
  });

  it("W3TC2: 按 meta.completedAt 升序淘汰最旧超限项 + 返回淘汰计数（非插入序）", () => {
    const runs = new Map<string, WorkflowRun>();
    // 插入序刻意与 completedAt 序无关：先倒序插入 t24→t0，再 delete+set 重排几个
    // 中段条目（移到 Map 尾部）模拟一般性「完成序≠插入序」——若实现退化为按 Map
    // 迭代首 excess 个淘汰，删的将不是 t0-t4，本用例失败
    for (let i = 24; i >= 0; i--) {
      runs.set(`wf-t${i}`, makeEvictableRun(`wf-t${i}`, { completedAt: isoAt(i) }));
    }
    for (const i of [5, 15, 20]) {
      const run = runs.get(`wf-t${i}`)!;
      runs.delete(`wf-t${i}`);
      runs.set(`wf-t${i}`, run);
    }

    const evicted = evictDoneRunsBeyondCap(runs, MAX_RETAINED_DONE_RUNS);

    expect(evicted).toBe(5);
    expect(runs.size).toBe(MAX_RETAINED_DONE_RUNS);
    // 被删的恰是 completedAt 最小的 5 个（t0-t4）
    for (let i = 0; i < 5; i++) {
      expect(runs.has(`wf-t${i}`)).toBe(false);
    }
    for (let i = 5; i < 25; i++) {
      expect(runs.has(`wf-t${i}`)).toBe(true);
    }
  });

  it("W3TC3: 反序 fixture——创建最早、完成最晚的 run 不被淘汰（GAP-1 回归锚点）", () => {
    // 嵌套 workflow 竞态背景：父 run 创建最早（Map 首元素）、完成最晚（completedAt
    // 全局最新）。同 session 累计 21 个 done 时父 run 完成瞬间触发同步裁剪——若按
    // Map 插入序淘汰，晚终局的 run 被淘汰，消费方轮询窗口内 get 不到 → 误返
    // "Run not found"。completedAt 排序结构性消除。
    const runs = new Map<string, WorkflowRun>();
    // 插入序 = 创建序：wf-parent 最先插入，completedAt=t100 全局最新（先创建后完成）
    runs.set("wf-parent", makeEvictableRun("wf-parent", { completedAt: isoAt(100) }));
    for (let i = 0; i < 20; i++) {
      // child(i+1) 后插入，completedAt=t0..t19（父 run 之前完成）
      runs.set(`wf-child${i + 1}`, makeEvictableRun(`wf-child${i + 1}`, { completedAt: isoAt(i) }));
    }

    const evicted = evictDoneRunsBeyondCap(runs, MAX_RETAINED_DONE_RUNS);

    expect(evicted).toBe(1);
    // 被淘汰的是 child1（completedAt 最旧 t0），非 Map 首元素 wf-parent
    expect(runs.has("wf-child1")).toBe(false);
    expect(runs.has("wf-parent")).toBe(true);
    for (let i = 2; i <= 20; i++) {
      expect(runs.has(`wf-child${i}`)).toBe(true);
    }
  });

  it("W3TC4: 排序键 = 注册表 settledAt（meta.completedAt 不参与排序）", () => {
    const runs = new Map<string, WorkflowRun>();
    // [D6(a) 第 1 步] 排序键换源锁定：三个 run 的 meta.completedAt 序与注册表
    // settledAt 序刻意相反——淘汰集合必须跟随 settledAt（run-settled 帧时序），
    // 若实现回落到 meta.completedAt，删的将是 runC 而非 runA。
    runs.set("wf-runA", makeEvictableRun("wf-runA", { completedAt: isoAt(2), settledAt: Date.parse(isoAt(0)) }));
    runs.set("wf-runB", makeEvictableRun("wf-runB", { completedAt: isoAt(1), settledAt: Date.parse(isoAt(1)) }));
    runs.set("wf-runC", makeEvictableRun("wf-runC", { completedAt: isoAt(0), settledAt: Date.parse(isoAt(2)) }));

    const evicted = evictDoneRunsBeyondCap(runs, 2);

    expect(evicted).toBe(1);
    expect(runs.has("wf-runA")).toBe(false); // settledAt 最旧（尽管 completedAt 最新）
    expect(runs.has("wf-runB")).toBe(true);
    expect(runs.has("wf-runC")).toBe(true);
  });

  it("W3TC5: tie 稳定排序——同 completedAt 按 Map 插入序确定性淘汰", () => {
    function buildTieFixture(): Map<string, WorkflowRun> {
      const runs = new Map<string, WorkflowRun>();
      const tie = isoAt(50);
      for (const id of ["wf-w1", "wf-w2", "wf-w3", "wf-w4"]) {
        runs.set(id, makeEvictableRun(id, { completedAt: tie }));
      }
      return runs;
    }

    const runs = buildTieFixture();
    const evicted = evictDoneRunsBeyondCap(runs, 2);

    // tie 组内先插入者视为更旧先被淘汰
    expect(evicted).toBe(2);
    expect(runs.has("wf-w1")).toBe(false);
    expect(runs.has("wf-w2")).toBe(false);
    expect(runs.has("wf-w3")).toBe(true);
    expect(runs.has("wf-w4")).toBe(true);

    // 确定性：同 fixture 二次运行断言同一淘汰集合
    const runs2 = buildTieFixture();
    const evicted2 = evictDoneRunsBeyondCap(runs2, 2);
    expect(evicted2).toBe(2);
    expect(runs2.has("wf-w1")).toBe(false);
    expect(runs2.has("wf-w2")).toBe(false);
    expect(runs2.has("wf-w3")).toBe(true);
    expect(runs2.has("wf-w4")).toBe(true);
  });

  it("W3TC6: done 数 <= keepDone 时 no-op 返回 0（恰好 K / 不足 K 两场景）", () => {
    // 场景①：恰好 20 个 done（=K）
    const exact = new Map<string, WorkflowRun>();
    for (let i = 0; i < MAX_RETAINED_DONE_RUNS; i++) {
      exact.set(`wf-ex-${i}`, makeEvictableRun(`wf-ex-${i}`, { completedAt: isoAt(i) }));
    }
    const evictedExact = evictDoneRunsBeyondCap(exact, MAX_RETAINED_DONE_RUNS);
    expect(evictedExact).toBe(0);
    expect(exact.size).toBe(MAX_RETAINED_DONE_RUNS);
    for (let i = 0; i < MAX_RETAINED_DONE_RUNS; i++) {
      expect(exact.has(`wf-ex-${i}`)).toBe(true);
    }

    // 场景②：5 个 done（<K）+ 混入 running
    const under = new Map<string, WorkflowRun>();
    for (let i = 0; i < 5; i++) {
      under.set(`wf-un-${i}`, makeEvictableRun(`wf-un-${i}`, { completedAt: isoAt(i) }));
    }
    under.set("wf-un-run", makeEvictableRun("wf-un-run", { status: "running" }));
    const evictedUnder = evictDoneRunsBeyondCap(under, MAX_RETAINED_DONE_RUNS);
    expect(evictedUnder).toBe(0);
    expect(under.size).toBe(6);
    for (const id of ["wf-un-run"]) {
      expect(under.has(id)).toBe(true);
    }
  });
});
