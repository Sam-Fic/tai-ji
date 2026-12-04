// record-integrity.test.ts —— subagent-workflow 集成池合并产物（2026-12-04 集成池合并批次，分析组 G3）。
// 共同被测域：[D1] record 单源语义族（helpers.ts 头注释自证「场景 6 重建保真 / 场景 18 损坏拒绝共用」）。
// mock 相容：唯一 vi.mock（@zhushanwen/subagent-core/core/logger.ts）落在 corruption 侧，
// rebuild 侧全文零 logger 引用（grep=0）——文件级 mock 对 rebuild describe 零影响。
// 顶层正文按来源分节，it 层名零改动；两来源的文件级常量/helper 下沉进各自唯一顶层 describe（体逐字保留）。
// fs-pool / e2e-map 登记同步由集成池合并批次统一收口。
//
// 来源：
//   - src/__tests__/record-mode/corruption-rejection.test.ts（6 用例，skip 0）
//   - src/__tests__/record-mode/rebuild-fidelity.test.ts（5 用例，skip 0）

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock("@zhushanwen/subagent-core/core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { createRunEventJournal, isRunSettled } from "@zhushanwen/subagent-core";
import { JsonlRunStore } from "../../jsonl-run-store.ts";
import {
  appendEvents,
  askDispatched,
  askSettled,
  mkCtxWith,
  mkRecordEnv,
  registeredEntry,
  runCreated,
  runSettled,
  type RecordFixtureEnv,
} from "./helpers.ts";


// ======== 来源：record-mode/corruption-rejection.test.ts ========
// 场景 18：record 损坏拒绝（[D1] + D12 完整性纪律，设计 workflow-run-resume-revision
// §4 场景 18 的单测层承接——验收计划表 A14「L1 增量单测：半截行夹具」）。
//
// 回溯目标 = 「record 流是唯一事实源，读不出即拒绝」：fold 坏行停摆 + 载荷完整性
// 检查（有 settled 帧但 result 全文缺失 = 非法形态）。拒绝语义的三个构成：
// 1. 半截行 / 非法 JSON → 解析失败即抛错，不静默跳过（跳过会把损坏伪装成
//    「无 run 历史」，恢复链会在残缺事实上追加收编帧）；
// 2. 缺事件信封（type/ts）→ 同上；
// 3. agent-settled 帧缺 result 全文 → 载荷完整性拒绝（record 含全文后此形态 =
//    流被外部篡改或写入器 bug，D12）。
// 错误消息含文件 / 行定位与恢复指引（错误 → 权威源 → 处置闭环）。
//
// 宿主 fail-fast 链：loadAll 抛错 → recoverCrashedRuns 上抛 → session-lifecycle
// storeHealthy=false（workflow 域停初始化）——session-lifecycle.test.ts 的
// 「store.loadAll 失败 → storeHealthy=false」用例承接该半边，本件只锚 store 读侧。
describe("场景 18：record 损坏拒绝（[D1] 坏行停摆——解析失败即抛错，不静默跳过）", () => {
  const RUN_ID = "wf-corrupt-1";
  const SCRIPT_SOURCE = "agent('x')";

  /** 预置合法首帧 + 注册条目（损坏行由各用例追加/直写）。 */
  async function seedCreatedFrame(env: RecordFixtureEnv): Promise<void> {
    await appendEvents(env, RUN_ID, [runCreated({ ts: 1_759_000_000_000, runId: RUN_ID, scriptSource: SCRIPT_SOURCE })]);
  }

  function mkStore(env: RecordFixtureEnv): JsonlRunStore {
    const entries = [registeredEntry(RUN_ID, env.recordPath(RUN_ID))];
    return new JsonlRunStore({ runsDir: env.runsDir, ctx: mkCtxWith(entries) as never });
  }
  let env: RecordFixtureEnv;

  beforeEach(() => {
    env = mkRecordEnv("corrupt");
    loggerMock.warn.mockClear();
  });

  afterEach(() => {
    env.cleanup();
    vi.restoreAllMocks();
  });

  it("半截行（截断 JSON）→ loadAll 抛错拒绝，错误含文件 / 行定位与恢复指引", async () => {
    await seedCreatedFrame(env);
    const { writeFileSync } = await import("node:fs");
    // 在合法首帧后追加半截行（写入器中途被 kill 的落盘形态）
    writeFileSync(env.recordPath(RUN_ID), [
      JSON.stringify({ type: "run-created", seq: 1, ts: 1_759_000_000_000, runId: RUN_ID, workflowName: "t", argsSummary: "{}", scriptSource: SCRIPT_SOURCE }),
      '{"type":"run-settled","outcome":"compl',
    ].join("\n") + "\n", "utf8");

    const store = mkStore(env);
    const err = await store.loadAll().then(() => undefined, (e: unknown) => e as Error);
    expect(err).toBeDefined();
    expect(err!.name).toBe("RecordStreamCorruptionError");
    expect(err!.message).toContain("record 流损坏");
    expect(err!.message).toContain("行=2"); // 行级定位
    expect(err!.message).toContain(env.recordPath(RUN_ID)); // 文件定位
    expect(err!.message).toContain("恢复："); // 恢复指引（错误 → 权威源 → 处置）
  });

  it("非法 JSON（垃圾行）→ 同一拒绝语义（不因首帧合法而放宽）", async () => {
    await seedCreatedFrame(env);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(env.recordPath(RUN_ID), "{not-json-at-all\n", "utf8");

    const store = mkStore(env);
    await expect(store.loadAll()).rejects.toThrow(/record 流损坏.*非法 JSON/s);
  });

  it("缺事件信封（type 缺失 / ts 非数值）→ 拒绝（信封是全词表必填）", async () => {
    await seedCreatedFrame(env);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(env.recordPath(RUN_ID), `${JSON.stringify({ seq: 2, taskIndex: 0 })}\n`, "utf8"); // 无 type/ts

    const store = mkStore(env);
    await expect(store.loadAll()).rejects.toThrow(/缺事件信封/);
  });

  it("有 agent-settled 帧但 result 全文缺失 → 拒绝（载荷完整性——D12 非法形态）", async () => {
    await seedCreatedFrame(env);
    const { appendFileSync } = await import("node:fs");
    // settled 帧缺 result 字段（篡改 / 写入器缺陷形态）
    appendFileSync(env.recordPath(RUN_ID), `${JSON.stringify({ type: "agent-settled", seq: 2, ts: 1_759_000_001_000, taskIndex: 0, attempt: 1, outcome: "done", durationMs: 100 })}\n`, "utf8");

    const store = mkStore(env);
    const err = await store.loadAll().then(() => undefined, (e: unknown) => e as Error);
    expect(err).toBeDefined();
    expect(err!.name).toBe("RecordStreamCorruptionError");
    expect(err!.message).toContain("agent-settled 帧缺 result 全文");
    expect(err!.message).toContain("场景 18");
  });

  it("拒绝是精确的：合法流零误伤（同夹具不注入损坏行时 loadAll 正常返回）", async () => {
    await seedCreatedFrame(env);
    const store = mkStore(env);
    const loaded = await store.loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.runId).toBe(RUN_ID);
    expect(isRunSettled(loaded[0]!)).toBe(false);
  });

  it("损坏隔离侧：settlement 查询（通知链）保守 miss + warn，不抛（恢复侧的拒绝语义只在 loadAll）", async () => {
    await seedCreatedFrame(env);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(env.recordPath(RUN_ID), "{broken\n", "utf8");

    const store = mkStore(env);
    expect(store.settledRecordOf(RUN_ID)).toBeUndefined();
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain("record stream read failed");
  });
});

// ======== 来源：record-mode/rebuild-fidelity.test.ts ========
// 场景 6：record 重建保真（[D1] record 单源存储收敛，设计 workflow-run-resume-revision
// §4 场景 6 的单测层承接——验收计划表 A2「L1 增量单测：盘上 record 事件流直接断言」）。
//
// 回溯目标 = 设计目标 1「数据不丢」：record 事件流（含全文载荷）fold 重建后，与
// 产生这些事件的内存派生视图**逐字段等价**——收编（追加 run-interrupted / 旧词表形态
// run-settled(interrupted)）不销毁任何已完成调用的结果全文与脚本体，resume 的
// 缓存回放的数据保真由结构保证。
//
// 场景原型：三调用 run 第 2 调用完成后崩溃 → 重启收编 → 直接检查盘上 record 事件流
// 与 fold 重建产物。单测层形态：事件链经 core journal 实装写入（生产落盘形态），
// 崩溃形态 = 流停在 running（无 run-settled 帧）；收编形态 = 追加
// run-settled(interrupted)（现行词表的收编帧——u1a 词表批改为 run-interrupted
// 转移事件后本场景断言随批更新）。
describe("场景 6：record 重建保真（[D1]——盘上 record 流 fold 后与内存派生视图逐字段等价）", () => {
  /** 场景原型 runId（三调用 run）。 */
  const RUN_ID = "wf-fidelity-3call";

  /** 第 2 调用的 result 全文（逐字段保真断言的锚定载荷）。 */
  const RESULT_CALL_1 = {
    content: "stage-1 output: 42 items processed",
    durationMs: 41_000,
    usage: { input: 1200, output: 340, totalTokens: 1540 },
    sessionId: "sess-call-1",
    sessionFile: "/abs/.pi/agent/subagents/enc/sessions/2026-09-28T_sess-call-1.jsonl",
  } as const;

  const RESULT_CALL_2 = {
    content: "stage-2 output: review complete, 2 findings",
    durationMs: 12_500,
    sessionId: "sess-call-2",
    sessionFile: "/abs/.pi/agent/subagents/enc/sessions/2026-09-28T_sess-call-2.jsonl",
  } as const;

  const SCRIPT_SOURCE = "const a = await agent('stage-1');\nconst b = await agent('stage-2');\nconst c = await agent('stage-3');\nreturn { a, b, c };";

  /** run-created 帧的 scriptPath 锚定载荷（fold 重建恢复侧的断言锚）。 */
  const SCRIPT_PATH = "/abs/packages/subagent-core/workflows/fan-out.js";

  const T0 = 1_759_000_000_000;

  /** 写入崩溃瞬间的事件链：run-created + 3×dispatched + 2×settled（全文），无 run-settled。 */
  async function seedCrashedRun(env: RecordFixtureEnv): Promise<void> {
    await appendEvents(env, RUN_ID, [
      runCreated({ ts: T0, runId: RUN_ID, scriptSource: SCRIPT_SOURCE, scriptPath: SCRIPT_PATH }),
      askDispatched({ ts: T0 + 10, taskIndex: 0, agentName: "stage-1", phase: "build" }),
      askDispatched({ ts: T0 + 20, taskIndex: 1, agentName: "stage-2", phase: "build" }),
      askDispatched({ ts: T0 + 30, taskIndex: 2, agentName: "stage-3", phase: "report" }),
      askSettled({ ts: T0 + 41_000, taskIndex: 0, outcome: "done", durationMs: 41_000, result: RESULT_CALL_1 }),
      askSettled({ ts: T0 + 53_500, taskIndex: 1, outcome: "done", durationMs: 12_500, result: RESULT_CALL_2 }),
    ]);
  }
  let env: RecordFixtureEnv;

  beforeEach(() => {
    env = mkRecordEnv("fidelity");
  });

  afterEach(() => {
    env.cleanup();
  });

  it("盘上 record 流形态：run-created 含 scriptSource 全文；settled 帧含 result 全文；在途调用无 settled 帧（崩溃形态）", async () => {
    await seedCrashedRun(env);
    // 直接检查盘上事件流（场景 6 通过标准的磁盘侧半边——不经 store，验证写入器产物）
    const raw = (await import("node:fs")).readFileSync(env.recordPath(RUN_ID), "utf8");
    const lines = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
    const created = lines.find((l) => l["type"] === "run-created");
    expect(created?.["scriptSource"]).toBe(SCRIPT_SOURCE);
    const settled = lines.filter((l) => l["type"] === "agent-settled");
    expect(settled).toHaveLength(2);
    expect(settled[0]?.["result"]).toEqual(RESULT_CALL_1);
    expect(settled[1]?.["result"]).toEqual(RESULT_CALL_2);
    // 在途调用（stage-3）无 settled 帧
    expect(settled.find((l) => l["taskIndex"] === 2)).toBeUndefined();
  });

  it("崩溃形态 fold 重建：scriptSource / 已完成 calls（result 全文逐字段）/ 在途 calls（running）逐字段等价", async () => {
    await seedCrashedRun(env);
    const entries = [registeredEntry(RUN_ID, env.recordPath(RUN_ID))];
    const store = new JsonlRunStore({ runsDir: env.runsDir, ctx: mkCtxWith(entries) as never });

    const [run] = await store.loadAll();

    // run 级：身份 + 脚本体 + 崩溃形态状态
    expect(run!.runId).toBe(RUN_ID);
    expect(run!.spec.scriptSource).toBe(SCRIPT_SOURCE);
    expect(run!.spec.scriptPath).toBe(SCRIPT_PATH);
    expect(run!.spec.scriptName).toBe("fidelity-script");
    expect(isRunSettled(run!)).toBe(false); // 无 run-settled 帧 = 交恢复链收编

    // call 级：已完成调用全文保真（resume 缓存回放的数据）
    const call0 = run!.state.calls.get(0)!;
    expect(call0.status).toBe("done");
    expect(call0.result).toEqual(RESULT_CALL_1);
    expect(call0.sessionId).toBe(RESULT_CALL_1.sessionId);
    expect(call0.sessionFile).toBe(RESULT_CALL_1.sessionFile);
    expect(call0.traceNode.agent).toBe("stage-1");
    expect(call0.traceNode.phase).toBe("build");
    expect(call0.traceNode.status).toBe("completed");

    const call1 = run!.state.calls.get(1)!;
    expect(call1.result).toEqual(RESULT_CALL_2);
    expect(call1.traceNode.status).toBe("completed");

    // 在途调用：running、无 result
    const call2 = run!.state.calls.get(2)!;
    expect(call2.status).toBe("running");
    expect(call2.result).toBeUndefined();
    expect(call2.traceNode.agent).toBe("stage-3");
    expect(call2.traceNode.phase).toBe("report");
  });

  it("收编后重建（[D2] run-interrupted 转移帧）：追加不覆盖既有事实——result 全文与 scriptSource 保真（收编只是追加一条转移事件，非终局帧）", async () => {
    await seedCrashedRun(env);
    // 收编写入（[D15] interruptRun 追加的中断转移帧——经生产 journal 实装；[D2]
    // 中断非终局：errorCode 承载来源 crashed，reason 承载 kill 文本）
    const journal = createRunEventJournal(env.stateDir);
    await journal.append(RUN_ID, { type: "run-interrupted", seq: 99, ts: T0 + 100_000, errorCode: "crashed", reason: "Process killed (kill-9 or crash recovery)" });

    const entries = [registeredEntry(RUN_ID, env.recordPath(RUN_ID))];
    const store = new JsonlRunStore({ runsDir: env.runsDir, ctx: mkCtxWith(entries) as never });
    const [run] = await store.loadAll();

    // [D2] 中断非终局：重建产物维持 running（终局判据归 fold；无 done/reason 收敛）
    expect(isRunSettled(run!)).toBe(false);
    expect(run!.state.reason).toBeUndefined();
    // 中断标记派生视图（U10）：流含 run-interrupted、无 run-settled → meta.interruptedAt
    // 置位（= 帧 ts ISO）——runSummary/displayStatusOf 派生视图 'interrupted'，CLI/TUI
    // 不显示僵尸「运行中」；resume 复活流清该标记（lastInterruptedAt 尾向遇
    // run-resumed 返回 undefined）
    expect(run!.meta.interruptedAt).toBe(new Date(T0 + 100_000).toISOString());
    // 收编后数据不丢（设计目标 1 的断言范围）：全文载荷原样保真
    expect(run!.spec.scriptSource).toBe(SCRIPT_SOURCE);
    expect(run!.state.calls.get(0)!.result).toEqual(RESULT_CALL_1);
    expect(run!.state.calls.get(1)!.result).toEqual(RESULT_CALL_2);
    expect(run!.state.calls.get(2)!.status).toBe("running"); // 在途仍可辨识（三档恢复的输入）
    // 中断非终局：settledRecordOf 无终局记录（通知链不触发——中断 run 不发 workflow-result）
    expect(store.settledRecordOf(RUN_ID)).toBeUndefined();
  });

  it("正常终局重建：run-settled(completed) → done/completed + completedAt 取帧 ts", async () => {
    await appendEvents(env, RUN_ID, [
      runCreated({ ts: T0, runId: RUN_ID, scriptSource: SCRIPT_SOURCE }),
      askDispatched({ ts: T0 + 10, taskIndex: 0, agentName: "stage-1" }),
      askSettled({ ts: T0 + 1000, taskIndex: 0, outcome: "done", durationMs: 990, result: { content: "ok" } }),
      runSettled({ ts: T0 + 2000, outcome: "done" }),
    ]);
    const entries = [registeredEntry(RUN_ID, env.recordPath(RUN_ID))];
    const store = new JsonlRunStore({ runsDir: env.runsDir, ctx: mkCtxWith(entries) as never });
    const [run] = await store.loadAll();
    expect(isRunSettled(run!)).toBe(true);
    expect(run!.state.reason).toBe("completed");
    expect(run!.meta.startedAt).toBe(new Date(T0).toISOString());
    expect(run!.meta.completedAt).toBe(new Date(T0 + 2000).toISOString());
  });

  it("旧格式帧（无 scriptPath 载荷）：fold 重建回落空串（现状行为不劣化）", async () => {
    await appendEvents(env, RUN_ID, [
      runCreated({ ts: T0, runId: RUN_ID, scriptSource: SCRIPT_SOURCE }),
      runSettled({ ts: T0 + 1000, outcome: "done" }),
    ]);
    const entries = [registeredEntry(RUN_ID, env.recordPath(RUN_ID))];
    const store = new JsonlRunStore({ runsDir: env.runsDir, ctx: mkCtxWith(entries) as never });
    const [run] = await store.loadAll();
    expect(run!.spec.scriptPath).toBe("");
  });
});
