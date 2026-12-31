// 内置 effect 注册表单测（纯 mock：node:fs 与 node:child_process 全 mock，零真 fs / 零真子进程 / 零真挂钟）。
//
// 断言面（P1-6 新增与修改的 effect）：
// - fs.writeFileAtomic：父目录建齐 + 同目录 .tmp 写入后 rename 覆盖；写失败清理 tmp 不 rename；输入校验零副作用；
// - fs.rename 幂等兜底：from 不存在且 to 已存在 → 成功；其它 ENOENT / 非 ENOENT 原样落错误信封；
// - fs.appendFile：mkdir + appendFile 与路径解析；
// - git.exec / proc.exec：输入校验、预 abort 拒启（aborted）、异步 stdout/stderr 合并（含 UTF-8 跨 chunk）、
//   非零退出码原样返回、启动 error 映射（git_unavailable / proc.exec exitCode 2 与 1 结果对象）、
//   ctx.signal abort 只发进程组 SIGTERM 等 close（无 SIGKILL）、proc.exec 显式 timeoutMs 到点 SIGTERM 标
//   timedOut 并返回 124、未传 / 非正 timeoutMs 不开定时器；
// - buildWorkflowChildEnv：Electron 基座变量剥除、extraEnv 最后叠加与显式覆盖、PATH 真 node bin
//   前置去重 / nvm·volta·homebrew·ProgramFiles 候选回退 / 找不到不伪造、默认 node 可执行文件判定
//   排除 Electron 二进制；proc.exec cwd 相对 workspace resolve，proc.exec / git.exec env 走统一契约；
// - time.sleep：fake timers 到点 resolve { ms }、abort 清 timer reject aborted、非有限/负数拒绝；
// - time.now：{ nowMs, iso } 形状一致（setSystemTime 固定时钟断言）。

import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectContext, StepOutcomeEnvelope } from "@zhushanwen/subagent-core/workflow";

const fsMocks = vi.hoisted(() => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
  appendFileSync: vi.fn(),
  existsSync: vi.fn(() => false),
  accessSync: vi.fn(),
  statSync: vi.fn(),
  readdirSync: vi.fn(),
  realpathSync: vi.fn(),
  constants: { X_OK: 1 },
}));

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", () => ({ ...fsMocks }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { buildWorkflowChildEnv, createBuiltinEffectRegistry } from "../effect-registry.ts";

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number | undefined;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid: number | undefined = 4321): FakeChild {
  const emitter = new EventEmitter() as EventEmitter & Partial<FakeChild>;
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  emitter.pid = pid;
  emitter.kill = vi.fn(() => true);
  return emitter as FakeChild;
}

type SpawnCall = { command: string; args: readonly string[]; options: Record<string, unknown> };

function mockSpawnSequence(children: FakeChild[]): SpawnCall[] {
  const calls: SpawnCall[] = [];
  spawnMock.mockImplementation((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    const next = children.length > 1 ? children.shift() : children[0];
    return next ?? createFakeChild();
  });
  return calls;
}

const VIRTUAL_WS = path.resolve("virtual-ws");

function makeCtx(workspace = VIRTUAL_WS, signal?: AbortSignal): EffectContext {
  return {
    idempotencyKey: "wf-run-1:0",
    runId: "wf-run-1",
    stepIndex: 0,
    attempt: 1,
    workspace,
    signal: signal ?? new AbortController().signal,
  };
}

function expectOk(envelope: StepOutcomeEnvelope): unknown {
  if (!envelope.ok) {
    throw new Error(`期望成功信封，实际失败：${envelope.error.code} ${envelope.error.message}`);
  }
  return envelope.value;
}

function expectErr(envelope: StepOutcomeEnvelope): { code: string; message: string } {
  if (envelope.ok) {
    throw new Error(`期望失败信封，实际成功：${envelope.rawText}`);
  }
  return envelope.error;
}

let killSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  spawnMock.mockReset();
  fsMocks.existsSync.mockReturnValue(false);
  fsMocks.accessSync.mockReset().mockImplementation(() => undefined);
  fsMocks.statSync.mockReset().mockImplementation(() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  fsMocks.readdirSync.mockReset().mockImplementation(() => []);
  fsMocks.realpathSync.mockReset().mockImplementation((target) => String(target));
  killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
});

afterEach(() => {
  killSpy.mockRestore();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("内置注册表构成", () => {
  it("10 个内置 effect 全部注册；未知名未注册", () => {
    const registry = createBuiltinEffectRegistry();
    const expected = [
      "fs.writeFile",
      "fs.writeFileAtomic",
      "fs.appendFile",
      "fs.mkdir",
      "fs.rename",
      "git.exec",
      "proc.exec",
      "env.get",
      "time.sleep",
      "time.now",
    ];
    for (const name of expected) expect(registry.has(name)).toBe(true);
    expect(registry.has("shell.exec")).toBe(false);
  });
});

describe("fs.writeFileAtomic", () => {
  it("父目录建齐 → 写同目录唯一 .tmp → rename 覆盖目标，返回 { path }，不留 tmp", async () => {
    const registry = createBuiltinEffectRegistry();
    const ws = VIRTUAL_WS;
    const value = expectOk(await registry.run("fs.writeFileAtomic", { path: "a/b/out.json", content: "payload" }, makeCtx(ws))) as { path: string };
    const resolved = path.resolve(ws, "a", "b", "out.json");
    expect(value).toEqual({ path: resolved });
    expect(fsMocks.mkdirSync).toHaveBeenCalledWith(path.dirname(resolved), { recursive: true });
    expect(fsMocks.writeFileSync).toHaveBeenCalledTimes(1);
    const tmpArg = String(fsMocks.writeFileSync.mock.calls[0]![0]);
    expect(path.dirname(tmpArg)).toBe(path.dirname(resolved));
    expect(tmpArg).not.toBe(resolved);
    expect(tmpArg.endsWith(".tmp")).toBe(true);
    expect(fsMocks.writeFileSync.mock.calls[0]![1]).toBe("payload");
    expect(fsMocks.renameSync).toHaveBeenCalledWith(tmpArg, resolved);
    expect(fsMocks.rmSync).not.toHaveBeenCalled();
  });

  it("writeFile 抛错 → 清理 tmp（rmSync force）且不 rename，错误进信封", async () => {
    fsMocks.writeFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    const registry = createBuiltinEffectRegistry();
    const error = expectErr(await registry.run("fs.writeFileAtomic", { path: "out.json", content: "x" }, makeCtx()));
    expect(error.code).toBe("ENOSPC");
    expect(fsMocks.renameSync).not.toHaveBeenCalled();
    expect(fsMocks.rmSync).toHaveBeenCalledTimes(1);
    expect(fsMocks.rmSync.mock.calls[0]![1]).toEqual({ force: true });
  });

  it("非法输入 → invalid_effect_input 且零写盘", async () => {
    const registry = createBuiltinEffectRegistry();
    for (const input of [{ path: "", content: "x" }, { path: "a", content: 1 }, null, "str"]) {
      expect(expectErr(await registry.run("fs.writeFileAtomic", input, makeCtx())).code).toBe("invalid_effect_input");
    }
    expect(fsMocks.writeFileSync).not.toHaveBeenCalled();
    expect(fsMocks.renameSync).not.toHaveBeenCalled();
  });
});

describe("fs.rename 幂等兜底", () => {
  it("from 不存在且 to 已存在（上次已完成 rename）→ 返回 { from, to } 成功", async () => {
    const ws = VIRTUAL_WS;
    const from = path.resolve(ws, "old.txt");
    const to = path.resolve(ws, "new.txt");
    fsMocks.renameSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    fsMocks.existsSync.mockImplementation((p) => String(p) === to);
    const registry = createBuiltinEffectRegistry();
    const value = expectOk(await registry.run("fs.rename", { from: "old.txt", to: "new.txt" }, makeCtx(ws)));
    expect(value).toEqual({ from, to });
  });

  it("from 与 to 均不存在 → ENOENT 失败信封；EXDEV 等其他错误不吞", async () => {
    fsMocks.existsSync.mockReturnValue(false);
    fsMocks.renameSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const registry = createBuiltinEffectRegistry();
    expect(expectErr(await registry.run("fs.rename", { from: "a", to: "b" }, makeCtx())).code).toBe("ENOENT");

    fsMocks.renameSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    });
    fsMocks.existsSync.mockImplementation(() => true);
    expect(expectErr(await registry.run("fs.rename", { from: "a", to: "b" }, makeCtx())).code).toBe("EXDEV");
  });
});

describe("fs.appendFile", () => {
  it("mkdir 父目录 + appendFileSync 追加 UTF-8 内容", async () => {
    const ws = VIRTUAL_WS;
    const registry = createBuiltinEffectRegistry();
    const value = expectOk(await registry.run("fs.appendFile", { path: "log/a.log", content: "line\n" }, makeCtx(ws)));
    const resolved = path.resolve(ws, "log", "a.log");
    expect(value).toEqual({ path: resolved });
    expect(fsMocks.appendFileSync).toHaveBeenCalledWith(resolved, "line\n", "utf-8");
  });
});

function mockNodeFiles(files: Record<string, string>): void {
  fsMocks.statSync.mockImplementation((target) => {
    if (!(String(target) in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return { isFile: () => true };
  });
  fsMocks.accessSync.mockImplementation((target) => {
    if (!(String(target) in files)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  });
  fsMocks.realpathSync.mockImplementation((target) => files[String(target)] ?? String(target));
}

function spawnEnvOf(options: Record<string, unknown>): Record<string, string | undefined> {
  const env = options["env"];
  if (typeof env !== "object" || env === null) throw new Error("期望 spawn options.env 为对象");
  return env as Record<string, string | undefined>;
}

describe("buildWorkflowChildEnv（宿主工作流子进程环境契约）", () => {
  it("基座剥除六个 Electron 执行器变量且不 mutate baseEnv，其余变量保留", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      TAIJI_AGENT_NODE_EXEC: "/electron/TaiJi",
      TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
      ELECTRON_OVERRIDE_DIST_PATH: "/electron/dist",
      HOME: "/home/alice",
      PATH: "/custom/bin",
      KEEP_ME: "yes",
    };
    const env = buildWorkflowChildEnv(baseEnv, undefined, {
      isNodeBinDir: () => false,
      listDir: () => [],
    });
    expect(env).toEqual({ HOME: "/home/alice", PATH: "/custom/bin", KEEP_ME: "yes" });
    expect(baseEnv).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
      TAIJI_AGENT_NODE_EXEC: "/electron/TaiJi",
      TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
      ELECTRON_OVERRIDE_DIST_PATH: "/electron/dist",
    });
  });

  it("bash 孙代关键环境无 ELECTRON_RUN_AS_NODE：宿主形态信号（私有键）随基座一并剥除，不外泄给 workflow 子进程", () => {
    const env = buildWorkflowChildEnv(
      {
        TAIJI_AGENT_NODE_EXEC: "/electron/TaiJi",
        TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE: "1",
        HOME: "/home/alice",
        PATH: "/custom/bin",
      },
      undefined,
      { isNodeBinDir: () => false, listDir: () => [] },
    );
    expect(env).toEqual({ HOME: "/home/alice", PATH: "/custom/bin" });
    expect(env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(env["TAIJI_AGENT_NODE_EXEC"]).toBeUndefined();
    expect(env["TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE"]).toBeUndefined();
  });

  it("extraEnv 在净化基座后叠加：普通键合并，显式传 ELECTRON_RUN_AS_NODE 视为调用方显式意图", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      EXTRA: "base",
      PATH: "/custom/bin",
    };
    const env = buildWorkflowChildEnv(
      baseEnv,
      { EXTRA: "override", ELECTRON_RUN_AS_NODE: "1" },
      { isNodeBinDir: () => false, listDir: () => [] },
    );
    expect(env).toEqual({
      EXTRA: "override",
      ELECTRON_RUN_AS_NODE: "1",
      PATH: "/custom/bin",
    });
  });

  it("原 PATH 优先：按序取第一个真 node bin 目录移到首位，移除其全部旧位置与空段且不查候选目录", () => {
    const plain = path.resolve("virtual-path/plain");
    const nodeA = path.resolve("virtual-path/node-a");
    const nodeB = path.resolve("virtual-path/node-b");
    const isNodeBinDir = vi.fn((dir: string) => dir === nodeA || dir === nodeB);
    const listDir = vi.fn(() => ["v22.11.0"]);
    const env = buildWorkflowChildEnv(
      { PATH: [plain, nodeA, "", nodeB, nodeA].join(path.delimiter) },
      undefined,
      { isNodeBinDir, listDir },
    );
    expect(env.PATH).toBe([nodeA, plain, nodeB].join(path.delimiter));
    expect(isNodeBinDir.mock.calls.map((c) => c[0])).toEqual([plain, nodeA]);
    expect(listDir).not.toHaveBeenCalled();
  });

  it("PATH 无真 node → nvm 候选按版本数值降序找最新可用版本 bin（v22.11 不可用回退 v22.9）", () => {
    const homeDir = path.resolve("virtual-home");
    const plain = path.resolve("virtual-path/plain");
    const versionsRoot = path.join(homeDir, ".nvm", "versions", "node");
    const newestBin = path.join(versionsRoot, "v22.11.0", "bin");
    const usableBin = path.join(versionsRoot, "v22.9.0", "bin");
    const isNodeBinDir = vi.fn((dir: string) => dir === usableBin);
    const listDir = vi.fn((dir: string) => (dir === versionsRoot ? ["v20.19.0", "v22.9.0", "v22.11.0"] : []));
    const env = buildWorkflowChildEnv(
      { PATH: `${plain}${path.delimiter}${path.delimiter}`, HOME: homeDir },
      undefined,
      { isNodeBinDir, listDir },
    );
    expect(listDir).toHaveBeenCalledWith(versionsRoot);
    expect(isNodeBinDir.mock.calls.slice(0, 3).map((c) => c[0])).toEqual([plain, newestBin, usableBin]);
    expect(env.PATH).toBe([usableBin, plain].join(path.delimiter));
  });

  it("固定候选顺序：nvm 缺失时 volta 先于 homebrew，homebrew 先于 /usr/local/bin", () => {
    const homeDir = path.resolve("virtual-home");
    const volta = path.join(homeDir, ".volta", "bin");
    const homebrew = "/opt/homebrew/bin";
    const usrLocal = "/usr/local/bin";
    const listDir = vi.fn(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const env1 = buildWorkflowChildEnv(
      { PATH: "/plain" },
      undefined,
      { homeDir, listDir, isNodeBinDir: (dir) => dir === volta || dir === homebrew || dir === usrLocal },
    );
    expect(env1.PATH).toBe(`${volta}${path.delimiter}/plain`);

    const env2 = buildWorkflowChildEnv(
      { PATH: "/plain" },
      undefined,
      { homeDir, listDir, isNodeBinDir: (dir) => dir === homebrew || dir === usrLocal },
    );
    expect(env2.PATH).toBe(`${homebrew}${path.delimiter}/plain`);
  });

  it("Windows 候选：跳过 unix 专属目录，按 ProgramFiles 与 ProgramFiles(x86) 下 nodejs 解析", () => {
    const pf = "C:\\Program Files";
    const pf86 = "C:\\Program Files (x86)";
    const pfNode = "C:\\Program Files\\nodejs";
    const pf86Node = "C:\\Program Files (x86)\\nodejs";
    const listDir = vi.fn(() => ["v22.11.0"]);
    const isNodeBinDir = vi.fn((dir: string) => dir === pfNode || dir === pf86Node);
    const env = buildWorkflowChildEnv(
      { Path: "C:\\tools;;C:\\other", ProgramFiles: pf, "ProgramFiles(x86)": pf86 },
      undefined,
      { platform: "win32", listDir, isNodeBinDir },
    );
    expect(env.Path).toBe(`${pfNode};C:\\tools;C:\\other`);
    expect(env["PATH"]).toBeUndefined();
    expect(listDir).not.toHaveBeenCalled();
    expect(isNodeBinDir.mock.calls.every(([dir]) => !dir.startsWith("/"))).toBe(true);

    const pf86Only = buildWorkflowChildEnv(
      { PATH: "C:\\tools", ProgramFiles: pf, "ProgramFiles(x86)": pf86 },
      undefined,
      { platform: "win32", listDir, isNodeBinDir: (dir) => dir === pf86Node },
    );
    expect(pf86Only.PATH).toBe(`${pf86Node};C:\\tools`);
  });

  it("全找不到真 node：保留原 PATH 仅删空段，不伪造 wrapper 也不拿 Electron 冒充 node", () => {
    const env = buildWorkflowChildEnv(
      {
        PATH: `${path.resolve("/bin")}${path.delimiter}${path.delimiter}${path.resolve("/usr/bin")}${path.delimiter}`,
        ELECTRON_RUN_AS_NODE: "1",
        },
      undefined,
      { homeDir: path.resolve("/empty-home"), isNodeBinDir: () => false, listDir: () => ["v22.11.0"] },
    );
    expect(env.PATH).toBe(`${path.resolve("/bin")}${path.delimiter}${path.resolve("/usr/bin")}`);
    expect(env.PATH).not.toContain("TaiJi");
    expect(env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();

    const noBasePath = buildWorkflowChildEnv(
      { ELECTRON_RUN_AS_NODE: "1" },
      undefined,
      { homeDir: path.resolve("/empty-home"), isNodeBinDir: () => false, listDir: () => [] },
    );
    expect(noBasePath["PATH"]).toBeUndefined();
  });

  it("默认 isNodeBinDir：statSync + accessSync 检查可执行普通文件，排除 realpath 指向 Electron 的 node 链接", () => {
    const electronDir = path.resolve("virtual/electron-shim-bin");
    const realNodeDir = path.resolve("virtual/real-node-bin");
    const plainDir = path.resolve("virtual/no-node-bin");
    const electronBinary = path.resolve("virtual/TaiJi.app/Contents/MacOS/TaiJi");
    const nodeFile = path.join(electronDir, "node");
    const realNodeFile = path.join(realNodeDir, "node");
    mockNodeFiles({
      [nodeFile]: electronBinary,
      [realNodeFile]: path.resolve("virtual/real-node-v22/bin/node"),
    });
    const baseEnv = {
      PATH: [electronDir, plainDir, realNodeDir].join(path.delimiter),
      TAIJI_AGENT_NODE_EXEC: electronBinary,
      ELECTRON_RUN_AS_NODE: "1",
    };
    const env = buildWorkflowChildEnv(baseEnv, undefined, { homeDir: path.resolve("virtual/empty-home") });
    expect(env.PATH).toBe([realNodeDir, electronDir, plainDir].join(path.delimiter));
    expect(fsMocks.statSync).toHaveBeenCalledWith(realNodeFile);
    expect(fsMocks.accessSync).toHaveBeenCalledWith(realNodeFile, fsMocks.constants.X_OK);

    // 非可执行（accessSync 拒绝）不算真 node；TAIJI_AGENT_ENGINE_NODE 已删则靠 realpath 的 electron 文件名拦截
    fsMocks.accessSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    const noneExecutable = buildWorkflowChildEnv(baseEnv, undefined, { homeDir: path.resolve("virtual/empty-home") });
    expect(noneExecutable.PATH).toBe(baseEnv.PATH);

    const aliasBinary = path.resolve("virtual/other/electron");
    mockNodeFiles({ [nodeFile]: aliasBinary });
    const aliasOnly = buildWorkflowChildEnv(
      { PATH: electronDir },
      undefined,
      { homeDir: path.resolve("virtual/empty-home") },
    );
    expect(aliasOnly.PATH).toBe(electronDir);
  });
});

describe("git.exec（异步 spawn + signal）", () => {
  it("env 经统一契约净化并前置真 node bin 目录（git commit 钩子继承干净环境），不 mutate process.env", async () => {
    const electronBinary = path.resolve("virtual/TaiJi.app/Contents/MacOS/TaiJi");
    const nodeBinDir = path.resolve("virtual/git-hooks-node-bin");
    const plainDir = path.resolve("virtual/git-hooks-plain-bin");
    mockNodeFiles({ [path.join(nodeBinDir, "node")]: path.resolve("virtual/node-dist/bin/node") });
    vi.stubEnv("PATH", [plainDir, nodeBinDir].join(path.delimiter));
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("TAIJI_AGENT_NODE_EXEC", electronBinary);
    vi.stubEnv("ELECTRON_NO_ASAR", "1");
    vi.stubEnv("ELECTRON_OVERRIDE_DIST_PATH", "/electron/dist");

    const child = createFakeChild();
    const calls = mockSpawnSequence([child]);
    const p = createBuiltinEffectRegistry().run("git.exec", { args: ["commit", "-m", "x"] }, makeCtx());
    child.emit("close", 0);
    await p;

    const env = spawnEnvOf(calls[0]!.options);
    expect(env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(env["TAIJI_AGENT_NODE_EXEC"]).toBeUndefined();
    expect(env["ELECTRON_NO_ASAR"]).toBeUndefined();
    expect(env["ELECTRON_OVERRIDE_DIST_PATH"]).toBeUndefined();
    expect(env["PATH"]).toBe([nodeBinDir, plainDir].join(path.delimiter));
    expect(process.env["ELECTRON_RUN_AS_NODE"]).toBe("1");
  });
  it("异步收集完整 stdout/stderr 不截断，非零退出码正常返回 { exitCode, stdout, stderr }", async () => {
    const child = createFakeChild();
    const calls = mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("git.exec", { args: ["status", "--short"] }, makeCtx());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("git");
    expect(calls[0]!.args).toEqual(["status", "--short"]);
    expect(calls[0]!.options["timeout"]).toBeUndefined();
    expect(calls[0]!.options["cwd"]).toBe(makeCtx().workspace);

    const euro = Buffer.from("€", "utf8");
    child.stdout.emit("data", euro.subarray(0, 1));
    child.stdout.emit("data", euro.subarray(1));
    child.stderr.emit("data", Buffer.from("warn-text"));
    child.emit("close", 1);
    const value = expectOk(await p) as { exitCode: number; stdout: string; stderr: string };
    expect(value).toEqual({ exitCode: 1, stdout: "€", stderr: "warn-text" });
  });

  it("启动 error → git_unavailable 失败信封；非法 args → invalid_effect_input 不 spawn", async () => {
    const child = createFakeChild();
    mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("git.exec", { args: ["--version"] }, makeCtx());
    child.emit("error", new Error("spawn git ENOENT"));
    expect(expectErr(await p).code).toBe("git_unavailable");

    spawnMock.mockClear();
    expect(expectErr(await registry.run("git.exec", { args: "status" }, makeCtx())).code).toBe("invalid_effect_input");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("ctx.signal 预 aborted → aborted 信封不 spawn；运行中 abort → 进程组 SIGTERM（无 SIGKILL）并等 close 结算", async () => {
    const controller = new AbortController();
    controller.abort();
    const registry = createBuiltinEffectRegistry();
    expect(expectErr(await registry.run("git.exec", { args: ["status"] }, makeCtx(undefined, controller.signal))).code).toBe("aborted");
    expect(spawnMock).not.toHaveBeenCalled();

    const midController = new AbortController();
    const child = createFakeChild(54321);
    mockSpawnSequence([child]);
    let finished = false;
    const running = registry
      .run("git.exec", { args: ["fetch"] }, makeCtx(undefined, midController.signal))
      .then((env) => {
        finished = true;
        return env;
      });
    await Promise.resolve();
    midController.abort();
    expect(killSpy).toHaveBeenCalledWith(-54321, "SIGTERM");
    expect(killSpy.mock.calls.every((c) => c[1] !== "SIGKILL")).toBe(true);
    await Promise.resolve();
    expect(finished).toBe(false);
    child.emit("close", null);
    expect(expectOk(await running)).toEqual({ exitCode: -1, stdout: "", stderr: "" });
  });
});

describe("proc.exec", () => {
  it("输入校验：空 cmd / args 非字符串数组 / timeoutMs 非数 / env 值非 string → invalid_effect_input 且不 spawn", async () => {
    const registry = createBuiltinEffectRegistry();
    const badInputs: unknown[] = [
      { cmd: "" },
      { cmd: 1 },
      { cmd: "echo", args: ["ok", 1] },
      { cmd: "echo", args: "hi" },
      { cmd: "echo", timeoutMs: "100" },
      { cmd: "echo", env: { A: 1 } },
      { cmd: "echo", env: [] },
      { cmd: "echo", cwd: 5 },
      null,
    ];
    for (const input of badInputs) {
      expect(expectErr(await registry.run("proc.exec", input, makeCtx())).code).toBe("invalid_effect_input");
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("正常退出：合并完整输出、叠加净化 env、相对 cwd 按 workspace resolve、透传 args；未传正 timeoutMs 不开定时器", async () => {
    vi.useFakeTimers();
    const child = createFakeChild();
    const calls = mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const ctx = makeCtx(VIRTUAL_WS);
    const p = registry.run(
      "proc.exec",
      { cmd: "my-tool", args: ["a", "b"], cwd: path.join("custom-cwd"), env: { EXTRA: "1" }, timeoutMs: 0 },
      ctx,
    );
    expect(vi.getTimerCount()).toBe(0);
    child.stdout.emit("data", "out-1");
    child.stdout.emit("data", "out-2");
    child.emit("close", 0);
    const value = expectOk(await p) as Record<string, unknown>;
    expect(value).toEqual({ exitCode: 0, stdout: "out-1out-2", stderr: "", timedOut: false });
    expect(calls[0]!.command).toBe("my-tool");
    expect(calls[0]!.args).toEqual(["a", "b"]);
    expect(calls[0]!.options["cwd"]).toBe(path.resolve(VIRTUAL_WS, "custom-cwd"));
    expect((calls[0]!.options["env"] as Record<string, string>)["EXTRA"]).toBe("1");
  });

  it("cwd 契约：未传默认 ctx.workspace，相对路径（含 ..）相对 workspace resolve，绝对路径规范化", async () => {
    const registry = createBuiltinEffectRegistry();
    const absTarget = path.resolve("virtual-external-cwd");
    for (const [cwd, expected] of [
      [undefined, VIRTUAL_WS],
      [path.join("a", "b", "..", "c"), path.resolve(VIRTUAL_WS, "a", "c")],
      [`${absTarget}${path.sep}..${path.sep}${path.basename(absTarget)}`, absTarget],
    ] as const) {
      const child = createFakeChild();
      const calls = mockSpawnSequence([child]);
      const input: Record<string, unknown> = { cmd: "pwd", ...(cwd !== undefined ? { cwd } : {}) };
      const p = registry.run("proc.exec", input, makeCtx(VIRTUAL_WS));
      child.emit("close", 0);
      expectOk(await p);
      expect(calls[0]!.options["cwd"]).toBe(expected);
    }
  });

  it("env 契约：未传 extraEnv 也走净化基座 + 真 node bin 前置；extraEnv 叠加且显式覆盖优先；找不到 node 不伪造 PATH", async () => {
    const electronBinary = path.resolve("virtual/TaiJi.app/Contents/MacOS/TaiJi");
    const nodeBinDir = path.resolve("virtual/proc-node-bin");
    const plainDir = path.resolve("virtual/proc-plain-bin");
    mockNodeFiles({ [path.join(nodeBinDir, "node")]: path.resolve("virtual/node-dist/bin/node") });
    vi.stubEnv("PATH", `${plainDir}${path.delimiter}${path.delimiter}${nodeBinDir}`);
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("TAIJI_AGENT_NODE_EXEC", electronBinary);
    vi.stubEnv("ELECTRON_NO_ASAR", "1");
    vi.stubEnv("ELECTRON_OVERRIDE_DIST_PATH", "/electron/dist");

    const registry = createBuiltinEffectRegistry();
    const child1 = createFakeChild();
    const child2 = createFakeChild();
    const calls = mockSpawnSequence([child1, child2]);

    const p1 = registry.run("proc.exec", { cmd: "node", args: ["--version"] }, makeCtx());
    child1.emit("close", 0);
    expectOk(await p1);
    const env1 = spawnEnvOf(calls[0]!.options);
    expect(env1["PATH"]).toBe([nodeBinDir, plainDir].join(path.delimiter));
    for (const key of ["ELECTRON_RUN_AS_NODE", "TAIJI_AGENT_NODE_EXEC", "TAIJI_AGENT_NODE_EXEC", "ELECTRON_NO_ASAR", "ELECTRON_OVERRIDE_DIST_PATH"]) {
      expect(env1[key]).toBeUndefined();
    }

    const p2 = registry.run(
      "proc.exec",
      { cmd: "tool", env: { EXTRA: "1", ELECTRON_RUN_AS_NODE: "1" } },
      makeCtx(),
    );
    child2.emit("close", 0);
    expectOk(await p2);
    const env2 = spawnEnvOf(calls[1]!.options);
    expect(env2["EXTRA"]).toBe("1");
    expect(env2["ELECTRON_RUN_AS_NODE"]).toBe("1");
    expect(env2["TAIJI_AGENT_NODE_EXEC"]).toBeUndefined();

    // 基座与候选全部无真 node 时 PATH 不伪造替身，spawn ENOENT 仍走 exitCode 2 [cmd-missing]
    fsMocks.statSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const childMissing = createFakeChild();
    const missingCalls = mockSpawnSequence([childMissing]);
    const p3 = registry.run("proc.exec", { cmd: "node" }, makeCtx());
    const missingOptions = missingCalls[0]!.options;
    childMissing.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(expectOk(await p3)).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("[cmd-missing]") });
    const cleanPath = spawnEnvOf(missingOptions)["PATH"];
    expect(cleanPath).toBe(`${plainDir}${path.delimiter}${nodeBinDir}`);
    expect(cleanPath).not.toContain("TaiJi");
  });

  it("非正 / 非有限 timeoutMs（-1 / Infinity）不生效：到点也不杀进程", async () => {
    vi.useFakeTimers();
    const child = createFakeChild();
    mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("proc.exec", { cmd: "slow", timeoutMs: -1 }, makeCtx());
    const p2 = registry.run("proc.exec", { cmd: "slow2", timeoutMs: Number.POSITIVE_INFINITY }, makeCtx());
    expect(vi.getTimerCount()).toBe(0);
    child.emit("close", 0);
    expect(expectOk(await p)).toMatchObject({ exitCode: 0, timedOut: false });
    const child2 = child;
    child2.emit("close", 0);
    expect(expectOk(await p2)).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("显式 timeoutMs 到点：进程组 SIGTERM + timedOut=true + exitCode 124 + stderr 超时标注；clearTimeout 无残留", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(6001);
    mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("proc.exec", { cmd: "sleepy", timeoutMs: 50 }, makeCtx());
    await vi.advanceTimersByTimeAsync(49);
    expect(killSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(killSpy).toHaveBeenCalledWith(-6001, "SIGTERM");
    expect(killSpy.mock.calls.every((c) => c[1] !== "SIGKILL")).toBe(true);
    child.stderr.emit("data", "partial");
    child.emit("close", null);
    const value = expectOk(await p) as { exitCode: number; stderr: string; timedOut: boolean };
    expect(value.exitCode).toBe(124);
    expect(value.timedOut).toBe(true);
    expect(value.stderr).toContain("partial");
    expect(value.stderr).toContain("[timeout]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("进程在 timeoutMs 前正常退出 → clearTimeout，定时器不再触发", async () => {
    vi.useFakeTimers();
    const child = createFakeChild(6002);
    mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("proc.exec", { cmd: "fast", timeoutMs: 1000 }, makeCtx());
    child.emit("close", 0);
    expect(expectOk(await p)).toMatchObject({ exitCode: 0, timedOut: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(killSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("启动 ENOENT → { exitCode: 2, stderr 含 [cmd-missing] } 结果对象（ok:true 信封）；其它启动 error → exitCode 1 [spawn-error]", async () => {
    const child1 = createFakeChild();
    const child2 = createFakeChild();
    mockSpawnSequence([child1, child2]);
    const registry = createBuiltinEffectRegistry();
    const p1 = registry.run("proc.exec", { cmd: "missing-cmd-xyz" }, makeCtx());
    child1.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(expectOk(await p1)).toEqual({
      exitCode: 2,
      stdout: "",
      stderr: "[cmd-missing] 命令不存在: missing-cmd-xyz（不在 PATH）\n",
      timedOut: false,
    });

    const p2 = registry.run("proc.exec", { cmd: "denied-cmd" }, makeCtx());
    child2.emit("error", Object.assign(new Error("EACCES spawn failed"), { code: "EACCES" }));
    const r2 = expectOk(await p2) as { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
    expect(r2.exitCode).toBe(1);
    expect(r2.stdout).toBe("");
    expect(r2.stderr).toContain("[spawn-error]");
    expect(r2.stderr).toContain("EACCES spawn failed");
    expect(r2.timedOut).toBe(false);
  });

  it("ctx.signal 运行中 abort：发 SIGTERM 等 close（不按超时 124 标 timedOut）；预 abort 抛 aborted 信封不 spawn", async () => {
    const controller = new AbortController();
    const child = createFakeChild(7001);
    mockSpawnSequence([child]);
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("proc.exec", { cmd: "long-task" }, makeCtx(undefined, controller.signal));
    await Promise.resolve();
    controller.abort();
    expect(killSpy).toHaveBeenCalledWith(-7001, "SIGTERM");
    child.emit("close", 143);
    expect(expectOk(await p)).toEqual({ exitCode: 143, stdout: "", stderr: "", timedOut: false });

    const pre = new AbortController();
    pre.abort();
    expect(expectErr(await registry.run("proc.exec", { cmd: "x" }, makeCtx(undefined, pre.signal))).code).toBe("aborted");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

describe("time.sleep / time.now", () => {
  it("time.sleep：fake timers 到点 resolve { ms }；未到点不提前 resolve", async () => {
    vi.useFakeTimers();
    const registry = createBuiltinEffectRegistry();
    let done = false;
    const p = registry.run("time.sleep", { ms: 200 }, makeCtx()).then((env) => {
      done = true;
      return env;
    });
    await vi.advanceTimersByTimeAsync(199);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(expectOk(await p)).toEqual({ ms: 200 });
  });

  it("time.sleep：abort 清定时器并返回 aborted 信封；非法 ms → invalid_effect_input", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const registry = createBuiltinEffectRegistry();
    const p = registry.run("time.sleep", { ms: 5000 }, makeCtx(undefined, controller.signal));
    controller.abort();
    expect(expectErr(await p).code).toBe("aborted");
    expect(vi.getTimerCount()).toBe(0);

    for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      expect(expectErr(await registry.run("time.sleep", { ms }, makeCtx())).code).toBe("invalid_effect_input");
    }
  });

  it("time.now：返回 { nowMs, iso } 且二者一致", async () => {
    vi.useFakeTimers();
    const fixed = new Date("2026-03-04T05:06:07.123Z");
    vi.setSystemTime(fixed);
    const registry = createBuiltinEffectRegistry();
    expect(expectOk(await registry.run("time.now", {}, makeCtx()))).toEqual({
      nowMs: fixed.getTime(),
      iso: "2026-03-04T05:06:07.123Z",
    });
  });
});
