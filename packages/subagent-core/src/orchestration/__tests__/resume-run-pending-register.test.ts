// src/orchestration/__tests__/resume-run-pending-register.test.ts
//
// resume 复活登记（pending:register + reviveEpoch 申报，resume-run.ts adoptResumedRun
// 段）的默认档守护：resumeRun 接管成功后向 eventBus 发 pending:register（id = runId、
// type = workflow、reviveEpoch: true——同一 runId 的第二世，差集按世代抵消重新计入）。
//
// 为什么单开默认档文件：resume 复活主链的行为守护主体 resume-orchestration.test.ts 在
// fs 集成池登记表内（真 journal 落盘，test-guard/integration-fs-pool.json），默认档
// 覆盖率测量不可见；复活登记 emit 行在默认档 lcov 需有触达（增量覆盖率义务）。
//
// 替身形态（「单测只留 mock 型」红线）：record 流经 readFileSync 模块替身直供 JSONL
// 字符串（零 mkdtemp 零落盘）；proper-lockfile 替身放行锁段；dispatchRunTrigger /
// interruptRun 替身截断副作用；script-syntax 替身免编译。fold/parse/rebuild 走真实现
// （纯函数——资格判定与计划计数的真实语义仍被本用例穿过）。

import { afterEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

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

import { resumeRun } from "../resume-run.ts";
import type { LifecycleDeps } from "../models/ports.ts";
import type { WorkerHandle } from "../worker-handle.ts";
import type { WorkflowRun } from "../models/workflow-run.ts";

function makeDeps(): { deps: LifecycleDeps; emit: ReturnType<typeof vi.fn>; appendEntry: ReturnType<typeof vi.fn> } {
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
    const { deps, emit, appendEntry } = makeDeps();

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
    const { deps, appendEntry } = makeDeps();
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
