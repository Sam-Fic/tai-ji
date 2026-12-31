// 项目 workflow（dev-merge-gates / merge / pr-lifecycle / wait-until）沙箱契约与产物同步门禁。
// 前 3 个 taiji 仓私有脚本 pi 产物在本仓 scripts/workflows/，wait-until 在包内置 workflows/。
// 纯静态解析 + 纯内存重生成比对 + mock facade 驱动公共 shim；不启动 worker / 引擎 / 子进程，不写仓库文件。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { parseResourceMeta } from "../shared/meta-parser.ts";
import { checkScriptStatic, WORKFLOW_FACADE_NAMES } from "../workflow/sandbox/static-check.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(TEST_DIR, "..", "..");
const WORKFLOWS_DIR = join(PKG_ROOT, "workflows");
const PROJECT_SRC_DIR = join(WORKFLOWS_DIR, "project-src");
const BUILDER_PATH = join(PKG_ROOT, "scripts", "build-workflows.mjs");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const REPO_WORKFLOWS_DIR = join(REPO_ROOT, "scripts", "workflows");

const NAMES = ["merge", "pr-lifecycle", "wait-until"] as const;
const PRIVATE_NAMES = ["merge", "pr-lifecycle"] as const;

/** 各 name pi 产物在磁盘上的唯一合法落点（独立写死映射，作 builder 落盘映射的外部 oracle）。 */
function piProductFile(name: string): string {
  return name === "wait-until"
    ? join(WORKFLOWS_DIR, `${name}.js`)
    : join(REPO_WORKFLOWS_DIR, `${name}.js`);
}
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...facades: unknown[]) => unknown;

type BuiltProducts = {
  pi: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 构建产物 memo（run 内复用）：buildProjectWorkflows 是确定性纯函数，同 run 内两个用例
//（重生成比对 / step 契约）断言同一构建的不同侧面——第二次全量重构建是纯浪费（共享池
// 并发下重复构建会推高同包其余用例的 wall）。跨 run 无缓存：每次 vitest run 首次调用仍
// 全量重构建，字节比对防线不弱化。
let builtProductsCache: Promise<BuiltProducts> | null = null;

function loadBuiltProducts(): Promise<BuiltProducts> {
  if (builtProductsCache === null) {
    builtProductsCache = (async (): Promise<BuiltProducts> => {
      const mod: unknown = await import(pathToFileURL(BUILDER_PATH).href);
      if (!isRecord(mod) || typeof mod.buildProjectWorkflows !== "function") {
        throw new Error("build-project-workflows.mjs 未导出 buildProjectWorkflows");
      }
      const build = mod.buildProjectWorkflows as () => unknown;
      const products: unknown = build();
      if (!isRecord(products) || !isRecord(products.pi)) {
        throw new Error("buildProjectWorkflows 返回值形状非法");
      }
      const pi: Record<string, string> = {};
      for (const name of NAMES) {
        if (typeof products.pi[name] !== "string") {
          throw new Error(`buildProjectWorkflows 缺 ${name} 产物字符串`);
        }
        pi[name] = products.pi[name] as string;
      }
      return { pi };
    })();
  }
  return builtProductsCache;
}

describe("项目内置 workflow 产物", () => {
  it("3 个产物 @pi-meta 合法且 usage 使用 workflow_run", () => {
    for (const name of NAMES) {
      const source = readFileSync(piProductFile(name), "utf8");
      const meta = parseResourceMeta(source, "workflow");
      if (meta === null || meta.kind !== "workflow") throw new Error(`${name}: parseResourceMeta 返回 null`);
      expect(meta.name).toBe(name);
      expect(meta.description.length > 0).toBe(true);
      expect(Array.isArray(meta.phases)).toBe(true);
      expect(meta.phases.length > 0).toBe(true);
      expect(typeof meta.parameters).toBe("object");
      expect(meta.usage ?? "").toContain("workflow_run");
      expect(meta.usage ?? "").not.toContain("action=run");
      if (name !== "wait-until") {
        expect(meta.usage ?? "").toContain(`scripts/workflows/${name}.js`);
      }
    }
  });

  it("3 个私有脚本不回流包 workflows/ 目录，包顶层 .js 只剩通用内置脚本", () => {
    const pkgJs = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".js")).sort();
    expect(pkgJs).toEqual(["review-fix-loop.js", "wait-until.js"]);
    for (const name of PRIVATE_NAMES) {
      expect(existsSync(join(WORKFLOWS_DIR, `${name}.js`))).toBe(false);
      expect(existsSync(join(REPO_WORKFLOWS_DIR, `${name}.js`))).toBe(true);
    }
  });

  it("3 个产物 checkScriptStatic 零违规、AsyncFunction 构造通过、无拼接标记与 model 透传", () => {
    for (const name of NAMES) {
      const source = readFileSync(piProductFile(name), "utf8");
      expect(checkScriptStatic(source)).toEqual([]);
      expect(() => new AsyncFunction(...WORKFLOW_FACADE_NAMES, source)).not.toThrow();
      expect(source).not.toContain("@@STITCH@@");
      expect(source).not.toContain("@@PI_SHIM@@");
      expect(source).not.toContain("model: $CTX.model");
      expect(source).not.toContain("DEFAULT_RUN_TIMEOUT_MS");
      expect(source).not.toContain(nodeOs.homedir() + "/");
      expect(source).toContain('effect("proc.exec"');
      expect(source).toContain('effect("time.now"');
      expect(source).toContain('effect("fs.appendFile"');
    }
  });

  it("pr-lifecycle 错误恢复文案只指引 pi workflow_run，无 CreateWorkflow / workflow run --args 残留", async () => {
    const onDisk = readFileSync(piProductFile("pr-lifecycle"), "utf8");
    const { pi } = await loadBuiltProducts();
    const built = pi["pr-lifecycle"];
    expect(built).toBeDefined();
    for (const source of [onDisk, built as string]) {
      expect(source).not.toContain("CreateWorkflow");
      expect(source).not.toContain("workflow run --args");
      expect(source).toContain("workflow_run");
    }
  });

  it("仓内重生成结果与磁盘 3 个 pi 产物字节一致（测试只读，不写文件）", async () => {
    const { pi } = await loadBuiltProducts();
    for (const name of NAMES) {
      expect(Object.keys(pi).sort()).toEqual([...NAMES].sort());
      const onDisk = readFileSync(piProductFile(name), "utf8");
      expect(pi[name]).toBe(onDisk);
    }
  });

  it("粗粒度 step 契约：pr-lifecycle 9 step、merge 15 step，且 STEP_IDS 与 beginStep/step 字面调用集合全等", async () => {
    const { pi } = await loadBuiltProducts();
    const expected: Record<string, string[]> = {
      "pr-lifecycle": [
        "preflight", "static-gate", "pr-meta", "pr-submit",
        "constraints", "gate-suite", "cr-fix", "simplify", "final-gates",
      ],
      merge: [
        "preflight", "init", "squash-check", "premerge", "prune-devlink", "pr-merge",
        "post-merge-ci", "version-check", "e2e-select", "bump-release", "npm-detect",
        "notes", "verify", "gitcode-sync", "cleanup",
      ],
    };
    for (const [name, want] of Object.entries(expected)) {
      const src = pi[name];
      const arrMatch = src.match(/const STEP_IDS = \[([^\]]*)\]/);
      expect(arrMatch).not.toBeNull();
      const fromIds = (arrMatch?.[1].match(/"([^"]+)"/g) ?? []).map((s) => s.replace(/"/g, ""));
      const fromCalls = [...new Set([...src.matchAll(/(?:\bstep|\bbeginStep)\("([A-Za-z0-9-]+)"/g)].map((m) => m[1]))].sort();
      expect(fromIds).toEqual(want);
      // 主链 step（STEP_IDS）必须全部有字面调用；额外附带 step（如 orphan-sweep——扫描器
      // 缺失可跳过并披露的非主链清扫）允许在 STEP_IDS 之外，不参与全等断言。
      expect(fromCalls).toEqual(expect.arrayContaining([...want].sort()));
    }
  });
});

type TestEnvelope = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
type EffectCall = { name: string; input: Record<string, unknown> };
type RunResult = { exitCode: number; stdout: string; stderr: string };

type ShimApi = {
  runCmd: (cmd: string, argsArr: string[], timeoutMs?: number, cwd?: string) => Promise<RunResult>;
  world: { run: (cmd: string, argsArr: string[], opts?: Record<string, unknown>) => Promise<RunResult> };
  files: { read: (p: string) => Promise<string> };
  obsNow: () => Promise<string>;
  obsAppend: (filePath: string, line: string) => Promise<string | null>;
  branch: (label: string, fn: () => unknown) => unknown;
}

function isShimApi(value: unknown): value is ShimApi {
  if (!isRecord(value)) return false;
  const world = value.world;
  const files = value.files;
  return (
    typeof value.runCmd === "function" &&
    isRecord(world) && typeof world.run === "function" &&
    isRecord(files) && typeof files.read === "function" &&
    typeof value.obsNow === "function" &&
    typeof value.obsAppend === "function" &&
    typeof value.branch === "function"
  );
}

async function loadShim(
  handler: (call: EffectCall) => TestEnvelope,
  calls: EffectCall[],
  readFile: (p: string) => string = () => "file-content",
): Promise<ShimApi> {
  const shimSource = readFileSync(join(PROJECT_SRC_DIR, "pi-sandbox-shim.jsfrag"), "utf8");
  const make = new AsyncFunction(...WORKFLOW_FACADE_NAMES, `${shimSource}\nreturn { runCmd, world, files, obsNow, obsAppend, branch };`);
  const effectMock = async (name: string, input: unknown): Promise<TestEnvelope> => {
    const record = isRecord(input) ? input : {};
    calls.push({ name, input: record });
    return handler({ name, input: record });
  };
  const values: Record<(typeof WORKFLOW_FACADE_NAMES)[number], unknown> = {
    $ARGS: {},
    $CTX: { runId: "wf-test", createdAt: "2026-01-01T00:00:00.000Z", workspace: "/tmp" },
    agent: async () => ({ ok: true, value: "unused" }),
    effect: effectMock,
    phase: () => undefined,
    log: () => undefined,
    signal: new AbortController().signal,
    fs: { readFileSync: (p: string) => readFile(p), existsSync: () => true },
    os: nodeOs,
    path: nodePath,
  };
  const produced: unknown = await make(...WORKFLOW_FACADE_NAMES.map((n) => values[n]));
  if (!isShimApi(produced)) throw new Error("shim 导出接口形状非法");
  return produced;
}

describe("pi-sandbox-shim 与 effect 契约（mock effect/fs，纯逻辑）", () => {
  it("world.run 透传 cwd/env/显式 timeoutMs 并映射 timedOut，未传 timeoutMs 时不注入默认墙钟", async () => {
    const calls: EffectCall[] = [];
    const shim = await loadShim(({ name }) => {
      if (name !== "proc.exec") throw new Error(`意外 effect：${name}`);
      return { ok: true, value: { exitCode: 0, stdout: "ok-out", stderr: "", timedOut: false } };
    }, calls);

    const r1 = await shim.world.run("git", ["status"], { cwd: "/tmp/w", timeoutMs: 1234, env: { FOO: "1" } });
    expect(r1).toEqual({ exitCode: 0, stdout: "ok-out", stderr: "" });
    expect(calls[0]).toEqual({
      name: "proc.exec",
      input: { cmd: "git", args: ["status"], cwd: "/tmp/w", timeoutMs: 1234, env: { FOO: "1" } },
    });

    const r2 = await shim.runCmd("pnpm", ["test"]);
    expect(r2.exitCode).toBe(0);
    expect(calls[1]?.input).toEqual({ cmd: "pnpm", args: ["test"] });
  });

  it("proc.exec 超时值映射 exitCode=124 + [timeout] 标记，effect 失败信封映射非零 exitCode", async () => {
    const calls: EffectCall[] = [];
    let mode: "timeout" | "fail" = "timeout";
    const shim = await loadShim(() => mode === "timeout"
      ? { ok: true, value: { exitCode: 0, stdout: "", stderr: "partial", timedOut: true } }
      : { ok: false, error: { code: "proc_failed", message: "boom" } }, calls);

    const timedOut = await shim.world.run("sleep", ["1"], { timeoutMs: 50 });
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.stderr).toContain("partial");
    expect(timedOut.stderr).toContain("[timeout]");

    mode = "fail";
    const failed = await shim.world.run("missing-cmd", []);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("proc_failed");
    expect(failed.stderr).toContain("boom");
  });

  it("obsNow 取 time.now 的 iso（失败回固定 epoch 字符串），obsAppend 走 fs.appendFile 并回 null/错误串", async () => {
    const calls: EffectCall[] = [];
    let appendOk = true;
    const shim = await loadShim(({ name }) => {
      if (name === "time.now") return { ok: true, value: { nowMs: 123, iso: "2026-02-03T04:05:06.000Z" } };
      if (name === "fs.appendFile") {
        return appendOk ? { ok: true, value: { path: "/tmp/o.jsonl" } } : { ok: false, error: { code: "EACCES", message: "denied" } };
      }
      throw new Error(`意外 effect：${name}`);
    }, calls);

    expect(await shim.obsNow()).toBe("2026-02-03T04:05:06.000Z");
    expect(await shim.obsAppend("/tmp/o.jsonl", '{"a":1}')).toBeNull();
    expect(calls[1]).toEqual({ name: "fs.appendFile", input: { path: "/tmp/o.jsonl", content: '{"a":1}\n' } });

    appendOk = false;
    expect(await shim.obsAppend("/tmp/o.jsonl", "line2")).toBe("denied");
    expect(await shim.branch("b", () => 42)).toBe(42);
  });
});
