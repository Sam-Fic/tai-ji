// src/__tests__/worktree-manager.test.ts
//
// WorktreeManager 单元测试。
// mock execFile（git 命令）+ WorktreeRegistry（注册表）+ alive-store（进程探活）。
//
// [全局注册表重构] scan 不再读 sidecar / 不再依赖 cwd 是否 git repo。
// 判据从「终态 marker 状态机」改为「pid 死活」。
// 测试重点覆盖原方案缺失的崩溃残留场景（P0）。

import { beforeEach, describe, expect, it, vi } from "vitest";

import { DirtyWorktreeError, type WorktreeHandle } from "../assembly/types.ts";

// ── mock modules ──

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn(),
    rmSync: vi.fn(),
    symlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
  },
  existsSync: vi.fn(),
  rmSync: vi.fn(),
  symlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock("../persistence/alive-store.ts", () => ({
  isProcessAlive: vi.fn(),
}));

// WorktreeRegistry mock：内存数组模拟，add/remove/load 全部可追踪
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
import * as path from "node:path";

import { isProcessAlive } from "../persistence/alive-store.ts";
import { encodeCwd } from "@taiji/shared/paths";
import { WorktreeManager, addWorktreeWithStaleRecovery, stripGitRepoEnv, GIT_REPO_REDIRECT_ENV_KEYS, type WorktreeGitRunner, type WorktreeRebuildOutcome } from "../worktree/worktree-manager.ts";
import { createWorktreeCapability, type WorktreeCapabilityDeps } from "../worktree/worktree-capability.ts";


const stripLeadingGitC = (args: readonly string[]): readonly string[] =>
  args[0] === "-C" ? args.slice(2) : args;

const mockExecFile = vi.mocked(
  execFile as unknown as (
    file: string,
    args: readonly string[],
    options: unknown,
    callback: (err: Error | null, stdout: string, stderr: string) => void,
  ) => void,
);
const mockExistsSync = vi.mocked(fs.existsSync);
const mockIsProcessAlive = vi.mocked(isProcessAlive);

/**
 * gitRunAsync（execFile callback 风格）mock 装配。
 * impl 返回 {err?, stdout?, stderr?}；err 模拟失败路径（exitCode=killed/signal 挂在 err 上）。
 */
type ExecFileResult = {
  err?: (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
  stdout?: string;
  stderr?: string;
};
function setupExecFile(impl?: (args: readonly string[]) => ExecFileResult): void {
  mockExecFile.mockImplementation(
    (_cmd: string, args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      const r = impl ? impl(stripLeadingGitC(args)) : { stdout: "" };
      if (r.err) cb(r.err, r.stdout ?? "", r.stderr ?? "");
      else cb(null, r.stdout ?? "", r.stderr ?? "");
    },
  );
}

const MAIN_CWD = "/home/user/project";
const AGENT_DIR = "/home/user/.pi/agent";
const RECORD_ID = "bg-42-abc";
const BASE_COMMIT = "abc123def456";
const PATCH_FILE = "/tmp/wt-patch/backup.patch";

/** create 路径期望（tmpdir/pi-subagents/<enc(mainCwd)> 下） */
function expectedCreatePath(subagentId: string): string {
  return path.join(os.tmpdir(), "pi-subagents", encodeCwd(MAIN_CWD), `pi-sub-${subagentId}`);
}

/** 构造完整 handle（含 mainCwd，供 cleanup/collectPatch 测试用） */
function makeHandle(checkoutPath: string = expectedCreatePath(RECORD_ID)) {
  return Object.freeze({
    path: checkoutPath,
    branch: `pi-sub-${RECORD_ID}`,
    baseCommit: BASE_COMMIT,
    mainCwd: MAIN_CWD,
  });
}

function setupCleanTree(): void {
  setupExecFile((_args: readonly string[]) => {
    // rev-parse 真实输出形态：hash + \n（gitRunAsync 不 trim，消费点 trim 后才得干净 hash）
    if (_args?.[0] === "rev-parse" && _args?.[1] === "HEAD") return { stdout: `${BASE_COMMIT}\n` };
    return { stdout: "" };
  });
  // worktreePath 不存在（无需前置清理）；node_modules 存在
  mockExistsSync.mockImplementation((p: unknown) => {
    const s = String(p);
    if (s.includes("pi-sub-")) return false; // checkout 目录不存在
    if (s.includes("node_modules")) return true;
    return false;
  });
}

/** 向注册表注入一条活条目（模拟 create 后的状态）。 */
function injectEntry(overrides: Partial<{ branch: string; pid: number; checkout: string; repo: string; createdAt: number }> = {}): void {
  registryEntries.push({
    repo: overrides.repo ?? MAIN_CWD,
    branch: overrides.branch ?? "pi-sub-orphan1",
    checkout: overrides.checkout ?? path.join(os.tmpdir(), "pi-sub-orphan1"),
    pid: overrides.pid ?? 0,
    createdAt: overrides.createdAt ?? Date.now(),
  });
}

describe("WorktreeManager", () => {
  let mgr: WorktreeManager;

  beforeEach(() => {
    vi.clearAllMocks();
    registryEntries.length = 0;
    mgr = new WorktreeManager(AGENT_DIR);
  });

  describe("create", () => {
    it("正常流程返回冻结 handle（path 在 tmpdir，含 mainCwd）", async () => {
      setupCleanTree();

      const handle = await mgr.create(MAIN_CWD, RECORD_ID);

      expect(handle.path).toBe(expectedCreatePath(RECORD_ID));
      expect(handle.branch).toBe(`pi-sub-${RECORD_ID}`);
      expect(handle.baseCommit).toBe(BASE_COMMIT);
      expect(handle.mainCwd).toBe(MAIN_CWD);
      expect(Object.isFrozen(handle)).toBe(true);
    });

    it("成功后写入注册表（pid = 宿主进程 pid——孤儿判据锚定宿主死活）", async () => {
      setupCleanTree();

      await mgr.create(MAIN_CWD, RECORD_ID);

      expect(mockAdd).toHaveBeenCalledTimes(1);
      const entry = mockAdd.mock.calls[0]![0] as { repo: string; branch: string; pid: number };
      expect(entry.repo).toBe(MAIN_CWD);
      expect(entry.branch).toBe(`pi-sub-${RECORD_ID}`);
      expect(entry.pid).toBe(process.pid);
    });

    it("脏树抛 DirtyWorktreeError 且不写注册表（status 与 rev-parse 并行，均发起）", async () => {
      setupExecFile((args: readonly string[]) => {
        if (args[0] === "status") return { stdout: "M src/index.ts\n" };
        return { stdout: "" };
      });

      // async create：同步 throw 变 rejected promise
      await expect(mgr.create(MAIN_CWD, RECORD_ID)).rejects.toThrow(DirtyWorktreeError);
      expect(mockAdd).not.toHaveBeenCalled();
      
      const cmds = mockExecFile.mock.calls.map((c) => `${stripLeadingGitC(c[1] ?? [])[0]} ${stripLeadingGitC(c[1] ?? [])[1] ?? ""}`);
      expect(cmds).toContain("status --porcelain");
      expect(cmds).toContain("rev-parse HEAD");
    });

    it("subagentId 含特殊字符抛 DirtyWorktreeError", async () => {
      await expect(mgr.create(MAIN_CWD, "../evil-path")).rejects.toThrow(DirtyWorktreeError);
      await expect(mgr.create(MAIN_CWD, "hello world")).rejects.toThrow(DirtyWorktreeError);
      await expect(mgr.create(MAIN_CWD, "")).rejects.toThrow(DirtyWorktreeError);
      await expect(mgr.create(MAIN_CWD, "a;b")).rejects.toThrow(DirtyWorktreeError);
    });

    it("subagentId 单字符 / 连续短横线合法", async () => {
      setupCleanTree();
      expect((await mgr.create(MAIN_CWD, "a")).branch).toBe("pi-sub-a");
      expect((await mgr.create(MAIN_CWD, "--test--")).branch).toBe("pi-sub---test--");
    });

    it("残留 checkout 目录存在时前置清理（fs.rmSync）", async () => {
      setupCleanTree();
      // worktreePath 已存在 → 触发前置 rmSync
      mockExistsSync.mockImplementation((p: unknown) => {
        const s = String(p);
        if (s.includes("pi-sub-bg-42-abc")) return true; // checkout 残留
        if (s.includes("node_modules")) return true;
        return false;
      });

      await mgr.create(MAIN_CWD, RECORD_ID);

      expect(fs.rmSync).toHaveBeenCalledWith(
        expectedCreatePath(RECORD_ID),
        { recursive: true, force: true },
      );
    });

    it("symlink 失败时回滚 worktree + 分支 + 注册表（回滚经 gitRunAsync）", async () => {
      setupCleanTree();
      // symlink 抛错触发 MF#3 回滚
      vi.mocked(fs.symlinkSync).mockImplementation(() => {
        throw new Error("symlink permission denied");
      });

      await expect(mgr.create(MAIN_CWD, RECORD_ID)).rejects.toThrow("symlink permission denied");

      // 回滚：worktree remove + branch delete（异步路径）+ registry remove
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["worktree", "remove", "--force"]),
        expect.anything(),
        expect.anything(),
      );
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["branch", "-D"]),
        expect.anything(),
        expect.anything(),
      );
      expect(mockRemove).toHaveBeenCalledWith(`pi-sub-${RECORD_ID}`);
    });
    it("per-repo mutex：同 repo 并发 create 的 worktree add 串行（maxActive=1）", async () => {
      // clearAllMocks 不清 mockImplementation——重置前例注入的 symlinkSync throw，本用例走完整 create
      vi.mocked(fs.symlinkSync).mockImplementation(() => {});
      mockExistsSync.mockImplementation((p: unknown) => {
        const s = String(p);
        if (s.includes("node_modules")) return true;
        return false;
      });
      let writeActive = 0;
      let maxWriteActive = 0;
      let addCount = 0;
      mockExecFile.mockImplementation(
        (_cmd: string, args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
          args = stripLeadingGitC(args);
          const isAdd = args[0] === "worktree" && args[1] === "add";
          if (isAdd) {
            // 只对写命令（worktree add）计并发——读命令（status/rev-parse）无锁可并行是设计预期
            writeActive++;
            maxWriteActive = Math.max(maxWriteActive, writeActive);
            addCount++;
          }
          setTimeout(() => {
            if (isAdd) writeActive--;
            // rev-parse 真实输出带尾换行；baseCommit 由消费点 trim
            cb(null, args[0] === "rev-parse" ? `${BASE_COMMIT}\n` : "", "");
          }, 5);
        },
      );

      const handles = await Promise.all([
        mgr.create(MAIN_CWD, "con-a"),
        mgr.create(MAIN_CWD, "con-b"),
      ]);

      // 两个 create 全部成功、branch 不同
      expect(handles[0].branch).toBe("pi-sub-con-a");
      expect(handles[1].branch).toBe("pi-sub-con-b");
      // 同 repo 的 2 个 worktree add 全部执行且互斥（per-repo mutex）
      expect(addCount).toBe(2);
      expect(maxWriteActive).toBe(1);
    });

    it("[1.3] 陈旧 git 元数据：首次 add 失败 → prune + 删残留分支 + 重试成功（接共享原语）", async () => {
      // clearAllMocks 不清 mockImplementation——重置前例注入的 symlinkSync throw，本用例走完整 create
      vi.mocked(fs.symlinkSync).mockImplementation(() => {});
      let addAttempts = 0;
      setupExecFile((args) => {
        if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return {
              err: Object.assign(
                new Error(`Command failed: git worktree add\nfatal: a branch named 'pi-sub-${RECORD_ID}' already exists`),
                { code: 128 },
              ),
            };
          }
        }
        return { stdout: "" };
      });
      mockExistsSync.mockImplementation((p: unknown) => String(p).includes("node_modules"));

      const handle = await mgr.create(MAIN_CWD, RECORD_ID);

      expect(handle.branch).toBe(`pi-sub-${RECORD_ID}`);
      expect(mockAdd).toHaveBeenCalledTimes(1);
      const recoveryCmds = mockExecFile.mock.calls
        .map((c) => stripLeadingGitC(c[1] as readonly string[]))
        .filter((args) => args[0] === "worktree" || args[0] === "branch")
        .map((args) => args.join(" "));
      expect(recoveryCmds).toEqual([
        `worktree add -b pi-sub-${RECORD_ID} ${expectedCreatePath(RECORD_ID)} HEAD`,
        "worktree prune",
        `branch -D pi-sub-${RECORD_ID}`,
        `worktree add -b pi-sub-${RECORD_ID} ${expectedCreatePath(RECORD_ID)} HEAD`,
      ]);
      // `-b` 新建形态的删分支前置判据：残留分支存在（rev-parse --verify 成功）
      const verifyCalls = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] as readonly string[])[0] === "rev-parse" && stripLeadingGitC(c[1] as readonly string[])[1] === "--verify",
      );
      expect(verifyCalls).toHaveLength(1);
    });
  });

  describe("cleanup", () => {
    it("worktree remove + branch -D + 注册表移除（cwd 用 handle.mainCwd）", async () => {
      setupExecFile();
      const handle = makeHandle();

      await mgr.cleanup(handle);

      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "worktree", "remove", "--force", handle.path],
        expect.objectContaining({ cwd: MAIN_CWD }),
        expect.anything(),
      );
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "branch", "-D", handle.branch],
        expect.objectContaining({ cwd: MAIN_CWD }),
        expect.anything(),
      );
      expect(mockRemove).toHaveBeenCalledWith(handle.branch);
    });

    it("worktree remove 失败时 branch -D + 注册表移除仍执行（best-effort 分离）", async () => {
      // 第一条 git（worktree remove）失败，第二条（branch -D）应仍执行
      setupExecFile((args) => {
        if (args[1] === "remove") {
          return { err: Object.assign(new Error("Command failed: git worktree remove"), { code: 128 }), stderr: "fatal: worktree locked" };
        }
        return { stdout: "" };
      });
      const handle = makeHandle();

      // 不应抛错
      await expect(mgr.cleanup(handle)).resolves.toBeUndefined();

      // branch -D 仍被调用
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "branch", "-D", handle.branch],
        expect.anything(),
        expect.anything(),
      );
      // 注册表仍被移除
      expect(mockRemove).toHaveBeenCalledWith(handle.branch);
    });

    it("[S5] keepBranch:true（归档回收）跳过 branch -D——分支是续聊重建依据", async () => {
      setupExecFile();
      const handle = makeHandle();

      await mgr.cleanup(handle, { keepBranch: true });

      // worktree remove 照常（释放 checkout 隔离）
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "worktree", "remove", "--force", handle.path],
        expect.objectContaining({ cwd: MAIN_CWD }),
        expect.anything(),
      );
      // 分支保留（reconstruct 按 `pi-sub-<subagentId>` 命名约定重建的依据）
      const branchDeletes = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] as readonly string[])[0] === "branch" && stripLeadingGitC(c[1] as readonly string[])[1] === "-D",
      );
      expect(branchDeletes).toHaveLength(0);
      // 注册表条目照常移除（分支存活但无 checkout——对账器方向二只扫 tmpdir 物理目录，不触碰）
      expect(mockRemove).toHaveBeenCalledWith(handle.branch);
    });
  });

  describe("collectPatch", () => {
    it("有改动返回 patch 文件", async () => {
      setupExecFile((args) => (args[0] === "diff" ? { stdout: "diff --git a/src\n+// new" } : { stdout: "" }));

      const handle = makeHandle();
      const patchFile = path.join(os.tmpdir(), `outside-${RECORD_ID}.patch`);

      const result = await mgr.collectPatch(handle, patchFile);

      expect(result.failed).toBe(false);
      expect(result.written).toBe(true);
      expect(mockExecFile).toHaveBeenCalledWith("git", ["-C", handle.path, "add", "-A"], expect.anything(), expect.anything());
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", handle.path, "diff", "--cached", BASE_COMMIT],
        expect.anything(),
        expect.anything(),
      );
    });

    it("无改动返回 failed=false, written=false（不写文件）", async () => {
      setupExecFile();
      const result = await mgr.collectPatch(makeHandle(), "/tmp/x.patch");
      expect(result.failed).toBe(false);
      expect(result.written).toBe(false);
    });

    it("patch 内容 = git diff stdout 原文（含尾部换行不被裁剪），git apply --check 兼容", async () => {
      // 真实 git diff 输出以 \n 结尾；旧实现 gitRunAsync resolve(stdout.trim())
      // 裁掉尾换行 → 落盘 patch 在干净副本上 `git apply --check` 报
      // "corrupt patch at line N"（2026-08-16 门 4 实测，exit 128）
      const rawDiff =
        "diff --git a/data.txt b/data.txt\n" +
        "index c690e0d..f858a88 100644\n" +
        "--- a/data.txt\n" +
        "+++ b/data.txt\n" +
        "@@ -1 +1,2 @@\n" +
        " base content\n" +
        "+appended\n";
      setupExecFile((args) => (args[0] === "diff" ? { stdout: rawDiff } : { stdout: "" }));

      await mgr.collectPatch(makeHandle(), "/tmp/x.patch");

      // 写盘字节与 diff stdout 逐字节一致（保真 = 不裁剪两端空白）
      const written = vi.mocked(fs.writeFileSync).mock.calls[0][1] as string;
      expect(written).toBe(rawDiff);
      expect(written.endsWith("\n")).toBe(true);
    });
  });

  // ============================================================
  // gitRunAsync 包装与 per-repo mutex（Phase 1 异步化新增）
  // ============================================================
  describe("gitRunAsync（经 collectPatch/cleanup 公共部分触达）", () => {
    it("非零退出：message 同构 + exitCode/stderr 属性（P-errshape：stderr 在 callback 第三参）", async () => {
      setupExecFile((args) => {
        if (args[0] === "diff") {
          return {
            err: Object.assign(new Error("Command failed: git diff --cached abc123def456\nfatal: bad object"), { code: 128 }),
            stderr: "fatal: bad object",
          };
        }
        return { stdout: "" };
      });

      // diff 无 try/catch，直接向上抛（与旧同步 gitRun 行为一致）
      const err = await mgr.collectPatch(makeHandle(), "/tmp/x.patch").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("git diff failed: Command failed: git diff --cached");
      expect((err as { exitCode?: number }).exitCode).toBe(128);
      expect((err as { stderr?: string }).stderr).toBe("fatal: bad object");
    });

    it("超时路径：killed+SIGTERM 标记 timedOut，不挂误导性 exitCode", async () => {
      setupExecFile((args) => {
        if (args[0] === "diff") {
          return { err: Object.assign(new Error("Command failed: git diff --cached"), { killed: true, signal: "SIGTERM", code: null }) };
        }
        return { stdout: "" };
      });

      const err = await mgr.collectPatch(makeHandle(), "/tmp/x.patch").catch((e: unknown) => e);
      expect((err as Error).message).toContain("git diff failed:");
      expect((err as { timedOut?: boolean }).timedOut).toBe(true);
      expect((err as { exitCode?: number }).exitCode).toBeUndefined();
    });

    it("per-repo mutex：同 repo 写类命令串行（最大并发 1），全部完成无饥饿", async () => {
      let active = 0;
      let maxActive = 0;
      // 异步完成 cb：若队列失效，后继命令的 impl 入口会先于前驱 cb 到达 → active=2
      mockExecFile.mockImplementation(
        (_cmd: string, args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
          args = stripLeadingGitC(args);
          active++;
          maxActive = Math.max(maxActive, active);
          setTimeout(() => {
            active--;
            cb(null, "", "");
          }, 5);
          void args;
        },
      );

      const distinct = [1, 2, 3].map((i) =>
        Object.freeze({ ...makeHandle(path.join(os.tmpdir(), `pi-sub-mut-${i}`)), branch: `pi-sub-mut-${i}` }),
      );
      await Promise.all(distinct.map((h) => mgr.cleanup(h)));

      // 同 repo 6 条写命令（3×(remove+branch -D)）全部执行（无饥饿）
      const writeCalls = mockExecFile.mock.calls.filter(
        (c) => (stripLeadingGitC(c[1] ?? [])[0] === "worktree" && stripLeadingGitC(c[1] ?? [])[1] === "remove") || (stripLeadingGitC(c[1] ?? [])[0] === "branch" && stripLeadingGitC(c[1] ?? [])[1] === "-D"),
      );
      expect(writeCalls).toHaveLength(6);
      // 队列生效：任何时刻至多 1 条写命令在途
      expect(maxActive).toBe(1);
    });

    it("mutex 前驱失败不传染后继：第一个 remove 失败，后续同 repo 写命令正常执行", async () => {
      let removeCount = 0;
      setupExecFile((args) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          removeCount++;
          if (removeCount === 1) {
            return { err: Object.assign(new Error("Command failed: git worktree remove"), { code: 128 }) };
          }
        }
        return { stdout: "" };
      });

      const h1 = Object.freeze({ ...makeHandle(), branch: "pi-sub-fail-1" });
      const h2 = Object.freeze({ ...makeHandle(), branch: "pi-sub-fail-2" });
      await Promise.all([mgr.cleanup(h1), mgr.cleanup(h2)]);

      // h2 的 remove 正常执行（第 2 次），h1/h2 的 branch -D 各自执行
      expect(removeCount).toBe(2);
      const branchCalls = mockExecFile.mock.calls.filter((c) => stripLeadingGitC(c[1] ?? [])[0] === "branch" && stripLeadingGitC(c[1] ?? [])[1] === "-D");
      expect(branchCalls).toHaveLength(2);
      // 两个注册表条目都移除（各自 cleanup 尾部执行）
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-fail-1");
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-fail-2");
    });
  });

  // ============================================================
  // [1.2 / 1.3] reconstruct 判定前置 + 陈旧元数据恢复原语
  // ============================================================

  describe("reconstruct", () => {
    it("[1.2] patch 备份丢失 → degrade-reopen 且零副作用（无 worktree add / 无前置 rmSync / 无注册表条目 / 无软链）", async () => {
      setupExecFile((args) => {
        if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${BASE_COMMIT}\n` };
        return { stdout: "" };
      });
      // checkout 残留目录存在（若判定不前置会被 rmSync 清掉）+ patch 备份不在盘 + node_modules 在
      mockExistsSync.mockImplementation((p: unknown) => {
        const s = String(p);
        if (s === PATCH_FILE) return false;
        if (s.includes("pi-sub-")) return true;
        if (s.includes("node_modules")) return true;
        return false;
      });

      const outcome = await mgr.reconstruct(MAIN_CWD, RECORD_ID, PATCH_FILE);

      expect(outcome).toMatchObject({ kind: "degrade-reopen" });
      if (outcome.kind === "degrade-reopen") {
        expect(outcome.reason).toContain("patch backup file is gone");
      }
      
      
      const gitCmds = mockExecFile.mock.calls.map((c) => stripLeadingGitC(c[1] as readonly string[]).join(" "));
      expect(gitCmds).toEqual([`rev-parse --verify pi-sub-${RECORD_ID}`]);
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(mockAdd).not.toHaveBeenCalled();
      expect(fs.symlinkSync).not.toHaveBeenCalled();
    });

    it("[1.3] 陈旧 git 登记 → prune + 重试成功（接共享原语），且不删既有分支（重建依据）", async () => {
      let addAttempts = 0;
      setupExecFile((args) => {
        if (args[0] === "rev-parse") return { stdout: `${BASE_COMMIT}\n` };
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return {
              err: Object.assign(
                new Error(`Command failed: git worktree add\nfatal: 'pi-sub-${RECORD_ID}' is already used by worktree at '/tmp/stale'`),
                { code: 128 },
              ),
            };
          }
        }
        return { stdout: "" };
      });
      mockExistsSync.mockImplementation(() => false);

      const outcome = await mgr.reconstruct(MAIN_CWD, RECORD_ID);

      expect(outcome.kind).toBe("rebuilt");
      expect(mockAdd).toHaveBeenCalledTimes(1);
      const relevant = mockExecFile.mock.calls
        .map((c) => stripLeadingGitC(c[1] as readonly string[]).join(" "))
        .filter((s) => s.startsWith("worktree") || s.startsWith("branch"));
      expect(relevant).toEqual([
        `worktree add ${expectedCreatePath(RECORD_ID)} pi-sub-${RECORD_ID}`,
        "worktree prune",
        `worktree add ${expectedCreatePath(RECORD_ID)} pi-sub-${RECORD_ID}`,
      ]);
      // 既有分支是重建依据（deleteStaleBranch=false）——恢复链绝不发 branch -D
      const branchCalls = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] as readonly string[])[0] === "branch",
      );
      expect(branchCalls).toHaveLength(0);
    });
  });

  describe("addWorktreeWithStaleRecovery（[1.3] 共享恢复原语）", () => {
    const PRIM_BRANCH = "pi-sub-prim-1";
    const PRIM_PATH = "/tmp/pi-subagents/enc/pi-sub-prim-1";
    /** `-b` 新建形态（create 调用方）。 */
    const NEW_BRANCH_ARGS = ["-b", PRIM_BRANCH, PRIM_PATH, "HEAD"];
    /** 既有分支检出形态（reconstruct 调用方）。 */
    const EXISTING_BRANCH_ARGS = [PRIM_PATH, PRIM_BRANCH];

    function gitError(msg: string): Error & { code?: number } {
      return Object.assign(new Error(msg), { code: 128 });
    }

    /** 脚本化 git 执行器（记录全部调用；script 返回 Error 即模拟该命令失败）。 */
    function scriptedRunner(
      script: (args: string[], index: number) => string | Error,
    ): { calls: string[][]; run: WorktreeGitRunner } {
      const calls: string[][] = [];
      const run: WorktreeGitRunner = async (args) => {
        calls.push(args);
        const result = script(calls[calls.length - 1]!, calls.length - 1);
        if (result instanceof Error) throw result;
        return result;
      };
      return { calls, run };
    }
    const lines = (calls: string[][]): string[] => calls.map((args) => args.join(" "));

    it("路径 1（首次成功）→ 不触发任何清理（无 prune / 无 rev-parse / 无 branch -D）", async () => {
      const { calls, run } = scriptedRunner(() => "");

      await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: NEW_BRANCH_ARGS,
        deleteStaleBranch: true,
      });

      expect(lines(calls)).toEqual([`worktree add ${NEW_BRANCH_ARGS.join(" ")}`]);
    });

    it("路径 2（陈旧登记 + 残留分支仍在）→ prune + branch -D + 重试成功", async () => {
      let addAttempts = 0;
      const { calls, run } = scriptedRunner((args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return gitError(`Command failed: git worktree add\nfatal: a branch named '${PRIM_BRANCH}' already exists`);
          }
        }
        return "";
      });

      await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: NEW_BRANCH_ARGS,
        deleteStaleBranch: true,
      });

      expect(lines(calls)).toEqual([
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
        "worktree prune",
        `rev-parse --verify ${PRIM_BRANCH}`,
        `branch -D ${PRIM_BRANCH}`,
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
      ]);
    });

    it("路径 2b（残留分支已不在，仅陈旧登记）→ prune 后直接重试，不调 branch -D", async () => {
      let addAttempts = 0;
      const { calls, run } = scriptedRunner((args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return gitError(`Command failed: git worktree add\nfatal: '${PRIM_PATH}' is a missing but already registered worktree`);
          }
        }
        if (args[0] === "rev-parse") return gitError(`fatal: Needed a single revision`);
        return "";
      });

      await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: NEW_BRANCH_ARGS,
        deleteStaleBranch: true,
      });

      expect(lines(calls)).toEqual([
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
        "worktree prune",
        `rev-parse --verify ${PRIM_BRANCH}`,
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
      ]);
    });

    it("路径 2c（deleteStaleBranch=false——reconstruct 既有分支形态）→ 只 prune + 重试，不删分支", async () => {
      let addAttempts = 0;
      const { calls, run } = scriptedRunner((args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return gitError(`Command failed: git worktree add\nfatal: '${PRIM_BRANCH}' is already used by worktree at '/tmp/stale'`);
          }
        }
        return "";
      });

      await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: EXISTING_BRANCH_ARGS,
        deleteStaleBranch: false,
      });

      expect(lines(calls)).toEqual([
        `worktree add ${EXISTING_BRANCH_ARGS.join(" ")}`,
        "worktree prune",
        `worktree add ${EXISTING_BRANCH_ARGS.join(" ")}`,
      ]);
    });

    it("prune 自身失败只记日志：不改变主流程（重试照常执行）", async () => {
      let addAttempts = 0;
      const { calls, run } = scriptedRunner((args) => {
        if (args[0] === "worktree" && args[1] === "prune") return gitError("fatal: unable to prune");
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) return gitError("Command failed: git worktree add\nfatal: stale metadata");
        }
        if (args[0] === "rev-parse") return gitError("fatal: Needed a single revision");
        return "";
      });

      await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: NEW_BRANCH_ARGS,
        deleteStaleBranch: true,
      });

      expect(lines(calls)).toEqual([
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
        "worktree prune",
        `rev-parse --verify ${PRIM_BRANCH}`,
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
      ]);
    });

    it("路径 3（重试仍失败）→ 照原样抛错（第二次 add 的错误，非首次）", async () => {
      let addAttempts = 0;
      const { calls, run } = scriptedRunner((args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          addAttempts++;
          if (addAttempts === 1) {
            return gitError(`Command failed: git worktree add\nfatal: a branch named '${PRIM_BRANCH}' already exists`);
          }
          return gitError("Command failed: git worktree add\nfatal: disk full while adding worktree");
        }
        return "";
      });

      const err = await addWorktreeWithStaleRecovery(run, {
        repo: MAIN_CWD,
        branch: PRIM_BRANCH,
        addArgs: NEW_BRANCH_ARGS,
        deleteStaleBranch: true,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("disk full while adding worktree");
      // 清理序列走完（prune + 删残留分支）后才上抛
      expect(lines(calls)).toEqual([
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
        "worktree prune",
        `rev-parse --verify ${PRIM_BRANCH}`,
        `branch -D ${PRIM_BRANCH}`,
        `worktree add ${NEW_BRANCH_ARGS.join(" ")}`,
      ]);
    });
  });

  // ============================================================
  // scan：全局注册表 + pid 死活判据（核心重构）
  // ============================================================
  describe("scan", () => {
    it("pid 已死的条目被清理（正常退出未 cleanup / 崩溃残留）", async () => {
      setupExecFile();
      injectEntry({ branch: "pi-sub-dead", pid: 11111 });
      mockIsProcessAlive.mockReturnValue(false); // pid 死

      await mgr.scan();

      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "worktree", "remove", "--force", expect.any(String)],
        expect.objectContaining({ cwd: MAIN_CWD }),
        expect.anything(),
      );
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "branch", "-D", "pi-sub-dead"],
        expect.objectContaining({ cwd: MAIN_CWD }),
        expect.anything(),
      );
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-dead");
    });

    it("pid 活的条目不删（绝不删活进程）", async () => {
      // 物理（磁盘）侧也 mock 存在（branch --list 返回该分支 + checkout 目录在）——
      // D5b 对账的两个方向（清孤儿 / 清幻影条目）都必须不动活条目。
      setupExecFile((args: readonly string[]) => {
        if (args[0] === "branch" && args[1] === "--list") return { stdout: "pi-sub-alive\n" };
        return { stdout: "" };
      });
      const checkout = path.join(os.tmpdir(), "pi-sub-orphan1");
      injectEntry({ branch: "pi-sub-alive", pid: 22222, checkout });
      mockIsProcessAlive.mockReturnValue(true); // pid 活
      mockExistsSync.mockImplementation((p: unknown) => String(p) === checkout);

      await mgr.scan();

      const removeCalls = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] ?? [])[0] === "worktree" && stripLeadingGitC(c[1] ?? [])[1] === "remove",
      );
      expect(removeCalls).toHaveLength(0);
      expect(mockRemove).not.toHaveBeenCalled();
    });

    it("崩溃残留：无终态 + pid 死 → 清理（原 P0 缺陷场景）", async () => {
      // 这是原 reaper 永远泄漏的场景：进程崩溃无人写终态 marker
      setupExecFile();
      injectEntry({ branch: "pi-sub-crash", pid: 33333 });
      mockIsProcessAlive.mockReturnValue(false); // 崩溃后进程已死

      await mgr.scan();

      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "branch", "-D", "pi-sub-crash"],
        expect.anything(),
        expect.anything(),
      );
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-crash");
    });

    it("pid=0 + 未超 SPAWN_GRACE → 跳过（可能正在 spawn）", async () => {
      setupExecFile();
      injectEntry({ branch: "pi-sub-spawning", pid: 0, createdAt: Date.now() });

      await mgr.scan();

      const removeCalls = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] ?? [])[0] === "worktree" && stripLeadingGitC(c[1] ?? [])[1] === "remove",
      );
      expect(removeCalls).toHaveLength(0);
    });

    it("pid=0 + 超 SPAWN_GRACE → 清理（create 后崩溃）", async () => {
      setupExecFile();
      const sixtyOneMinAgo = Date.now() - 61 * 60 * 1000;
      injectEntry({ branch: "pi-sub-spawn-crash", pid: 0, createdAt: sixtyOneMinAgo });

      await mgr.scan();

      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        ["-C", MAIN_CWD, "branch", "-D", "pi-sub-spawn-crash"],
        expect.anything(),
        expect.anything(),
      );
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-spawn-crash");
    });

    it("跨 repo 清理：条目 repo 字段作为 git -C 目标", async () => {
      setupExecFile();
      const OTHER_REPO = "/home/user/other-repo";
      injectEntry({ branch: "pi-sub-cross", pid: 44444, repo: OTHER_REPO });
      mockIsProcessAlive.mockReturnValue(false);

      await mgr.scan();

      // git 命令的 cwd 应为 OTHER_REPO，非 MAIN_CWD
      expect(mockExecFile).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["branch", "-D", "pi-sub-cross"]),
        expect.objectContaining({ cwd: OTHER_REPO }),
        expect.anything(),
      );
    });

    it("空注册表时无操作", async () => {
      setupExecFile();
      // registryEntries 已在 beforeEach 清空
      await mgr.scan();
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(mockRemove).not.toHaveBeenCalled();
    });

    it("worktree remove 失败时 branch -D + 注册表移除仍执行（best-effort）", async () => {
      setupExecFile((args) => {
        if (args[0] === "worktree") {
          return { err: Object.assign(new Error("Command failed: git worktree remove"), { code: 128 }) };
        }
        return { stdout: "" };
      });
      injectEntry({ branch: "pi-sub-stubborn", pid: 55555 });
      mockIsProcessAlive.mockReturnValue(false);

      await mgr.scan();

      // branch -D 仍被调用（两次 git 调用各自独立）
      const branchDeleteCalls = mockExecFile.mock.calls.filter(
        (c) => stripLeadingGitC(c[1] ?? [])[0] === "branch" && stripLeadingGitC(c[1] ?? [])[1] === "-D",
      );
      expect(branchDeleteCalls).toHaveLength(1);
      expect(mockRemove).toHaveBeenCalledWith("pi-sub-stubborn");
    });
  });
});

// worktree 能力三口挂点契约单测（mock 型：WorktreeManager 用内存替身，零 FS / 零 git）。
//
// 覆盖判据（设计 v13.1「附加能力：worktree 隔离」+ F19）：
// - workingDirOf：未请求隔离 → undefined 零副作用；首建 → create；绑定丢失（跨重启）→ reconstruct
// - workingDirOf：重建依据消亡 → 不静默新建隔离目录（抛错，交调用方裁决 cwd 回落）
// - onExecutionSettled：快照先于销毁的顺序（collectPatch 先于 cleanup）+ 保留分支
// - 落定后再次 workingDirOf：重建（cleanup 已清 checkout）

function makeCapabilityHandle(sessionId: string): WorktreeHandle {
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
      return makeCapabilityHandle(id);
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
    const handle = makeCapabilityHandle("s1");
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
    expect(await cap.workingDirOf("s1")).toBe(makeCapabilityHandle("s1").path);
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
    const handle = makeCapabilityHandle("s1");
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
    const handle = makeCapabilityHandle("s1");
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
    const handle = makeCapabilityHandle("s1");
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


describe("WorktreeManager gitRunAsync GIT_* 环境污染隔离（纯 mock execFile）", () => {
  it("所有 git 调用前置 -C opts.cwd 且 env 剥除全部重定向键（保留 PATH 与 GIT_AUTHOR_*），幂等去重已有 -C", async () => {
    mockExecFile.mockClear();
    registryEntries.length = 0;
    setupCleanTree();
    const savedEnv = { ...process.env };
    try {
      for (const key of GIT_REPO_REDIRECT_ENV_KEYS) process.env[key] = `/injected-victim/${key}`;
      process.env.GIT_CONFIG_KEY_0 = "core.bare";
      process.env.GIT_CONFIG_VALUE_0 = "true";
      process.env.GIT_CONFIG_PARAMETERS = "'core.bare'=true";
      process.env.GIT_AUTHOR_NAME = "KeepAuthor";

      const mgr = new WorktreeManager(AGENT_DIR);
      await mgr.create(MAIN_CWD, RECORD_ID);

      expect(mockExecFile.mock.calls.length).toBeGreaterThan(0);
      for (const call of mockExecFile.mock.calls) {
        const args = call[1] as readonly string[];
        expect(args.slice(0, 2)).toEqual(["-C", MAIN_CWD]);
        expect(args.filter((a) => a === "-C")).toHaveLength(1);
        const opts = call[2] as { cwd: string; env: Record<string, string> };
        expect(opts.cwd).toBe(MAIN_CWD);
        for (const key of GIT_REPO_REDIRECT_ENV_KEYS) expect(opts.env[key]).toBeUndefined();
        expect(opts.env.GIT_CONFIG_KEY_0).toBeUndefined();
        expect(opts.env.GIT_CONFIG_VALUE_0).toBeUndefined();
        expect(opts.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
        expect(opts.env.GIT_AUTHOR_NAME).toBe("KeepAuthor");
        expect(opts.env.PATH).toBe(savedEnv.PATH);
      }

      const stripped = stripGitRepoEnv(process.env);
      expect(stripped.GIT_DIR).toBeUndefined();
      expect(stripped.GIT_CONFIG_KEY_99).toBeUndefined();
      expect(stripped.PATH).toBe(savedEnv.PATH);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });
});
