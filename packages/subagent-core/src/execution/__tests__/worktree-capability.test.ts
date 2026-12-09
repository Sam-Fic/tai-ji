// worktree 能力三口挂点契约单测（mock 型：WorktreeManager 用内存替身，零 FS / 零 git）。
//
// 覆盖判据（设计 v13.1「附加能力：worktree 隔离」+ F19）：
// - workingDirOf：未请求隔离 → undefined 零副作用；首建 → create；绑定丢失（跨重启）→ reconstruct
// - workingDirOf：重建依据消亡 → 不静默新建隔离目录（抛错，交调用方裁决 cwd 回落）
// - onExecutionSettled：快照先于销毁的顺序（collectPatch 先于 cleanup）+ 保留分支
// - 落定后再次 workingDirOf：重建（cleanup 已清 checkout）
// - release：同一顺序约束 + 失败 best-effort 不抛

import { describe, it, expect, vi } from "vitest";

import type { WorktreeHandle } from "../assembly/types.ts";
import { createWorktreeCapability, type WorktreeCapabilityDeps } from "../worktree/worktree-capability.ts";
import type { WorktreeRebuildOutcome } from "../worktree/worktree-manager.ts";

function makeHandle(sessionId: string): WorktreeHandle {
  return {
    path: `/tmp/pi-subagents/repo/pi-sub-${sessionId}`,
    branch: `pi-sub-${sessionId}`,
    baseCommit: "abc123",
    mainCwd: "/repo",
  };
}

function makeDeps(overrides: Partial<WorktreeCapabilityDeps> = {}) {
  const calls: string[] = [];
  const manager: WorktreeCapabilityDeps["manager"] = {
    create: vi.fn(async (_cwd: string, id: string) => {
      calls.push(`create:${id}`);
      return makeHandle(id);
    }),
    reconstruct: vi.fn(async (_repo: string, id: string): Promise<WorktreeRebuildOutcome> => {
      calls.push(`reconstruct:${id}`);
      return { kind: "degrade-reopen", reason: "no branch yet" };
    }),
    collectPatch: vi.fn(async () => {
      calls.push("collectPatch");
      return { written: true };
    }),
    cleanup: vi.fn(async () => {
      calls.push("cleanup");
    }),
  };
  const deps: WorktreeCapabilityDeps = {
    manager,
    mainCwd: () => "/repo",
    isolationRequested: () => true,
    patchFileOf: (id: string) => `/repo/.patch/${id}.patch`,
    ...overrides,
  };
  return { deps, calls, manager };
}

describe("worktree capability 三口挂点", () => {
  it("workingDirOf：未请求隔离 → undefined 且零 manager 调用", async () => {
    const { deps, manager } = makeDeps({ isolationRequested: () => false });
    const cap = createWorktreeCapability(deps);
    expect(await cap.workingDirOf("s1")).toBeUndefined();
    expect(manager.reconstruct).not.toHaveBeenCalled();
    expect(manager.collectPatch).not.toHaveBeenCalled();
  });

  it("workingDirOf：无绑定 → reconstruct 复用既有 checkout（跨重启重建路径）", async () => {
    const handle = makeHandle("s1");
    const { deps, manager } = makeDeps();
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({ kind: "rebuilt", handle }));
    const cap = createWorktreeCapability(deps);
    expect(await cap.workingDirOf("s1")).toBe(handle.path);
    expect(manager.reconstruct).toHaveBeenCalledWith("/repo", "s1", "/repo/.patch/s1.patch");
    // 复用：第二次不再 reconstruct
    expect(await cap.workingDirOf("s1")).toBe(handle.path);
    expect(manager.reconstruct).toHaveBeenCalledTimes(1);
  });

  it("workingDirOf：重建依据消亡（分支/备份都没了）→ 回退首建 create", async () => {
    const { deps, manager, calls } = makeDeps();
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({
      kind: "degrade-reopen",
      reason: "branch pi-sub-s1 no longer exists",
    }));
    const cap = createWorktreeCapability(deps);
    expect(await cap.workingDirOf("s1")).toBe(makeHandle("s1").path);
    expect(calls).toEqual(["create:s1"]);
  });

  it("workingDirOf：无 create 能力（只读适配）且重建依据消亡 → 抛错不静默新建", async () => {
    const { deps, manager } = makeDeps();
    manager.create = undefined;
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({
      kind: "degrade-reopen",
      reason: "branch gone",
    }));
    const cap = createWorktreeCapability(deps);
    await expect(cap.workingDirOf("s1")).rejects.toThrow(/worktree rebuild unavailable for session s1/);
  });

  it("onExecutionSettled：快照先于销毁 + 保留分支；随后 workingDirOf 走重建", async () => {
    const handle = makeHandle("s1");
    const { deps, manager, calls } = makeDeps();
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({ kind: "rebuilt", handle }));
    const cap = createWorktreeCapability(deps);
    await cap.workingDirOf("s1");
    calls.length = 0;

    await cap.onExecutionSettled("s1", "done");
    // 顺序约束：collectPatch 必须先于 cleanup
    expect(calls).toEqual(["collectPatch", "cleanup"]);
    expect(manager.cleanup).toHaveBeenCalledWith(handle, { keepBranch: true });

    // 落定后绑定释放：下次执行按 reconstruct 重建（分支保留即重建依据）
    await cap.workingDirOf("s1");
    expect(manager.reconstruct).toHaveBeenCalledTimes(2);
  });

  it("onExecutionSettled：无绑定 → no-op（未启用隔离的会话零副作用）", async () => {
    const { deps, manager } = makeDeps({ isolationRequested: () => false });
    const cap = createWorktreeCapability(deps);
    await cap.onExecutionSettled("s1", "done");
    expect(manager.collectPatch).not.toHaveBeenCalled();
    expect(manager.cleanup).not.toHaveBeenCalled();
  });

  it("onExecutionSettled：collectPatch 失败不阻断 cleanup（失败留痕 + 继续清理）", async () => {
    const handle = makeHandle("s1");
    const { deps, manager, calls } = makeDeps();
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({ kind: "rebuilt", handle }));
    manager.collectPatch = vi.fn(async () => {
      calls.push("collectPatch");
      throw new Error("git diff failed");
    });
    const cap = createWorktreeCapability(deps);
    await cap.workingDirOf("s1");
    calls.length = 0;
    await cap.onExecutionSettled("s1", "done");
    expect(calls).toEqual(["collectPatch", "cleanup"]);
  });

  it("release：同一顺序约束；失败不抛（停机窗 fire-and-forget 语义）", async () => {
    const handle = makeHandle("s1");
    const { deps, manager, calls } = makeDeps();
    manager.reconstruct = vi.fn(async (): Promise<WorktreeRebuildOutcome> => ({ kind: "rebuilt", handle }));
    manager.cleanup = vi.fn(async () => {
      calls.push("cleanup");
      throw new Error("worktree remove failed");
    });
    const cap = createWorktreeCapability(deps);
    await cap.workingDirOf("s1");
    calls.length = 0;
    await expect(cap.release("s1")).resolves.toBeUndefined();
    expect(calls).toEqual(["collectPatch", "cleanup"]);
  });
});
