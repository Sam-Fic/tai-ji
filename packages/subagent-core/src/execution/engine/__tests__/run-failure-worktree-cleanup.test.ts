// run-failure-worktree-cleanup.test.ts —— [W3 契约变更⑤] run 期失败清理前置副作用的
// 链路锚定单测。
//
// 设计权威源：docs/architecture/subagent-engine-protocolization.md §3.3 能力位段（manifest
// 多声明 → initialize 发现 → engine_capability_mismatch 该 run 失败 + record 标 failed
// + **清理 run 前已建的前置副作用**）；impl-plan §2.3 契约变更⑤。
//
// 链路事实（2026-09-09 grep/read 实测，W3 以测试锚定防后续单元破坏）：
//   executeViaEngine（worktree 创建，record.worktreeHandle 绑定）
//     → kickOffEngineRun（已删）→ runEngineTask（已删）catch（engine.run prepare
//       期 reject，含协议握手 engine_capability_mismatch 形态；该中段随 one-shot
//       engine-run 编排收缩删除，现行 catch 面 = kickOffChatRound 主干）
//     → finalizeFailed（CAS trySettleLegacyClosed 抢到锁）
//     → finalizeRecord → doFinalizeRecord Step 3b cleanupWorktreeIfBound
//     → worktreeManager.cleanup(record.worktreeHandle)。
//   前置副作用唯一实体 = worktree（并发池槽在 kickOffChatRound finally 自回收；journal
//   是宿主②级数据源不清理）。本文件直接锚定执行体 doFinalizeRecord 的 worktree 清理
//   行为——subagent-service.finalizeFailed 的 JSDoc 为链路登记处。

import { describe, expect, it, vi } from "vitest";

import { doFinalizeRecord, type FinalizeDeps } from "../../persistence/finalize-record.ts";
import { createSubagentSession } from "../../persistence/execution-record.ts";
import type { SubagentSessionResult, SubagentSession } from "../../domain/record-model.ts";
import type { WorktreeHandle } from "../../assembly/types.ts";

/** 最小 record（走唯一创建入口，worktree 绑定可注入；executionPhase running 供终态迁移——
 *  [B5 夹具对齐] 旧手写对象的 task/status 死键随 `as unknown as` 绕过 tsc，攻击视角二 MF-3）。 */
function makeRecord(worktreeHandle?: WorktreeHandle): SubagentSession {
  const record = createSubagentSession("sa-w3-cleanup", {
    agent: "tester",
    model: "prov/model",
    taskPrompt: "t",
    slug: "w3-cleanup",
    mode: "background",
    startedAt: Date.now(),
  });
  if (worktreeHandle !== undefined) record.worktreeHandle = worktreeHandle;
  return record;
}

function makeDeps(cleanup: ReturnType<typeof vi.fn>): FinalizeDeps {
  return {
    worktreeManager: { cleanup } as unknown as FinalizeDeps["worktreeManager"],
    store: { archive: vi.fn() } as unknown as FinalizeDeps["store"],
    modelService: { getAgentDir: () => "/tmp/w3-test-agentdir" } as unknown as FinalizeDeps["modelService"],
    pi: null,
    emitUnregister: vi.fn(),
  };
}

describe("契约⑤：run 期失败路径清理前置副作用（worktree）", () => {
  it("record.worktreeHandle 绑定：doFinalizeRecord（finalizeFailed 执行体）调用 worktreeManager.cleanup 且传入原 handle", async () => {
    const handle: WorktreeHandle = Object.freeze({
      path: "/tmp/w3-test-worktree",
      branch: "pi-sub-sa-w3-cleanup",
      baseCommit: "deadbeef",
      mainCwd: "/tmp/w3-test-repo",
    });
    const cleanup = vi.fn(async () => undefined);
    const record = makeRecord(handle);
    await doFinalizeRecord(makeDeps(cleanup), record, { success: false } as SubagentSessionResult, "closed", "gc");
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith(handle);
  });

  it("无 worktree 绑定：cleanup 不被调（幂等检查——非 worktree 任务零清理副作用）", async () => {
    const cleanup = vi.fn(async () => undefined);
    const record = makeRecord(undefined);
    await doFinalizeRecord(makeDeps(cleanup), record, { success: false } as SubagentSessionResult, "closed", "gc");
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("cleanup 抛错不阻断收尾链（best-effort：manifest/emitUnregister 仍执行）", async () => {
    const handle: WorktreeHandle = Object.freeze({
      path: "/tmp/w3-test-worktree",
      branch: "pi-sub-sa-w3-cleanup",
      baseCommit: "deadbeef",
      mainCwd: "/tmp/w3-test-repo",
    });
    const emitUnregister = vi.fn();
    const cleanup = vi.fn(async () => {
      throw new Error("git worktree remove failed (simulated)");
    });
    const record = makeRecord(handle);
    await doFinalizeRecord(
      { ...makeDeps(cleanup), emitUnregister },
      record,
      { success: false } as SubagentSessionResult,
      "closed",
      "gc",
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    // U3 C-outcome（completeLegacyClosed 唯一写入点）后，注销第二参 = record.outcome
    // 派生终态而非 status 形参——fixture 无 error + closedReason "gc" → deriveSettlementOutcome = "completed"。
    expect(emitUnregister).toHaveBeenCalledWith("sa-w3-cleanup", "completed");
  });
});
