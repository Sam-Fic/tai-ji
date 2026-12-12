// logger-quiet-suite.test.ts —— core/logger 单 mock 组（orchestration 节）。
//
// M1 合并产物按 C-data-27 归位拆分：消费 orchestration 符号的测试回 orchestration/__tests__/
// （src 下 orchestration 以外目录对 orchestration/** 的依赖零容忍，测试同射程）。与
// src/execution/__tests__/logger-quiet-suite.test.ts（execution 域节）同源纪律：区块包块级
// 作用域 {}，来源头注原样保留，节体与用例名零改动。
//
// 合并来源（四节原样迁移）：
// - src/orchestration/__tests__/member-reuse-pool.test.ts
// - src/orchestration/__tests__/worker-message-pump-finalize-run.test.ts
// - worker-message-pump-workflow-dispatch.test.ts
// - src/orchestration/__tests__/workflow-agent-dispatch.test.ts
//
// 前导区导入 = 四节体实际用量（execution 侧模块经 ../../execution/ 深路径直连，编排侧同层
// ../ 直连；测试夹具复用 execution/__tests__/helpers/——编排域消费执行域夹具为合法向下的边）。
//
// logger mock 与 execution 载体同形同目标：vi.mock 路径 "../../core/logger.ts" 自本位置
// 同样解析到 src/core/logger.ts。统一拦 logger 防同步用例刷写与 worker rpc 关闭的
// teardown 竞态（EnvironmentTeardownError → run 退出码 1；机制说明见 execution 载体头注）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectActivePendingIds } from "@zhushanwen/extension-protocol";
import { EngineSdkError } from "@zhushanwen/subagent-engine-sdk";
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { ModelConfigService } from "../../execution/assembly/model-config-service.ts";
import { getLogger } from "../../core/logger.ts";
import { createRecord, trySettleLegacyClosed } from "../../execution/persistence/execution-record.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE, type SubagentRecordEntryV2 } from "../../execution/persistence/record-entry.ts";
import { RecordStore } from "../../execution/persistence/record-store.ts";
import { type RecordExecutionState } from "../../execution/domain/record-model.ts";
import { createNotifyHost } from "../../execution/notify/notify-host.ts";
import { SubagentService } from "../../execution/subagent-service.ts";
import { clearMemberReusePool, foldMemberBindings, lookupMemberRecordId, peekMemberRecordId, registerMemberRecord, resetMemberReusePoolsForTest, type MemberReusePoolIo } from "../../execution/service/member-reuse-pool.ts";
import { clearEngines, registerEngine } from "../../execution/engine/registry.ts";
import { type EngineCapabilities } from "../../execution/engine/types.ts";
import { type EnginePort } from "../../execution/engine/port.ts";
import { registerFakePiEngine, type FakePiEnginePort, type FakeRun } from "../../execution/__tests__/helpers/fake-engine-port.ts";
import { makePi, type PiMock } from "../../execution/__tests__/helpers/pi-mock.ts";
import { CTX_MODEL as ctxModel, emptyRegistry } from "../../execution/__tests__/helpers/model-registry-mock.ts";
import { Budget } from "../models/budget.ts";
import { RunRuntime } from "../models/run-runtime.ts";
import { Trace } from "../models/trace.ts";
import { WorkflowRun } from "../models/workflow-run.ts";
import { type AgentCallOpts, type AgentResult } from "../models/types.ts";
import { type LifecycleDeps, type WorkerHandlers } from "../models/ports.ts";
import { type WorkerHandle } from "../worker-handle.ts";
import { dispatchRunCreated, dispatchRunTrigger, finalizeRun, isRunSettled, scanRunEvents, setRunEventJournalDirForTest, settledRecordOf } from "../terminal-actions.ts";
import { handleWorkerMessage } from "../worker-message-pump.ts";
import { type WorkflowRunEvent } from "../run-events.ts";
// ══════ 来源: src/orchestration/__tests__/member-reuse-pool.test.ts ══════

// src/orchestration/__tests__/member-reuse-pool.test.ts
//
// [U4 pi-workflow-run-resource-model → D6 绑定消解]（workflow-run-resume-revision）
// 成员会话 name 键复用通道单测（fake engine，不拉真实进程）：
//   1. 同名第二次调用 = 同一 record（record id 不变 + ended→running 状态转移 +
//      resume 锚点续写原 session）；
//   2. 换名 = 新 record；双缺省 name = 不进复用（无名调用不塌缩共享身份）；
//   3. [D6] 绑定字段化承载：绑定真相 = agent-started 载荷的 memberRecordId 字段
//      （随帧落 record），fold 重建从帧恢复（首派建绑、重复携带不换绑）；无独立
//      member-pool 词表事件（[D6] 删除——登记收尾零 IO、收尾清空只释放内存，
//      恢复语义由「终局后无后续 agent-started 帧」构造性承接）；
//   4. 外部 message 通道拒绝行为既有测试族（subagent-actions-core.test.ts）绿——
//      由验收命令单独跑既有文件，本文件不复制其断言（域边界 C-ext-28 的负向面）。
// 权威源：workflow-run-resume-revision 设计 D6 + ADR-0079（机制前身）。
{
// ── 工具 ─────────────────────────────────────────────────────

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

/** 绑定模块生产 io 的测试等价装配（scan 经 terminal-actions 的 scanRunEvents 单源
 *  防线；与 workflow-dispatch 的生产装配同款——[D6] 后无 append 通道）。 */
function poolIo(): MemberReusePoolIo {
  return {
    scanEvents: (runId) => scanRunEvents(runId),
  };
}

/** seed run-created 帧（生产 = lifecycle.runWorkflow 正点发射；service 直调路径需手动
 *  补——后续转移在 running 才合法，created × agent-started 是表外 fail-fast，正是该
 *  纪律的构造性证明）。 */
async function seedRunCreated(runId: string): Promise<void> {
  await dispatchRunTrigger(
    { runId },
    { type: "run-created", runId, workflowName: "reuse-it", argsSummary: "{}", ts: Date.now() },
  );
}

/** seed agent-started 帧（[D6] 绑定字段的写入侧——生产 = pump dispatchAgentCall 链；
 *  memberRecordId 续写帧携带、首派缺省）。 */
async function seedAgentStarted(runId: string, taskIndex: number, agentName: string, memberRecordId?: string): Promise<void> {
  await dispatchRunTrigger(
    { runId },
    {
      type: "agent-started",
      taskIndex,
      agentName,
      attempt: 1,
      ...(memberRecordId !== undefined ? { memberRecordId } : {}),
      ts: Date.now(),
    },
  );
}

/** record 流内 agent-started 帧的绑定派生视图（(agentName, memberRecordId) 对；首派帧 memberRecordId undefined）。 */
function startedBindings(events: readonly WorkflowRunEvent[]): Array<[string, string | undefined]> {
  return events
    .filter((e): e is Extract<WorkflowRunEvent, { type: "agent-started" }> => e.type === "agent-started")
    .map((e) => [e.agentName, e.memberRecordId] as [string, string | undefined]);
}

/** 微任务冲刷：dispatch 的 acquire/engine.run 链路是 await 链，flush 后 run 才进 fake。 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function baseOpts(over: Partial<AgentCallOpts> = {}): AgentCallOpts {
  return { prompt: "调研 A", description: "research-a", ...over };
}

// ============================================================
// 1. 绑定机制：fold 重建等价 + [D6] 无事件承载（纯池 + record 读注入）
// ============================================================

describe("member-reuse-pool（[D6]：agent-started.memberRecordId 承载 + fold 重建）", () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTmpDir("member-reuse-pool-");
    setRunEventJournalDirForTest(dir);
  });

  afterEach(() => {
    resetMemberReusePoolsForTest();
    setRunEventJournalDirForTest(undefined);
    rmTmp(dir);
  });

  it("[D6] 绑定随 agent-started 帧写入 journal 记录（续写帧携带 memberRecordId、首派缺省）；fold 等价（首派建绑、重复携带不换绑）", async () => {
    const io = poolIo();
    await seedRunCreated("wf-fold-1");
    // 首派：绑定未登记（缓存 miss）→ agent-started 帧缺省
    await seedAgentStarted("wf-fold-1", 0, "reviewer");
    // 续写：绑定已登记（registerMemberRecord 后）→ agent-started 帧携带
    await registerMemberRecord("wf-fold-1", "reviewer", "sa-1", io);
    await seedAgentStarted("wf-fold-1", 1, "reviewer", "sa-1");
    await registerMemberRecord("wf-fold-1", "fixer", "sa-2", io);
    await seedAgentStarted("wf-fold-1", 2, "fixer", "sa-2");

    // record 流形态：零 member-pool 帧（[D6] 词表成员已删），绑定字段随 agent-started 帧在场
    const events = await scanRunEvents("wf-fold-1");
    expect(events.some((e) => (e.type as string) === "member-pool")).toBe(false);
    expect(startedBindings(events)).toEqual([
      ["reviewer", undefined], // 首派（建绑前）
      ["reviewer", "sa-1"], // 续写帧携带
      ["fixer", "sa-2"],
    ]);

    // fold 等价：事件流重放 = 内存表内容（首派建绑——首个携带 recordId 的帧生效）
    expect([...foldMemberBindings(events).entries()]).toEqual([["reviewer", "sa-1"], ["fixer", "sa-2"]]);
    await expect(lookupMemberRecordId("wf-fold-1", "reviewer", io)).resolves.toBe("sa-1");
  });

  it("fold 重建恢复：run 中断重发后按 record 重建绑定，未登记名按未命中", async () => {
    const io = poolIo();
    await seedRunCreated("wf-fold-2");
    await seedAgentStarted("wf-fold-2", 0, "reviewer", "sa-1");

    resetMemberReusePoolsForTest(); // 模拟进程重启（内存表清零，record 在盘）
    await expect(lookupMemberRecordId("wf-fold-2", "reviewer", io)).resolves.toBe("sa-1");
    // fold 后仍缺的名字 = 首派名，按未命中（undefined）由调用方新建
    await expect(lookupMemberRecordId("wf-fold-2", "newcomer", io)).resolves.toBeUndefined();
  });

  it("[D6] 登记收尾零 IO（无 append 通道——绑定与 agent-started 帧一体，无「事件落了内存没改」窄窗）；peek 同步读活体缓存", async () => {
    await seedRunCreated("wf-fold-3");
    const io = poolIo();
    // 未加载前 peek = undefined（不触发 fold 重建——派发主链不等待 async）
    expect(peekMemberRecordId("wf-fold-3", "reviewer", io)).toBeUndefined();
    await registerMemberRecord("wf-fold-3", "reviewer", "sa-1", io);
    expect(peekMemberRecordId("wf-fold-3", "reviewer", io)).toBe("sa-1");
    // record 流仍只有 run-created 帧（登记零事件）
    await expect(scanRunEvents("wf-fold-3")).resolves.toHaveLength(1);
  });

  it("同名换绑 warn 留痕 + 后写覆盖（「行为不一致可追查」）；clear 恒 false 且 record 流零事件（终局后无后续 agent-started 帧构造性承接恢复语义）", async () => {
    const io = poolIo();
    await seedRunCreated("wf-fold-4");
    await seedAgentStarted("wf-fold-4", 0, "reviewer", "sa-1");
    await registerMemberRecord("wf-fold-4", "reviewer", "sa-1", io);
    await registerMemberRecord("wf-fold-4", "reviewer", "sa-9", io); // 并行同名派发形态
    const events = await scanRunEvents("wf-fold-4");
    expect(foldMemberBindings(events).get("reviewer")).toBe("sa-1"); // 首派建绑——fold 不随内存换绑
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("rebind"));

    // clear 只释放内存（无 clear 事件可发），恒返回 false（诊断范围形状保留）
    await expect(clearMemberReusePool("wf-never-touched", io)).resolves.toBe(false);
    await expect(clearMemberReusePool("wf-fold-4", io)).resolves.toBe(false);
    expect(peekMemberRecordId("wf-fold-4", "reviewer", io)).toBeUndefined();
  });

  it("record 扫描失败降级：warn 留痕按空表继续（派发主链不炸）", async () => {
    const failing: MemberReusePoolIo = {
      scanEvents: () => Promise.reject(new Error("record unreadable")),
    };
    await expect(lookupMemberRecordId("wf-fold-5", "reviewer", failing)).resolves.toBeUndefined();
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("fold rebuild failed"));
  });
});

// ============================================================
// 2. finalizeRun 接线：绑定清空只释放内存（record 流零 member-pool 帧）
// ============================================================

describe("finalizeRun 绑定清空接线（[D6]：内存释放、零事件）", () => {
  /** 构造真实 WorkflowRun（window-dispose-workflow.test 同款）。 */
  function makeRealRun(runId: string): WorkflowRun {
    const run = new WorkflowRun(
      runId,
      { scriptName: "reuse-it", scriptSource: "agent('hi')", args: {}, scriptPath: "/tmp/reuse-it.js" },
      {
        budget: new Budget(),
        calls: new Map(),
        trace: new Trace(),
        errorLogs: [],
      },
      { startedAt: new Date().toISOString() },
    );
    const worker = {
      postMessage: vi.fn(),
      terminate: vi.fn(async () => {}),
    } as unknown as WorkerHandle;
    run.assignRuntime(new RunRuntime(worker, new AbortController()));
    return run;
  }

  function makeDeps(): LifecycleDeps {
    return {
      store: { save: vi.fn(async () => {}) },
      workerHost: { start: vi.fn(() => ({ postMessage: vi.fn() })) },
      runner: { run: vi.fn(async () => ({}) as AgentResult) },
      runs: new Map(),
      appendEntry: vi.fn(),
      eventBus: { emit: vi.fn() },
      onRunDone: vi.fn(),
      log: vi.fn(),
    } as unknown as LifecycleDeps;
  }

  it("有绑定的 run：终局后 record 流零 member-pool 帧（[D6] 无 clear 事件），终局帧照常写入 journal 记录", async () => {
    const dir = makeTmpDir("member-reuse-fin-");
    setRunEventJournalDirForTest(dir);
    try {
      await seedRunCreated("wf-fin-1");
      await seedAgentStarted("wf-fin-1", 0, "reviewer", "sa-1");
      await registerMemberRecord("wf-fin-1", "reviewer", "sa-1", poolIo());

      await finalizeRun(makeRealRun("wf-fin-1"), makeDeps(), "completed", { context: "test" });

      const events = await scanRunEvents("wf-fin-1");
      expect(events.at(-1)).toMatchObject({ type: "run-settled", outcome: "done" });
      expect(events.some((e) => (e.type as string) === "member-pool")).toBe(false);
      // 内存绑定已释放（finalizeRun 清空接线）
      expect(peekMemberRecordId("wf-fin-1", "reviewer", poolIo())).toBeUndefined();
      // fold 重建语义等价：终局后无后续 agent-started 帧 → 重建结果与清空后一致
      //（新进程重启后 pool 按帧 fold 重建出 sa-1，但 run 已终局无续写派发，无行为差异）
    } finally {
      resetMemberReusePoolsForTest();
      setRunEventJournalDirForTest(undefined);
      rmTmp(dir);
    }
  });

  it("零成员 run：终局 record 流形态与绑定机制无涉（run-created → run-settled 两帧）", async () => {
    const dir = makeTmpDir("member-reuse-fin-");
    setRunEventJournalDirForTest(dir);
    try {
      await seedRunCreated("wf-fin-2");
      await finalizeRun(makeRealRun("wf-fin-2"), makeDeps(), "completed", { context: "test" });
      const events = await scanRunEvents("wf-fin-2");
      expect(events.map((e) => e.type)).toEqual(["run-created", "run-settled"]);
    } finally {
      resetMemberReusePoolsForTest();
      setRunEventJournalDirForTest(undefined);
      rmTmp(dir);
    }
  });
});

// ============================================================
// 3. 入口分岔（决策 10）：同名续写 = 同一 record；换名 = 新 record
// ============================================================

describe("executeWorkflowAgent 成员复用分岔（决策 10：record 创建前）", () => {
  type Harness = {
    service: SubagentService;
    store: RecordStore;
    fake: FakePiEnginePort;
    tmpRoot: string;
  };

  let open: Harness | undefined;

  function makeHarness(): Harness {
    const tmpRoot = makeTmpDir("member-reuse-it-");
    setRunEventJournalDirForTest(path.join(tmpRoot, "workflow-state"));
    process.env.TAIJI_AGENT_DATA_DIR = path.join(tmpRoot, "engine-data");
    const agentDir = path.join(tmpRoot, "agent");
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: emptyRegistry(),
      sessionId: "member-reuse-it",
      ctxModel,
    });
    const service = new SubagentService({ cwd: agentDir, modelService });
    const pi = makePi();
    service.initSession({ pi, sessionId: "member-reuse-it" });
    const fake = registerFakePiEngine();
    const store = Reflect.get(service, "store") as RecordStore;
    return { service, store, fake, tmpRoot };
  }

  async function harness(): Promise<Harness> {
    open = makeHarness();
    await seedRunCreated("run-A");
    return open;
  }

  function runningRecord(store: RecordStore): RecordExecutionState {
    const running = store.listRunning();
    expect(running).toHaveLength(1);
    return store.getMutable(running[0]!.id)!;
  }

  afterEach(() => {
    if (open) {
      open.service.dispose();
      rmTmp(open.tmpRoot);
      open = undefined;
    }
    resetMemberReusePoolsForTest();
    setRunEventJournalDirForTest(undefined);
    delete process.env.TAIJI_AGENT_DATA_DIR;
    vi.restoreAllMocks();
  });

  it("验收①：同名第二次调用 = 同一 record（id 不变 + ended→running 转移 + resume 锚点续写原 session；[D6] 零登记事件）", async () => {
    const h = await harness();
    const sessionFile = path.join(h.tmpRoot, "member.jsonl");

    // 第一回合：新建成员并跑完（D7 收尾 = 立即终态化，record 归档出内存）
    const r1 = h.service.executeWorkflowAgent(baseOpts(), "run-A");
    await flush();
    const run1 = h.fake.runs[0]!;
    const record = runningRecord(h.store);
    expect(record.origin).toBe("workflow");
    expect(record.parentRunId).toBe("run-A");
    run1.settle({ content: "done-1", sessionFile });
    await r1;
    expect(h.store.listRunning()).toHaveLength(0); // 已结束（archive 出内存）
    // [D6] 登记零事件：record 流无 member-pool 帧（绑定随 agent-started 帧承载，
    // 本直调链无 pump agent-call 消息——内存绑定表为消费方）
    await expect(scanRunEvents("run-A")).resolves.toSatisfy(
      (events: WorkflowRunEvent[]) => events.every((e) => (e.type as string) !== "member-pool"),
    );

    // 第二回合同名：不建新 record，revive 拉起回 running + resume 锚点
    const r2 = h.service.executeWorkflowAgent(baseOpts({ prompt: "调研 A 续" }), "run-A");
    await flush();
    const run2 = h.fake.runs[1]!;
    expect(run2).not.toBe(run1); // 新 run（每回合 = 新 run + resume 锚点）
    expect(run2.ctx.taskId).toBe(record.id); // 同一子代理身份（record id 不变）
    expect(run2.ctx.resume).toEqual({
      recordId: record.id,
      resume: { sessionRef: { recordId: record.id, sessionFile } }, // pi 锚：续写原 session 文件
    });
    const revived = h.store.getMutable(record.id);
    expect(revived).toBeDefined(); // revive 后重新在册（冷重建链）
    expect(revived!.status).toBe("running"); // ended → running 状态转移
    expect(revived!.closedReason).toBeUndefined(); // 旧终态遗留位清除
    run2.settle({ content: "done-2", sessionFile });
    await r2;
    expect(h.store.listRunning()).toHaveLength(0); // 完成后再次结束
  });

  it("验收②：换名 = 新 record；双缺省 name 不进复用（无名调用零登记）", async () => {
    const h = await harness();

    // 换名：research-a 跑完后 research-b = 新 record、无锚（现状路径 resume 键不上 wire）
    const r1 = h.service.executeWorkflowAgent(baseOpts(), "run-A");
    await flush();
    const run1 = h.fake.runs[0]!;
    const recordA = runningRecord(h.store);
    run1.settle({ content: "done-1" });
    await r1;

    const r2 = h.service.executeWorkflowAgent(baseOpts({ description: "research-b" }), "run-A");
    await flush();
    const run2 = h.fake.runs[1]!;
    const recordB = runningRecord(h.store);
    expect(recordB.id).not.toBe(recordA.id); // 换名 = 新子代理
    expect(run2.ctx.resume).toBeUndefined();
    run2.settle({ content: "done-2" });
    await r2;

    // 双缺省 name：无身份键，两次调用各建成员
    const r3 = h.service.executeWorkflowAgent({ prompt: "p3" }, "run-A");
    await flush();
    const run3 = h.fake.runs[2]!;
    const recordC = runningRecord(h.store);
    run3.settle({ content: "done-3" });
    await r3;

    const r4 = h.service.executeWorkflowAgent({ prompt: "p4" }, "run-A");
    await flush();
    const run4 = h.fake.runs[3]!;
    const recordD = runningRecord(h.store);
    expect(recordD.id).not.toBe(recordC.id);
    run4.settle({ content: "done-4" });
    await r4;

    // [D6] 绑定表内面断言（原 member-pool register 帧断言的机制等价面）：有名调用
    // 各自登记、无名调用零登记
    const io = poolIo();
    await expect(lookupMemberRecordId("run-A", "research-a", io)).resolves.toBe(recordA.id);
    await expect(lookupMemberRecordId("run-A", "research-b", io)).resolves.toBe(recordB.id);
  });

  it("同名仍在途：第二次调用拒绝（run 内名唯一，zcode 对齐）；[D6] 登记零事件（绑定表内核验）", async () => {
    const h = await harness();
    const r1 = h.service.executeWorkflowAgent(baseOpts(), "run-A");
    await flush();
    const run1 = h.fake.runs[0]!;

    // 第一回合在途期间同名调用：绑定命中但 record running → fail-fast（防同 session 双写者）
    await expect(
      h.service.executeWorkflowAgent(baseOpts({ prompt: "并发同名" }), "run-A"),
    ).rejects.toThrow(/still running/);

    run1.settle({ content: "done-1" });
    await r1;
    // [D6] 零事件断言（原「register 帧每 name 一次」的机制等价路径）：record 流无
    // member-pool 帧；续聊 revive 复用同一绑定（内存表内容不变）
    const events = await scanRunEvents("run-A");
    expect(events.some((e) => (e.type as string) === "member-pool")).toBe(false);
    await expect(lookupMemberRecordId("run-A", "research-a", poolIo())).resolves.toBeDefined();
  });
});

}

// ══════ 来源: src/orchestration/__tests__/worker-message-pump-finalize-run.test.ts ══════

//
// [round5-g 合并产物] 吸收同被测模块（worker-message-pump）姊妹件：
// worker-message-pump-workflow-dispatch.test.ts（workflow 派发 + 服务级接线）。
// 其 logger 桩提升为文件级；TAIJI_AGENT_DATA_DIR 存取 hook 保留其段内语义。
// 合并注记：来源文件级 hook（prevDataDirEnv 存取 + openHarnesses 释放 + clearEngines +
// restoreAllMocks + env 还原）下沉进全部四个 describe——独立文件语义 = 全文件生效
//（探针证实），describe 1-2 经 makePumpHarness 压栈 openHarnesses，依赖 afterEach 释放。
{
// ── helpers ──────────────────────────────────────────────────

/** 构造真实 WorkflowRun（真实状态机 transition）+ 初始 runtime。 */
function makeRealRun(runId: string): WorkflowRun {
  const run = new WorkflowRun(
    runId,
    {
      scriptName: "test-wf",
      scriptSource: "agent('hi')",
      args: {},
      scriptPath: "/tmp/test-wf.js",
    },
    {
      budget: new Budget(),
      calls: new Map(),
      trace: new Trace(),
      errorLogs: [],
    },
    { startedAt: new Date().toISOString() },
  );
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(async () => {}),
  } as unknown as WorkerHandle;
  run.assignRuntime(new RunRuntime(worker, new AbortController()));
  return run;
}

/** deps mock：副作用打点进单一顺序数组（断言四步顺序）。appendEntry 是直写权威存储的部分
 *  （[reload-closeout D4]）；eventBus 保留观察 register emit——断言 unregister 不再
 *  经 emit（发射点已删）。 */
function makeTracingDeps(): LifecycleDeps & {
  order: string[];
  store: { save: ReturnType<typeof vi.fn> };
  appendEntry: ReturnType<typeof vi.fn>;
  eventBus: { emit: ReturnType<typeof vi.fn> };
} {
  const order: string[] = [];
  return {
    order,
    store: {
      save: vi.fn(async () => {
        order.push("save");
      }),
    },
    workerHost: { start: vi.fn(() => ({ postMessage: vi.fn() })) },
    runner: { run: vi.fn(async () => ({}) as AgentResult) },
    runs: new Map(),
    appendEntry: vi.fn((customType: string) => {
      order.push(`append:${customType}`);
    }),
    eventBus: {
      emit: vi.fn((event: string) => {
        order.push(`emit:${event}`);
      }),
    },
    onRunDone: vi.fn(() => {
      order.push("onRunDone");
    }),
    log: vi.fn(),
  } as unknown as ReturnType<typeof makeTracingDeps>;
}

/** flush 微任务队列（void finalizeRun 的 async 链推进到稳定态）。 */
async function flushMicrotasks(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    // eslint-disable-next-line no-await-in-loop -- 排空微任务队列的固定 tick 循环，非逐项等待
    await Promise.resolve();
  }
}

/** deps.appendEntry 收到的 pending:unregister 落盘形态（直落 entry 断言范围）。
 *  mock.calls 是参数元组，此处映射为 {customType, data} 命名形态。 */
function appendedUnregister(deps: ReturnType<typeof makeTracingDeps>): { customType: string; data: unknown } | undefined {
  const call = deps.appendEntry.mock.calls.find((c) => c[0] === "pending:unregister");
  if (!call) return undefined;
  return { customType: call[0] as string, data: call[1] };
}

// ── finalizeRun 直测 ─────────────────────────────────────────

/** [W2/V1] 六态机引导：journal 首帧（run-created）写入 journal 记录——finalizeRun/abortRun 等
 *  活体终局入口的六态机裁决要求 created→dispatched 已在链上（生产链路由
 *  runWorkflow 正点发射承接；直测终局入口的用例经本 helper 补齐同一引导）。 */
async function seedRunCreated(run: WorkflowRun): Promise<void> {
  await dispatchRunCreated(run);
}

describe("finalizeRun（D5-② 单写点直测）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("[W2/V1] 五步恰好一次且有序：run-settled 六态机写入 journal 记录 → workflow-record 终态条目 → save → pending:unregister 直落 → onRunDone", async () => {
    const run = makeRealRun("wf-fin-1");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    const ok = await finalizeRun(run, deps, "completed", { context: "test" });

    expect(ok).toBe(true);
    // [W2/V1] 终局断言换源：终局经六态机 dispatch 链（isRunSettled / 终局记录
    // 注册表）判定——[D6(a) 第 3 步] 起聚合快照不再持状态字段。
    expect(isRunSettled(run)).toBe(true);
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "done" });
    // 各步恰好一次（终局帧经 no-op journal 防线零写——投递链空转一次）
    expect(deps.store.save).toHaveBeenCalledTimes(1);
    expect(appendedUnregister(deps)).toBeDefined();
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
    // 顺序：终态条目（journal run-settled 帧之后的物化半边，W1 / D1——
    // dispatchFinalRunSettle 经 no-op journal 防线零写、无 order 打点）→ save →
    // 直落 → onRunDone（transition 已同步先行）
    expect(deps.order).toEqual([
      "append:workflow-record",
      "save",
      "append:pending:unregister",
      "onRunDone",
    ]);
  });

  it("[W1 / D1] v2 终态条目两写点之一：workflow-record settled data 与 run-settled 帧同源", async () => {
    const run = makeRealRun("wf-fin-v2entry");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    await finalizeRun(run, deps, "completed", { context: "test" });

    const settled = deps.appendEntry.mock.calls.find((c) => c[0] === "workflow-record");
    expect(settled).toBeDefined();
    expect(settled![1]).toMatchObject({
      v: 2,
      kind: "settled",
      runId: "wf-fin-v2entry",
      status: "done",
      reason: "completed",
      outcome: "done",
      callCount: 0,
      usedTokens: 0,
    });
    expect(typeof (settled![1] as { settledAt: number }).settledAt).toBe("number");
  });

  it("[D4] 直落 entry 三字段：{id, reason, status∈mapReasonToStatus 值域}", async () => {
    const run = makeRealRun("wf-fin-entry");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    await finalizeRun(run, deps, "completed", { context: "test" });

    expect(appendedUnregister(deps)?.data).toEqual({
      id: "wf-fin-entry",
      reason: "completed",
      status: "completed",
    });
  });

  it("[D4] budget_limited → status 映射为 failed（非 identity 词表锁定）", async () => {
    const run = makeRealRun("wf-fin-budget");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    await finalizeRun(run, deps, "budget_limited", { context: "test" });

    // [W2/V1] reason 细分经终局记录联合派生（failed + budget_limited → budget_limited）
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "failed", errorCode: "budget_limited" });
    expect(appendedUnregister(deps)?.data).toEqual({
      id: "wf-fin-budget",
      reason: "budget_limited",
      status: "failed",
    });
  });

  it("[D4] emit 发射点已删：eventBus 零 pending:unregister 调用（注销唯一持久化路径 = 直落）", async () => {
    const run = makeRealRun("wf-fin-noemit");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    await finalizeRun(run, deps, "failed", { context: "test" });

    const unregisterEmits = deps.eventBus.emit.mock.calls.filter((c) => c[0] === "pending:unregister");
    expect(unregisterEmits).toHaveLength(0);
    expect(appendedUnregister(deps)?.data).toMatchObject({ id: "wf-fin-noemit" });
  });

  it("notifyDone:false → onRunDone 不调、直落仍发（finalizeRun 参数语义锁）", async () => {
    const run = makeRealRun("wf-fin-2");
    const deps = makeTracingDeps();
    await seedRunCreated(run);

    const ok = await finalizeRun(run, deps, "failed", {
      context: "terminateRunningRuns",
      notifyDone: false,
    });

    expect(ok).toBe(true);
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "failed" });
    expect(appendedUnregister(deps)?.data).toEqual({
      id: "wf-fin-2",
      reason: "failed",
      status: "failed",
    });
    expect(deps.onRunDone).not.toHaveBeenCalled();
    expect(deps.order).toEqual(["append:workflow-record", "save", "append:pending:unregister"]);
  });

  it("终局触发让位（六态机表外 fail-fast）→ 返回 false，后三步全不执行", async () => {
    const run = makeRealRun("wf-fin-3");
    // 无 run-created 引导即终局化：fold 停在 created，created × run-settled 表外
    // 转移 fail-fast（IllegalTransitionError）——并发终局让位的结构性承载（[W2/V1]）。
    const deps = makeTracingDeps();

    const ok = await finalizeRun(run, deps, "failed", { context: "test" });

    expect(ok).toBe(false);
    // 让位路径不写入 journal 记录：注册表无条目、不 save、不直落、不通知
    expect(settledRecordOf(run.runId)).toBeUndefined();
    expect(deps.store.save).not.toHaveBeenCalled();
    expect(appendedUnregister(deps)).toBeUndefined();
    expect(deps.onRunDone).not.toHaveBeenCalled();
  });

  it("save 抛错（ENOSPC）→ best-effort：直落 + onRunDone 照常（SW-DATA-3 统一）", async () => {
    const run = makeRealRun("wf-fin-4");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    deps.store.save = vi.fn(async () => {
      throw new Error("ENOSPC: no space left on device");
    });

    const ok = await finalizeRun(run, deps, "failed", { context: "test" });

    expect(ok).toBe(true);
    expect(isRunSettled(run)).toBe(true);
    expect(appendedUnregister(deps)).toBeDefined();
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
  });

  it("onRunDone 抛错 → 被捕获记日志（M12：真实副作用错误不静默吞、不上抛）", async () => {
    const run = makeRealRun("wf-fin-5");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    deps.onRunDone = vi.fn(() => {
      throw new Error("interface notify blew up"); // oe-exempt:20261205:framework:audit 将字符串字面量误提取为接口名（本行非接口声明）
    });

    await expect(
      finalizeRun(run, deps, "completed", { context: "test" }),
    ).resolves.toBe(true);
    expect(appendedUnregister(deps)).toBeDefined();
    expect(isRunSettled(run)).toBe(true);
  });

  it("[OR-4] appendEntry 抛错（reload 转换窗 assertActive）→ 留痕 runId/reason、不崩宿主不跳过 onRunDone", async () => {
    const errorSpy = vi.spyOn(getLogger("subagents"), "error");
    const run = makeRealRun("wf-fin-fence");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    deps.appendEntry = vi.fn(() => {
      throw new Error("assertActive: session invalidated");
    });

    const ok = await finalizeRun(run, deps, "failed", { context: "reload window" });

    expect(ok).toBe(true);
    expect(isRunSettled(run)).toBe(true);
    // onRunDone 不被直落故障吞掉（终局链依赖其收尾）
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
    const errLogs = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(
      errLogs.some(
        (m) =>
          m.includes("pending:unregister appendEntry failed") &&
          m.includes("runId=wf-fin-fence") &&
          m.includes("reason=failed"),
      ),
    ).toBe(true);
  });

  it("[向后兼容] deps.appendEntry 未注入（旧测试 deps）→ 跳过直落不抛错，onRunDone 照常", async () => {
    const run = makeRealRun("wf-fin-noappend");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    delete (deps as Partial<LifecycleDeps>).appendEntry;

    await expect(
      finalizeRun(run, deps, "completed", { context: "test" }),
    ).resolves.toBe(true);
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
  });

  it("[D4] 多写方竞态幂等：直落 entry 落盘后 listener/sweep 差集判据视该 id 已注销", async () => {
    // 直落、sweep、listener 三写方共用同一幂等语义：注销 entry 在 entries 任意位置
    // 均抵消 register（protocol pending-entries 规则单点——listener 落盘前置
    // isPendingActive / sweep 差集 collectActiveRegisterEntries 同构消费）。
    // 本用例从直落产物出发锁「直落后的权威视图不再含该 id」。
    const run = makeRealRun("wf-fin-race");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    const entries: unknown[] = [
      { customType: "pending:register", data: { id: "wf-fin-race", type: "workflow" } },
    ];

    await finalizeRun(run, deps, "completed", { context: "race" });
    const appended = appendedUnregister(deps);
    expect(appended).toBeDefined();
    // 直落 entry 追加进权威 entries（pi.appendEntry 同步写入记录的生产语义）
    entries.push({ customType: appended!.customType, data: appended!.data });

    // 消费方（goal 检查 / pending_notifications 工具 / sweep 差集输入）现算：
    // register 已被直落注销 entry 抵消 → 无活跃条目（重复 unregister 天然无重复语义）
    expect(collectActivePendingIds(entries).has("wf-fin-race")).toBe(false);
  });
});

// ── budget_limited 路径（dispatchAgentCall coda）四步恰好一次 ────────────

describe("budget_limited 终态路径（dispatchAgentCall → finalizeRun）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("agent call 后预算超限 → 四步恰好一次（直落 reason/status=budget_limited/failed + onRunDone）", async () => {
    const run = makeRealRun("wf-budget-1");
    const deps = makeTracingDeps();
    await seedRunCreated(run);
    // budget.isExceeded 恒 true——runner.run 成功返回后命中 C-2 coda
    (run.state.budget as unknown as { isExceeded: () => boolean }).isExceeded =
      () => true;
    deps.runner.run = vi.fn(async () =>
      ({ content: "ok", durationMs: 1, error: undefined, toolCalls: [] }) as AgentResult,
    );
    const handlers: WorkerHandlers = {
      onMessage: vi.fn(async () => {}),
      onError: vi.fn(async () => {}),
      onExit: vi.fn(async () => {}),
    };

    await handleWorkerMessage(
      run,
      { type: "agent-call", callId: 1, opts: { prompt: "p", description: "d" } },
      deps,
      handlers,
    );
    // [Q2] flush 40 回合（原 20）：P1b-1 created 引导删除后 run-settled 投递链的
    // await 边沿数变化，把 finalizeRun coda 尾链（save → 直落 → onRunDone）推出
    // 20 回合窗口（探针实证：20 回合停在末次 save、40 回合全链走完）——P1b-2 同族先例
    //（async await 边沿会推出存量 flushMicrotasks 窗口）。
    await flushMicrotasks(40);

    // [W2/V1] 终局断言换源（六态机写入 journal 记录——两态机字段停更）
    expect(isRunSettled(run)).toBe(true);
    expect(settledRecordOf(run.runId)).toMatchObject({ outcome: "failed", errorCode: "budget_limited" });
    // save 3 次 = dispatch 启动快照（8d52c0035 dispatch-time save，running 步骤
    // 实时可见）+ call 完成快照（dispatchAgentCall .then 的常规持久化）+ budget
    // 终态快照（finalizeRun 内）——三次语义不同，收敛前后一致
    expect(deps.store.save).toHaveBeenCalledTimes(3);
    expect(appendedUnregister(deps)?.data).toEqual({
      id: "wf-budget-1",
      reason: "budget_limited",
      status: "failed",
    });
    expect(deps.onRunDone).toHaveBeenCalledTimes(1);
  });
});

// ══════ 来源: worker-message-pump-workflow-dispatch.test.ts ══════

// src/orchestration/__tests__/worker-message-pump-workflow-dispatch.test.ts
//
// [H2 W3] pump 切换 executeWorkflowAgent 端到端单测（设计
// subagent-workflow-record-unification.md §3.5 终态数据流 / §5 W3）。
//
// 真实链路形态：handleWorkerMessage(agent-call) → dispatchAgentCall →
// deps.workflowAgentDispatch（SubagentService.executeWorkflowAgent 注入形态）→
// fake pi EnginePort（协议 seam 替身，与 W2 workflow-agent-dispatch.test 同源）。
//
// 锁四组面：
//   1. record 进 store：dispatch 在途时 record 带 origin:"workflow" +
//      parentRunId=run.runId（真实 record 经 store 治理侧可见——进度源切换的
//      数据前提）；record 级 pending:register 照旧发射。
//   2. worker 协议回包不变：引擎应答 → executeAgentCall finalize →
//      postMessage({type:"agent-result", callId, result})（cached:false）；
//      trace node 终态摘要保真（node.result 来自 executeWorkflowAgent 的
//      AgentResult 出口，D2「node 保留 result」）。
//   3. 成功即终态化（D7 联动回归）：settle 后 record closed/gc + record 级
//      pending:unregister（archive 出内存，run 视图经磁盘内容回查终态）。
//   4. 注入路径回退：未注入 workflowAgentDispatch（旧测试 deps）→ deps.runner.run
//      被调（SAR 旧编排路径，W4 归位；两路互不串扰）。
//
// 替身形态与测试红线对齐 W2 workflow-agent-dispatch.test.ts：TAIJI_AGENT_DATA_DIR
// 指 tmpdir（不触真实数据目录）；logger mock 防噪声。

// ── harness ──────────────────────────────────────────────────

/** 按 stepIndex 查 trace 节点（Trace 公共查询范围 = toArray 线性扫）。 */
function findByStep(trace: Trace, stepIndex: number) {
  return trace.toArray().find((n) => n.stepIndex === stepIndex);
}

interface PumpHarness { // oe-exempt:20261205:framework:测试夹具 harness 契约（类型契约先行，单实现常态）
  service: SubagentService;
  store: RecordStore;
  pi: PiMock;
  fake: FakePiEnginePort;
  run: WorkflowRun;
  postMessage: ReturnType<typeof vi.fn>;
  deps: LifecycleDeps;
  tmpRoot: string;
}

function makePumpHarness(runId: string): PumpHarness {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pump-it-"));
  process.env.TAIJI_AGENT_DATA_DIR = path.join(tmpRoot, "engine-data");
  const agentDir = path.join(tmpRoot, "agent");
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  modelService.initModel({ modelRegistry: emptyRegistry(), sessionId: "wf-pump-it", ctxModel });
  const service = new SubagentService({ cwd: agentDir, modelService });
  const pi = makePi();
  service.initSession({ pi, sessionId: "wf-pump-it" });
  clearEngines();
  const fake = registerFakePiEngine();

  const run = new WorkflowRun(
    runId,
    { scriptName: "test-wf", scriptSource: "agent('调研 A')", args: {}, scriptPath: "/tmp/test.js" },
    { budget: new Budget({ maxTokens: 100_000 }), calls: new Map(), trace: new Trace(), errorLogs: [] },
    { startedAt: new Date().toISOString() },
  );
  const postMessage = vi.fn();
  const initialWorker = { postMessage, terminate: vi.fn(async () => {}) } as unknown as WorkerHandle;
  run.assignRuntime(new RunRuntime(initialWorker, new AbortController()));

  // 组合根注入形态（extension index.ts makeDeps 的等价内联）：dispatch 闭包捕获
  // service 单例，parentRunId 由 pump 侧补 run.runId。
  const deps = {
    store: { save: vi.fn(async () => {}) },
    workerHost: { start: vi.fn() },
    runner: { run: vi.fn(async () => ({ content: "legacy-runner", durationMs: 1, error: undefined, toolCalls: [] })) },
    runs: new Map([[runId, run]]),
    eventBus: { emit: vi.fn() },
    appendEntry: vi.fn(),
    log: vi.fn(),
    workflowAgentDispatch: (opts: AgentCallOpts, parentRunId: string, signal?: AbortSignal) =>
      service.executeWorkflowAgent(opts, parentRunId, signal),
  } as unknown as LifecycleDeps;
  const harness = { service, store: Reflect.get(service, "store") as RecordStore, pi, fake, run, postMessage, deps, tmpRoot };
  openHarnesses.push({ service, tmpRoot });
  return harness;
}

function makeHandlers(): WorkerHandlers {
  return {
    onMessage: vi.fn(async () => {}),
    onError: vi.fn(async () => {}),
    onExit: vi.fn(async () => {}),
  } as unknown as WorkerHandlers;
}

/** 微任务冲刷（dispatch → 路由 → record 注册 → acquire → engine.run 链）。 */
async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function findAgentResultPost(postMessage: ReturnType<typeof vi.fn>, callId: number) {
  return postMessage.mock.calls
    .map((c) => c[0] as { type?: string; callId?: number; result?: { content?: string; error?: string }; cached?: boolean })
    .find((m) => m.type === "agent-result" && m.callId === callId);
}

let prevDataDirEnv: string | undefined;

/** 在途 harness 登记处：makePumpHarness 创建即登记，顶层 afterEach 统一释放（tmp 不泄漏）。 */
const openHarnesses: Array<{ service: SubagentService; tmpRoot: string }> = [];



// ── 1+2+3：注入 dispatch 的端到端主路径 ───────────────────────

describe("pump → executeWorkflowAgent 端到端", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("record 进 store（origin=workflow + parentRunId）→ settle → 回包/终态摘要/D7 终态化全链", async () => {
    const h = makePumpHarness("wf-pump-e2e-1");
    await dispatchRunCreated(h.run); // [W2/V1] 六态机引导（journal 首帧——run 级终局裁决前置）
    await handleWorkerMessage(
      h.run,
      { type: "agent-call", callId: 1, opts: { prompt: "调研 A", description: "research-a" } },
      h.deps,
      makeHandlers(),
    );
    await flush();

    // 1. dispatch 在途：真实 record 在 store（origin/parentRunId——views store 订阅的数据
    //    前提）。经 views 同款查询路径（queries.collectRecordsByParentRunId）断言命中，
    //    再经 getMutable 拿真 record 验 originFields（listRunning 是 RecordSnapshot
    //    轻量派生视图，无 origin 字段——勿用）。
    const found = h.service.queries.collectRecordsByParentRunId("wf-pump-e2e-1", 100);
    expect(found).toHaveLength(1);
    expect(found[0]!.origin).toBe("workflow");
    expect(found[0]!.parentRunId).toBe("wf-pump-e2e-1");
    expect(found[0]!.status).toBe("running");
    const record = h.store.getMutable(found[0]!.id)!;
    expect(record.origin).toBe("workflow");
    expect(record.parentRunId).toBe("wf-pump-e2e-1");
    // 引擎收到 run（taskId = record.id——守护/journal 键，W2 已锁定）
    expect(h.fake.runs).toHaveLength(1);
    // record 级 pending:register 照旧（D5：record 域发射侧不动）
    const registered = h.pi.events.emit.mock.calls.find((c) => c[0] === "pending:register");
    expect(registered?.[1]).toMatchObject({ id: record.id, type: "subagent" });

    // 2. 引擎应答 → worker 协议回包 + trace node 终态摘要
    //    （settle 后链路含 journal.close 的真 fs await，用 waitFor 收敛）
    // sessionFile 落 os.tmpdir() 白名单（fs-guard 防线要求），禁写 /tmp 根：
    // settle 链路含 writeAliveMarker 真实写 `<sessionFile>.alive`，/tmp 根不在白名单会被拦截。
    const sessionFile = path.join(h.tmpRoot, "sess-1.jsonl");
    h.fake.runs[0]!.settle({ content: "ok", sessionId: "sess-1", sessionFile, durationMs: 5 });
    await vi.waitFor(() => {
      expect(findAgentResultPost(h.postMessage, 1)).toBeDefined();
    }, { interval: 1 });

    const posted = findAgentResultPost(h.postMessage, 1);
    expect(posted).toBeDefined();
    expect(posted!.cached).toBe(false);
    expect(posted!.result!.content).toBe("ok");
    expect(posted!.result!.error).toBeUndefined();
    // node 终态摘要（D2：live 删除后 node 保留 result——数据源 = executeWorkflowAgent
    // 的 AgentResult 出口，经 executeAgentCall finalizeCall 写入）
    const node = findByStep(h.run.state.trace, 1);
    expect(node?.status).toBe("completed");
    expect(node?.result?.content).toBe("ok");
    expect(node?.result?.sessionFile).toBe(sessionFile);
    expect(node?.completedAt).toBeDefined();
    expect(h.run.state.calls.get(1)?.status).toBe("done");

    // 3. D7 联动：成功即终态化（closed/gc + archive 出内存）+ record 级 unregister。
    //    （archive 后从磁盘重建侧回查终态的「run 视图不丢行」行为由 W1 record-store
    //    的 mergedRecords 测试锁定——本 harness 的 pi mock 不落盘，不在此重复。）
    expect(h.store.listRunning()).toHaveLength(0);
    const unregistered = h.pi.events.emit.mock.calls.find((c) => c[0] === "pending:unregister");
    expect(unregistered?.[1]).toMatchObject({ id: record.id });

    // 4. run 级 pending 配对不回归（D5：lifecycle↔pump 的 run 级注册/注销对零改动
    //    ——register 仍经 eventBus emit；此处锁 pump 侧 run 终态注销行为）：
    //    脚本 return → finalizeRun 直落 appendEntry pending:unregister with id=runId
    //    （[reload-closeout D4] emit 发射点已删，注销唯一持久化路径 = 直落）。
    await handleWorkerMessage(h.run, { type: "return", result: "done" }, h.deps, makeHandlers());
    const runUnregister = h.deps.appendEntry as ReturnType<typeof vi.fn>;
    const runUnregCall = runUnregister.mock.calls.find((c) => c[0] === "pending:unregister");
    expect(runUnregCall?.[1]).toMatchObject({ id: "wf-pump-e2e-1", status: "completed" });
    // [W2/V1] 终局断言换源（两态机字段停更）
    expect(isRunSettled(h.run)).toBe(true);
  });

  it("失败结果：引擎 error outcome → 回包 error + trace failed 终态摘要", async () => {
    const h = makePumpHarness("wf-pump-e2e-2");
    await handleWorkerMessage(
      h.run,
      { type: "agent-call", callId: 2, opts: { prompt: "调研 B", description: "research-b" } },
      h.deps,
      makeHandlers(),
    );
    await flush();
    expect(h.fake.runs).toHaveLength(1);

    // 失败结果带巨额 usage 打爆 run 预算（Budget maxTokens=100k）——executeAgentCall
    // 的「预算超限不重试」分支直接 finalize（否则 error 结果走 1s/2s 退避重试，
    // 测试需 fake timers 推进；重试语义已由 execute-agent-call.test.ts 锁定，此处
    // 聚焦 pump 切换后的回包/终态摘要）。
    h.fake.runs[0]!.settle({ content: "", error: "engine blew up", durationMs: 3, usage: { input: 1_000_000, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 } });
    await vi.waitFor(() => {
      expect(findAgentResultPost(h.postMessage, 2)).toBeDefined();
    }, { interval: 1 });

    const posted = findAgentResultPost(h.postMessage, 2);
    expect(posted).toBeDefined();
    expect(posted!.result!.error).toBe("engine blew up");
    const node = findByStep(h.run.state.trace, 2);
    expect(node?.status).toBe("failed");
    expect(node?.result?.error).toBe("engine blew up");
    expect(h.run.state.calls.get(2)?.status).toBe("done");
  });
});

// ── 4：注入点回退（旧 deps 不注入 dispatch） ──────────────────

describe("workflowAgentDispatch 未注入回退", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("旧 deps（仅 runner）→ deps.runner.run 被调（[H2 W4] SAR.run 已掏空为纯转调 executeWorkflowAgent，两分支执行体归一；生产恒注入 dispatch 本分支不可达，仅为旧测试 deps 形态兼容）", async () => {
    const run = new WorkflowRun(
      "wf-pump-fallback-1",
      { scriptName: "test-wf", scriptSource: "agent('hi')", args: {}, scriptPath: "/tmp/test.js" },
      { budget: new Budget(), calls: new Map(), trace: new Trace(), errorLogs: [] },
      { startedAt: new Date().toISOString() },
    );
    const runnerRun = vi.fn(async () => ({ content: "legacy", durationMs: 1, error: undefined, toolCalls: [] }));
    const postMessage = vi.fn();
    const deps = {
      store: { save: vi.fn(async () => {}) },
      workerHost: { start: vi.fn() },
      runner: { run: runnerRun },
      runs: new Map(),
      eventBus: { emit: vi.fn() },
      log: vi.fn(),
    } as unknown as LifecycleDeps;
    run.assignRuntime(new RunRuntime({ postMessage, terminate: vi.fn(async () => {}) } as unknown as WorkerHandle, new AbortController()));

    await handleWorkerMessage(run, { type: "agent-call", callId: 7, opts: { prompt: "p" } }, deps, makeHandlers());
    await flush();

    expect(runnerRun).toHaveBeenCalledTimes(1);
    const posted = findAgentResultPost(postMessage, 7);
    expect(posted?.result?.content).toBe("legacy");

    // [GUI 步骤实时可见 2026-09-14] 启动即持久化：dispatch 同步段内（trace.append 后）
    // 必须触发一次 store.save——否则 running 节点要等完成路径才落盘，GUI 详情期间见不到步骤
    expect(deps.store.save).toHaveBeenCalled();
  });
});

}

// ══════ 来源: src/orchestration/__tests__/workflow-agent-dispatch.test.ts ══════

// src/execution/__tests__/workflow-agent-dispatch.test.ts
//
// [H2 W2] executeWorkflowAgent 统一编排入口单测（设计锚点：
// subagent-workflow-record-unification.md 的 §3.4 错误规格 / §3.5 终态数据流 / D3 池顺序 / D4 守护 / D6 通知
// gate / D7 成功收尾 / adopt 豁免双点）。
//
// 锁以下组面：
//   1. 注册范围：record 带 origin:"workflow" + parentRunId；record 级
//      pending:register/unregister 配对（D5：record 级照旧）。
//   2. 池顺序（D3）：路由/预检失败先于池 acquire——零池占用 + 同步抛错 + 零孤儿 record。
//   3. 守护（D4/M3 复刻）：arm 键 = record.id（ctx.taskId 即守护键）；双刷新源
//      （journal.onEvent 包装 ∪ stream.onDelta 包装）；fire 后失败结果追注恢复指引。
//   4. D7 收尾 CAS 规格：成功 → closed/gc 立即终态化 + archive；close 路径抢先
//      （user-close 已写 closedReason）→ 静默跳过不覆盖（memory closedReason 不分叉）；
//      aborted+success 竞态 → 落 cancelled 分支不漂移；origin=tool 负向对照
//      （executeAndAwait 成功仍 SP-5 running-resumable，D7 零外溢）。
//   5. D6 gate：workflow record 完成/失败/关闭不产生任何回注通知（toNotifyRecord
//      返回 undefined + pi.sendMessage 零调用）。
//   6. 引擎死亡（§3.4）：engine_crashed → catch 合成 failed result 回脚本（swallow）
//      + record 由失败路径立即终态化（不 adopt）；service 分诊两处豁免（runEngineTask
//      catch（已删）/ finalizeEngineOutcome exitCode===null（已删））对 workflow record 落空即终态化。
//   7. [H2 W3 must-fix] stream 缺省自构：runWorkflowEngineTask 在 stream 实参缺省时
//      经 createBackgroundStream 自构（kickOffChatRound 同款策略）——三形态（TUI
//      widget 接通 / GUI+control 停发私货 / sink 未注入降级 no-op）+ 内构对象的守护
//
// 替身形态：pi EnginePort = registerFakePiEngine（协议 seam 替身）；受限引擎
// （strict-engine）本地构造（预检命中用）；pi = mock（appendEntry 捕获 subagent-record
// entry、events.emit 捕获 pending 注册/注销、sendMessage 零调用断言）。journal 落盘
// 经 TAIJI_AGENT_DATA_DIR 指到 tmpdir（测试红线：不触真实数据目录）。
// 合并注记：来源文件级 hook（prevDataDirEnv 存取 + openHarnesses 释放 + clearEngines +
// restoreAllMocks + env 还原）下沉进全部八个 describe（独立文件语义 = 全文件生效）。
// SubagentStream / SAR_UNATTACHED_PARENT_RUN_ID / resetCoreForTests / createRunEvent-
// Journal 四个 import 在来源文件即未使用——现状保真机械搬运，不清理。
{
// ── 辅助：service 构造（notify-gate / routing 测试同款范式）──

interface DispatchHarness { // oe-exempt:20261205:framework:测试夹具 harness 契约（类型契约先行，单实现常态）
  service: SubagentService;
  store: RecordStore;
  pi: PiMock;
  fake: FakePiEnginePort;
  entries: SubagentRecordEntryV2[];
  tmpRoot: string;
}

function makeHarness(opts: {
  /** [H2 W3 must-fix] streamSink 注入（TUI/未激活形态的 widget sink；缺省 null = 无 UI）。 */
  streamSink?: { setWidget: (key: string, lines: string[] | undefined) => void };
  /** [H2 W3 must-fix] 宿主形态（createBackgroundStream 的 GUI 判定输入；缺省 undefined）。 */
  mode?: "tui" | "rpc";
} = {}): DispatchHarness {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dispatch-it-"));
  process.env.TAIJI_AGENT_DATA_DIR = path.join(tmpRoot, "engine-data");
  const agentDir = path.join(tmpRoot, "agent");
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  modelService.initModel({
    modelRegistry: emptyRegistry(),
    sessionId: "wf-dispatch-it",
    ctxModel,
  });
  const service = new SubagentService({ cwd: agentDir, modelService });
  const pi = makePi();
  const entries: SubagentRecordEntryV2[] = [];
  pi.appendEntry.mockImplementation((customType: string, data: unknown) => {
    if (customType === SUBAGENT_RECORD_CUSTOM_TYPE) entries.push(data as SubagentRecordEntryV2);
  });
  service.initSession({
    pi,
    sessionId: "wf-dispatch-it",
    ...(opts.streamSink !== undefined ? { streamSink: opts.streamSink } : {}),
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
  });
  clearEngines();
  const fake = registerFakePiEngine();
  const harness = { service, store: Reflect.get(service, "store") as RecordStore, pi, fake, entries, tmpRoot };
  openHarnesses.push({ service, tmpRoot });
  return harness;
}

function baseOpts(over: Partial<AgentCallOpts> = {}): AgentCallOpts {
  return { prompt: "调研 A", description: "research-a", ...over };
}

/** 微任务冲刷：dispatch 的 acquire/engine.run 链路是 await 链，flush 后 run 才进 fake。 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** 最近一次 run 捕获（多次 dispatch 共用 fake 时取最后一个）。 */
function lastRun(fake: FakePiEnginePort): FakeRun {
  const run = fake.runs.at(-1);
  expect(run).toBeDefined();
  return run!;
}

/** 唯一在途 run（首次 dispatch 后必须恰好一个）。 */
function soleRun(fake: FakePiEnginePort): FakeRun {
  expect(fake.runs).toHaveLength(1);
  return fake.runs[0]!;
}

/** 从 store 取内存 running record（getMutable 公共部分）。 */
function runningRecord(store: RecordStore): RecordExecutionState {
  const running = store.listRunning();
  expect(running).toHaveLength(1);
  return store.getMutable(running[0]!.id)!;
}

/** 受限引擎能力位（worktree/conversation/maxTurns/fork 全不支持——预检命中用）。 */
const STRICT_CAPS: EngineCapabilities = {
  schemaEnforcement: "native",
  steer: "unsupported",
  conversation: "unsupported",
  personaInjection: "flag",
  eventGranularity: "stream",
  sandbox: "none",
  sessionRead: "full",
  resume: "unsupported",
  interrupt: "kill-only",
  permissionMode: "native",
  maxTurns: false,
};

/** 受限引擎注册（池顺序用例：worktree:true 命中 gate）。 */
function registerStrictEngine(): void {
  const port: EnginePort = {
    id: "strict-engine",
    capabilities: () => STRICT_CAPS,
    probe: async () => ({ ok: true, engineVersion: "fake-strict", checks: [{ name: "invocation", ok: true, detail: "fake" }] }),
    run: () => new Promise(() => {}),
    read: async () => ({ engineId: "strict-engine", turns: [], source: "outcome-only" }),
  };
  registerEngine("strict-engine", () => port);
}

let prevDataDirEnv: string | undefined;

/** 在途 harness 登记处：makeHarness 创建即登记，顶层 afterEach 统一释放（tmp 不泄漏）。 */
const openHarnesses: Array<{ service: SubagentService; tmpRoot: string }> = [];



// ============================================================
// 1. 注册范围（origin/parentRunId + pending:register 配对）
// ============================================================

describe("executeWorkflowAgent 注册范围", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("[U2 窗口键] piEngine 注入携带 parentRunId——pi 同步短路位是成员 run 的执行体，无键即 WindowScopeEngineError（batch-s4 真机首跑实锤的回归锁）", async () => {
    const { service, fake } = makeHarness();
    const runOrchestration = Reflect.get(service, "runOrchestration") as {
      resolveChatEnginePort: (windowKey?: string) => unknown;
    };
    const portSpy = vi.spyOn(runOrchestration, "resolveChatEnginePort");

    const pending = service.executeWorkflowAgent(baseOpts(), "run-win-key");
    await flush();

    // 装配侧契约：routeWorkflowEngine 的 piEngine 注入 = resolveChatEnginePort(parentRunId)
    //（per-window 引擎经窗口实例解析单点取用，probe 与 run 同实例；shared-service 透传保形）。
    expect(portSpy).toHaveBeenCalledWith("run-win-key");
    // 缺省网关下（保守 shared-service 透传）run 仍须可达 fake pi port——键传递不改变既有派发行为
    expect(fake.runs).toHaveLength(1);
    fake.runs[0]!.settle({ content: "done" });
    await pending;
  });

  it("record 带 origin=workflow + parentRunId，pending:register/unregister 配对，taskId 即 record id", async () => {
    const { service, store, pi, fake } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-42");
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    expect(record.origin).toBe("workflow");
    expect(record.parentRunId).toBe("run-42");
    // 守护/journal/spawned-children 的键 = record.id（SAR 占位 taskId 消亡）
    expect(run.ctx.taskId).toBe(record.id);
    // record 级 pending:register 照旧（与既有派发路径同款）
    const registered = pi.events.emit.mock.calls.find((c) => c[0] === "pending:register");
    expect(registered?.[1]).toMatchObject({ id: record.id, type: "subagent" });
    // parentRunId 查询范围（W1）命中
    expect(service.queries.collectRecordsByParentRunId("run-42", 10).map((r) => r.id)).toEqual([record.id]);

    run.settle({ content: "done" });
    await pending;
    // 终态化 → record 级注销（D5：record 级配对照旧）
    const unregistered = pi.events.emit.mock.calls.find((c) => c[0] === "pending:unregister");
    expect(unregistered?.[1]).toMatchObject({ id: record.id });
  });

  it("[W0 / D1] dispatch 尾参 stepIndex → record 携带（originFields 写点参数链）；缺省 → undefined（零迁移）", async () => {
    const { service, store, fake, entries } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-step", undefined, undefined, undefined, 3);
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    // dispatch 参数 → executeWorkflowAgent 尾参 → createRecordForMode originFields →
    // record（构造点 spread 落位）——链路终点断言，写点参数链的效果面。
    expect(record.origin).toBe("workflow");
    expect(record.stepIndex).toBe(3);

    run.settle({ content: "done" });
    await pending;
    // register 落盘 entry（recordToSubagent → v2 注册条目派生视图）同步携带
    // stepIndex 仅存在于 registered 变体（settled 无该域）——按 kind 窄化后查找。
    const withStep = entries.find((e) => e.kind === "registered" && e.stepIndex === 3);
    expect(withStep).toMatchObject({ id: record.id, origin: "workflow", parentRunId: "run-step" });

    // 缺省负向：不传 stepIndex（SAR 直调占位路径 / 旧调用方形态）→ undefined
    const pending2 = service.executeWorkflowAgent(baseOpts(), "run-step-none");
    await flush();
    const record2 = runningRecord(store);
    expect(record2.stepIndex).toBeUndefined();
    lastRun(fake).settle({ content: "done" });
    await pending2;
  });
});

// ============================================================
// 2. 池顺序（D3：路由/预检先于池 acquire——失败零池占用）
// ============================================================

describe("executeWorkflowAgent 池顺序", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("空/纯空白 prompt → 同步抛错 + 零池占用 + 零孤儿 record（prompt 卫生 fail-fast）", async () => {
    const { service, store, pi } = makeHarness();
    registerStrictEngine();
    const pool = Reflect.get(service, "pool") as { acquire: (p: number, m?: number, s?: AbortSignal) => Promise<void> };
    const acquireSpy = vi.spyOn(pool, "acquire");

    for (const bad of ["", "   \n  "]) {
      await expect(
        service.executeWorkflowAgent(baseOpts({ prompt: bad }), "run-empty-prompt"),
      ).rejects.toThrow(/empty prompt/);
    }

    expect(acquireSpy).not.toHaveBeenCalled(); // 零池占用（D3：与路由/预检同层同步拒绝）
    expect(store.listRunning()).toHaveLength(0); // 零孤儿 record
    expect(pi.events.emit).not.toHaveBeenCalledWith("pending:register", expect.anything());
  });

  it("预检命中（不支持的 task shape）→ 同步抛错 + 池 acquire 未被调 + 零孤儿 record", async () => {
    const { service, store, pi } = makeHarness();
    registerStrictEngine();
    const pool = Reflect.get(service, "pool") as { acquire: (p: number, m?: number, s?: AbortSignal) => Promise<void> };
    const acquireSpy = vi.spyOn(pool, "acquire");

    await expect(
      service.executeWorkflowAgent(baseOpts({ engine: "strict-engine", worktree: true }), "run-1"),
    ).rejects.toThrow(/engine_capability_unsupported/);

    expect(acquireSpy).not.toHaveBeenCalled(); // 零池占用（D3）
    expect(store.listRunning()).toHaveLength(0); // 零孤儿 record
    expect(pi.events.emit).not.toHaveBeenCalledWith("pending:register", expect.anything());
  });

  it("池排队中被 abort → run 域 cancelled 收尾（acquirePoolOrFinalize S1 同款分支）", async () => {
    const { service, store, fake, entries } = makeHarness();
    // 占满共享池（maxConcurrent 槽全占）→ 新派发排队；run 级 signal abort → cancelled 收尾
    const pool = Reflect.get(service, "pool") as {
      maxConcurrent: number;
      acquire(p: number, m?: number, s?: AbortSignal): Promise<void>;
      release(): void;
    };
    for (let i = 0; i < pool.maxConcurrent; i++) await pool.acquire(0);

    const controller = new AbortController();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-2", controller.signal);
    await flush();
    expect(fake.runs).toHaveLength(0); // 仍在排队（未触达 engine.run）
    const record = runningRecord(store);
    expect(record.status).toBe("running");

    controller.abort();
    const result = await pending;
    expect(result.error).toContain("cancelled"); // 合成 failed result 回脚本
    expect(record.status).toBe("idle");
    expect(record.closedReason).toBe("cancelled"); // run 域 cancelled 收尾
    expect(entries.at(-1)).toMatchObject({ id: record.id, kind: "settled", stopReason: "cancelled" });
    expect(fake.runs).toHaveLength(0); // 零引擎副作用
  });
});

// ============================================================
// 3.5 [H2 W3 must-fix] stream 缺省自构（createBackgroundStream 三形态）
// ============================================================

describe("executeWorkflowAgent stream 自构（设计 D2「service 派发路径既有通道承载」）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  afterEach(() => {
    // control env 注入的清理（防泄漏到同文件其他用例）
    delete process.env["TAIJI_SUBAGENT_CONTROL_SOCKET"];
    delete process.env["TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID"];
  });

  it("TUI 形态：内构 stream 接通 widget——emitDelta 流式可见 + settle 后 dispose 清除", async () => {
    const sink = { setWidget: vi.fn() };
    const { service, store, fake } = makeHarness({ streamSink: sink, mode: "tui" });
    const pending = service.executeWorkflowAgent(baseOpts(), "run-stream-tui");
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    run.emitDelta("hello "); // leading edge：首个 delta 立即 flush（无 timer 等待）
    run.emitDelta("world");
    const widgetKey = `subagent-stream-${record.id}`;
    expect(sink.setWidget).toHaveBeenCalledWith(widgetKey, ["hello "]);
    // 第二个 delta 走 trailing 合并窗（100ms timer）——推进后 flush 累积文本
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(sink.setWidget).toHaveBeenCalledWith(widgetKey, ["hello world"]);

    run.settle({ content: "done" });
    await pending;
    // dispose 清除 widget（releaseRoundResources → stream.dispose）
    expect(sink.setWidget).toHaveBeenLastCalledWith(widgetKey, undefined);
  });

  it("GUI + control 激活（托管态）：停发私货（createBackgroundStream H1 策略）——sink 零调用", async () => {
    process.env["TAIJI_SUBAGENT_CONTROL_SOCKET"] = "/tmp/subagent-control.sock";
    process.env["TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID"] = "root-1";
    const sink = { setWidget: vi.fn() };
    const { service, fake } = makeHarness({ streamSink: sink, mode: "rpc" });
    const pending = service.executeWorkflowAgent(baseOpts(), "run-stream-gui");
    await flush();
    const run = soleRun(fake);

    run.emitDelta("should-not-ship");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(sink.setWidget).not.toHaveBeenCalled();

    run.settle({ content: "done" });
    const result = await pending;
    expect(result.content).toBe("done"); // 停发不影响执行本体
  });

  it("sink 未注入（无 UI）：降级 undefined no-op——dispatch 正常完成不崩", async () => {
    const { service, fake } = makeHarness(); // 无 streamSink
    const pending = service.executeWorkflowAgent(baseOpts(), "run-stream-nosink");
    await flush();
    const run = soleRun(fake);

    run.emitDelta("no-op"); // ctx.stream undefined → emitDelta 经 fake 的 ctx.stream?. 判空
    run.settle({ content: "done" });
    const result = await pending;
    expect(result.content).toBe("done");
  });
});

// ============================================================
// 4. D7 收尾 CAS 规格
// ============================================================

describe("executeWorkflowAgent D7 成功收尾", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("成功 → closed/gc 立即终态化 + archive（非 SP-5 running-idle）+ 字段保真回脚本", async () => {
    const { service, store, fake, entries, tmpRoot } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-7");
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    // [H4/U5 适配] sessionFile 必须是真实可写路径（mkdtemp 下）——假路径会让
    // 终态写入 journal 记录（事件 + binding 快照）失败，旧断言（终态化 + archive）随之失效。
    fs.mkdirSync(path.join(tmpRoot, "wf"), { recursive: true });
    const sessionFile = path.join(tmpRoot, "wf", "session.jsonl");
    run.settle({
      content: "done",
      sessionFile,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.1, contextTokens: 15, turns: 2 },
    });
    const result: AgentResult = await pending;

    // 回脚本字段保真（outcome 直映射：usage/sessionFile 不丢）
    expect(result.content).toBe("done");
    expect(result.sessionFile).toBe(sessionFile);
    expect(result.usage?.turns).toBe(2);
    // D7：成功即终态化 closed/gc + archive 出内存（不再 SP-5 running-resumable）
    expect(record.status).toBe("idle");
    expect(record.closedReason).toBe("gc");
    expect(store.getMutable(record.id)).toBeUndefined();
    // 终态 entry（持久化链）携带 origin/closedReason
    const finalEntry = entries.at(-1);
    expect(finalEntry).toMatchObject({ id: record.id, kind: "settled", status: "idle", stopReason: "gc" });
    // origin 身份域在 v2 注册条目（首条——D1 两条款各承载自己的域）
    expect(entries[0]).toMatchObject({ id: record.id, kind: "registered", origin: "workflow" });
  });

  it("close 路径抢先（user-close 已写 closedReason）→ 静默跳过不覆盖（memory closedReason 不分叉）", async () => {
    const { service, store, fake, entries } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-8");
    await flush();
    // 基线在 register 之后取（register 自身落一条 entry——record-store 迁移点内置）
    const entriesBefore = entries.length;
    const run = soleRun(fake);
    const record = runningRecord(store);

    // 模拟 close 路径赢家（close 收尾前的终态写点抢先形态：closed + user-close）
    expect(trySettleLegacyClosed(record, "user-close")).toBe(true);

    run.settle({ content: "done" });
    await pending;

    // D7 分支抢锁失败 → 静默跳过：closedReason 不被 "gc" 覆盖，无二次终态 entry
    expect(record.closedReason).toBe("user-close");
    expect(record.status).toBe("idle");
    expect(entries.length).toBe(entriesBefore);
  });

  it("aborted+success 竞态 → 照旧落现有 cancelled 分支（不漂移为 gc）", async () => {
    const { service, store, fake, entries } = makeHarness();
    const controller = new AbortController();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-9", controller.signal);
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    controller.abort(); // 外部 run 级 abort 抢先（run 仍以 success 应答的竞态边缘）
    run.settle({ content: "done" });
    const result = await pending;

    expect(record.status).toBe("idle");
    expect(record.closedReason).toBe("cancelled"); // 不漂移为 "gc"（D7 条件含 !aborted）
    const finalEntry = entries.at(-1);
    expect(finalEntry).toMatchObject({ id: record.id, kind: "settled", stopReason: "cancelled" });
    expect(result.content).toBe("done");
  });

  it("origin=tool 负向对照：executeAndAwait 成功仍 SP-5 收尾可续聊（D7 零外溢；[two-state-convergence U4] 翻边 idle）", async () => {
    const { service, store, fake } = makeHarness();
    const pending = service.executeAndAwait({ task: "tool one-shot", slug: "tool-shot", ctxModel });
    await flush();
    const run = soleRun(fake);
    run.settle({ content: "ok" });
    const result = await pending;

    const record = store.getMutable(result.sessionId ?? "");
    expect(record).toBeDefined();
    expect(record!.status).toBe("idle"); // SP-5：等 message 升级，不终态化（翻边 idle）
    expect(record!.origin).toBeUndefined();
  });
});

// ============================================================
// 4.2 [subagent-observability §3.3.1/§3.3.3] one-shot 回合落定事实透传
// （settle 调用点 → markRoundIdle 落定 → 派生视图——F1-33/40/34/41 生产写入方锁定）
// ============================================================

describe("one-shot 回合落定事实透传（settle 调用点 → markRoundIdle）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("被接管回合（promptDisposition=handled）到达宿主后不再是 success+空正文+completed 形态：结清 no_result + 通知走接管分支 + lastRound 事实在场", async () => {
    const { service, store, fake, pi } = makeHarness();
    // 覆盖生产注入（subagent-service 构造点）——捕获 markRoundIdle ⑧ 的结清枚举。
    const settlements: Array<{ id: string; reason: string }> = [];
    (Reflect.get(service, "store") as RecordStore).setPendingUnregister((id, reason) =>
      settlements.push({ id, reason }),
    );
    const pending = service.executeAndAwait({ task: "handled one-shot", slug: "handled-shot", ctxModel });
    await flush();
    soleRun(fake).settle({
      content: "",
      promptDisposition: "handled",
      observations: ["structured output was not invoked"],
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 4, turns: 0 },
    });
    const result = await pending;
    const record = store.getMutable(result.sessionId ?? "");
    expect(record).toBeDefined();

    // 被接管回合形态（§3.3.3 第三形态）：空正文 + stopReason 不写（修复前 = completed）。
    expect(record!.status).toBe("idle");
    expect(record!.result).toBe("");
    expect(record!.stopReason).toBeUndefined();
    // 回合落定事实快照：接管三态 + usage 快照（AgentUsageTotal 词形——total 派生四项和）
    // + 观察性事实（协议侧 contextTokens 不进快照）+ 落定回合数定格（F1-46：turns 随
    // 落定快照恒在场——被接管回合零 turn）。
    expect(record!.lastRound).toEqual({
      promptDisposition: "handled",
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
      observations: ["structured output was not invoked"],
      turns: 0,
    });
    // 结清：被接管 = no_result（修复前 = completed，§3.3.6）。
    expect(settlements).toEqual([{ id: record!.id, reason: "no_result" }]);
    // 通知走接管分支（§3.3.7① 分支①文案——修复前落④「无文本输出」形态）。
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
    const content = (pi.sendMessage.mock.calls[0]?.[0] as { content: string }).content;
    expect(content).toContain("taken over by an extension");
    expect(content).toContain("prompt disposition: handled");
  });

  it("失败回合：failure 分类 + usage 快照 + 观察性事实同点落回合落定（lastRound 双承载）", async () => {
    const { service, store, fake } = makeHarness();
    const pending = service.executeAndAwait({ task: "failed one-shot", slug: "failed-shot", ctxModel });
    await flush();
    soleRun(fake).settle({
      content: "",
      error: "engine_boom: child died",
      engineStopReason: "error",
      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 7, turns: 1 },
      observations: ["delivery predicate not satisfied"],
    });
    const result = await pending;
    const record = store.getMutable(result.sessionId ?? "");
    expect(record!.status).toBe("idle");
    // 停因存引擎原值（§3.3.3 事实化写侧——引擎停因 error 在场即写原值，不再派生 failed）。
    expect(record!.stopReason).toBe("error");
    expect(record!.lastRound).toMatchObject({
      engineStopReason: "error",
      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, total: 7 },
      observations: ["delivery predicate not satisfied"],
    });
  });
});

// ============================================================
// 4.3 [subagent-observability §3.3.9/§3.3.6] 宿主超时回合失败分类
// （harness.timeout——F1-37：timeoutMs 到期的事实只有宿主持有，结算点改判）
// ============================================================

describe("executeWorkflowAgent live usage 喂入（H2 A3）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("fake engine message_end(usage) 事件 → live record 实时累积，终态 entry 落盘保真", async () => {
    const { service, store, fake, entries } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-usage");
    await flush();
    const run = soleRun(fake);

    // 引擎协议事件：message_end 携带 usage（pi-subagent-cli spawn-event-translator
    // accumulateMessageEnd 的协议产物形态），turn_end 结束 turn。
    run.emitEvent({ type: "message_end", usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: 0.5 } });
    run.emitEvent({ type: "text_delta", delta: "working" });
    run.emitEvent({ type: "message_end", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } });
    run.emitEvent({ type: "turn_end" });

    // live record 实时累积（Gate B A3 现象面：agent 实际消耗 LLM 而 record 恒 0）
    const record = runningRecord(store);
    expect(record.totalTokens).toBe(190); // (100+50+20+10) + (7+3)
    expect(record.turnCount).toBe(1);

    // 终态 entry（持久化链）保真：list / 重启重建源读到非零 tokens
    run.settle({ content: "done" });
    await pending;
    const finalEntry = entries.at(-1);
    expect(finalEntry).toMatchObject({ id: record.id, status: "idle", totalTokens: 190, turns: 1 });
  });

  it("error 事件 → lastError 记录（reducer 喂入不破坏失败语义）", async () => {
    const { service, store, fake, entries } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-usage-err");
    await flush();
    const run = soleRun(fake);

    run.emitEvent({ type: "error", message: "boom" });
    run.settle({ content: "", error: "boom" });
    await pending;

    // 失败收尾不受喂入影响（终态 entry 正常落盘）
    // status 仅存在于 settled 变体（v2 判别联合）——先按 kind 窄化再读。
    const finalEntry = entries.at(-1);
    expect(finalEntry?.kind).toBe("settled");
    if (finalEntry?.kind !== "settled") throw new Error("expected settled entry");
    expect(finalEntry.status).toBe("idle");
    expect(store.getMutable(finalEntry.id)).toBeUndefined();
  });
});

// ============================================================
// 5. D6 gate（workflow 回注全静默）
// ============================================================

describe("D6 toNotifyRecord origin gate", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("漏斗层单点：workflow record 完成/失败/关闭全返回 undefined（notifyComplete 零投递）", () => {
    const pi = makePi();
    const host = createNotifyHost({
      getPi: () => pi,
            getIsIdle: () => undefined,
    });

    const base = createRecord("sa-d6", {
      agent: "worker",
      model: "m",
      mode: "background",
      task: "t",
      slug: "d6",
      startedAt: Date.now(),
    });
    const closedWf = { ...base, origin: "workflow" as const, status: "idle" as const, closedReason: "gc" as const };
    expect(host.toNotifyRecord(closedWf)).toBeUndefined();
    host.notifyComplete(closedWf);
    expect(pi.sendMessage).not.toHaveBeenCalled();

    // 对照：tool 来源 closed record 正常产通知（gate 仅 workflow）
    expect(trySettleLegacyClosed(base, "gc")).toBe(true);
    expect(host.toNotifyRecord(base)).toBeDefined();
  });

  it("service 级：executeWorkflowAgent 成功/引擎死亡全程 pi.sendMessage 零调用", async () => {
    const { service, fake, pi } = makeHarness();
    const success = service.executeWorkflowAgent(baseOpts(), "run-10");
    await flush();
    lastRun(fake).settle({ content: "done" });
    await success;

    const death = service.executeWorkflowAgent(baseOpts(), "run-11");
    await flush();
    lastRun(fake).fail(new EngineSdkError("engine_crashed", "engine process died", "re-dispatch the workflow"));
    const deathResult = await death;
    expect(deathResult.error).toContain("engine_crashed");

    expect(pi.sendMessage).not.toHaveBeenCalled(); // D6：完成/失败回注全静默
  });
});

// ============================================================
// 6. 引擎死亡 + adopt 豁免（service 分诊；[modeless 波1] runEngineTask/
//    finalizeEngineOutcome（均已删）直注双测随 one-shot engine-run 编排消亡删除——
//    豁免语义由上方 engine_crashed 端到端用例覆盖：workflow record 不 adopt、
//    立即终态化回脚本）
// ============================================================

describe("引擎死亡与 adopt 豁免（§3.4 + 决策表）", () => {
beforeEach(() => {
  prevDataDirEnv = process.env["TAIJI_AGENT_DATA_DIR"];
});
afterEach(() => {
  for (const h of openHarnesses) {
    h.service.dispose();
    fs.rmSync(h.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  openHarnesses.length = 0;
  clearEngines();
  vi.restoreAllMocks();
  if (prevDataDirEnv === undefined) delete process.env["TAIJI_AGENT_DATA_DIR"];
  else process.env["TAIJI_AGENT_DATA_DIR"] = prevDataDirEnv;
});
  it("engine_crashed → 合成 failed result 回脚本（swallow）+ record 立即终态化（不 adopt）", async () => {
    const { service, store, fake, entries } = makeHarness();
    const pending = service.executeWorkflowAgent(baseOpts(), "run-12");
    await flush();
    const run = soleRun(fake);
    const record = runningRecord(store);

    run.fail(new EngineSdkError("engine_crashed", "engine process died", "re-dispatch the workflow"));
    const result = await pending; // 不 reject——脚本观察到失败结果

    expect(result.error).toContain("engine_crashed");
    expect(result.content).toBe("");
    // record 由失败路径立即终态化（closed/gc + archive），不保持纳管态交监督器
    expect(record.status).toBe("idle");
    expect(record.closedReason).toBe("gc");
    expect(store.getMutable(record.id)).toBeUndefined();
    expect(entries.at(-1)).toMatchObject({ id: record.id, kind: "settled", status: "idle", stopReason: "gc" });
  });

});

}
