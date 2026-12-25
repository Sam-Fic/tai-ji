// 内置 effect 注册表 + createEffectPort 集成门控测试（真 fs / 真 git 进程）。
//
// 门控理由：mkdtemp 真文件系统写读 + spawnSync 真 git 子进程，属真 IO / 真进程面，
// 按 docs/TEST-STRATEGY.md「集成测试门控约定」挂 TAIJI_TEST_INTEGRATION（本地默认
// 跳过，CI / 按改动范围触发时真跑）。零定时器 / 零 sleep / 零网络。
//
// 断言面：
// - 5 个内置 effect 正常路径：fs.writeFile（写入可读回、覆盖幂等、父目录自动建齐）、
//   fs.mkdir（recursive 缺省 true）、fs.rename、git.exec（exit 0 / 非零 exit 原样返回
//   exitCode/stdout/stderr，不当 handler 失败）、env.get（存在 / 不存在）；
// - 非法输入：每个 effect 抛 invalid_effect_input（经注册表落失败信封），零副作用；
// - 路径解析：相对路径以 ctx.workspace 为基，绝对路径原样采信；
// - createEffectPort：hasEffect 前置判定（内置名 true / 未知 false）、runEffect 透传
//   信封与 ctx（idempotencyKey / attempt / workspace / signal）。

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../../test-guard/integration-gate.ts";
import type { EffectContext, StepOutcomeEnvelope } from "@zhushanwen/subagent-core/workflow";
import { createBuiltinEffectRegistry, createEffectPort } from "../effect-registry.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wf-effect-registry-"));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(workspace: string, overrides: Partial<EffectContext> = {}): EffectContext {
  return {
    idempotencyKey: "wf-run-1:0",
    runId: "wf-run-1",
    stepIndex: 0,
    attempt: 1,
    workspace,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function expectOk(envelope: StepOutcomeEnvelope): { value: unknown; rawText: string } {
  if (!envelope.ok) {
    throw new Error(`期望成功信封，实际失败：${envelope.error.code} ${envelope.error.message}`);
  }
  return { value: envelope.value, rawText: envelope.rawText };
}

function expectErr(envelope: StepOutcomeEnvelope): { code: string; message: string } {
  if (envelope.ok) {
    throw new Error(`期望失败信封，实际成功：${envelope.rawText}`);
  }
  return envelope.error;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`内置 effect 注册表（${INTEGRATION_TESTS_SKIP_REASON || "集成门控开启"}）`, () => {
  describe("createBuiltinEffectRegistry · 注册面", () => {
    it("10 个内置 effect 全部 has 命中；未知名为 false", () => {
      const registry = createBuiltinEffectRegistry();
      for (const name of ["fs.writeFile", "fs.writeFileAtomic", "fs.appendFile", "fs.mkdir", "fs.rename", "git.exec", "proc.exec", "env.get", "time.sleep", "time.now"]) {
        expect(registry.has(name)).toBe(true);
      }
      expect(registry.has("fs.readFile")).toBe(false);
      expect(registry.has("shell.exec")).toBe(false);
    });

    it("未知 effect 经 registry.run 得 unknown_effect 防御信封", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const error = expectErr(await registry.run("shell.exec", { cmd: "rm -rf /" }, makeCtx(ws)));
      expect(error.code).toBe("unknown_effect");
    });
  });

  describe("fs.writeFile", () => {
    it("相对路径以 ctx.workspace 为基写入 UTF-8 内容，父目录自动建齐，返回实际路径", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("fs.writeFile", { path: "nested/dir/out.txt", content: "你好 world" }, makeCtx(ws));
      const { value } = expectOk(env);
      const expected = path.join(ws, "nested", "dir", "out.txt");
      expect(value).toEqual({ path: expected });
      expect(readFileSync(expected, "utf-8")).toBe("你好 world");
    });

    it("重复写入同路径幂等覆盖（内容后写胜出）", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      await registry.run("fs.writeFile", { path: "a.txt", content: "v1" }, ctx);
      const env = await registry.run("fs.writeFile", { path: "a.txt", content: "v2" }, ctx);
      expectOk(env);
      expect(readFileSync(path.join(ws, "a.txt"), "utf-8")).toBe("v2");
    });

    it("绝对路径原样采信（可写到 workspace 之外）", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const outside = makeTempDir();
      const target = path.join(outside, "abs.txt");
      const env = await registry.run("fs.writeFile", { path: target, content: "abs" }, makeCtx(ws));
      expect(expectOk(env).value).toEqual({ path: target });
      expect(readFileSync(target, "utf-8")).toBe("abs");
    });

    it("非法输入（path 非 string / content 非 string / 空 path / 非对象）→ invalid_effect_input，零副作用", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      const cases: unknown[] = [
        { path: 1, content: "x" },
        { path: "a.txt", content: 2 },
        { path: "", content: "x" },
        { path: "a.txt" },
        "not-an-object",
        null,
        ["a.txt", "x"],
      ];
      for (const input of cases) {
        const error = expectErr(await registry.run("fs.writeFile", input, ctx));
        expect(error.code).toBe("invalid_effect_input");
      }
      expect(existsSync(path.join(ws, "a.txt"))).toBe(false);
    });
  });

  describe("fs.mkdir", () => {
    it("recursive 缺省 true：多级不存在目录一次建齐并返回实际路径", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("fs.mkdir", { path: "a/b/c" }, makeCtx(ws));
      const expected = path.join(ws, "a", "b", "c");
      expect(expectOk(env).value).toEqual({ path: expected });
      expect(existsSync(expected)).toBe(true);
    });

    it("recursive: false 且父目录不存在 → 失败信封（Node fs 错误带 string code → 注册表采信该 code：ENOENT）", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("fs.mkdir", { path: "x/y", recursive: false }, makeCtx(ws));
      const error = expectErr(env);
      expect(error.code).toBe("ENOENT");
      expect(error.message.length).toBeGreaterThan(0);
    });

    it("非法输入（空 path / recursive 非 boolean / 非对象）→ invalid_effect_input", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      for (const input of [{ path: "" }, { path: "a", recursive: "yes" }, { path: 3 }, undefined]) {
        const error = expectErr(await registry.run("fs.mkdir", input, ctx));
        expect(error.code).toBe("invalid_effect_input");
      }
      expect(existsSync(path.join(ws, "a"))).toBe(false);
    });
  });

  describe("fs.rename", () => {
    it("重命名文件并返回规范化后的 from / to", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      writeFileSync(path.join(ws, "old.txt"), "payload", "utf-8");
      const env = await registry.run("fs.rename", { from: "old.txt", to: "new.txt" }, makeCtx(ws));
      const from = path.join(ws, "old.txt");
      const to = path.join(ws, "new.txt");
      expect(expectOk(env).value).toEqual({ from, to });
      expect(existsSync(from)).toBe(false);
      expect(readFileSync(to, "utf-8")).toBe("payload");
    });

    it("源与目标均不存在 → 失败信封（ENOENT）；源缺失但目标已在 → 幂等兜底成功", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("fs.rename", { from: "missing.txt", to: "x.txt" }, makeCtx(ws));
      expect(expectErr(env).code).toBe("ENOENT");

      writeFileSync(path.join(ws, "x.txt"), "already-moved", "utf-8");
      const idem = await registry.run("fs.rename", { from: "missing.txt", to: "x.txt" }, makeCtx(ws));
      expect(expectOk(idem).value).toEqual({ from: path.join(ws, "missing.txt"), to: path.join(ws, "x.txt") });
      expect(readFileSync(path.join(ws, "x.txt"), "utf-8")).toBe("already-moved");
    });

    it("非法输入（缺 from / to 非 string / 空 to）→ invalid_effect_input", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      for (const input of [{ from: "a" }, { from: "a", to: 1 }, { from: "a", to: "" }, 42]) {
        const error = expectErr(await registry.run("fs.rename", input, ctx));
        expect(error.code).toBe("invalid_effect_input");
      }
    });
  });

  describe("git.exec", () => {
    it("git --version：exit 0，stdout 含 git 版本、stderr 为空串", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("git.exec", { args: ["--version"] }, makeCtx(ws));
      const { value } = expectOk(env);
      expect(value).toMatchObject({ exitCode: 0, stderr: "" });
      expect((value as { stdout: string }).stdout).toContain("git version");
    });

    it("非零退出码正常返回 { exitCode, stdout, stderr }（不当 handler 失败）", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const env = await registry.run("git.exec", { args: ["rev-parse", "--is-inside-work-tree"] }, makeCtx(ws));
      const { value } = expectOk(env);
      const result = value as { exitCode: number; stdout: string; stderr: string };
      expect(result.exitCode).not.toBe(0);
      expect(result.exitCode).toBeGreaterThan(0);
      expect(typeof result.stdout).toBe("string");
      expect(result.stderr.length).toBeGreaterThan(0);
    });

    it("cwd 绑定 ctx.workspace：在临时 git 仓库内 rev-parse 成功", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      await registry.run("git.exec", { args: ["init", "--quiet"] }, ctx);
      const env = await registry.run("git.exec", { args: ["rev-parse", "--is-inside-work-tree"] }, ctx);
      const result = expectOk(env).value as { exitCode: number; stdout: string; stderr: string };
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("true");
    });

    it("非法输入（args 非数组 / 含非 string / 非对象）→ invalid_effect_input（拒绝 shell 字符串）", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      const cases: unknown[] = [
        { args: "status --short" },
        { args: ["status", 1] },
        { args: { 0: "status" } },
        {},
        "git status",
      ];
      for (const input of cases) {
        const error = expectErr(await registry.run("git.exec", input, ctx));
        expect(error.code).toBe("invalid_effect_input");
      }
    });
  });

  describe("新增内置 effects（真 fs / 真进程，集成门控）", () => {
    it("fs.writeFileAtomic：写入可读回、覆盖幂等、目录内不残留 .tmp 文件", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      await registry.run("fs.writeFileAtomic", { path: "sub/state.json", content: "v1" }, ctx);
      const env = await registry.run("fs.writeFileAtomic", { path: "sub/state.json", content: "v2" }, ctx);
      expect(expectOk(env).value).toEqual({ path: path.join(ws, "sub", "state.json") });
      expect(readFileSync(path.join(ws, "sub", "state.json"), "utf-8")).toBe("v2");
      expect(readdirSync(path.join(ws, "sub"))).toEqual(["state.json"]);
    });

    it("fs.appendFile：建父目录并追加内容", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      await registry.run("fs.appendFile", { path: "logs/a.txt", content: "hello" }, ctx);
      await registry.run("fs.appendFile", { path: "logs/a.txt", content: " world" }, ctx);
      expect(readFileSync(path.join(ws, "logs", "a.txt"), "utf-8")).toBe("hello world");
    });

    it("proc.exec：node -e 输出 stdout exit 0；不存在命令返回 exitCode 2 [cmd-missing]", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      const okRun = expectOk(await registry.run("proc.exec", { cmd: process.execPath, args: ["-e", "process.stdout.write('proc-ok')"] }, ctx)).value as { exitCode: number; stdout: string; timedOut: boolean };
      expect(okRun).toEqual({ exitCode: 0, stdout: "proc-ok", stderr: "", timedOut: false });

      const missing = expectOk(await registry.run("proc.exec", { cmd: "wf-effect-definitely-missing-cmd-xyz" }, ctx)).value as { exitCode: number; stderr: string; timedOut: boolean };
      expect(missing.exitCode).toBe(2);
      expect(missing.stderr).toContain("[cmd-missing]");
      expect(missing.timedOut).toBe(false);
    });
  });

  describe("env.get", () => {
    it("存在的 env 返回 { value }；不存在返回 { value: null }", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const key = "WF_EFFECT_REGISTRY_TEST_KEY";
      const previous = process.env[key];
      process.env[key] = "present-value";
      try {
        const found = await registry.run("env.get", { name: key }, makeCtx(ws));
        expect(expectOk(found).value).toEqual({ value: "present-value" });
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
      const missing = await registry.run("env.get", { name: "WF_EFFECT_REGISTRY_DEFINITELY_MISSING" }, makeCtx(ws));
      expect(expectOk(missing).value).toEqual({ value: null });
    });

    it("非法输入（name 非 string / 空串 / 非对象）→ invalid_effect_input", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const ctx = makeCtx(ws);
      for (const input of [{ name: 1 }, { name: "" }, {}, null]) {
        const error = expectErr(await registry.run("env.get", input, ctx));
        expect(error.code).toBe("invalid_effect_input");
      }
    });
  });

  describe("createEffectPort", () => {
    it("hasEffect 反映注册表（内置名 true / 未知 false）", () => {
      const port = createEffectPort(createBuiltinEffectRegistry());
      expect(port.hasEffect("fs.writeFile")).toBe(true);
      expect(port.hasEffect("git.exec")).toBe(true);
      expect(port.hasEffect("shell.exec")).toBe(false);
    });

    it("runEffect 透传输入与 ctx（workspace / idempotencyKey / attempt / signal），信封原样返回", async () => {
      const registry = createBuiltinEffectRegistry();
      const ws = makeTempDir();
      const port = createEffectPort(registry);
      const signal = new AbortController().signal;
      const env = await port.runEffect({
        name: "fs.writeFile",
        input: { path: "port.txt", content: "via-port" },
        idempotencyKey: "wf-7:2",
        runId: "wf-7",
        stepIndex: 2,
        attempt: 3,
        workspace: ws,
        signal,
      });
      expect(expectOk(env).value).toEqual({ path: path.join(ws, "port.txt") });
      expect(readFileSync(path.join(ws, "port.txt"), "utf-8")).toBe("via-port");
    });

    it("runEffect 对失败 handler 返回失败信封（不 reject）", async () => {
      const port = createEffectPort(createBuiltinEffectRegistry());
      const ws = makeTempDir();
      const env = await port.runEffect({
        name: "env.get",
        input: { name: "" },
        idempotencyKey: "wf-7:0",
        runId: "wf-7",
        stepIndex: 0,
        attempt: 1,
        workspace: ws,
        signal: new AbortController().signal,
      });
      expect(expectErr(env).code).toBe("invalid_effect_input");
    });
  });
});
