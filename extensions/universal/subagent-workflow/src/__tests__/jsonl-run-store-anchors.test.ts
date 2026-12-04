// jsonl-run-store-anchors.test.ts —— subagent-workflow 集成池合并产物（2026-12-04 集成池合并批次，分析组 G2）。
// 共同被测业务模块：`src/jsonl-run-store.ts`（四来源均为 JsonlRunStore 直测行为锚）。
// mock 相容：四来源 vi.mock 集完全相同（仅 @zhushanwen/subagent-core/core/logger.ts，同形工厂），合并为文件级一份。
// 顶层正文按来源分节，it 层名零改动；runid-whitelist / settled-routing 的原文件级 hook 与私有 helper
// 下沉进对应来源 describe（hook 体逐字保留）。fs-pool / e2e-map 登记同步由集成池合并批次统一收口。
//
// 来源：
//   - src/__tests__/jsonl-run-store-loadall.test.ts（14 用例，skip 0）
//   - src/__tests__/jsonl-run-store-retention.test.ts（4 用例，skip 0）
//   - src/__tests__/jsonl-run-store-runid-whitelist.test.ts（17 用例，skip 0）
//   - src/__tests__/jsonl-run-store-settled-routing.test.ts（5 用例，skip 0）

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CustomEntry } from "@earendil-works/pi-coding-agent";

import {
  Budget,
  RUN_EVENTS_SUFFIX,
  Trace,
  WorkflowRun,
  WORKFLOW_RECORD_CUSTOM_TYPE,
  WORKFLOW_RECORD_ENTRY_VERSION,
  evictDoneRunsBeyondCap,
  isRunSettled,
  runRetentionMaintenanceRound,
  runSummary,
  type ExecutionTraceNode,
  type RunSpec,
} from "@zhushanwen/subagent-core";
// [D6(a) 第 1 步] 注册表清零面（setRunEventJournalDirForTest 同实现内清 liveRunStates
// 与终局记录注册表）——换源后注册表是 isRunSettled / runSummary 的唯一判源。
import { setRunEventJournalDirForTest } from "@zhushanwen/subagent-core/orchestration/terminal-actions.ts";
// STATE_TTL_MS_ENV 仅测试消费符号，深路径直取（[W1 / D5] 保留窗口 env 通道单源
// core run-state-evidence）。
import { STATE_TTL_MS_ENV } from "@zhushanwen/subagent-core/execution/persistence/run-state-evidence.ts";
import { isWorkflowRunId, JsonlRunStore } from "../jsonl-run-store.ts";
import { mkCtx } from "@zhushanwen/subagent-core/testing/orchestration/__tests__/test-mocks.ts";

// logger mock（文件级，四来源同形工厂逐字合并）：jsonl-run-store.ts 模块级 getLogger
// 拿到此 mock——loadAll 静默语义 / settled 查询留证 / 退役维护轮的断言消费。
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock("@zhushanwen/subagent-core/core/logger.ts", () => ({ getLogger: () => loggerMock }));


// ======== 来源：jsonl-run-store-loadall.test.ts ========
// loadAll 发现域裁决锚（v2-only）：主 session 的发现通道收敛为「v2 注册条目定界 →
// record 流权威重建」单通道。旧格式 entry（v1 全量快照 / 旧 workflow-state-link
// 指针）按不存在处理（用户 2026-10-30 裁决无 v1/link 存量数据）——在盘也不识别，
// loadAll 必须静默忽略（不抛、不重建、零 warn），未知 entry 容忍面不受影响。
// v2 重建/收编读侧的完整用例在 jsonl-run-store-session-file.test.ts（W17/W1 describe）与
// __tests__/record-mode/（[D1] record 单源语义族）。
// ── 夹具 ─────────────────────────────────────────────────────────────────────

/** 手工构造历史形态 v1 快照 entry（快照载荷直接给对象字面量——历史数据在盘形态
 *  的夹具产出，用于锚定「不再被发现」的裁决行为）。 */
function legacyV1RecordEntryRaw(runId: string, snapshot: Record<string, unknown>): CustomEntry {
  return {
    type: "custom",
    customType: WORKFLOW_RECORD_CUSTOM_TYPE,
    data: { v: 1, snapshot, updatedAt: new Date().toISOString() },
    id: `seed-v1-${runId}`,
    parentId: null,
    timestamp: new Date().toISOString(),
  };
}

/** 手工构造历史形态 workflow-state-link 指针 entry。 */
function legacyLinkEntry(runId: string, statePath: string): CustomEntry {
  return {
    type: "custom",
    customType: "workflow-state-link",
    data: { runId, path: statePath },
    id: `seed-link-${runId}`,
    parentId: null,
    timestamp: new Date().toISOString(),
  };
}

/** v2 注册条目夹具（字段集 = core lifecycle 写点同构）。 */
function v2RegisteredEntry(runId: string, recordPath: string): CustomEntry {
  return {
    type: "custom",
    customType: WORKFLOW_RECORD_CUSTOM_TYPE,
    data: {
      v: WORKFLOW_RECORD_ENTRY_VERSION,
      kind: "registered",
      runId,
      workflowName: "test-script",
      scriptName: "test-script",
      slug: "test-script",
      startedAt: Date.now(),
      recordPath,
    },
    id: `seed-v2-reg-${runId}`,
    parentId: null,
    timestamp: new Date().toISOString(),
  };
}

/** record 流 run-settled 终局帧（载荷完整形态——[D1] 后 settled 帧必带 result 全文）。 */
function settledLine(): string {
  return JSON.stringify({
    type: "run-settled",
    seq: 2,
    ts: Date.now(),
    outcome: "done",
    artifactsDir: "/tmp/wf",
  });
}

function recordPathOf(tmpDir: string, runId: string): string {
  return path.join(tmpDir, `${runId}.record.jsonl`);
}

// ── 用例 ─────────────────────────────────────────────────────────────────────

describe("loadAll 发现域（v2-only）：历史形态 entry 不再被发现", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-loadall-v2only-"));
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("存量旧会话（v1 快照 entry + workflow-state-link 指针在盘）→ loadAll 返回空 + 零 warn（静默忽略不抛）", async () => {
    // v1 形态快照：v 字段 + snapshot 信封 + v2 版本头（历史形态的合法内容）
    const statePath = path.join(tmpDir, "run-legacy.jsonl");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({ v: "wf-run-v2", runId: "run-legacy", state: { status: "running" }, meta: {} })}\n`,
      "utf8",
    );

    const entries: CustomEntry[] = [
      legacyV1RecordEntryRaw("run-legacy", { v: "wf-run-v2", runId: "run-legacy", state: { status: "running" }, meta: {} }),
      legacyLinkEntry("run-legacy", statePath),
    ];
    const store = new JsonlRunStore({ runsDir: tmpDir, ctx: mkCtx(entries) });

    // 历史形态不参与发现：空结果、不抛、零 warn（静默语义）
    await expect(store.loadAll()).resolves.toEqual([]);
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("混合批：v2 注册条目照常 journal 重建，历史形态 entry 同批不干扰", async () => {
    // v2 实体：注册条目 + journal 终局帧 → journal 权威重建
    const recordPath = recordPathOf(tmpDir, "run-v2-current");
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, `${settledLine()}\n`, "utf8");

    // 历史形态同批在盘：v1 快照 entry + link 指针（指向 state 文件）
    const legacyStatePath = path.join(tmpDir, "run-old.jsonl");
    fs.writeFileSync(
      legacyStatePath,
      `${JSON.stringify({ v: "wf-run-v2", runId: "run-old", state: { status: "running" }, meta: {} })}\n`,
      "utf8",
    );
    const entries: CustomEntry[] = [
      v2RegisteredEntry("run-v2-current", recordPath),
      legacyV1RecordEntryRaw("run-old", { v: "wf-run-v2", runId: "run-old", state: { status: "running" }, meta: {} }),
      legacyLinkEntry("run-old", legacyStatePath),
    ];

    const store = new JsonlRunStore({ runsDir: tmpDir, ctx: mkCtx(entries) });
    const loaded = await store.loadAll();

    // 只有 v2 实体重建（终局 ⟸ journal run-settled）；历史形态零发现
    expect(loaded.map((r) => r.runId)).toEqual(["run-v2-current"]);
    // [D6(a) 第 3 步] 终局判定源 = 终局记录注册表（聚合不持 status）
    expect(isRunSettled(loaded[0]!)).toBe(true);
    expect(loaded[0]!.state.reason).toBe("completed");
  });

  it("[U6 回归] resolveAgentOpts 失败形态的 agent-settled 帧带 result → loadAll 正常重建（不判损坏）", async () => {
    // 派发前置失败（agent 名/skill 解析失败）是设计内合法产出：run 终局 failed、
    // call 的 agent-settled 帧由 dispatchAgentSettledFailed 写入 journal 记录。写侧补齐 result
    // 后，重启 loadAll 的严格读原语（settled 帧缺 result = RecordStreamCorruptionError
    // → storeHealthy=false 停初始化）不再把该流判损坏。
    const recordPath = recordPathOf(tmpDir, "run-pre-dispatch-fail");
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(
      recordPath,
      [
        JSON.stringify({
          type: "run-created",
          seq: 1,
          ts: Date.now(),
          runId: "run-pre-dispatch-fail",
          workflowName: "test-script",
          argsSummary: "{}",
          scriptSource: "agent('nope')",
        }),
        JSON.stringify({
          type: "agent-started",
          seq: 2,
          ts: Date.now(),
          taskIndex: 0,
          agentName: "nope",
          attempt: 1,
        }),
        JSON.stringify({
          type: "agent-settled",
          seq: 3,
          ts: Date.now(),
          taskIndex: 0,
          attempt: 1,
          outcome: "failed",
          errorCode: "unknown",
          result: { content: "", error: "skill not found: nope" },
          durationMs: 0,
        }),
        JSON.stringify({
          type: "run-settled",
          seq: 4,
          ts: Date.now(),
          outcome: "failed",
          errorCode: "unknown",
          reason: "agent opts resolve failed",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new JsonlRunStore({ runsDir: tmpDir, ctx: mkCtx([v2RegisteredEntry("run-pre-dispatch-fail", recordPath)]) });
    const loaded = await store.loadAll();

    expect(loaded.map((r) => r.runId)).toEqual(["run-pre-dispatch-fail"]);
    // [D6(a) 第 3 步] 终局判定源 = 终局记录注册表（聚合不持 status）
    expect(isRunSettled(loaded[0]!)).toBe(true);
    expect(loaded[0]!.state.reason).toBe("failed");
    const call = loaded[0]!.state.calls.get(0);
    expect(call?.result).toMatchObject({ content: "", error: "skill not found: nope" });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// [D6(a) 第 1 步] 重启后重新加载进内存的 run 的终局判定换源：判据 = 重建 fold 结果
//
// loadAll 从 record 流 fold 出「有 run-settled 帧」这一事实后，经
// noteRebuiltSettlement 注入 core 终局记录注册表——展示派生视图（runSummary）、
// isRunSettled、evictDoneRunsBeyondCap 白名单三处据此判定，不再读聚合 status
// 字段。本节 = 设计 §1.7 第 1 步判据点名的三处行为断言（重启后 done run 不回退
// running / 判终局为真 / 可被淘汰，内存有界）。
// ════════════════════════════════════════════════════════════════════════════

describe("[D6(a) 第 1 步] 重新加载进内存的 run 的终局判定源 = 重建 fold 结果", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-rehydrate-finality-"));
    // 注册表清零（换源后它是 isRunSettled / runSummary 的唯一判源）——防跨用例污染
    setRunEventJournalDirForTest(undefined);
  });

  afterEach(() => {
    setRunEventJournalDirForTest(undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 写 record 流 + v2 注册条目 → loadAll 重建该 run。 */
  async function rebuild(runId: string, lines: string[]): Promise<WorkflowRun> {
    const recordPath = recordPathOf(tmpDir, runId);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, `${lines.join("\n")}\n`, "utf8");
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath)]),
    });
    const loaded = await store.loadAll();
    expect(loaded.map((r) => r.runId)).toEqual([runId]);
    return loaded[0]!;
  }

  it("① 重启后 done run 的 runSummary 仍派生视图 done（展示不回退 running）", async () => {
    const run = await rebuild("wf-rehydrated-done", [settledLine()]);

    const summary = runSummary(run);
    expect(summary.status).toBe("done");
    expect(summary.reason).toBe("completed");
    expect(summary.completedAt).toBeDefined();
  });

  it("② isRunSettled 对重新加载进内存的 done run 为真；无 run-settled 帧的重新加载进内存的 run 为假", async () => {
    const done = await rebuild("wf-rehydrated-settled", [settledLine()]);
    expect(isRunSettled(done)).toBe(true);

    const running = await rebuild("wf-rehydrated-running", [
      JSON.stringify({
        type: "run-created",
        seq: 1,
        ts: Date.now(),
        runId: "wf-rehydrated-running",
        workflowName: "test-script",
        argsSummary: "{}",
        scriptSource: "agent('a')",
      }),
    ]);
    expect(isRunSettled(running)).toBe(false);
    expect(runSummary(running).status).toBe("running");
  });

  it("③ 重新加载进内存的 done run 进入 evictDoneRunsBeyondCap 白名单（runs Map 内存有界性）", async () => {
    const run = await rebuild("wf-rehydrated-evict", [settledLine()]);
    const runs = new Map<string, WorkflowRun>([[run.runId, run]]);

    expect(evictDoneRunsBeyondCap(runs, 0)).toBe(1);
    expect(runs.has(run.runId)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// [subagent-model-switch §6.6①/§7.4] fold 覆盖事件消费用例（P8 第五道防线）：
// record 流写入 model-override 覆盖事件行 → fold 产物（WorkflowRun）meta 含覆盖
// 状态。fold 按事件类型字面量独立分派、core 词表已扩但本 fold 未跟时新事件行被
// 静默跳过 = 覆盖状态丢行——本用例在该回归下确实变红（meta.modelOverride 缺失），
// 是「词表已扩、fold 未跟」丢行风险的唯一快速防线（设计 §3.5 P8 防线清单）。
// ════════════════════════════════════════════════════════════════════════════

describe("fold 覆盖事件消费（model-override → meta.modelOverride 派生视图）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-fold-model-override-"));
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 写 record 流 + v2 注册条目 → loadAll 重建该 run。 */
  async function rebuild(runId: string, lines: string[]): Promise<WorkflowRun> {
    const recordPath = recordPathOf(tmpDir, runId);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, `${lines.join("\n")}\n`, "utf8");
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath)]),
    });
    const loaded = await store.loadAll();
    expect(loaded.map((r) => r.runId)).toEqual([runId]);
    return loaded[0]!;
  }

  it("写入覆盖事件行 → fold 产物 meta.modelOverride 含覆盖状态（fold 未跟时本用例红——P8 丢行防线）", async () => {
    const run = await rebuild("wf-fold-ovr-single", [
      JSON.stringify({
        type: "run-created",
        seq: 1,
        ts: Date.now(),
        runId: "wf-fold-ovr-single",
        workflowName: "test-script",
        argsSummary: "{}",
        scriptSource: "agent('a')",
      }),
      JSON.stringify({
        type: "model-override",
        seq: 2,
        ts: Date.now() + 1_000,
        model: { provider: "b-provider", modelId: "b1" },
        thinkingLevel: "high",
      }),
    ]);

    expect(run.meta.modelOverride).toEqual({
      model: { provider: "b-provider", modelId: "b1" },
      thinkingLevel: "high",
      ts: expect.any(Number),
    });
  });

  it("两条覆盖事件 → 生效值 = 最新一条（覆盖旧覆盖值不叠加，不变量 2）", async () => {
    const run = await rebuild("wf-fold-ovr-latest", [
      JSON.stringify({
        type: "run-created",
        seq: 1,
        ts: Date.now(),
        runId: "wf-fold-ovr-latest",
        workflowName: "test-script",
        argsSummary: "{}",
        scriptSource: "agent('a')",
      }),
      JSON.stringify({
        type: "model-override",
        seq: 2,
        ts: Date.now() + 1_000,
        model: { provider: "b-provider", modelId: "b1" },
      }),
      JSON.stringify({
        type: "model-override",
        seq: 3,
        ts: Date.now() + 2_000,
        model: { provider: "c-provider", modelId: "c1" },
      }),
      JSON.stringify({ type: "run-settled", seq: 4, ts: Date.now() + 3_000, outcome: "done", artifactsDir: "/tmp/wf" }),
    ]);

    expect(run.meta.modelOverride).toEqual({
      model: { provider: "c-provider", modelId: "c1" },
      ts: expect.any(Number),
    });
  });

  it("无覆盖事件 → meta 无 modelOverride 键（缺省不造键）；覆盖帧不干扰 calls/终局折叠", async () => {
    const run = await rebuild("wf-fold-ovr-absent", [
      JSON.stringify({
        type: "run-created",
        seq: 1,
        ts: Date.now(),
        runId: "wf-fold-ovr-absent",
        workflowName: "test-script",
        argsSummary: "{}",
        scriptSource: "agent('a')",
      }),
      JSON.stringify({ type: "run-settled", seq: 2, ts: Date.now() + 1_000, outcome: "done", artifactsDir: "/tmp/wf" }),
    ]);

    expect("modelOverride" in run.meta).toBe(false);
    expect(isRunSettled(run)).toBe(true);
  });
});

// ── 条目终局证明的 status 感知（restore 双装配窗实测回归锚）─────────────────────
//
// WorkflowRecordSettledEntryData.status 词表 = "done" | "interrupted"：收编中断条目
// 与终态条目同 kind "settled"，仅 status 可判别。重建侧以「条目在场」充当终局证明的
// 分支必须按 status 区分——把中断条目当终局证明会把可续跑 run 对全部重建路径
//（托盘冷读 / 后续重启恢复）永久隐藏（实测链：装配 1 收编写中断条目 → 装配 2
// loadAll 误判跳过 → 投影空 → 托盘恢复推送被清屏帧抹掉）。

/** v2 settled 条目夹具（status 由用例给：done = 终局 / interrupted = 暂停态）。 */
function v2SettledEntry(
  runId: string,
  status: "done" | "interrupted",
  extra: Record<string, unknown> = {},
): CustomEntry {
  return {
    type: "custom",
    customType: WORKFLOW_RECORD_CUSTOM_TYPE,
    data: {
      v: WORKFLOW_RECORD_ENTRY_VERSION,
      kind: "settled",
      runId,
      status,
      settledAt: Date.now(),
      callCount: 1,
      usedTokens: 0,
      ...(status === "interrupted" ? { errorCode: "crashed" } : { reason: "completed", outcome: "done" }),
      ...extra,
    },
    id: `seed-v2-settled-${runId}`,
    parentId: null,
    timestamp: new Date().toISOString(),
  };
}

/** run-interrupted 转移帧（收编写点形态，terminal-actions dispatchRunTrigger 同构）。 */
function interruptedLine(seq: number): string {
  return JSON.stringify({
    type: "run-interrupted",
    seq,
    ts: Date.now(),
    errorCode: "crashed",
    reason: "Process killed (kill-9 or crash recovery)",
  });
}

describe("loadAll 条目终局证明 status 感知：interrupted 条目 ≠ 终局证明", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-loadall-status-"));
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    setRunEventJournalDirForTest(undefined);
  });

  it("中断条目 + 流带 run-interrupted 帧（无 run-settled 帧）→ 重建为 interrupted（不跳过，可续跑）", async () => {
    const runId = "wf-status-interrupted";
    const recordPath = recordPathOf(tmpDir, runId);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(
      recordPath,
      [
        JSON.stringify({
          type: "run-created",
          seq: 1,
          ts: Date.now(),
          runId,
          workflowName: "test-script",
          argsSummary: "{}",
          scriptSource: "agent('a')",
        }),
        interruptedLine(2),
      ].join("\n") + "\n",
      "utf8",
    );
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath), v2SettledEntry(runId, "interrupted")]),
    });

    const loaded = await store.loadAll();
    // 核心回归：条目在场不再触发「条目判终局而流无终局帧」跳过——run 必须重建
    expect(loaded.map((r) => r.runId)).toEqual([runId]);
    expect(isRunSettled(loaded[0]!)).toBe(false);
    expect(runSummary(loaded[0]!).status).toBe("interrupted");
  });

  it("终局条目 + 流无 run-settled 帧（残流）→ 跳过不重建（终局证明语义保持）", async () => {
    const runId = "wf-status-terminal-residue";
    const recordPath = recordPathOf(tmpDir, runId);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(
      recordPath,
      `${JSON.stringify({
        type: "run-created",
        seq: 1,
        ts: Date.now(),
        runId,
        workflowName: "test-script",
        argsSummary: "{}",
        scriptSource: "agent('a')",
      })}\n`,
      "utf8",
    );
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath), v2SettledEntry(runId, "done")]),
    });

    const loaded = await store.loadAll();
    expect(loaded).toEqual([]);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("settled entry present but record stream has no run-settled frame"),
    );
  });

  it("流缺失 + 中断条目 → degraded 重建交恢复链（不按终局证明跳过）", async () => {
    const runId = "wf-status-stream-missing";
    const recordPath = recordPathOf(tmpDir, runId);
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath), v2SettledEntry(runId, "interrupted")]),
    });

    const loaded = await store.loadAll();
    expect(loaded.map((r) => r.runId)).toEqual([runId]);
    expect(isRunSettled(loaded[0]!)).toBe(false);
  });

  it("流缺失 + 终局条目 → 跳过（呈现范围归条目读者，语义保持）", async () => {
    const runId = "wf-status-stream-gone-terminal";
    const recordPath = recordPathOf(tmpDir, runId);
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath), v2SettledEntry(runId, "done")]),
    });

    const loaded = await store.loadAll();
    expect(loaded).toEqual([]);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("record stream missing but settled entry present"),
    );
  });

  it("仅中断条目在场不抑制终局条目补写（续跑后终局：条目半边落终局）", async () => {
    const runId = "wf-status-resumed-then-done";
    const recordPath = recordPathOf(tmpDir, runId);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, `${settledLine()}\n`, "utf8");
    const appendEntry = vi.fn();
    const store = new JsonlRunStore({
      runsDir: tmpDir,
      pi: { appendEntry } as unknown as Parameters<typeof JsonlRunStore>[0]["pi"],
      ctx: mkCtx([v2RegisteredEntry(runId, recordPath), v2SettledEntry(runId, "interrupted")]),
    });

    const loaded = await store.loadAll();
    expect(loaded.map((r) => r.runId)).toEqual([runId]);
    expect(isRunSettled(loaded[0]!)).toBe(true);
    // 流终局帧在场而 session 只有陈旧中断条目 → 终局条目必须补写（customType 同 v2 词表）
    expect(appendEntry).toHaveBeenCalledWith(
      WORKFLOW_RECORD_CUSTOM_TYPE,
      expect.objectContaining({ kind: "settled", runId, status: "done" }),
    );
  });
});

// ======== 来源：jsonl-run-store-retention.test.ts ========
// [D1] record 单源存储收敛后 store 侧保留维护面的退役锚。
//
// 旧形态（[W1 / D5]）的「新 run state 文件首写触发维护轮 + abandon 收编接线」
// 随 state 快照删除而整体退役：save = 显式 no-op，store 不再触发任何维护轮；
// abandon 终局化接线（abandonElapsedInterruptedRuns 的 barrel 消费）同步拆除
// （D9 store 侧部分——interrupted 的进入方收敛为 core 崩溃收编与 terminate）。
//
// 保留维护的现行形态：
// - 判定/执行单源在 core runRetentionMaintenanceRound（维护轮入口）；
// - 触发点收敛为 session_start 兜底（session-lifecycle.ts，oncePerProcess 检查）
//   ——其行为断言在 session-lifecycle-merged.test.ts；
// - 旧格式两件套（旧 journal `.events.jsonl` + state 快照 `<runId>.jsonl`）不读、
//   不写、**不主动删**——维护轮对窗外终态旧双源足迹的成对裁剪是既有清理通道的
//   自然结果（D1 历史数据处置③：非新增删除动作，跟随裁决点 7 消亡）；
// - record 流（`.record.jsonl` 新后缀）被 prune 候选枚举结构性排除（filter 用
//   RUN_EVENTS_SUFFIX 单源）——唯一事实源不被旧快照侧裁剪逻辑误删。
//
// mtime/时钟确定性：事件帧 ts 相对 Date.now 构造（天数偏移注入），不依赖写入时序。
function makeSpec(): RunSpec {
  return {
    scriptSource: "module.exports = async () => {};",
    args: {},
    scriptName: "test-script",
    scriptPath: "/tmp/test.js",
    description: "test",
  };
}

function makeRunningRun(runId: string): WorkflowRun {
  const trace = new Trace();
  trace.append({ stepIndex: 0, agent: "worker", task: "do thing", model: "default", status: "pending" });
  return WorkflowRun.reconstruct(runId, makeSpec(), {
    budget: new Budget(),
    calls: new Map(),
    trace,
    errorLogs: [],
  }, { startedAt: new Date().toISOString() });
}

/** runId 形如 lifecycle 生成器（wf-<ts>-<rand>），i 只进 ts 段保证唯一。 */
function runIdAt(i: number): string {
  return `wf-${1719500000000 + i * 1000}-retent`;
}

function stateFile(stateDir: string, runId: string): string {
  return path.join(stateDir, `${runId}.jsonl`);
}

function legacyJournalFile(stateDir: string, runId: string): string {
  return path.join(stateDir, `${runId}.events.jsonl`);
}

function recordFile(stateDir: string, runId: string): string {
  return path.join(stateDir, `${runId}${RUN_EVENTS_SUFFIX}`);
}

function manifestFile(stateDir: string, runId: string): string {
  return path.join(stateDir, `${runId}.json`);
}

/** 「N 天前」的 epoch ms（事件帧 ts 注入用——资格判据锚 = 事件 ts）。 */
function daysAgoMs(days: number): number {
  return Date.now() - days * 86_400_000;
}

/**
 * 预置旧格式终态 run 磁盘足迹（旧 journal + state 快照 + 终局 manifest——历史
 * 遗留两件套的在盘形态，D1 后不读不写不主动删）。
 */
function seedLegacyTerminalRun(stateDir: string, runId: string, createdDaysAgo: number, settledDaysAgo: number, outcome: "done" | "failed" | "cancelled" = "completed"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(legacyJournalFile(stateDir, runId), [
    JSON.stringify({ type: "run-created", ts: daysAgoMs(createdDaysAgo), runId, workflowName: "t", argsSummary: "{}" }),
    JSON.stringify({ type: "run-settled", ts: daysAgoMs(settledDaysAgo), outcome, artifactsDir: "/tmp/artifacts" }),
  ].join("\n") + "\n", "utf8");
  fs.writeFileSync(stateFile(stateDir, runId), `{"runId":"${runId}","stub":true}\n`, "utf8");
  fs.writeFileSync(manifestFile(stateDir, runId), JSON.stringify({ runId, outcome }), "utf8");
}

describe("store 侧保留维护面退役（[D1] record 单源）", () => {
  let tmpDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-retention-"));
    stateDir = path.join(tmpDir);
    delete process.env[STATE_TTL_MS_ENV];
    loggerMock.warn.mockClear();
    loggerMock.debug.mockClear();
  });

  afterEach(() => {
    delete process.env[STATE_TTL_MS_ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("save 零磁盘动作：旧触发点退役——窗外终态旧双源足迹不被 save 触发的维护轮裁剪", async () => {
    process.env[STATE_TTL_MS_ENV] = String(30 * 86_400_000);
    const store = new JsonlRunStore({ runsDir: tmpDir });
    seedLegacyTerminalRun(stateDir, runIdAt(0), 40, 35); // 窗外终态（旧触发点下会被裁——对照组）

    // 冷/热路径多次 save：no-op，不触发维护轮、不产生 state 快照
    await store.save(makeRunningRun(runIdAt(1)));
    await store.save(makeRunningRun(runIdAt(1)));

    // 窗外终态旧双源原样留置（删除通道收敛到维护轮入口 / 裁决点 7 对账清理）
    expect(fs.existsSync(stateFile(stateDir, runIdAt(0)))).toBe(true);
    expect(fs.existsSync(legacyJournalFile(stateDir, runIdAt(0)))).toBe(true);
    // save 不再产生 state 快照（旧 `<runId>.jsonl` 派生视图退役锚）
    expect(fs.existsSync(stateFile(stateDir, runIdAt(1)))).toBe(false);
    await store.dispose();
  });

  it("D9 store 侧接线拆除的机器锚：core barrel 不再导出 abandonElapsedInterruptedRuns（壳侧唯一消费方已拆）", async () => {
    const core = (await import("@zhushanwen/subagent-core")) as unknown as Record<string, unknown>;
    expect(core["abandonElapsedInterruptedRuns"]).toBeUndefined();
  });

  it("glob 外文件与父目录 session JSONL 不被 store 任何动作触碰（零写面推论）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    fs.mkdirSync(stateDir, { recursive: true });
    const bystanders = ["notes.txt", "keep-me.jsonl", "xwf-1719500000000-notwf.jsonl"];
    for (const name of bystanders) fs.writeFileSync(path.join(stateDir, name), "x");
    const sessionFile = path.join(tmpDir, "main-session.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf8");

    await store.save(makeRunningRun(runIdAt(0)));
    await store.flushPendingSaves();

    for (const name of bystanders) {
      expect(fs.existsSync(path.join(stateDir, name))).toBe(true);
    }
    expect(fs.existsSync(sessionFile)).toBe(true);
    await store.dispose();
  });
});

describe("维护轮入口（core 单源）对 run 域目录的行为——session_start 兜底触发点消费方", () => {
  let tmpDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-retention-anchor-"));
    stateDir = path.join(tmpDir);
    delete process.env[STATE_TTL_MS_ENV];
  });

  afterEach(() => {
    delete process.env[STATE_TTL_MS_ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("旧双源窗外终态不获裁剪资格（journal 判据换源后 scan 只认 record 后缀）；record 流不被候选枚举捕获、不误删", async () => {
    process.env[STATE_TTL_MS_ENV] = String(30 * 86_400_000);
    // 旧格式窗外终态：prune 资格 = journal run-settled 帧 fold（D5 判据①）——
    // journal scan 经 RUN_EVENTS_SUFFIX 单源只认 record 后缀后，旧 journal
    // 不进判定路径（空流 = 非终态 = 不获资格）——旧两件套「不读不写不主动删」
    //（D1 历史数据处置）在保留通道的自然成立形态，留置原地。
    seedLegacyTerminalRun(stateDir, runIdAt(0), 40, 35);
    // 新形态 record 流（窗外终态帧）：快照候选锚（<runId>.jsonl）不存在 → 不进
    // 候选枚举；即使在盘也被 journal 后缀 filter 结构性排除——唯一事实源不被旧
    // 快照侧裁剪逻辑误删（其清理资格归 u1a prune fold 判据换源后的新判据）
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(recordFile(stateDir, runIdAt(1)), [
      JSON.stringify({ type: "run-created", ts: daysAgoMs(40), runId: runIdAt(1), workflowName: "t", argsSummary: "{}" }),
      JSON.stringify({ type: "run-settled", ts: daysAgoMs(35), outcome: "done", artifactsDir: "/tmp/artifacts" }),
    ].join("\n") + "\n", "utf8");

    await runRetentionMaintenanceRound(
      { stateDir },
      {},
      {
        warn: (msg) => loggerMock.warn(msg),
        debug: (msg) => loggerMock.debug(msg),
        toMsg: (err: unknown) => String(err),
      },
    );

    // 旧双源：整轮零删除（不获资格），留置原地
    expect(fs.existsSync(stateFile(stateDir, runIdAt(0)))).toBe(true);
    expect(fs.existsSync(legacyJournalFile(stateDir, runIdAt(0)))).toBe(true);
    expect(fs.existsSync(manifestFile(stateDir, runIdAt(0)))).toBe(true);
    // record 流：零触碰
    expect(fs.existsSync(recordFile(stateDir, runIdAt(1)))).toBe(true);
  });
});

// ======== 来源：jsonl-run-store-runid-whitelist.test.ts ========
/**
 * runId 形态白名单（recordPathFor 路径穿越防线）行为锚。
 *
 * 背景：runId 是 LLM 工具参数面的自由字符串（workflow_control status/resume 直传），
 * 会被拼进 record 流路径（recordPathFor/stateFilePath）——无形态校验时，含路径分隔符
 * 或 `..` 的入参在 join 后逃逸出 runs 目录（读任意文件 + 借 status「settled-evicted
 * vs not found」两文案分叉做文件存在性探测）。
 *
 * 锁定的语义：
 * 1. **isWorkflowRunId 判据**：生产 runId 唯一来源 = core generateRunId
 *    （`wf-<毫秒>-<base36>`）及其同字符集变体放行；路径分隔符 / `..` / 空串 /
 *    首尾非字母数字拒绝（与 session 域 isPiSessionId 同族惯例：首尾字母数字锚定）；
 * 2. **stateFilePath tripwire**：非法 runId fail-fast throw（path traversal
 *    blocked），磁盘零副作用、永不产出 runs 目录外的路径；
 * 3. **settledRecordOf 降级**：非法 runId → miss（undefined）+ warn 留证——通知链
 *    降级语义不崩（生产调用方只传 run.runId，本用例锁定的是防御面的行为形状）；
 * 4. **合法 runId 回归锚**：白名单不改变合法 id 的路径推导（runsDir 内 join + 后缀在位）。
 */
// （原文件级 tmpDir 夹具 hook 下沉进本来源两个 describe——hook 体逐字保留，两 describe 均按原每用例 mkdtemp 节奏执行）
describe("isWorkflowRunId 形态白名单（布尔判定）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-runid-whitelist-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.restoreAllMocks();
  });
  it.each([
    "wf-1719500000000-a1b2c3", // generateRunId 实际产出形态（wf-<毫秒>-<base36>）
    "rfl-e2e-1760000000000-123456", // e2e driver 变体（同字符集）
    "wf_1", // 下划线在白名单字符集内
    "w", // 单字符（首尾锚定的可满足最短形态）
  ])("放行：%j", (runId) => {
    expect(isWorkflowRunId(runId)).toBe(true);
  });

  it.each([
    "", // 空串
    "..", // 纯 dots
    "../evil", // 路径分隔符 + ..
    "a/b", // posix 分隔符
    "a\\b", // windows 分隔符
    "a..b", // 内嵌 dots（字符集不含 '.'，自然拒绝）
    "-abc", // 首字符非字母数字
    "abc-", // 尾字符非字母数字
    "wf 1", // 空格
    "wf:1", // 冒号（isPiSessionId 同族禁用字符）
  ])("拒绝：%j", (runId) => {
    expect(isWorkflowRunId(runId)).toBe(false);
  });
});

describe("recordPathFor 路径穿越防线（fail-fast tripwire）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-runid-whitelist-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.restoreAllMocks();
  });
  it("stateFilePath 非法 runId → throw（path traversal blocked），磁盘零副作用", () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    expect(() => store.stateFilePath("../evil")).toThrow(/path traversal blocked/);
    // runsDir 内不因拒绝而产生任何文件（拒绝发生在路径构造前）
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it("settledRecordOf 非法 runId → miss（undefined，通知链降级语义不崩）+ warn 留证", () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    expect(store.settledRecordOf("../evil")).toBeUndefined();
    // 诊断留证可归因（非静默——对齐该 catch 面对非 ENOENT 错误的既有语义）
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain("record stream read failed");
  });

  it("合法 runId 路径推导不变（回归锚：runsDir 内 join + .record.jsonl 后缀在位）", () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    expect(store.stateFilePath("wf-1719500000000-a1b2c3")).toBe(
      path.join(tmpDir, "wf-1719500000000-a1b2c3.record.jsonl"),
    );
  });
});

// ======== 来源：jsonl-run-store-settled-routing.test.ts ========
/**
 * [D1] 壳 store 判终局唯一判法（record fold）行为锚。
 *
 * 锁定的语义（设计 workflow-run-resume-revision 目标 2「判读单一」）：
 * 1. **终局判定单源**：settledRecordOf 只读 record 流 run-settled 帧（fold 尾向
 *    扫描）——无第二判据（state 快照已删，条目不参与终局判读）；
 * 2. **流不在场 = 未终局**（undefined，ENOENT 静默 miss——正常形态）；
 * 3. **流损坏 = 保守 miss + warn**（通知链不是恢复面；恢复面的拒绝语义在
 *    loadAll，见 record-mode 场景 18 用例）;
 * 4. **零快照写面**：save（终局前后）不产生任何 state 投影文件——磁盘上唯一
 *    持久件 = record 流；
 * 5. **成员结算明细随帧透传**（[subagent-observability §3.3.8]）：帧含
 *    failedMembers/partialMembers → settledRecordOf 逐字段保留——映射经 core
 *    settlementRecordOfRunSettledFrame 单源，与 noteRebuiltSettlement 注册表
 *    读者形状归一。
 */
describe("壳 store 判终局唯一判法（[D1] record fold）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-settled-routing-"));
    loggerMock.warn.mockClear();
    loggerMock.debug.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.restoreAllMocks();
  });

  function makeRun(runId: string): WorkflowRun {
    return WorkflowRun.reconstruct(
      runId,
      { scriptSource: "agent('x')", args: {}, scriptName: "sig-wf", scriptPath: "/tmp/x.js" },
      {
          budget: new Budget(),
        calls: new Map(),
        trace: new Trace(),
        errorLogs: [],
      },
      { startedAt: new Date().toISOString() },
    );
  }

  function recordPath(runId: string): string {
    return path.join(tmpDir, `${runId}${RUN_EVENTS_SUFFIX}`);
  }

  function appendRecordLine(runId: string, event: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(recordPath(runId)), { recursive: true });
    fs.appendFileSync(recordPath(runId), `${JSON.stringify(event)}\n`, "utf8");
  }
  it("record 流 run-settled 帧 → settledRecordOf 载荷直取（outcome/errorCode/reason/settledAt）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    const ts = Date.now() - 1000;
    appendRecordLine("wf-route-settled", {
      type: "run-settled",
      seq: 4,
      ts,
      outcome: "failed",
      errorCode: "budget_limited",
      reason: "budget exhausted",
      artifactsDir: tmpDir,
    });

    expect(store.settledRecordOf("wf-route-settled")).toEqual({
      outcome: "failed",
      errorCode: "budget_limited",
      reason: "budget exhausted",
      settledAt: ts,
    });
    await store.dispose();
  });

  it("成员结算明细保字段：run-settled 帧含 failedMembers/partialMembers → settledRecordOf 透传（[subagent-observability §3.3.8]）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    const ts = Date.now() - 500;
    appendRecordLine("wf-route-members", {
      type: "run-settled",
      seq: 5,
      ts,
      outcome: "partially_succeeded",
      reason: "member deliverables partially satisfied",
      artifactsDir: tmpDir,
      failedMembers: [{ taskIndex: 1, cause: "provider.rate_limited" }],
      partialMembers: [{ taskIndex: 2, missing: ["report.md"] }],
    });

    expect(store.settledRecordOf("wf-route-members")).toEqual({
      outcome: "partially_succeeded",
      reason: "member deliverables partially satisfied",
      settledAt: ts,
      failedMembers: [{ taskIndex: 1, cause: "provider.rate_limited" }],
      partialMembers: [{ taskIndex: 2, missing: ["report.md"] }],
    });
    await store.dispose();
  });

  it("流不在场 / 流无 settled 帧 → undefined（未终局，零 warn——正常形态）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    expect(store.settledRecordOf("wf-route-missing")).toBeUndefined();
    // 在场但无终局帧：running run 的 record 流
    appendRecordLine("wf-route-running", { type: "run-created", seq: 1, ts: Date.now(), runId: "wf-route-running", workflowName: "t", argsSummary: "{}" });
    expect(store.settledRecordOf("wf-route-running")).toBeUndefined();
    expect(loggerMock.warn).not.toHaveBeenCalled();
    await store.dispose();
  });

  it("流损坏 → 保守 miss + warn 留证（通知链降级；恢复面拒绝语义在 loadAll）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    fs.mkdirSync(path.dirname(recordPath("wf-route-broken")), { recursive: true });
    fs.writeFileSync(recordPath("wf-route-broken"), "{not-json\n", "utf8");

    expect(store.settledRecordOf("wf-route-broken")).toBeUndefined();
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain("record stream read failed");
    await store.dispose();
  });

  it("零快照写面：终局前后 save 均不产生 state 投影文件（磁盘唯一持久件 = record 流）", async () => {
    const store = new JsonlRunStore({ runsDir: tmpDir });
    const run = makeRun("wf-route-nosnap");

    await store.save(run); // running
    appendRecordLine(run.runId, { type: "run-settled", seq: 1, ts: Date.now(), outcome: "completed", artifactsDir: tmpDir });
    await store.save(run); // 终局后再 save

    const stateDirFiles = fs.readdirSync(path.join(tmpDir));
    expect(stateDirFiles).toEqual([`${run.runId}${RUN_EVENTS_SUFFIX}`]); // 无 <runId>.jsonl
    // stateFilePath 指向 record 流（唯一持久件指针）
    expect(store.stateFilePath(run.runId)).toBe(recordPath(run.runId));
    await store.dispose();
  });
});
