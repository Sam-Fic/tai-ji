// src/execution/registry-reconcile/reconcile-sweep-settlement.test.ts
//
// sweep 判据源 = 新域 workflow run log 终局证据（findRunSettlementEvidence 判定核）。验证：
//   - run.settled 事件 → 补注销（reason 经 outcome 派生）；幂等（二次 sweep 差集消失）
//   - 保守侧矩阵（误注销为零）：非终态 / 坏链 / 缺文件 → 一律 running 挂着不处理
//   - 非合法 workflow runId（旧 pending 注册）→ missing（视同终态补注销，reason=expired）
//   - findRunSettlementEvidence 判定核直测（outcome 全词表 / 损坏 warn / 缺文件保守）
//
// 真实判定核判据 + 真实 session 文件读写 + runReconcileSweep 本体——判据不 mock；
// appendEntry 注入与 pi 同构（同步追加 JSONL 行到 session 文件）。写删目标全部
// mkdtempSync 自建自删（禁触真实数据目录纪律）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mapReasonToStatus } from "@zhushanwen/extension-protocol";

import type { LogLevel } from "../../core/logger.ts";
import { configureCore, resetCoreForTests, type HostServices } from "../../core/host-services.ts";
import { findRunSettlementEvidence } from "../persistence/run-state-evidence.ts";
import { workflowRunMainSessionId } from "../persistence/run-event-log.ts";
import { RunLogWriter, type PendingRunLogEvent } from "../../workflow/persistence/run-log-store.ts";
import { runReconcileSweep, type ReconcileSweepDeps } from "./reconcile-sweep.ts";
import { settlementEvidenceToRunState } from "./sweep-binding.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-v4-sweep-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

/** <sessionDir>/workflow-state 布局（与 pi 壳 run log 落盘布局同源）。 */
function stateDirOf(): string {
  return path.join(tmpDir, "workflow-state");
}

/** 追加 pending:register 行进 session 文件（JSONL，与 pi appendEntry 行形态同构；多条共存）。 */
function writeRegisterEntry(id: string): void {
  fs.appendFileSync(
    path.join(tmpDir, "session.jsonl"),
    `${JSON.stringify({ customType: "pending:register", data: { id, type: "workflow" } })}\n`,
    "utf8",
  );
}

/** 读 session 文件的 unregister data 行（幂等/落盘断言用）。 */
function readUnregisterEntries(): Array<{ id?: unknown; reason?: unknown; status?: unknown }> {
  const content = fs.readFileSync(path.join(tmpDir, "session.jsonl"), "utf8");
  return content
    .split("\n")
    .filter((l) => l.includes('"pending:unregister"'))
    .map((l) => (JSON.parse(l) as { data: { id?: unknown; reason?: unknown; status?: unknown } }).data);
}

/** 在 stateDir 落一个新域 workflow run log（run.created 起头 + 追加事件）。 */
function seedRunLog(
  runId: string,
  extra: PendingRunLogEvent[] = [],
  dir: string = stateDirOf(),
  mainSessionId = "sid-sweep",
): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${runId}.jsonl`);
  const writer = new RunLogWriter(p, 1);
  writer.append({
    type: "run.created",
    runId,
    mainSessionId,
    owner: { pid: process.pid },
    spec: { scriptSource: 'log("x");', args: {}, workspace: "/tmp" },
  });
  for (const event of extra) writer.append(event);
  writer.close();
  return p;
}

/** sweep 装配：真实判定核判据 + 与 pi 同构的 appendEntry（追加进 session 文件并记录调用）。
 * lookupRecordState 不会被 workflow 条目命中——挂 throw 哨兵。 */
function assembleSweep(): { deps: ReconcileSweepDeps; unregisterAppends: unknown[] } {
  const unregisterAppends: unknown[] = [];
  const deps: ReconcileSweepDeps = {
    sessionFile: path.join(tmpDir, "session.jsonl"),
    lookupRecordState: vi.fn(() => {
      throw new Error("subagent 判据不应被 workflow 条目命中");
    }),
    lookupWorkflowRunState: (runId) =>
      settlementEvidenceToRunState(findRunSettlementEvidence(stateDirOf(), runId)),
    appendEntry: (customType, data) => {
      if (customType === "pending:unregister") unregisterAppends.push(data);
      fs.appendFileSync(
        path.join(tmpDir, "session.jsonl"),
        `${JSON.stringify({ customType, data })}\n`,
        "utf8",
      );
    },
  };
  return { deps, unregisterAppends };
}

describe("[sweep] 判据源 = workflow run log 终局证据（真实判定核判据）", () => {
  it("运行日志 run.settled 事件 → 补注销，reason 经 outcome 派生", async () => {
    const runId = "wf-17000000-0000-4000-8000-000000000001";
    writeRegisterEntry(runId);
    seedRunLog(runId, [{ type: "run.settled", outcome: "completed" }]);
    const { deps, unregisterAppends } = assembleSweep();

    const result = runReconcileSweep(deps);

    expect(result.reconciled).toEqual([runId]);
    expect(unregisterAppends).toHaveLength(1);
    expect(unregisterAppends[0]).toEqual({
      id: runId,
      reason: "completed",
      status: mapReasonToStatus("completed"),
    });
  });

  it("幂等：补注销 entry 落盘后二次 sweep 差集消失，不重复追加", async () => {
    const runId = "wf-17000000-0000-4000-8000-000000000002";
    writeRegisterEntry(runId);
    seedRunLog(runId, [{ type: "run.settled", outcome: "completed" }]);
    const { deps } = assembleSweep();

    const first = runReconcileSweep(deps);
    expect(first.reconciled).toEqual([runId]);
    const second = runReconcileSweep(deps);
    expect(second.reconciled).toEqual([]);
    expect(readUnregisterEntries()).toHaveLength(1);
  });

  it("保守侧矩阵（误注销为零）：非终态 / 坏链 / 缺文件 → 全部按活跃挂着不处理，零补注销", async () => {
    // 形态 a：运行日志存在但无 run.settled 事件（run 真未终局）
    const liveRunId = "wf-17000000-0000-4000-8000-000000000003";
    writeRegisterEntry(liveRunId);
    seedRunLog(liveRunId, [{ type: "run.interrupted", reason: "user_stop" }]);
    // 形态 b：坏链——首事件损坏（读写面硬拒 → 判定核保守按 running）
    const brokenRunId = "wf-17000000-0000-4000-8000-000000000004";
    writeRegisterEntry(brokenRunId);
    fs.mkdirSync(stateDirOf(), { recursive: true });
    fs.writeFileSync(path.join(stateDirOf(), `${brokenRunId}.jsonl`), "{broken\n", "utf8");
    // 形态 c：运行日志缺失（读面时机窗口 / 路径装配差异——wf2 保守按 running）
    const missingRunId = "wf-17000000-0000-4000-8000-000000000005";
    writeRegisterEntry(missingRunId);

    const { deps, unregisterAppends } = assembleSweep();
    const result = runReconcileSweep(deps);

    expect(result.reconciled).toEqual([]);
    expect(result.skippedActive).toEqual(
      expect.arrayContaining([liveRunId, brokenRunId, missingRunId]),
    );
    expect(unregisterAppends).toHaveLength(0);
  });

  it("非合法 workflow runId（旧 pending 注册）→ missing，视同终态补注销（reason=expired）", async () => {
    // 只写 register、不落任何证据文件（死亡窗口残留形态）
    writeRegisterEntry("wf-legacy-gone");
    const { deps, unregisterAppends } = assembleSweep();

    const result = runReconcileSweep(deps);

    expect(result.reconciled).toEqual(["wf-legacy-gone"]);
    expect(unregisterAppends[0]).toMatchObject({ id: "wf-legacy-gone", reason: "expired" });
  });
});

// ============================================================
// findRunSettlementEvidence 直测（判定矩阵逐分支行为锁）
// ============================================================

describe("[U1 判定核] findRunSettlementEvidence 直测（矩阵逐分支）", () => {
  // warn 断言范围：configureCore 注入 log spy（内层 hooks 与外层 tmpDir 生命周期
  // 组合——内层 afterEach 先于外层执行，resetCoreForTests 不影响外层 rmSync）。
  let logSpy: ReturnType<
    typeof vi.fn<(level: LogLevel, component: string, message: string, data?: unknown) => void>
  >;

  beforeEach(() => {
    resetCoreForTests();
    logSpy = vi.fn((_level: LogLevel, _component: string, _message: string, _data?: unknown) => {});
    const host: HostServices = {
      dataRoot: () => tmpDir,
      log: logSpy,
    };
    configureCore(host);
  });

  afterEach(() => {
    resetCoreForTests();
  });

  function warnMessages(): string[] {
    return logSpy.mock.calls.filter((c) => c[0] === "warn").map((c) => String(c[2]));
  }

  it("运行日志 run.settled 事件 → terminal，reason 经 outcome 全词表派生", () => {
    const doneId = "wf-17000000-0000-4000-8000-000000000011";
    const cancelId = "wf-17000000-0000-4000-8000-000000000012";
    const failedId = "wf-17000000-0000-4000-8000-000000000014";
    seedRunLog(doneId, [{ type: "run.settled", outcome: "completed" }]);
    seedRunLog(cancelId, [{ type: "run.settled", outcome: "cancelled" }]);
    seedRunLog(failedId, [{ type: "run.settled", outcome: "failed" }]);

    expect(findRunSettlementEvidence(stateDirOf(), doneId)).toEqual({ kind: "terminal", reason: "completed" });
    expect(findRunSettlementEvidence(stateDirOf(), cancelId)).toEqual({ kind: "terminal", reason: "aborted" });
    expect(findRunSettlementEvidence(stateDirOf(), failedId)).toEqual({ kind: "terminal", reason: "failed" });
  });

  it("运行日志存在但无 run.settled 事件 → running（保守活跃，零 warn）", () => {
    const liveId = "wf-17000000-0000-4000-8000-000000000021";
    seedRunLog(liveId, [{ type: "run.interrupted", reason: "user_stop" }]);

    expect(findRunSettlementEvidence(stateDirOf(), liveId)).toEqual({ kind: "running" });
    expect(warnMessages()).toHaveLength(0);
  });

  it("workflow 运行日志缺失 → running（保守活跃，不误判 missing 注销 pending）", () => {
    expect(findRunSettlementEvidence(stateDirOf(), "wf-17000000-0000-4000-8000-000000000099")).toEqual({
      kind: "running",
    });
  });

  it("非合法 workflow runId → missing", () => {
    expect(findRunSettlementEvidence(stateDirOf(), "wf-legacy-gone")).toEqual({ kind: "missing" });
  });

  it("运行日志损坏（硬拒）→ running + warn 留证（宁挂着不处理不误注销）", () => {
    const corruptId = "wf-17000000-0000-4000-8000-000000000031";
    fs.mkdirSync(stateDirOf(), { recursive: true });
    fs.writeFileSync(path.join(stateDirOf(), `${corruptId}.jsonl`), "{broken\n", "utf8");
    expect(findRunSettlementEvidence(stateDirOf(), corruptId)).toEqual({ kind: "running" });
    expect(warnMessages()).toHaveLength(1);
    expect(warnMessages()[0]).toContain("workflow run log read failed");
    expect(warnMessages()[0]).toContain(corruptId);
  });
});

describe("workflowRunMainSessionId（run 归属会话档位解析锚）", () => {
  const runId = "wf-17000000-0000-4000-8000-0000000000a1";

  it("进程锚目录未绑定时经 session 存储树扫描命中 run.created.mainSessionId，拒绝旧格式 runId", async () => {
    const ownerSid = "owner-session-1";
    seedRunLog(
      runId,
      [],
      path.join(tmpDir, "ext-sessions", ownerSid, "workflow", "runs"),
      ownerSid,
    );
    expect(await workflowRunMainSessionId(runId, tmpDir)).toBe(ownerSid);
    expect(await workflowRunMainSessionId("wf2-legacy", tmpDir)).toBeUndefined();
    expect(
      await workflowRunMainSessionId("wf-17000000-0000-4000-8000-0000000000a2", tmpDir),
    ).toBeUndefined();
  });
});

describe("[subagent-observability §3.3.11④] terminal 判据缺省方向（settlementReason 缺失不产假成功）", () => {
  it("terminal 判据 settlementReason 缺失（类型合法输入，守卫演化防线）→ 缺省 reason = no_result，不产 completed 假成功", () => {
    fs.appendFileSync(
      path.join(tmpDir, "session.jsonl"),
      `${JSON.stringify({ customType: "pending:register", data: { id: "bg-no-reason", type: "subagent" } })}\n`,
      "utf8",
    );
    const unregisterAppends: unknown[] = [];
    const result = runReconcileSweep({
      sessionFile: path.join(tmpDir, "session.jsonl"),
      // SupervisedRecordState.terminal 分支类型层允许 settlementReason undefined——生产
      // 判据 isLegacyClosedSettled 守卫其非空（现状不可达），本断言钉住守卫放宽 /
      // 新构造点接入时的缺省方向：无事实可依 → no_result，非 completed。
      lookupRecordState: () => ({ terminal: true, settlementReason: undefined }),
      appendEntry: (customType, data) => {
        if (customType === "pending:unregister") unregisterAppends.push(data);
      },
    });

    expect(result.reconciled).toEqual(["bg-no-reason"]);
    expect(unregisterAppends[0]).toEqual({
      id: "bg-no-reason",
      reason: "no_result",
      status: mapReasonToStatus("no_result"),
    });
  });
});
