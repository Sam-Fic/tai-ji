
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { encodeCwd, getSessionSubagentSessionsDir } from "@taiji/shared/paths";
import { WorktreeRegistry } from "../worktree/worktree-registry.ts";
import {
  RECONCILE_SKIP_ESCALATION_CYCLES,
  WorktreeManager,
  isGitRepoRedirectEnvKey,
  stripGitRepoEnv,
} from "../worktree/worktree-manager.ts";
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));


/** 原始 TMPDIR（beforeEach 重定向、afterEach 还原）。 */
const ORIG_TMPDIR = os.tmpdir();

/**
 * in-process fixture 开关（默认组道的 git / pid 探活桩）。
 *
 * git = true 时 execFile 走 gitScript（脚本化 git，记录全部命令）；alive = true 时
 * isProcessAlive 按 alivePids 集合判定。CI-only 真实 git 轨道两个开关都置 false，
 * 交还真实实现（execFile 真起 git 子进程 / process.kill 真探活）。
 */
const fakeIo = vi.hoisted(() => ({
  git: false,
  gitScript: null as null | ((args: string[], cwd: string) => string | Error),
  alive: false,
  alivePids: new Set<number>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileStub = ((
    file: string,
    args: readonly string[],
    options: unknown,
    // execFile 的 err.code 运行时是数字（GitRunError 据此取 exitCode），NodeJS.ErrnoException
    // 的 code 类型是 string——本桩自定回调签名，外层一次性转成真实 execFile 重载签名。
    callback: (err: (Error & { code?: number }) | null, stdout: string, stderr: string) => void,
  ): void => {
    if (!fakeIo.git) {
      (actual.execFile as unknown as (...a: unknown[]) => void)(file, args, options, callback);
      return;
    }
    const script = fakeIo.gitScript;
    const cmdArgs = args[0] === "-C" ? args.slice(2) : [...args];
    const result = script === null ? "" : script(cmdArgs, (options as { cwd: string }).cwd);
    if (result instanceof Error) {
      callback(Object.assign(result, { code: 128 }), "", result.message);
      return;
    }
    callback(null, result, "");
  }) as unknown as typeof actual.execFile;
  return { ...actual, execFile: execFileStub };
});

vi.mock("../persistence/alive-store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/alive-store.ts")>();
  return {
    ...actual,
    isProcessAlive: (pid: number): boolean =>
      fakeIo.alive ? fakeIo.alivePids.has(pid) : actual.isProcessAlive(pid),
  };
});


/**
 * fixture 专用 git 包装：双保险限定 git 操作只能落在 fixture repo 自身。
 *
 * [HISTORICAL] 2026-12-31 实测事故：bun 门禁趟（pre-commit 语境）下本文件 fixture 的
 * git 调用曾漂移到宿主真实仓库（init 形态 commit 写进宿主 HEAD + 清空宿主索引，
 * committer = 本 fixture 身份）。根因已定位：pre-commit 钩子注入 GIT_DIR /
 * GIT_INDEX_FILE 等 git 仓库重定向 env（env 覆盖优先于 -C 与 cwd）；修复 =
 * WorktreeManager.gitRunAsync 经 stripGitRepoEnv 剥 env + 显式 -C，本文件同步做
 * 双保险：-C 与 cwd 同指 repo（任一失效另一兜住）+ realpath 化绝对路径 + 剥
 * GIT_* 重定向 env（含 beforeEach/afterEach 测试进程 env 净化）+ 非 init 命令断言
 * <repo>/.git 在场（漂移即 fail-fast，不静默落到外层仓库）+ toplevel 断言。
 */
const FIXTURE_GIT_ENV = (): NodeJS.ProcessEnv => stripGitRepoEnv(process.env);

/** 测试进程 process.env 级 GIT_* 净化：根级 beforeEach 剥除并记录原值，afterEach 原样恢复。 */
const ambientGitEnvBackup = new Map<string, string | undefined>();

beforeEach(() => {
  ambientGitEnvBackup.clear();
  for (const key of Object.keys(process.env)) {
    if (isGitRepoRedirectEnvKey(key)) {
      ambientGitEnvBackup.set(key, process.env[key]);
      delete process.env[key];
    }
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (isGitRepoRedirectEnvKey(key)) delete process.env[key];
  }
  for (const [key, value] of ambientGitEnvBackup) {
    if (value !== undefined) process.env[key] = value;
  }
  ambientGitEnvBackup.clear();
});

/** fixture 仓初始化（init/config/初始提交/toplevel 断言——metrics 重复块消重收敛）。 */
function initFixtureRepo(repo: string): void {
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@test.local");
  git(repo, "config", "user.name", "test");
  fs.writeFileSync(path.join(repo, "a.txt"), "init\n", "utf-8");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  assertFixtureToplevel(repo);
}

function assertFixtureToplevel(repo: string): void {
  const canonical = fs.realpathSync(repo);
  const out = execFileSync("git", ["-C", canonical, "rev-parse", "--show-toplevel"], {
    encoding: "utf-8",
    cwd: canonical,
    env: FIXTURE_GIT_ENV(),
  }).trim();
  if (fs.realpathSync(out) !== canonical) {
    throw new Error(`fixture git toplevel 断言失败：期望 ${canonical}，实得 ${out}——拒绝执行破坏性测试操作`);
  }
}

function git(repo: string, ...args: string[]): string {
  const canonical = fs.realpathSync(repo);
  // init 是 .git 的创建者，豁免在场断言；其余命令（add/commit/config…）前断言
  // <repo>/.git 在场——fixture git 只准操作已 init 的 fixture repo，漂移即 fail-fast。
  if (args[0] !== "init" && !fs.existsSync(path.join(canonical, ".git"))) {
    throw new Error(`fixture git() 前置断言失败：<repo>/.git 不存在（漂移防护 fail-fast）: ${canonical}`);
  }
  return execFileSync("git", ["-C", canonical, ...args], {
    encoding: "utf-8",
    cwd: canonical,
    env: FIXTURE_GIT_ENV(),
  }).trim();
}

/** 脚本化 git 的磁盘状态（分支全集 + branch↔checkout 反查 + 命令流水）。 */
interface FakeGitState {
  /** repo → 该 repo 的分支全集（`branch --list` 的回答源）。 */
  readonly branches: Map<string, Set<string>>;
  /** branch → checkout 路径（`worktree remove` 反查删分支用）。 */
  readonly checkoutByBranch: Map<string, string>;
  /** 全部 git 命令流水（断言清理序列与幂等性用）。 */
  readonly calls: string[];
}

/** 建一个空 fake git 状态。 */
function createFakeGit(): FakeGitState {
  return { branches: new Map(), checkoutByBranch: new Map(), calls: [] };
}

/** 把 script 挂到当前 fake git 状态。 */
function useFakeGit(state: FakeGitState): void {
  fakeIo.git = true;
  fakeIo.gitScript = (args, cwd) => {
    state.calls.push(args.join(" "));
    if (args[0] === "branch" && args[1] === "--list") {
      return [...(state.branches.get(cwd) ?? [])].join("\n");
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      const target = args[3];
      for (const [branch, checkout] of state.checkoutByBranch) {
        if (checkout === target) {
          state.branches.get(cwd)?.delete(branch);
          state.checkoutByBranch.delete(branch);
        }
      }
      return "";
    }
    if (args[0] === "worktree" && args[1] === "prune") return "";
    if (args[0] === "branch" && args[1] === "-D") {
      state.branches.get(cwd)?.delete(args[2] ?? "");
      return "";
    }
    return "";
  };
}

// ============================================================
// 默认组道：in-process fixture（无真 git、无真进程）
// ============================================================

describe("WorktreeManager.scan 对账双向 diff（D5b，in-process fixture）", () => {
  let outerDir: string;
  let agentDir: string;
  let repo: string;
  let enc: string;
  let registry: WorktreeRegistry;
  let mgr: WorktreeManager;
  let fakeGit: FakeGitState;

  beforeEach(() => {
    outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-reconcile-it-"));
    // 磁盘侧扫描根重定向：os.tmpdir() 跟随 TMPDIR env（darwin/linux 均如此）
    process.env.TMPDIR = outerDir;
    // [session-store-layout-inversion] 对账活信号根 = session 存储树
    // getSessionStoreDir()（env dataDir）——重定向进 outerDir 内，构造
    // WorktreeManager 前置（reconciler 构造期解析 storeRoot）
    process.env.TAIJI_AGENT_DATA_DIR = path.join(outerDir, "engine-data");
    agentDir = path.join(outerDir, "agent");
    repo = path.join(outerDir, "repo");
    enc = encodeCwd(repo);

    fakeGit = createFakeGit();
    useFakeGit(fakeGit);
    fakeIo.alive = true;
    fakeIo.alivePids.clear();

    registry = new WorktreeRegistry(agentDir);
    mgr = new WorktreeManager(agentDir);
  });

  afterEach(() => {
    fakeIo.git = false;
    fakeIo.gitScript = null;
    fakeIo.alive = false;
    process.env.TMPDIR = ORIG_TMPDIR;
    delete process.env.TAIJI_AGENT_DATA_DIR;
    fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 建一个物理 worktree：checkout 目录 + .git 指针文件（repo 推导源）+ fake git 分支登记。
   *  路径布局与 create() 同源（os.tmpdir()/pi-subagents/<enc>/<branch>）。 */
  function makePhysicalWorktree(branch: string): string {
    const checkout = path.join(outerDir, "pi-subagents", enc, branch);
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(
      path.join(checkout, ".git"),
      `gitdir: ${path.join(repo, ".git", "worktrees", branch)}\n`,
      "utf-8",
    );
    fakeGit.branches.set(repo, (fakeGit.branches.get(repo) ?? new Set()).add(branch));
    fakeGit.checkoutByBranch.set(branch, checkout);
    return checkout;
  }

  /** 在 <storeRoot>/<sid>/subagents/sessions/ 下写一个 .alive marker
   *  （[session-store-layout-inversion] 活信号随 subagent 文族落 session 存储树），
   *  并把 pid 注册进探活桩的活集合。 */
  function writeAliveMarker(sessionId: string, pid: number): void {
    const sessions = getSessionSubagentSessionsDir(sessionId);
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, `${sessionId}.jsonl.alive`),
      JSON.stringify({ pid, id: sessionId, startedAt: Date.now() }),
      "utf-8",
    );
    fakeIo.alivePids.add(pid);
  }

  /** 把目录 mtime 设到 grace 之前（对账判据的 createdAt 近似）。 */
  function ageBeyondGrace(dir: string): void {
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(dir, past, past);
  }

  /** 清理类命令流水（worktree remove / prune / branch -D）。 */
  function cleanupCalls(): string[] {
    return fakeGit.calls.filter(
      (c) => c.startsWith("worktree remove") || c.startsWith("worktree prune") || c.startsWith("branch -D"),
    );
  }

  it("物理有 + 注册无 + 无活 pid + 超 grace → 清分支与目录", async () => {
    const checkout = makePhysicalWorktree("pi-sub-t1");
    ageBeyondGrace(checkout);

    await mgr.scan();

    expect(fs.existsSync(checkout)).toBe(false);
    expect([...(fakeGit.branches.get(repo) ?? [])]).toEqual([]); // 分支已删
    expect(registry.load()).toEqual([]);
    // 死体清理序列：worktree remove → prune → branch -D（目录由兜底 rmSync 收尾）
    expect(cleanupCalls()).toEqual([
      `worktree remove --force ${checkout}`,
      "worktree prune",
      "branch -D pi-sub-t1",
    ]);
  });

  it("物理有 + 注册无 + 未超 grace（create 窗口）→ 跳过不删", async () => {
    const checkout = makePhysicalWorktree("pi-sub-t2");
    // mtime 保持「现在」——另一进程 worktree add 完成到 registry.add 落盘之间的窗口

    await mgr.scan();

    expect(fs.existsSync(checkout)).toBe(true);
    expect([...(fakeGit.branches.get(repo) ?? [])]).toEqual(["pi-sub-t2"]);
    expect(registry.load()).toEqual([]);
    expect(cleanupCalls()).toEqual([]); // 宽限窗内零清理动作
  });

  it("物理有 + 注册无 + 恰好 1 活 pid + 1 残留 → 补写回注册表（自愈）", async () => {
    const checkout = makePhysicalWorktree("pi-sub-t3");
    writeAliveMarker("s-t3", 4242);

    await mgr.scan();

    const entries = registry.load();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ branch: "pi-sub-t3", checkout, pid: 4242 });
    // 物理资源未被删（自愈而非只删）
    expect(fs.existsSync(checkout)).toBe(true);
    expect(cleanupCalls()).toEqual([]);
  });

  it("注册有（pid 活）+ 物理无 → 移除幻影条目", async () => {
    // pid 活使阶段一孤儿清理跳过，隔离方向一的独立语义
    await registry.add({
      repo,
      branch: "pi-sub-ghost",
      checkout: path.join(outerDir, "pi-subagents", enc, "pi-sub-ghost"),
      pid: 4242,
      createdAt: Date.now(),
    });
    fakeIo.alivePids.add(4242);

    await mgr.scan();

    expect(registry.load()).toEqual([]);
    // 幻影条目是纯清账：不删任何 git 资源（分支与 checkout 本就不存在）
    expect(cleanupCalls()).toEqual([]);
  });

  it("多残留 + 多活 pid（对应歧义）→ 跳过不动", async () => {
    const c1 = makePhysicalWorktree("pi-sub-m1");
    const c2 = makePhysicalWorktree("pi-sub-m2");
    ageBeyondGrace(c1);
    ageBeyondGrace(c2);
    writeAliveMarker("s-m1", 1001);
    writeAliveMarker("s-m2", 1002);

    await mgr.scan();

    // 歧义 → 本周期全部跳过（宁延迟勿误删），下周期活 pid 消失后收敛
    expect(fs.existsSync(c1)).toBe(true);
    expect(fs.existsSync(c2)).toBe(true);
    expect(registry.load()).toEqual([]);
    expect(cleanupCalls()).toEqual([]);
  });

  it("幂等：连续两次 scan 结果一致（无重复动作）", async () => {
    const checkout = makePhysicalWorktree("pi-sub-idem");
    ageBeyondGrace(checkout);

    await mgr.scan();
    expect(fs.existsSync(checkout)).toBe(false);

    fakeGit.calls.length = 0;
    await mgr.scan();

    // 第二轮无任何 git 动作（残留已收敛、注册表已空）——幂等由「零命令」证
    expect(fakeGit.calls).toEqual([]);
  });
});

// ============================================================
// CI-only 轨道：真实 git repo + 真实 worktree 元数据
// ============================================================

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `WorktreeManager.scan 物理（磁盘）侧对账（D5b，真实 git）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
    let baseDir: string;
    let agentDir: string;
    let repo: string;
    let enc: string;
    let registry: WorktreeRegistry;
    let mgr: WorktreeManager;
    /** 真实系统 tmp 下的测试根（TMPDIR 重定向目标）。 */
    let outerDir: string;

    beforeEach(() => {
      outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-reconcile-it-"));
      // 磁盘侧扫描根重定向：os.tmpdir() 跟随 TMPDIR env（darwin/linux 均如此）
      process.env.TMPDIR = outerDir;
      // [session-store-layout-inversion] 对账活信号根 = session 存储树
      // getSessionStoreDir()（env dataDir）——重定向进 outerDir 内，构造
      // WorktreeManager 前置（reconciler 构造期解析 storeRoot）
      process.env.TAIJI_AGENT_DATA_DIR = path.join(outerDir, "engine-data");
      baseDir = outerDir;

      agentDir = path.join(baseDir, "agent");
      repo = path.join(baseDir, "repo");
      fs.mkdirSync(repo, { recursive: true });
      initFixtureRepo(repo);

      enc = encodeCwd(repo);
      registry = new WorktreeRegistry(agentDir);
      mgr = new WorktreeManager(agentDir);
    });

    afterEach(() => {
      process.env.TMPDIR = ORIG_TMPDIR;
      delete process.env.TAIJI_AGENT_DATA_DIR;
      fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    /** 建一个物理 worktree（按 create() 的真实路径布局，绕过 WorktreeManager.create 的脏树校验）。 */
    function makePhysicalWorktree(branch: string): string {
      const checkout = path.join(baseDir, "pi-subagents", enc, branch);
      git(repo, "worktree", "add", "-q", "-b", branch, checkout, "HEAD");
      return checkout;
    }

    /** 在 <storeRoot>/<sid>/subagents/sessions/ 下写一个 .alive marker
     *  （[session-store-layout-inversion] 活信号随 subagent 文族落 session 存储树）。 */
    function writeAliveMarker(sessionId: string, pid: number): void {
      const sessions = getSessionSubagentSessionsDir(sessionId);
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(
        path.join(sessions, `${sessionId}.jsonl.alive`),
        JSON.stringify({ pid, id: sessionId, startedAt: Date.now() }),
        "utf-8",
      );
    }

    /** 把目录 mtime 设到 grace 之前（对账判据的 createdAt 近似）。 */
    function ageBeyondGrace(dir: string): void {
      const past = new Date(Date.now() - 120_000);
      fs.utimesSync(dir, past, past);
    }

    it("物理有 + 注册无 + 无活 pid + 超 grace → 清分支与目录", async () => {
      const checkout = makePhysicalWorktree("pi-sub-t1");
      ageBeyondGrace(checkout);

      await mgr.scan();

      expect(fs.existsSync(checkout)).toBe(false);
      expect(git(repo, "branch", "--list", "pi-sub-*")).toBe("");
      expect(registry.load()).toEqual([]);
    });

    it("物理有 + 注册无 + 未超 grace（create 窗口）→ 跳过不删", async () => {
      const checkout = makePhysicalWorktree("pi-sub-t2");
      // mtime 保持「现在」——另一进程 worktree add 完成到 registry.add 落盘之间的窗口

      await mgr.scan();

      expect(fs.existsSync(checkout)).toBe(true);
      expect(git(repo, "branch", "--list", "pi-sub-t2")).not.toBe("");
    });

    it("物理有 + 注册无 + 恰好 1 活 pid + 1 残留 → 补写回注册表（自愈）", async () => {
      const checkout = makePhysicalWorktree("pi-sub-t3");
      // 活 pid 用本测试进程（isProcessAlive 真实调用必活）
      writeAliveMarker("s-t3", process.pid);

      await mgr.scan();

      const entries = registry.load();
      expect(entries).toHaveLength(1);
      expect(entries[0].branch).toBe("pi-sub-t3");
      expect(entries[0].pid).toBe(process.pid);
      expect(entries[0].checkout).toBe(checkout);
      // 物理资源未被删（自愈而非只删）
      expect(fs.existsSync(checkout)).toBe(true);
    });

    it("注册有（pid 活）+ 物理无 → 移除幻影条目", async () => {
      // pid 活（本进程）使阶段一孤儿清理跳过，隔离方向一的独立语义
      await registry.add({
        repo,
        branch: "pi-sub-ghost",
        checkout: path.join(baseDir, "pi-subagents", enc, "pi-sub-ghost"),
        pid: process.pid,
        createdAt: Date.now(),
      });

      await mgr.scan();

      expect(registry.load()).toEqual([]);
    });

    it("多残留 + 多活 pid（对应歧义）→ 跳过不动", async () => {
      const c1 = makePhysicalWorktree("pi-sub-m1");
      const c2 = makePhysicalWorktree("pi-sub-m2");
      ageBeyondGrace(c1);
      ageBeyondGrace(c2);
      // 第二个「活 pid」用真实 sleep 子进程（与 process.pid 不同值）
      const sleeper = spawn("sleep", ["60"]);
      try {
        expect(sleeper.pid).toBeTruthy();
        writeAliveMarker("s-m1", process.pid);
        writeAliveMarker("s-m2", sleeper.pid as number);

        await mgr.scan();

        // 歧义 → 本周期全部跳过（宁延迟勿误删），下周期活 pid 消失后收敛
        expect(fs.existsSync(c1)).toBe(true);
        expect(fs.existsSync(c2)).toBe(true);
        expect(registry.load()).toEqual([]);
      } finally {
        sleeper.kill("SIGKILL");
      }
    });

    it("幂等：连续两次 scan 结果一致（无重复动作）", async () => {
      const checkout = makePhysicalWorktree("pi-sub-idem");
      ageBeyondGrace(checkout);

      await mgr.scan();
      await mgr.scan();

      expect(fs.existsSync(checkout)).toBe(false);
      expect(git(repo, "branch", "--list", "pi-sub-*")).toBe("");
    });
  },
);

// ══════ 来源: worktree-reconcile-aging.test.ts ══════

/** 升级 warn 调用（按消息锚文本过滤）。 */
function escalationCalls(): Array<{ msg: string; data: Record<string, unknown> }> {
  return loggerMock.warn.mock.calls
    .filter((c) => typeof c[0] === "string" && c[0].includes("manual cleanup may be needed"))
    .map((c) => ({ msg: c[0] as string, data: (c[1] ?? {}) as Record<string, unknown> }));
}

// ============================================================
// 默认组道：in-process fixture（无真 git、无 spawn sleep）
// ============================================================

describe("WorktreeManager 对账歧义跳过老化（PS-12 措施⑤，in-process fixture）", () => {
  let outerDir: string;
  let agentDir: string;
  let repo: string;
  let enc: string;
  let registry: WorktreeRegistry;
  let mgr: WorktreeManager;
  let fakeGit: FakeGitState;

  beforeEach(() => {
    outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-reconcile-aging-"));
    process.env.TMPDIR = outerDir;
    // [session-store-layout-inversion] 对账活信号根 = session 存储树
    // getSessionStoreDir()（env dataDir）——重定向进 outerDir 内（rmSync 外层一并清），
    // 构造 WorktreeManager 前置（reconciler 构造期解析 storeRoot）
    process.env.TAIJI_AGENT_DATA_DIR = path.join(outerDir, "engine-data");

    agentDir = path.join(outerDir, "agent");
    repo = path.join(outerDir, "repo");
    enc = encodeCwd(repo);

    fakeGit = createFakeGit();
    useFakeGit(fakeGit);
    fakeIo.alive = true;
    fakeIo.alivePids.clear();

    registry = new WorktreeRegistry(agentDir);
    mgr = new WorktreeManager(agentDir);
    loggerMock.warn.mockClear();
  });

  afterEach(() => {
    fakeIo.git = false;
    fakeIo.gitScript = null;
    fakeIo.alive = false;
    process.env.TMPDIR = ORIG_TMPDIR;
    delete process.env.TAIJI_AGENT_DATA_DIR;
    fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 建一个物理 worktree：checkout 目录 + .git 指针文件（repo 推导源）+ fake git 分支登记。 */
  function makePhysicalWorktree(branch: string): string {
    const checkout = path.join(outerDir, "pi-subagents", enc, branch);
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(
      path.join(checkout, ".git"),
      `gitdir: ${path.join(repo, ".git", "worktrees", branch)}\n`,
      "utf-8",
    );
    fakeGit.branches.set(repo, (fakeGit.branches.get(repo) ?? new Set()).add(branch));
    fakeGit.checkoutByBranch.set(branch, checkout);
    return checkout;
  }

  /** 在 <storeRoot>/<sid>/subagents/sessions/ 下写一个 .alive marker
   *  （[session-store-layout-inversion] 活信号随 subagent 文族落 session 存储树），
   *  并把 pid 注册进探活桩的活集合。 */
  function writeAliveMarker(sessionId: string, pid: number): void {
    const sessions = getSessionSubagentSessionsDir(sessionId);
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, `${sessionId}.jsonl.alive`),
      JSON.stringify({ pid, id: sessionId, startedAt: Date.now() }),
      "utf-8",
    );
    fakeIo.alivePids.add(pid);
  }

  it("阈值前保持普通 warn，第 N 周期升级含磁盘路径与清理指引（资源不动）", async () => {
    const c1 = makePhysicalWorktree("pi-sub-a1");
    const c2 = makePhysicalWorktree("pi-sub-a2");
    writeAliveMarker("s-a1", 1001);
    writeAliveMarker("s-a2", 1002);

    // 阈值前（N-1 周期）：无升级消息，资源原样（宁延迟勿误删语义不变）
    for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
      await mgr.scan();
    }
    expect(escalationCalls()).toEqual([]);
    expect(fs.existsSync(c1)).toBe(true);
    expect(fs.existsSync(c2)).toBe(true);

    // 第 N 周期：升级 warn——每个残留路径一条，含路径与人工清理指引
    await mgr.scan();
    const calls = escalationCalls();
    expect(calls.length).toBe(2); // c1 / c2 各一条
    for (const checkout of [c1, c2]) {
      const hit = calls.find((c) => c.msg.includes(checkout));
      expect(hit).toBeDefined();
      expect(hit?.msg).toContain("worktree list");
      expect(hit?.msg).toContain("worktree remove --force");
      expect(hit?.msg).toContain("branch -D");
      expect(hit?.msg).toContain("rm -rf");
      expect(hit?.msg).toContain(`skipped for ${RECONCILE_SKIP_ESCALATION_CYCLES} consecutive cycles`);
    }
    // 结构化字段：branch/checkout/skippedCycles 可机读。
    // （in-process 轨道的 repo 来自 .git 指针文件内容——本用例自己写的字面路径；
    //  真实 git 轨道下它是 git 解析产物，macOS 上为 realpath 形态 /private/var/...）
    const data1 = calls.find((c) => c.data.checkout === c1)?.data;
    expect(data1?.branch).toBe("pi-sub-a1");
    expect(data1?.repo).toBe(repo);
    expect(data1?.skippedCycles).toBe(RECONCILE_SKIP_ESCALATION_CYCLES);

    // 升级 warn 是提醒不是清理动作：物理资源与注册表未动
    expect(fs.existsSync(c1)).toBe(true);
    expect(fs.existsSync(c2)).toBe(true);
    expect(registry.load()).toEqual([]);
  });

  it("重置语义：自愈补写（出现对应）后计数清零，重现歧义需重新连续 N 周期", async () => {
    const c1 = makePhysicalWorktree("pi-sub-r1");
    const c2 = makePhysicalWorktree("pi-sub-r2");
    writeAliveMarker("s-r1", 1001);
    writeAliveMarker("s-r2", 1002);

    // 累计 N-1 周期歧义（未达阈值）
    for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
      await mgr.scan();
    }
    expect(escalationCalls()).toEqual([]);

    // 出现对应：s-r2 pid 死 + c2 删除 → 1 活 pid ↔ 1 残留 → 自愈补写 c1
    fakeIo.alivePids.delete(1002);
    fs.rmSync(c2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    await mgr.scan();
    expect(registry.load().map((e) => e.branch)).toEqual(["pi-sub-r1"]);
    expect(escalationCalls()).toEqual([]);

    // 重现歧义：c1 退出注册表 + 新残留 c3 + 新活 pid。
    // c1 的历史歧义计数已被自愈轮清零——若未清零（陈账 N-1），下面第 1 轮就达
    // 阈值升级；断言 N-1 轮内无升级即证明重置生效。
    await registry.remove("pi-sub-r1");
    const c3 = makePhysicalWorktree("pi-sub-r3");
    writeAliveMarker("s-r3", 1003);
    for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
      await mgr.scan();
    }
    expect(escalationCalls()).toEqual([]);

    // 第 N 轮：升级（新计数从 1 起步走满阈值）
    await mgr.scan();
    const msgs = escalationCalls().map((c) => c.msg);
    expect(msgs.some((m) => m.includes(c1))).toBe(true);
    expect(msgs.some((m) => m.includes(c3))).toBe(true);
  });
});

// ============================================================
// CI-only 轨道：真实 git repo + 真实 sleep 子进程（真 pid 探活）
// ============================================================

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `WorktreeManager 对账歧义跳过老化（PS-12 措施⑤，真实 git + 真进程）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
    let outerDir: string;
    let agentDir: string;
    let repo: string;
    let enc: string;
    let registry: WorktreeRegistry;
    let mgr: WorktreeManager;

    beforeEach(() => {
      outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-reconcile-aging-"));
      process.env.TMPDIR = outerDir;
      // [session-store-layout-inversion] 对账活信号根 = session 存储树
      // getSessionStoreDir()（env dataDir）——重定向进 outerDir 内（rmSync 外层一并清），
      // 构造 WorktreeManager 前置（reconciler 构造期解析 storeRoot）
      process.env.TAIJI_AGENT_DATA_DIR = path.join(outerDir, "engine-data");

      agentDir = path.join(outerDir, "agent");
      repo = path.join(outerDir, "repo");
      fs.mkdirSync(repo, { recursive: true });
      initFixtureRepo(repo);

      enc = encodeCwd(repo);
      registry = new WorktreeRegistry(agentDir);
      mgr = new WorktreeManager(agentDir);
      loggerMock.warn.mockClear();
    });

    afterEach(() => {
      process.env.TMPDIR = ORIG_TMPDIR;
      delete process.env.TAIJI_AGENT_DATA_DIR;
      fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    /** 建一个物理 worktree（绕过 WorktreeManager.create 的脏树校验，路径布局同 create）。 */
    function makePhysicalWorktree(branch: string): string {
      const checkout = path.join(outerDir, "pi-subagents", enc, branch);
      git(repo, "worktree", "add", "-q", "-b", branch, checkout, "HEAD");
      return checkout;
    }

    /** 在 <storeRoot>/<sid>/subagents/sessions/ 下写一个 .alive marker
     *  （[session-store-layout-inversion] 活信号随 subagent 文族落 session 存储树）。 */
    function writeAliveMarker(sessionId: string, pid: number): void {
      const sessions = getSessionSubagentSessionsDir(sessionId);
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(
        path.join(sessions, `${sessionId}.jsonl.alive`),
        JSON.stringify({ pid, id: sessionId, startedAt: Date.now() }),
        "utf-8",
      );
    }

    /** 真实子进程等待：等 pid 死透（isProcessAlive 翻 false，SIGKILL 后的短暂窗口）。 */
    async function waitPidDead(pid: number): Promise<void> {
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          return; // ESRCH = 已死
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    it("阈值前保持普通 warn，第 N 周期升级含磁盘路径与清理指引（资源不动）", async () => {
      const c1 = makePhysicalWorktree("pi-sub-a1");
      const c2 = makePhysicalWorktree("pi-sub-a2");
      const sleeper = spawn("sleep", ["60"]);
      try {
        expect(sleeper.pid).toBeTruthy();
        writeAliveMarker("s-a1", process.pid);
        writeAliveMarker("s-a2", sleeper.pid as number);

        // 阈值前（N-1 周期）：无升级消息，资源原样（宁延迟勿误删语义不变）
        for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
          await mgr.scan();
        }
        expect(escalationCalls()).toEqual([]);
        expect(fs.existsSync(c1)).toBe(true);
        expect(fs.existsSync(c2)).toBe(true);

        // 第 N 周期：升级 warn——每个残留路径一条，含路径与人工清理指引
        await mgr.scan();
        const calls = escalationCalls();
        expect(calls.length).toBe(2); // c1 / c2 各一条
        for (const checkout of [c1, c2]) {
          const hit = calls.find((c) => c.msg.includes(checkout));
          expect(hit).toBeDefined();
          expect(hit?.msg).toContain("worktree list");
          expect(hit?.msg).toContain("worktree remove --force");
          expect(hit?.msg).toContain("branch -D");
          expect(hit?.msg).toContain("rm -rf");
          expect(hit?.msg).toContain(`skipped for ${RECONCILE_SKIP_ESCALATION_CYCLES} consecutive cycles`);
        }
        // 结构化字段：branch/checkout/skippedCycles 可机读
        // （repo 是 git .git 指针解析产物，macOS 上为 realpath 形态 /private/var/...）
        const data1 = calls.find((c) => c.data.checkout === c1)?.data;
        expect(data1?.branch).toBe("pi-sub-a1");
        expect(data1?.repo).toBe(fs.realpathSync(repo));
        expect(data1?.skippedCycles).toBe(RECONCILE_SKIP_ESCALATION_CYCLES);

        // 升级 warn 是提醒不是清理动作：物理资源与注册表未动
        expect(fs.existsSync(c1)).toBe(true);
        expect(fs.existsSync(c2)).toBe(true);
        expect(registry.load()).toEqual([]);
      } finally {
        sleeper.kill("SIGKILL");
      }
    });

    it("重置语义：自愈补写（出现对应）后计数清零，重现歧义需重新连续 N 周期", async () => {
      const c1 = makePhysicalWorktree("pi-sub-r1");
      const c2 = makePhysicalWorktree("pi-sub-r2");
      const sleeper = spawn("sleep", ["60"]);
      try {
        writeAliveMarker("s-r1", process.pid);
        writeAliveMarker("s-r2", sleeper.pid as number);

        // 累计 N-1 周期歧义（未达阈值）
        for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
          await mgr.scan();
        }
        expect(escalationCalls()).toEqual([]);
      } finally {
        sleeper.kill("SIGKILL");
      }

      // 出现对应：s-r2 pid 死 + c2 删除 → 1 活 pid ↔ 1 残留 → 自愈补写 c1
      await waitPidDead(sleeper.pid as number);
      fs.rmSync(c2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      await mgr.scan();
      expect(registry.load().map((e) => e.branch)).toEqual(["pi-sub-r1"]);
      expect(escalationCalls()).toEqual([]);

      // 重现歧义：c1 退出注册表 + 新残留 c3 + 新活 pid。
      // c1 的历史歧义计数已被自愈轮清零——若未清零（陈账 N-1），下面第 1 轮就达
      // 阈值升级；断言 N-1 轮内无升级即证明重置生效。
      await registry.remove("pi-sub-r1");
      const c3 = makePhysicalWorktree("pi-sub-r3");
      const sleeper2 = spawn("sleep", ["60"]);
      try {
        writeAliveMarker("s-r3", sleeper2.pid as number);
        for (let i = 0; i < RECONCILE_SKIP_ESCALATION_CYCLES - 1; i++) {
          await mgr.scan();
        }
        expect(escalationCalls()).toEqual([]);

        // 第 N 轮：升级（新计数从 1 起步走满阈值）
        await mgr.scan();
        const msgs = escalationCalls().map((c) => c.msg);
        expect(msgs.some((m) => m.includes(c1))).toBe(true);
        expect(msgs.some((m) => m.includes(c3))).toBe(true);
      } finally {
        sleeper2.kill("SIGKILL");
      }
    });
  },
);

// ══════ 来源: worktree-stale-recovery.integration.test.ts ══════

// src/execution/__tests__/worktree-stale-recovery.integration.test.ts
//
// [1.2 / 1.3] 真实 git repo + 真实 WorktreeManager 回归（不 mock fs/execFile）：
//   - [1.2] patch 备份丢失 → reconstruct 零副作用：checkout 目录 / 注册表条目 /
//     node_modules 软链 / git worktree 登记四者全无（修复前会先建好再丢弃，残留到
//     宿主进程死亡；消费方对 degrade-reopen 不接收 handle → 每续轮重复重建）；
//   - [1.3] create 遇陈旧 git 元数据（`<repo>/.git/worktrees/<branch>` 登记 +
//     残留分支仍在）→ prune → 删残留分支 → 重试成功（修复前恒抛
//     `a branch named '<b>' already exists`，同 subagentId 永久卡死）；
//   - [1.3] reconstruct 遇陈旧登记 → prune → 重试成功，且既有分支存活
//     （既有分支是重建依据，恢复链不删）。
//
// 分层（判据三档：只测逻辑、高负载极快）：本节是「代码 + 真 git 元数据」组合行为
// ——真实 `git worktree add` 的失败形态（git 2.52 实测的 `already exists` /
// `already used by worktree at` 文案与 prune/branch -D 的实际收敛效果）无法用进程内
// 桩复现，故整节迁 CI-only 集成组（TAIJI_TEST_INTEGRATION=1 才跑，本地默认跳过）。
// 同语义的判定逻辑（判定前置、git 命令序列、deleteStaleBranch 分支差异）已由
// worktree-manager.test.ts 的 [1.2]/[1.3] + addWorktreeWithStaleRecovery 用例以
// mock execFile 的进程内形态覆盖（默认组，亚毫秒级）。
//
// 隔离手段：TMPDIR 重定向到测试私有目录——checkout 物理根 = os.tmpdir()/pi-subagents
// 跟随 TMPDIR；agentDir / repo 均在私有目录内，mkdtempSync 自建自删，不触碰真实
// 仓库与真实数据目录。
//
// （合并注记：execFileSync / encodeCwd / WorktreeRegistry / WorktreeManager / 门控
// import 与 ORIG_TMPDIR / git() helper 同 harness 字节级相同，去重共用本文件既有
// 件；child_process mock 的 execFile 替换面在本节恒走透传分支——fakeIo.git 保持
// false，WorktreeManager 内部 execFile 与 execFileSync 均为真实实现，与独立文件
// 语义零差异。TAIJI_AGENT_DATA_DIR：独立文件继承 globalSetup 注入的 ambient 值
// （WorktreeManager 构造期 storeRoot 解析走 env 通道），合并文件里前节 describe 的
// afterEach 以 delete 收尾，故本节于收集期捕获 ambient 值、beforeEach 显式还原。）

/** 收集期捕获 ambient dataDir（独立文件语义 = 继承 globalSetup 注入值；捕获先于
 *  全部用例运行，不受前节 describe 的 afterEach delete 影响）。 */
const STALE_AMBIENT_DATA_DIR = process.env["TAIJI_AGENT_DATA_DIR"];

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `[1.2/1.3] worktree patch 判定前置 + 陈旧 git 元数据恢复（真实 git）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
    let outerDir: string;
    let agentDir: string;
    let repo: string;
    let registry: WorktreeRegistry;
    let mgr: WorktreeManager;

    const RECORD_ID = "sa-stale-1";
    const BRANCH = `pi-sub-${RECORD_ID}`;

    beforeEach(() => {
      // [合并语义保持] 还原 ambient dataDir（前节 afterEach 已 delete）——独立文件
      // 里本 describe 全程继承 globalSetup 注入值，storeRoot 解析通道与彼时一致。
      if (STALE_AMBIENT_DATA_DIR !== undefined) {
        process.env["TAIJI_AGENT_DATA_DIR"] = STALE_AMBIENT_DATA_DIR;
      }
      outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-stale-recovery-"));
      // 磁盘侧根重定向：os.tmpdir() 跟随 TMPDIR env（darwin/linux 均如此）
      process.env.TMPDIR = outerDir;

      agentDir = path.join(outerDir, "agent");
      repo = path.join(outerDir, "repo");
      fs.mkdirSync(repo, { recursive: true });
      // node_modules 目录 + gitignore：主树保持 clean（create 的脏树前置校验），
      // 同时让 node_modules 软链路径真实走到。
      fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n", "utf-8");
      initFixtureRepo(repo);

      registry = new WorktreeRegistry(agentDir);
      mgr = new WorktreeManager(agentDir);
    });

    afterEach(() => {
      process.env.TMPDIR = ORIG_TMPDIR;
      fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    /** checkout 目录按 create()/reconstruct() 同款命名约定派生。 */
    function derivedCheckout(): string {
      return path.join(os.tmpdir(), "pi-subagents", encodeCwd(repo), BRANCH);
    }

    /** git 侧是否登记了该分支的 worktree（物理（磁盘）侧判据）。 */
    function worktreeRegistered(): boolean {
      return git(repo, "worktree", "list", "--porcelain").includes(`refs/heads/${BRANCH}`);
    }

    /** 重建成功断言面：checkout 目录 + node_modules 软链在盘、分支可解析、git 与注册表登记齐备。 */
    function expectWorktreeRebuilt(handle: { path: string }): void {
      expect(fs.existsSync(handle.path)).toBe(true);
      expect(fs.existsSync(path.join(handle.path, "node_modules"))).toBe(true);
      expect(git(repo, "rev-parse", "--verify", BRANCH)).toBeTruthy();
      expect(worktreeRegistered()).toBe(true);
      expect(registry.load().map((e) => e.branch)).toEqual([BRANCH]);
    }

    it("[1.2] patch 备份丢失 → degrade-reopen 零副作用（无 checkout / 无注册表条目 / 无软链 / 无 git 登记）", async () => {
      // 真实走通 create → cleanup(keepBranch)（= close 归档回收形态：checkout 回收、分支保留）
      const handle = await mgr.create(repo, RECORD_ID);
      expect(handle.path).toBe(derivedCheckout());
      expect(fs.existsSync(path.join(handle.path, "node_modules"))).toBe(true); // 软链已建
      await mgr.cleanup(handle, { keepBranch: true });
      expect(fs.existsSync(handle.path)).toBe(false);
      expect(registry.load()).toEqual([]);
      expect(git(repo, "rev-parse", "--verify", BRANCH)).toBeTruthy(); // 分支是重建依据，保留

      const missingPatch = path.join(outerDir, "gone.patch");
      const outcome = await mgr.reconstruct(repo, RECORD_ID, missingPatch);

      expect(outcome).toMatchObject({ kind: "degrade-reopen" });
      if (outcome.kind === "degrade-reopen") {
        expect(outcome.reason).toContain("patch backup file is gone");
      }
      // 零副作用四连：判定前置后不应留下任何重建产物
      expect(fs.existsSync(derivedCheckout())).toBe(false);
      expect(registry.load()).toEqual([]);
      expect(worktreeRegistered()).toBe(false);
      expect(fs.existsSync(path.join(derivedCheckout(), "node_modules"))).toBe(false);
    });

    it("[1.3] create：陈旧 git 登记 + 残留分支仍在 → prune + 删残留分支 + 重试成功", async () => {
      // 造陈旧形态：worktree add 建分支 → 手动 rm 目录（git 侧登记残留、分支仍在）
      const stalePath = path.join(outerDir, "stale-checkout");
      git(repo, "worktree", "add", "-q", "-b", BRANCH, stalePath, "HEAD");
      fs.rmSync(stalePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      expect(git(repo, "worktree", "list", "--porcelain")).toContain("prunable");
      expect(git(repo, "rev-parse", "--verify", BRANCH)).toBeTruthy();

      const handle = await mgr.create(repo, RECORD_ID);

      expect(handle.branch).toBe(BRANCH);
      expect(handle.path).toBe(derivedCheckout());
      expectWorktreeRebuilt(handle);
      // 陈旧登记已被新登记取代（无 prunable 残留）
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("prunable");
    });

    it("[1.3] reconstruct：陈旧登记（目录被外部 rm）→ prune + 重试成功，既有分支存活", async () => {
      const handle = await mgr.create(repo, RECORD_ID);
      // 模拟归档后 checkout 被外部清掉但 git 元数据残留（注册表条目已删）
      fs.rmSync(handle.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      await registry.remove(BRANCH);
      expect(registry.load()).toEqual([]);
      expect(git(repo, "worktree", "list", "--porcelain")).toContain("prunable");

      const outcome = await mgr.reconstruct(repo, RECORD_ID);

      expect(outcome).toEqual({
        kind: "rebuilt",
        handle: expect.objectContaining({ path: derivedCheckout(), branch: BRANCH, mainCwd: repo }),
      });
      // 既有分支是重建依据——恢复链不删（deleteStaleBranch=false）
      expectWorktreeRebuilt(handle);
    });
  },
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  "WorktreeManager GIT_* 环境污染隔离（受害仓 A vs fixture 仓 B，均在 /tmp mkdtemp）",
  () => {
    function listFilesRel(dir: string, base = dir): string[] {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listFilesRel(full, base));
        else out.push(path.relative(base, full));
      }
      return out.sort();
    }

    it("注入指向受害仓 A 的 GIT_DIR/INDEX/OBJECT_DIR/CONFIG_* 后，create/cleanup/reconstruct 只写 B 且 B 不受 GIT_CONFIG_PARAMETERS 干扰", async () => {
      const outerDir = fs.mkdtempSync(path.join(ORIG_TMPDIR, "wt-git-pollution-"));
      const prevTmp = process.env.TMPDIR;
      const prevDataDir = process.env.TAIJI_AGENT_DATA_DIR;
      try {
        process.env.TMPDIR = outerDir;
        process.env.TAIJI_AGENT_DATA_DIR = path.join(outerDir, "engine-data");
        const victim = path.join(outerDir, "victim-a");
        const fixture = path.join(outerDir, "fixture-b");
        for (const d of [victim, fixture]) {
          fs.mkdirSync(d, { recursive: true });
          git(d, "init", "-q");
          git(d, "config", "user.email", "test@test.local");
          git(d, "config", "user.name", "test");
          fs.writeFileSync(path.join(d, "a.txt"), `init-${d}\n`, "utf-8");
          git(d, "add", "-A");
          git(d, "commit", "-q", "-m", "init");
          assertFixtureToplevel(d);
        }
        git(victim, "branch", "pi-sub-victim-only");

        const victimGitDir = git(victim, "rev-parse", "--absolute-git-dir");
        const victimIndex = path.join(victimGitDir, "index");
        const victimObjects = path.join(victimGitDir, "objects");
        const branchesBefore = git(victim, "branch", "--list");
        const headBefore = git(victim, "rev-parse", "HEAD");
        const worktreesBefore = git(victim, "worktree", "list", "--porcelain");
        const indexHashBefore = createHash("sha256").update(fs.readFileSync(victimIndex)).digest("hex");
        const objectsBefore = listFilesRel(victimObjects);

        // 注入全套重定向 env 指向受害仓 A（保留 author/committer/PATH 等正常变量）。
        process.env.GIT_DIR = victimGitDir;
        process.env.GIT_WORK_TREE = victim;
        process.env.GIT_COMMON_DIR = victimGitDir;
        process.env.GIT_INDEX_FILE = victimIndex;
        process.env.GIT_OBJECT_DIRECTORY = victimObjects;
        process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = victimObjects;
        process.env.GIT_CONFIG_COUNT = "1";
        process.env.GIT_CONFIG_KEY_0 = "core.bare";
        process.env.GIT_CONFIG_VALUE_0 = "true";
        process.env.GIT_CONFIG_PARAMETERS = "'core.bare'=true";

        const mgr = new WorktreeManager(path.join(outerDir, "agent"));
        const subagentId = "git-iso-1";
        const branch = `pi-sub-${subagentId}`;

        const handle = await mgr.create(fixture, subagentId);
        expect(handle.branch).toBe(branch);
        expect(git(fixture, "branch", "--list", branch)).toContain(branch);
        expect(git(victim, "branch", "--list", branch)).toBe("");

        await mgr.cleanup(handle, { keepBranch: true });
        const outcome = await mgr.reconstruct(fixture, subagentId);
        expect(outcome.kind).toBe("rebuilt");

        // 受害仓 A 完全未被写入：分支、HEAD、worktree 登记、索引字节、objects 清单逐项守恒。
        expect(git(victim, "branch", "--list")).toBe(branchesBefore);
        expect(git(victim, "rev-parse", "HEAD")).toBe(headBefore);
        expect(git(victim, "worktree", "list", "--porcelain")).toBe(worktreesBefore);
        expect(createHash("sha256").update(fs.readFileSync(victimIndex)).digest("hex")).toBe(indexHashBefore);
        expect(listFilesRel(victimObjects)).toEqual(objectsBefore);

        // fixture 仓 B 的 git 操作未被注入的 GIT_CONFIG_PARAMETERS / GIT_CONFIG_KEY_0 干扰（core.bare 仍 false）
        expect(git(fixture, "config", "--get", "core.bare")).toBe("false");
        expect(git(fixture, "worktree", "list", "--porcelain")).toContain(branch);
      } finally {
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
        if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR;
        else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir;
        fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      }
    });
  },
);
