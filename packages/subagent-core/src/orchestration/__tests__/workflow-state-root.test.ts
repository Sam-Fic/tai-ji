// src/execution/__tests__/workflow-state-root.test.ts
//
// [session-store-layout-inversion D2/D3] workflow 域 run 状态读侧装配同源布局测试。
//
// 背景（装配错位事故面）：对账 sweep 曾用缺省根读 workflow run state，而 pi 宿主真实
// 落盘 = JsonlRunStore 的 run 记录目录——两目录生产不相交 → 判据恒 missing →
// sweep 按终态补注销**活跃 run**。修复后装配点以 mainSessionId 为分区键解析目录
// （execution/workflow-state-root.ts 的 resolvePiWorkflowRunsDir，壳侧
// session-lifecycle 的 resolveWorkflowRunsDir 薄消费同一单源）。
//
// 本套件用 mkdtemp 真实目录布局（非 mock fs）证明四件事：
//   ① resolvePiWorkflowRunsDir 落 session 存储树 `<root>/<rootSid>/workflow/runs/`
//      （布局单源 = shared getSessionWorkflowRunsDir）；
//   ② 非法 sid（路径穿越形态）被同域校验拒绝（fail-fast，不落到树外）；
//   ③ findRunSettlementEvidence(stateDir, runId)（[W2/V1 D6] 判据源改接
//      运行日志/manifest 终态证据）在真实布局命中 running/终态/missing；
//   ④ sweep 装配链（runPendingReconcileSweepForService，binding 注入 mainSessionId）
//      端到端：running run 不补注销（修复前被误注销的事故方向）、终态 run 补注销。
//
// 写删目标全部 mkdtempSync 自建自删（禁触真实数据目录纪律）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findRunSettlementEvidence } from "../../execution/persistence/run-state-evidence.ts";
import {
  RunLogWriter,
  workflowRunLogPathIn,
  type PendingEvent,
} from "../../workflow2/storage/run-log-store.ts";
import { SubagentStore } from "../../execution/persistence/subagent-store.ts";
import { runPendingReconcileSweepForService } from "../../execution/registry-reconcile/sweep-binding.ts";
import type { ReconcileSweepBinding } from "../../execution/registry-reconcile/sweep-binding.ts";
import {
  resolvePiWorkflowRunsDir,
  setPiWorkflowMainSessionId,
  clearPiWorkflowMainSessionId,
  listWorkflowRunsDirs,
} from "../../execution/assembly/workflow-state-root.ts";

let tmpDir: string;
/** 合法 sid fixture（树内分区键；形态须过 shared isPiSessionId）。 */
const SID = "sid-wf-state-root";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-state-root-"));
});

afterEach(() => {
  clearPiWorkflowMainSessionId();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("resolvePiWorkflowRunsDir（session 存储树 runs 目录单源）", () => {
  it("显式 sid → <root>/<rootSid>/workflow/runs/（dataDir 注入）", () => {
    expect(resolvePiWorkflowRunsDir(SID, tmpDir)).toBe(
      path.join(tmpDir, "ext-sessions", SID, "workflow", "runs"),
    );
  });

  it("进程级锚（无参形态）→ 同一目录（晚绑定：initSession 绑定后写侧/读侧同源）", () => {
    setPiWorkflowMainSessionId(SID);
    expect(resolvePiWorkflowRunsDir(undefined, tmpDir)).toBe(
      path.join(tmpDir, "ext-sessions", SID, "workflow", "runs"),
    );
  });

  it("进程级锚未绑定 → fail-fast（静默回落固定目录会让 run 记录落到非归属会话树上）", () => {
    expect(() => resolvePiWorkflowRunsDir()).toThrow(/no mainSessionId bound/);
  });

  it("非法 sid（路径穿越形态）→ 同域校验 throw", () => {
    expect(() => resolvePiWorkflowRunsDir("../escape", tmpDir)).toThrow(/invalid sessionId/);
    expect(() => resolvePiWorkflowRunsDir("btw:sid-1", tmpDir)).toThrow(/invalid sessionId/);
  });
});

describe("listWorkflowRunsDirs（孤儿对账 / 维护轮的触发面枚举）", () => {
  it("枚举存储树一级合法 sid 目录的 runs 目录，非 sid 形态目录跳过（D7 树内遍历规约）", async () => {
    const root = path.join(tmpDir, "ext-sessions");
    fs.mkdirSync(path.join(root, SID, "workflow", "runs"), { recursive: true });
    fs.mkdirSync(path.join(root, "sid-other", "workflow", "runs"), { recursive: true });
    fs.mkdirSync(path.join(root, "not-a-session-id!"), { recursive: true }); // 非 sid 形态
    fs.writeFileSync(path.join(root, "stray-file.txt"), "x", "utf8"); // 非目录
    const dirs = await listWorkflowRunsDirs(tmpDir);
    expect(dirs.sort()).toEqual(
      [
        path.join(root, SID, "workflow", "runs"),
        path.join(root, "sid-other", "workflow", "runs"),
      ].sort(),
    );
  });

  it("树根不存在（从未落盘）→ 空数组（ENOENT = 正常空态，不抛）", async () => {
    expect(await listWorkflowRunsDirs(tmpDir)).toEqual([]);
  });
});

/** 在 runs 目录落一个 wf2 run log（run.created 起头 + 可选追加事件）。 */
async function seedWf2RunLogIn(
  stateDir: string,
  runId: string,
  extra: PendingEvent[] = [],
): Promise<void> {
  const path = workflowRunLogPathIn(stateDir, runId);
  const writer = new RunLogWriter(path, 1);
  await writer.append({
    type: "run.created",
    runId,
    mainSessionId: SID,
    workflowName: "test-script",
    displayScriptPath: "/tmp/test-script.js",
    scriptSource: 'log("x");',
    args: {},
  });
  for (const event of extra) await writer.append(event);
  await writer.flush();
}

describe("findRunSettlementEvidence(stateDir) × workflow2 run log 布局（读侧判据）", () => {
  it("真实布局命中：run.created 运行中 → running；run.settled → terminal+派生 reason；wf2 缺文件保守 running；非 wf2 → missing", async () => {
    const stateDir = path.join(tmpDir, "ext-sessions", SID, "workflow", "runs");
    const liveRunId = "wf2-1700000000000-000000000001";
    const doneRunId = "wf2-1700000000000-000000000002";
    await seedWf2RunLogIn(stateDir, liveRunId);
    await seedWf2RunLogIn(stateDir, doneRunId, [{ type: "run.settled", outcome: "done" }]);

    expect(findRunSettlementEvidence(stateDir, liveRunId)).toEqual({ kind: "running" });
    expect(findRunSettlementEvidence(stateDir, doneRunId)).toEqual({ kind: "terminal", reason: "completed" });
    expect(findRunSettlementEvidence(stateDir, "wf2-1700000000000-000000000003")).toEqual({ kind: "running" });
    expect(findRunSettlementEvidence(stateDir, "wf-never")).toEqual({ kind: "missing" });
    expect(fs.existsSync(workflowRunLogPathIn(stateDir, liveRunId))).toBe(true);
  });
});

describe("sweep 装配链端到端（runPendingReconcileSweepForService × 真实布局）", () => {
  /**
   * 装配 harness：binding 注入 mainSessionId（生产装配点 = SubagentService 的
   * baselines deps 回调，initSession 后 mainSessionId 即就位），run state 判据直接
   * 读解析出的目录——证明「生产装配点读的目录 = run state 真实落盘目录」（同源布局
   * 闭环）。
   */
  function setupSweep(): { runsDir: string } {
    // sweep 装配点经 resolvePiWorkflowRunsDir(mainSessionId)（无 dataDir 入参）解析
    // 目录——数据根经 env 注入，与生产链（ENV_WHITELIST_PREFIXES 注入 pi 进程）同形态。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", tmpDir);
    const runsDir = resolvePiWorkflowRunsDir(SID);
    expect(runsDir).toBe(path.join(tmpDir, "ext-sessions", SID, "workflow", "runs"));
    return { runsDir };
  }

  async function seedRunLogIn(dir: string, runId: string, settled?: { outcome: "done" | "failed" | "cancelled" }): Promise<void> {
    await seedWf2RunLogIn(
      dir,
      runId,
      settled !== undefined ? [{ type: "run.settled", outcome: settled.outcome }] : [],
    );
  }

  function makeBinding(sessionFile: string, appended: Array<{ customType: string; data: unknown }>): ReconcileSweepBinding {
    return {
      getStore: () => new SubagentStore(() => path.join(tmpDir, "records")),
      getPi: () =>
        ({
          appendEntry: (type: string, data: unknown) => appended.push({ customType: type, data }),
          events: { emit: vi.fn() },
          sendMessage: vi.fn(),
        }) as unknown as NonNullable<ReturnType<ReconcileSweepBinding["getPi"]>>,
      getMainSessionFile: () => sessionFile,
      getMainSessionId: () => SID,
    };
  }

  function writeRegister(sessionFile: string, id: string): void {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({ customType: "pending:register", data: { id, type: "workflow", name: id } }) + "\n",
      "utf-8",
    );
  }

  it("活跃 workflow run（运行日志在盘无终局事件）→ sweep 不补注销（修复前被误注销）", async () => {
    const { runsDir } = setupSweep();
    const runId = "wf2-1700000000000-000000000011";
    await seedRunLogIn(runsDir, runId);

    const sessionFile = path.join(tmpDir, "agent", "main-session.jsonl");
    writeRegister(sessionFile, runId);
    const appended: Array<{ customType: string; data: unknown }> = [];
    runPendingReconcileSweepForService(makeBinding(sessionFile, appended), false);
    expect(appended).toHaveLength(0); // 活跃 run 不注销——事故方向的回归钉
  });

  it("终态 workflow run（运行日志 run.settled 事件在盘）→ sweep 补注销（reason 经联合派生）", async () => {
    const { runsDir } = setupSweep();
    const runId = "wf2-1700000000000-000000000012";
    await seedRunLogIn(runsDir, runId, { outcome: "done" });

    const sessionFile = path.join(tmpDir, "agent", "main-session.jsonl");
    writeRegister(sessionFile, runId);
    const appended: Array<{ customType: string; data: unknown }> = [];
    runPendingReconcileSweepForService(makeBinding(sessionFile, appended), false);
    expect(appended).toEqual([
      { customType: "pending:unregister", data: { id: runId, reason: "completed", status: "completed" } },
    ]);
  });
});
