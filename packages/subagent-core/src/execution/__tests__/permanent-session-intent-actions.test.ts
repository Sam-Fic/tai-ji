// src/execution/__tests__/permanent-session-intent-actions.test.ts
//
// [U5 / §3.2.5 收尾动作] 验收单测族（实施单元 U5 验落定款逐项）：
//   1. cancel 新语义：abort 当前回合 → settle idle + interrupted + 放弃回合标记（无
//      closedReason、不终态化）——设计表格 cancel 行 / S1 取消后续聊前置。
//   2. close 收尾写入 journal 记录编排：worktreeHandle 清句 + worktree 回收（patch 前移落盘）+
//      `.alive` release + pending 注销补发（completed reason）——设计表格 close 行
//      资源处置列。
//   3. 顺序约束 [写死]：收尾回合 settle → 回合通知送达 → 收尾写入 journal 记录（Continuation
//      settle 分支 order 记录集断言——route 先于 archive，防丢收尾回合通知）。
//   4. worktree 续聊重建三失败形态（worktree-manager.reconstruct：①patch 丢失/分支
//      不存在 → degrade-reopen；②apply 冲突 → 干净基线 conflict；③IO 错 → 响亮 throw）
//      ——设计 §3.2.5 worktree 续聊重建段。
//   5. message 复活：已收尾会话（idle）message 到达 → reviveOrThrow 翻 running
//      （收尾写入 journal 记录不动占用位，复活由既有 revive 格构造性承接）。
//   6. notifyId epoch 防撞：epoch>0 回合通知 key = `id:epoch:round`（§3.2.3，reopen
//      后 round 归零不与历史回合撞键；epoch=0 恒旧格式——磁盘记录集零迁移）。
//
// mock 形态：worktree 重建族 = mock execFile/registry/fs（对齐 worktree-manager.test.ts
// 同源范式）；close 收尾编排 = mock deps 注入（SubagentLifecycle 构造注入，无 fs 依赖）；
// Continuation 顺序约束 = mock host + order 记录集（对齐 conversation-continuation.test.ts）。

import { beforeEach, describe, expect, it, vi } from "vitest";

// ── worktree-manager 依赖 mock（对齐 worktree-manager.test.ts 范式）──

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn(),
    rmSync: vi.fn(),
    symlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
  },
  existsSync: vi.fn(),
  rmSync: vi.fn(),
  symlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock("../persistence/alive-store.ts", () => ({
  isProcessAlive: vi.fn(),
}));

// kill 链记录 spy（archiveIdleRecord 断言消费——hoisted 形态对齐 conversation-continuation.test.ts）
const { killChildSpy } = vi.hoisted(() => ({ killChildSpy: vi.fn() }));
vi.mock("../engine/host/spawned-children.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/host/spawned-children.ts")>();
  return { ...actual, killRecordChildWithEscalation: killChildSpy };
});

const { mockLoad, mockAdd, mockRemove, registryEntries } = vi.hoisted(() => {
  type Entry = { repo: string; branch: string; checkout: string; pid: number; createdAt: number };
  const entries: Entry[] = [];
  return {
    registryEntries: entries,
    mockLoad: vi.fn((): Entry[] => entries.slice()),
    mockAdd: vi.fn((e: Entry): void => {
      const idx = entries.findIndex((x) => x.branch === e.branch);
      if (idx >= 0) entries[idx] = e;
      else entries.push(e);
    }),
    mockRemove: vi.fn((branch: string): void => {
      const idx = entries.findIndex((x) => x.branch === branch);
      if (idx >= 0) entries.splice(idx, 1);
    }),
  };
});

vi.mock("../worktree/worktree-registry.ts", () => ({
  WorktreeRegistry: class {
    add = mockAdd;
    remove = mockRemove;
    load = mockLoad;
  },
  SPAWN_GRACE_MS: 60_000,
}));

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";

import { encodeCwd } from "@taiji/shared/paths";
import type { ContinuationHost } from "../assembly/conversation-continuation.ts";
import { WorktreeManager, type WorktreeRebuildOutcome } from "../worktree/worktree-manager.ts";

const mockExecFile = vi.mocked(
  execFile as unknown as (
    file: string,
    args: readonly string[],
    options: unknown,
    callback: (err: Error | null, stdout: string, stderr: string) => void,
  ) => void,
);
const mockExistsSync = vi.mocked(fs.existsSync);

type ExecFileResult = {
  err?: (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
  stdout?: string;
  stderr?: string;
};
function setupExecFile(impl?: (args: readonly string[]) => ExecFileResult): void {
  mockExecFile.mockImplementation(
    (_cmd: string, args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      const r = impl ? impl(args) : { stdout: "" };
      if (r.err) cb(r.err, r.stdout ?? "", r.stderr ?? "");
      else cb(null, r.stdout ?? "", r.stderr ?? "");
    },
  );
}

const REPO = "/home/user/project";
const RECORD_ID = "bg-u5-rebuild";
const BRANCH = `pi-sub-${RECORD_ID}`;
/** [S5] checkout 不再读注册表——按 create() 同款命名约定派生。 */
const DERIVED_CHECKOUT = path.join(os.tmpdir(), "pi-subagents", encodeCwd(REPO), BRANCH);
const BASE_COMMIT = "abc123def456";
const PATCH_FILE = "/tmp/wt-u5/backup.patch";

function gitError(msg: string): Error & { code?: unknown } {
  return Object.assign(new Error(msg), { code: 1 });
}

describe("[U5 / §3.2.5] worktree 续聊重建三失败形态（WorktreeManager.reconstruct）", () => {
  let manager: WorktreeManager;

  beforeEach(() => {
    vi.clearAllMocks();
    registryEntries.length = 0;
    manager = new WorktreeManager("/home/user/.pi/agent");
  });

  it("正常路径：分支存在 + patch 可应用 → rebuilt（handle 回填 + 注册表补条目）", async () => {
    // [S5] 注册表零条目（归档 cleanup 已删）——重建依据 = repoPath 入参 + 命名约定派生
    setupExecFile((args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "apply") return { stdout: "" };
      return { stdout: "" }; // worktree add / prune
    });
    // checkout 目录不存在（无需前置清理）；patch 备份在盘；node_modules 缺（跳过 symlink）
    mockExistsSync.mockImplementation((p: unknown) => {
      const s = String(p);
      if (s === PATCH_FILE) return true;
      return false;
    });

    const outcome = await manager.reconstruct(REPO, RECORD_ID, PATCH_FILE);

    expect(outcome).toEqual({
      kind: "rebuilt",
      handle: { path: DERIVED_CHECKOUT, branch: BRANCH, baseCommit: BASE_COMMIT, mainCwd: REPO },
    });
    // 注册表补条目（pid = 宿主进程 pid——孤儿判据锚定宿主死活，同 create）
    expect(mockAdd).toHaveBeenCalledWith(
      expect.objectContaining({ repo: REPO, branch: BRANCH, checkout: DERIVED_CHECKOUT, pid: process.pid }),
    );
    // patch 实际应用（--check 干跑 + apply 两步）
    const applied = mockExecFile.mock.calls.filter((c) => (c[1] as readonly string[])[0] === "apply");
    expect(applied).toHaveLength(2);
  });

  it("[S5] 注册表无条目（归档 cleanup 已删）不阻断重建——repoPath + 命名约定派生 checkout", async () => {
    // registryEntries 保持空：旧实现按注册表 branch 反查恒落空 → degrade-reopen
    //（U5-D8 偏差形态）；修复后依据不入注册表，空表照常重建。
    setupExecFile((args) => {
      if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "apply") return { stdout: "" };
      return { stdout: "" };
    });
    mockExistsSync.mockImplementation((p: unknown) => String(p) === PATCH_FILE);

    const outcome = await manager.reconstruct(REPO, RECORD_ID, PATCH_FILE);

    expect(outcome).toEqual({
      kind: "rebuilt",
      handle: { path: DERIVED_CHECKOUT, branch: BRANCH, baseCommit: BASE_COMMIT, mainCwd: REPO },
    });
    // git 命令锚定入参 repoPath（cwd），不查注册表（mockLoad 零调用）
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it("形态①（分支不存在）→ degrade-reopen（调用方降级带历史重开）", async () => {
    setupExecFile((args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") return { err: gitError("unknown revision") };
      return { stdout: "" };
    });

    const outcome = await manager.reconstruct(REPO, RECORD_ID, PATCH_FILE);
    expect(outcome).toMatchObject({ kind: "degrade-reopen" });
    if (outcome.kind === "degrade-reopen") {
      expect(outcome.reason).toContain(BRANCH);
    }
  });

  it("形态①（patch 备份丢失）→ degrade-reopen（重建依据消亡）", async () => {
    setupExecFile((args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
      return { stdout: "" };
    });
    mockExistsSync.mockImplementation(() => false); // patch 备份不在盘

    const outcome = await manager.reconstruct(REPO, RECORD_ID, PATCH_FILE);
    expect(outcome).toMatchObject({ kind: "degrade-reopen" });
    if (outcome.kind === "degrade-reopen") {
      expect(outcome.reason).toContain("patch backup file is gone");
    }
  });

  it("形态②（apply 冲突——归档期间分支有新提交）→ conflict（干净基线重建 + patchFile 备份留存，不降级 reopen）", async () => {
    setupExecFile((args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "apply" && args[1] === "--check") return { err: gitError("patch does not apply") };
      return { stdout: "" };
    });
    mockExistsSync.mockImplementation((p: unknown) => {
      const s = String(p);
      if (s === PATCH_FILE) return true;
      return false;
    });

    const outcome = await manager.reconstruct(REPO, RECORD_ID, PATCH_FILE);
    // 干净基线 handle 已建（不降级——transcript 仍有效，续聊资格不受工作区影响）
    expect(outcome).toEqual({
      kind: "conflict",
      handle: { path: DERIVED_CHECKOUT, branch: BRANCH, baseCommit: BASE_COMMIT, mainCwd: REPO },
      patchFile: PATCH_FILE,
    });
    // 实际 apply 未执行（--check 拒绝后止步）
    const applied = mockExecFile.mock.calls.filter(
      (c) => (c[1] as readonly string[])[0] === "apply" && (c[1] as readonly string[])[1] !== "--check",
    );
    expect(applied).toHaveLength(0);
  });

  it("形态③（重建 IO 错——worktree add 重试后仍失败）→ 响亮 throw（不静默回落）", async () => {
    setupExecFile((args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
      if (args[0] === "worktree") return { err: gitError("disk full while adding worktree") };
      return { stdout: "" };
    });
    mockExistsSync.mockImplementation(() => false);

    await expect(manager.reconstruct(REPO, RECORD_ID)).rejects.toThrow(/git worktree failed/);
  });
});

// ============================================================
// [U5] close 归档编排（SubagentLifecycle.archiveSubagent 单点）
// ============================================================

import * as path from "node:path";
import { SubagentLifecycle, type RecordLifecycleDeps } from "../service/subagent-lifecycle.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import { getSubagentSessionDir } from "../assembly/path-encoding.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import type { WorktreeManager as WorktreeManagerType } from "../worktree/worktree-manager.ts";

function makeIntentRecord(id: string, overrides: Partial<SubagentState> = {}): SubagentState {
  const r = createSubagentState(id, {
    agent: "general-purpose",
    model: "test/model",
    thinkingLevel: undefined,
    mode: "background",
    taskPrompt: "u5 intent task",
    slug: "u5",
    startedAt: 1000,
    mainSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, overrides);
  return r;
}

function makeLifecycleDeps(overrides: Partial<RecordLifecycleDeps> = {}): {
  deps: RecordLifecycleDeps;
  calls: { unregistered: Array<{ id: string; reason: string }>; cleanupHandles: string[]; patches: string[] };
} {
  const calls = { unregistered: [] as Array<{ id: string; reason: string }>, cleanupHandles: [] as string[], patches: [] as string[] };
  const deps: RecordLifecycleDeps = {
    assertReady: () => {},
    getStore: () =>
      ({
        settleOut: (_rec: SubagentState) => true,
        settleSession: (rec: SubagentState) => {
          rec.executionPhase = "idle";
          return true;
        },
      }) as unknown as ReturnType<RecordLifecycleDeps["getStore"]>,
    getWorktreeManager: (() =>
      ({
        collectPatch: async (_h: unknown, patchFile: string) => {
          calls.patches.push(patchFile);
          return Object.freeze({ patchFile, failed: false, written: true });
        },
        cleanup: async (h: { branch: string }) => {
          calls.cleanupHandles.push(h.branch);
        },
      }) as unknown as WorktreeManagerType),
    // 部分 mock：仅实现用例消费的成员——cast 锚定具体槽位类型（接口成员改名即编译红，
    // 不用 as never 擦除）。
    getModelService: () =>
      ({ getAgentDir: () => "/tmp/agent-dir" }) as unknown as ReturnType<RecordLifecycleDeps["getModelService"]>,
    getNotifyHost: () => ({
      emitPendingUnregister: (id: string, reason: string) => calls.unregistered.push({ id, reason }),
      notifyClosed: vi.fn(),
    }) as unknown as ReturnType<RecordLifecycleDeps["getNotifyHost"]>,
    getSessionsDir: () => "/tmp/sessions",
    getPi: () => null,
    onRecordFinalizedCleanup: () => {},
    abortContinuationRound: () => {},
    hasActiveContinuationRound: () => false,
    ...overrides,
  };
  return { deps, calls };
}

describe("[U5 / §3.2.5 close 行] 收尾写入 journal 记录编排：worktree 回收 + patch 前移 + `.alive` 面 + pending 注销补发", () => {
  it("archiveSubagent：collectPatch 前移（written 回填 patchFile）→ worktree cleanup → settleOut → 注销（reason=completed）→ notifyClosed", async () => {
    const { deps, calls } = makeLifecycleDeps();
    const lifecycle = new SubagentLifecycle(deps);
    const handle = Object.freeze({ path: "/tmp/wt", branch: "pi-sub-arch", baseCommit: "abc", mainCwd: "/repo" });
    const record = makeIntentRecord("sa-archive-1", { worktreeHandle: handle });

    await lifecycle.archiveSubagent(record, "test");

    // patch 前移：patch 落 sessionsDir/<branch>.patch（written 回填 record.patchFile）。
    // [session-store-layout-inversion] 生产落点 = getSubagentSessionDir(record.mainSessionId)
    // （env dataDir 兜底，vitest global-setup 注入 tmp）——断言用同一单源公式推导。
    const expectedPatchFile = path.join(
      getSubagentSessionDir("root-session", process.env.TAIJI_AGENT_DATA_DIR),
      "pi-sub-arch.patch",
    );
    expect(calls.patches).toEqual([expectedPatchFile]);
    expect(record.patchFile).toBe(expectedPatchFile);
    // worktree 立即回收
    expect(calls.cleanupHandles).toEqual(["pi-sub-arch"]);
    // 收尾写入 journal 记录委托达点（settleOut stub 被调——worktreeHandle 清句由真实原语承担）
    expect(record.executionPhase).toBe("running"); // 收尾写入 journal 记录不动占用位
    // 收尾点补发注销（承接原 emitUnregister 语义——reason=completed）
    expect(calls.unregistered).toEqual([{ id: "sa-archive-1", reason: "completed" }]);
  });

  it("archiveIdleRecord（idle record close）：kill 链记录 + settleOut（不终态化——status 保持）", async () => {
    killChildSpy.mockClear();
    const { deps } = makeLifecycleDeps();
    const lifecycle = new SubagentLifecycle(deps);
    const record = makeIntentRecord("sa-archive-idle", { executionPhase: "idle" });

    await lifecycle.archiveIdleRecord(record);

    expect(killChildSpy).toHaveBeenCalledWith("sa-archive-idle", "archiveIdleRecord");
    expect(record.executionPhase).toBe("idle");
    // 不终态化：closedReason 恒 undefined（新 settle 语义——收尾写入 journal 记录不写死因）
    expect(record.closedReason).toBeUndefined();
  });
});

// ============================================================
// [U5 / §3.2.5 顺序约束 [写死]] 收尾回合 settle → 通知送达 → 收尾写入 journal 记录
// ============================================================

describe("v13.1 D1 close 分流：忙时拒绝 / 立即归档（无挂起机制）", () => {
  it("D1b：running + 有在途执行 + force:false → 忙时拒绝（零副作用）", async () => {
    const { SubagentLifecycle } = await import("../service/subagent-lifecycle.ts");
    const { deps } = makeLifecycleDeps();
    const lifecycle = new SubagentLifecycle({ ...deps, hasActiveContinuationRound: () => true });
    const record = makeIntentRecord("sa-busy-close", { executionPhase: "running" });

    const outcome = await lifecycle.closeSubagent(record, false);

    expect(outcome).toEqual({ closed: false, running: true, hint: "wait for execution to settle, or force:true" });
    expect(record.executionPhase).toBe("running"); // 未归档
  });

  it("D1c：running 但无在途执行 + force:false → 立即归档（archived + notifyClosed）", async () => {
    const { SubagentLifecycle } = await import("../service/subagent-lifecycle.ts");
    const { deps, calls } = makeLifecycleDeps();
    const lifecycle = new SubagentLifecycle({ ...deps, hasActiveContinuationRound: () => false });
    const record = makeIntentRecord("sa-idle-close", { executionPhase: "running" });

    const outcome = await lifecycle.closeSubagent(record, false);

    expect(outcome).toEqual({ closed: true });
    // 归档判据 = settleOut 写点 + 注销补发（mock store 不翻 status——真实原语
    // 的翻边/占用位语义由 subagent-store 族用例覆盖）
    expect(calls.unregistered.some((u) => u.id === "sa-idle-close" && u.reason === "completed")).toBe(true);
  });

  it("D1a：force:true → cancel 语义打断 + 归档 + 回执 pending 由宿主计数端口填充", async () => {
    const { SubagentLifecycle } = await import("../service/subagent-lifecycle.ts");
    const { deps } = makeLifecycleDeps();
    // [AB-01] 计数键 = 目标会话 id（record.sessionFile 派生）：pi 会话文件名
    // `<时间戳>_<sessionId>.jsonl` 形态；端口按键分型同时锁「无 sessionFile 不回落」。
    const record = makeIntentRecord("sa-force-close", {
      executionPhase: "running",
      sessionFile: "/tmp/fake-sessions/2026-12-10T00-00-00-000Z_sess-force-1.jsonl",
    });
    const consultedKeys: string[] = [];
    const lifecycle = new SubagentLifecycle({
      ...deps,
      hasActiveContinuationRound: () => true,
      countUnsettledDeliveries: (sessionId) => {
        consultedKeys.push(sessionId);
        return sessionId === "sess-force-1" ? 1 : 0;
      },
    });

    const outcome = await lifecycle.closeSubagent(record, true);

    expect(outcome).toEqual({ closed: true, pending: 1 });
    expect(consultedKeys).toEqual(["sess-force-1"]); // 键 = sessionId 派生，非 record.id
    // cancel 语义的领域信号（mock store 只翻 status；stopReason 写点由真实原语用例覆盖）
    expect(record.executionPhase).toBe("idle");
    expect(record.lastAbandonedRound).toEqual({ reopenGeneration: record.reopenGeneration ?? 0, round: record.roundIndex ?? 0 });
  });

  it("D1a 附（AB-01）：无 sessionFile 的 record 省略 pending（不回落 record.id 查询）", async () => {
    const { SubagentLifecycle } = await import("../service/subagent-lifecycle.ts");
    const { deps } = makeLifecycleDeps();
    const record = makeIntentRecord("sa-force-close-nokey", { executionPhase: "running" });
    const consultedKeys: string[] = [];
    const lifecycle = new SubagentLifecycle({
      ...deps,
      hasActiveContinuationRound: () => true,
      countUnsettledDeliveries: (sessionId) => {
        consultedKeys.push(sessionId);
        return 1;
      },
    });

    const outcome = await lifecycle.closeSubagent(record, true);

    expect(outcome).toEqual({ closed: true }); // pending 省略（未知不虚构 0）
    expect(consultedKeys).toEqual([]); // 零查询：不回落 record.id（AB-01 键空间错位防回退）
  });
});

// ============================================================
// [u-arch] message 复活：已收尾会话 message 到达 → reviveOrThrow 翻 running
// （收尾写入 journal 记录不动占用位，复活由既有 revive 格构造性承接——翻 active 的独立原语
// 已随收起概念删除，message 复活行为不回归）
// ============================================================

describe("[U5 / §3.2.2 事件表] 已收尾会话 + message → revive 翻 running（复活路径不回归）", () => {
  it("settleOut 收尾后 message 到达 → status 翻 running + 新回合派发（reviveOrThrow 承接）", async () => {
    const { SubagentStore } = await import("../persistence/subagent-store.ts");
    const store = new SubagentStore(() => "/tmp/u5-reactivate", undefined, {});
    const record = makeIntentRecord("sa-reactivate", { executionPhase: "idle" });
    await store.register(record);

    // close 收尾写入 journal 记录（record 留内存 idle——占用位不动）
    expect(store.settleOut(record)).toBe(true);
    expect(record.executionPhase).toBe("idle");
    expect(store.getMutable("sa-reactivate")).toBe(record); // 收尾 ≠ 内存回收

    // message 复活：onMessage → status !== running → reviveOrThrow 翻 running。
    const handle = Object.freeze({ path: "/tmp/wt-reactivate", branch: "pi-sub-sa-reactivate", baseCommit: "abc", mainCwd: "/repo" });
    const host: ContinuationHost = {
      dispatchChatRound: vi.fn(),
      finalizeRoundOutcome: async () => {},
      notifyComplete: vi.fn(),
      notifyRecord: vi.fn(),
      killStaleChild: async () => {},
      engineSupportsConversation: () => true,
      reviveClosedRecord: vi.fn(),
      reopenRecord: () => true,
      startRound: vi.fn(),
      rebuildWorktree: async () => ({ kind: "rebuilt", handle }),
      notifyWorktreeConflict: vi.fn(),
      // [subagent-message-steer] 插播通道 mock（本文件用例不走 busy 受理路径）。
      chatSteerAvailable: () => false,
      issueChatSteer: (_rec, _text, onOutcome) => onOutcome(false),
    };
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);
    cont.onMessage("revive after close");
    await vi.waitFor(() => expect(record.executionPhase).toBe("running"), { interval: 1 });
    expect(host.reviveClosedRecord).toHaveBeenCalled();
    store.dispose();
  });

  it("[S5] settleOut 清 worktreeHandle + 置 hadWorktree（重建检查第三条判据承接）+ 幂等", async () => {
    const { SubagentStore } = await import("../persistence/subagent-store.ts");
    const store = new SubagentStore(() => "/tmp/u5-markarch-hw", undefined, {});
    const handle = Object.freeze({ path: "/tmp/wt-ma", branch: "pi-sub-sa-ma-hw", baseCommit: "abc", mainCwd: "/repo" });
    const record = makeIntentRecord("sa-markarch-hw", { worktreeHandle: handle });
    await store.register(record);

    expect(store.settleOut(record)).toBe(true);

    // 清句：handle 指向已删目录（调用方已回收 worktree），残留会让 Continuation
    // 重建检查（!record.worktreeHandle）永不触发——S5 三层缺口之二。
    expect(record.worktreeHandle).toBeUndefined();
    // hadWorktree 兜底：entry/binding 的 worktree 派生视图与重建检查第一条判据由本标志承载
    expect(record.hadWorktree).toBe(true);
    // 幂等：重复收尾（handle 已清）零影响
    expect(store.settleOut(record)).toBe(true);
    expect(record.hadWorktree).toBe(true);
    // 无 worktree record：零影响（hadWorktree 不被误置）
    const bare = makeIntentRecord("sa-markarch-bare");
    await store.register(bare);
    store.settleOut(bare);
    expect(bare.hadWorktree).toBeUndefined();
    store.dispose();
  });
});

// ============================================================
// [U5 / §3.2.5] Continuation 派发的 worktree 重建分支（绑定丢失三分支派发形态）
// ============================================================

describe("[U5] dispatchRoundAsync worktree 绑定丢失 → 自动重建三分支", () => {
  /**
   * mock host + order 记录集（对齐 conversation-continuation.test.ts makeHost 形态）。
   * typed ContinuationHost：缺成员/多成员/退役字段均编译红；gateAllows 缺省 true，
   * gate=false 用例经第三参注入。
   */
  function makeTestRig(
    record: SubagentState,
    rebuildImpl: (rec: SubagentState) => Promise<WorktreeRebuildOutcome>,
    gateAllows = true,
  ) {
    const calls = {
      dispatched: [] as Array<{ task: string; resume: unknown }>,
      notified: [] as Array<{ error?: string }>,
      conflicts: [] as Array<{ subagentId: string; patchFile: string }>,
    };
    const host: ContinuationHost = {
      dispatchChatRound: (_rec, input) => {
        calls.dispatched.push({ task: input.task, resume: input.resume });
      },
      finalizeRoundOutcome: async () => {},
      notifyComplete: vi.fn(),
      notifyRecord: (n) => calls.notified.push(n),
      killStaleChild: async () => {},
      engineSupportsConversation: () => gateAllows,
      reviveClosedRecord: vi.fn(),
      reopenRecord: () => true,
      startRound: vi.fn(),
      rebuildWorktree: rebuildImpl,
      notifyWorktreeConflict: (subagentId: string, patchFile: string) => {
        calls.conflicts.push({ subagentId, patchFile });
      },
      // [subagent-message-steer] 插播通道 mock（本文件用例不走 busy 受理路径）。
      chatSteerAvailable: () => false,
      issueChatSteer: (_rec, _text, onOutcome) => onOutcome(false),
    };
    return { host, calls };
  }

  it("rebuilt：handle 回填 record（后续回合/收尾回收复用）+ 正常 resume 续回合派发", async () => {
    const handle = Object.freeze({ path: "/tmp/wt-rb", branch: `pi-sub-sa-wt-rb`, baseCommit: "abc", mainCwd: "/repo" });
    const record = makeIntentRecord("sa-wt-rb", { hadWorktree: true, worktreeHandle: undefined });
    const { host, calls } = makeTestRig(record, async () => ({ kind: "rebuilt", handle }));
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("continue after restart");

    await vi.waitFor(() => expect(calls.dispatched).toHaveLength(1), { interval: 1 });
    expect(record.worktreeHandle).toBe(handle); // handle 回填
    expect(calls.notified).toEqual([]); // 无失败通知（原地续聊）
  });

  it("conflict：干净基线 handle 回填 + 原地续聊 + 提示进 prompt（patch 备份路径）+ 用户可见通知通道", async () => {
    const handle = Object.freeze({ path: "/tmp/wt-cf", branch: `pi-sub-sa-wt-cf`, baseCommit: "abc", mainCwd: "/repo" });
    const record = makeIntentRecord("sa-wt-cf", { hadWorktree: true, patchFile: "/backup/sa-wt-cf.patch" });
    const { host, calls } = makeTestRig(record, async () => ({ kind: "conflict", handle, patchFile: "/backup/sa-wt-cf.patch" }));
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("continue after conflict");

    await vi.waitFor(() => expect(calls.dispatched).toHaveLength(1), { interval: 1 });
    expect(record.worktreeHandle).toBe(handle);
    // 形态②不降级 reopen：续回合 resume 锚照常携带（sessionFile 原样续写）
    expect(calls.dispatched[0]!.resume).not.toBeNull();
    // 提示前缀进 prompt（子 agent 可见）+ 用户可见通知通道（appendEntry 面）
    expect(calls.dispatched[0]!.task).toContain("clean baseline");
    expect(calls.dispatched[0]!.task).toContain("/backup/sa-wt-cf.patch");
    expect(calls.conflicts).toEqual([{ subagentId: "sa-wt-cf", patchFile: "/backup/sa-wt-cf.patch" }]);
    expect(calls.notified).toEqual([]);
  });

  it("degrade-reopen（形态①）：fresh session + 摘要注入（不推进世代——U4 偏差同族）", async () => {
    const record = makeIntentRecord("sa-wt-dr", { hadWorktree: true });
    const { host, calls } = makeTestRig(record, async () => ({ kind: "degrade-reopen", reason: "branch gone" }));
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);
    const epochBefore = record.reopenGeneration ?? 0;
    const roundBefore = record.roundIndex ?? 0;

    cont.onMessage("continue after loss");

    await vi.waitFor(() => expect(calls.dispatched).toHaveLength(1), { interval: 1 });
    // fresh session（resume:undefined）+ 摘要前缀（历史回合数反映重开前形态）
    expect(calls.dispatched[0]!.resume).toBeUndefined();
    expect(calls.dispatched[0]!.task).toContain("Session reopened");
    expect(calls.dispatched[0]!.task).toContain("u5 intent task");
    // 不推进世代（markReopened CAS 仅收 idle——record 已 running；U4 偏差同族登记）
    expect(record.reopenGeneration ?? 0).toBe(epochBefore);
    expect(record.roundIndex ?? 0).toBe(roundBefore);
  });

  it("形态③ IO 错：rebuild throw → 失败回合末分流（响亮——onRoundRejected 独立载荷）", async () => {
    const record = makeIntentRecord("sa-wt-io", { hadWorktree: true });
    const { host, calls } = makeTestRig(record, async () => {
      throw new Error("git worktree failed: disk full");
    });
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("continue after io error");

    // 失败通知（独立载荷——error = 失败原因原文；恢复指引由回合应答五分支尾部单点
    // 承载一次，不在 error 字段重复嵌入——notifier-round-facts.test.ts 锁定）
    await vi.waitFor(() => expect(calls.notified).toHaveLength(1), { interval: 1 });
    expect(calls.notified[0]!.error).toContain("git worktree failed: disk full");
    expect(calls.dispatched).toHaveLength(0); // 派发作废
  });

  it("gate=false 时 running 直派路径跳过 gate（engineSupportsConversation 只驻 reviveOrThrow——本 describe 族用例可达性的行为锚）", async () => {
    // [modeless 波1] fixture 行为锁定：makeTestRig 族的 record 恒 running（回合之间直派），
    // message 资格 gate（conversation 位）不在该路径——gate=false 也照常派发，
    // 防将来 gate 被挪进 dispatch 路径时本族 mock 形态静默变语义。
    const record = makeIntentRecord("sa-gate-skip", { executionPhase: "running" });
    const { host, calls } = makeTestRig(record, async () => ({ kind: "degrade-reopen", reason: "n/a" }), false);
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("running dispatch bypasses gate");

    await vi.waitFor(() => expect(calls.dispatched).toHaveLength(1), { interval: 1 });
    expect(calls.dispatched[0]!.task).toBe("running dispatch bypasses gate");
    expect(calls.notified).toEqual([]); // gate=false 不产生失败通知（gate 未参与 running 直派）
    expect(record.executionPhase).toBe("running");
  });

  it("[§4 在途门] 重建 await 窗口内 cancel 抢先收尾 → 本回合作废，不走回合开始簿记（不把已收尾 record 翻回 running）", async () => {
    const handle = Object.freeze({ path: "/tmp/wt-race", branch: "pi-sub-sa-wt-race", baseCommit: "abc", mainCwd: "/repo" });
    const record = makeIntentRecord("sa-wt-race", { hadWorktree: true, worktreeHandle: undefined });
    const { host, calls } = makeTestRig(record, async () => {
      // 窗口内 cancel 抢先收尾（settleOut 语义：status → idle，有意不写 endedAt
      // ——正是回合结束原语 endedAt 门与回合开始原语 status 判据都拦不住的形态）。
      record.executionPhase = "idle";
      record.stopReason = "interrupted";
      return { kind: "rebuilt", handle };
    });
    const roundStarts: string[] = [];
    host.startRound = (rec) => {
      roundStarts.push(rec.id);
    };
    const { ConversationContinuation } = await import("../assembly/conversation-continuation.ts");
    const cont = new ConversationContinuation(record, host);

    cont.onMessage("continue during cancel");

    await new Promise((r) => {
      setTimeout(r, 10);
    });
    expect(roundStarts).toEqual([]); // 回合开始簿记不发生
    expect(calls.dispatched).toEqual([]); // 本回合作废（不派发）
    expect(record.executionPhase).toBe("idle"); // 内存态与磁盘收尾一致——不被翻回 running
    // handle 回填发生在 await 之内（真实重建产物，留用无害）——本回合废弃不回滚句柄。
    expect(record.worktreeHandle).toBe(handle);
  });
});

// ============================================================
// [U5 / §3.2.3] notifyId epoch 防撞（reopen 后 round 归零不与历史回合撞键）
// ============================================================

describe("[U5] notifyId epoch 防撞：epoch>0 → `id:epoch:round`（epoch=0 恒旧格式）", () => {
  it("回合通知幂等键按 epoch 分段（`id:round` / `id:epoch:round`）", async () => {
    // port.deliver 受理断言（unified-delivery 波 2 生产装配形态——notifyId 在 notify
    // 派生边界物化为 port.deliver 的幂等键 id）
    const notifyPorts = await import("../../core/notify-ports.ts");
    const { createNotifier } = await import("../notify/notifier.ts");
    const acceptedIds: string[] = [];
    const fakePort: import("../../core/notify-ports.ts").DeliveryPortHandle = {
      deliver(envelope) {
        acceptedIds.push(envelope.id ?? "gen-id");
        return { kind: "accepted", id: envelope.id ?? "gen-id" };
      },
      flush: () => {},
    };
    notifyPorts.configureNotifyDomain({ getDeliveryPort: () => fakePort });
    const notifier2 = createNotifier({
      sendMessage: () => {}, // port 主投不经此端口；仅缺席直发兜底消费
      isIdle: () => true,
    });
    // epoch=0（缺省）→ 旧格式 `id:round`（磁盘投递日志零迁移）
    notifier2.notify({
      id: "sa-epoch",
      status: "running",
      agent: "a",
      result: "r",
      startedAt: 1,
      endedAt: undefined,
      round: 2,
    });
    // epoch=3（reopen 后）→ `id:epoch:round`（round 归零不与历史回合撞键）
    notifier2.notify({
      id: "sa-epoch",
      status: "running",
      agent: "a",
      result: "r",
      startedAt: 1,
      endedAt: undefined,
      round: 2,
      epoch: 3,
    });
    expect(acceptedIds).toContain("sa-epoch:2");
    expect(acceptedIds).toContain("sa-epoch:3:2");
    notifyPorts.resetNotifyDomainForTests();
  });
});
