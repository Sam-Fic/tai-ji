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
}));

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", () => ({ ...fsMocks }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { createBuiltinEffectRegistry } from "../effect-registry.ts";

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
  killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
});

afterEach(() => {
  killSpy.mockRestore();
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

describe("git.exec（异步 spawn + signal）", () => {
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

  it("正常退出：合并完整输出、合并 env、透传 cwd/args；未传 timeoutMs 不开定时器", async () => {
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
    expect(calls[0]!.options["cwd"]).toBe(path.join("custom-cwd"));
    expect((calls[0]!.options["env"] as Record<string, string>)["EXTRA"]).toBe("1");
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
