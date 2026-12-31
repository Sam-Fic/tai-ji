// 项目 workflow P1-6（参数 schema + 参数非法抛错）与环境契约（探针退役、runSh/runNode 纯 cwd 薄包装、commit 收口）回归测试。
// 纯内存 mock（AsyncFunction + mock facade/effect + typescript.transpileModule 直跑 shared 源）：
// 不启动 worker / 引擎 / 子进程，不写临时目录文件，不走真实时钟等待。

import { readFileSync } from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { parseResourceMeta } from "../shared/meta-parser.ts";
import { checkScriptStatic } from "../workflow/sandbox/static-check.ts";
import { WORKFLOW_FACADE_NAMES } from "../workflow/sandbox/facade-names.ts";
import { WorkflowOpError } from "../workflow/application/errors.ts";
import { WorkflowEngine } from "../workflow/engine/engine.ts";
import { assertArgsAgainstSchema } from "../workflow/engine/engine-support.ts";
import type { WorkflowPorts } from "../workflow/engine/ports.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = join(TEST_DIR, "..", "..", "workflows");
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..", "..");
const REPO_WORKFLOWS_DIR = join(REPO_ROOT, "scripts", "workflows");
const REPO_PRIVATE_NAMES = new Set(["merge", "pr-lifecycle", "dev-merge-gates"]);

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

type Facades = Record<(typeof WORKFLOW_FACADE_NAMES)[number], unknown>;

function makeFacades(overrides: Partial<Facades> = {}): Facades {
  return {
    $ARGS: {},
    $CTX: { runId: "wf-test", createdAt: "2026-01-01T00:00:00.000Z", workspace: "/tmp" },
    agent: async () => ({ ok: false, error: { code: "unexpected_agent", message: "agent not expected" } }),
    effect: async () => ({ ok: false, error: { code: "unexpected_effect", message: "effect not expected" } }),
    phase: () => undefined,
    log: () => undefined,
    signal: new AbortController().signal,
    fs: { readFileSync: () => "", existsSync: () => false },
    os: nodeOs,
    path: nodePath,
    ...overrides,
  };
}

async function runScriptBody(body: string, facades: Facades): Promise<unknown> {
  const fn = new AsyncFunction(...WORKFLOW_FACADE_NAMES, body);
  return fn(...WORKFLOW_FACADE_NAMES.map((n) => facades[n]));
}

function readBuilt(name: string): string {
  const dir = REPO_PRIVATE_NAMES.has(name) ? REPO_WORKFLOWS_DIR : WORKFLOWS_DIR;
  return readFileSync(join(dir, `${name}.js`), "utf8");
}

function parametersOf(name: string): Record<string, unknown> {
  const meta = parseResourceMeta(readBuilt(name), "workflow");
  if (meta === null || meta.kind !== "workflow" || meta.parameters === undefined) {
    throw new Error(`${name}: 缺少 @pi-meta parameters`);
  }
  return meta.parameters;
}

async function captureAsyncError(fn: () => Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── P1-6：meta schema + AJV 拒绝 + engine.start 接线 ──────────────────────────

describe("P1-6 内置脚本 parameters schema（@pi-meta + AJV assertArgsAgainstSchema）", () => {
  it("merge required=[worktree]：缺 worktree 或非字符串被 AJV 拒绝，合法 worktree 通过", () => {
    const params = parametersOf("merge");
    expect(params.required).toEqual(["worktree"]);
    expect(() => assertArgsAgainstSchema(params, {})).toThrow(WorkflowOpError);
    expect(() => assertArgsAgainstSchema(params, { worktree: 123 })).toThrow(WorkflowOpError);
    expect(() => assertArgsAgainstSchema(params, { worktree: "<workspace>/feat-x" })).not.toThrow();
  });

  it("wait-until required=[targetLabel,checks] 且 checks 为 string/array 双形态 anyOf", () => {
    const params = parametersOf("wait-until");
    expect(params.required).toEqual(["targetLabel", "checks"]);
    const checksSchema = (params.properties as Record<string, Record<string, unknown>>).checks;
    expect(checksSchema.anyOf).toEqual([
      { type: "string" },
      { type: "array", items: { type: "object" } },
    ]);
    expect(() => assertArgsAgainstSchema(params, { checks: [{ type: "file-present", path: "/a" }] })).toThrow(WorkflowOpError);
    expect(() => assertArgsAgainstSchema(params, { targetLabel: "t" })).toThrow(WorkflowOpError);
    expect(() => assertArgsAgainstSchema(params, { targetLabel: "t", checks: 123 })).toThrow(WorkflowOpError);
    expect(() =>
      assertArgsAgainstSchema(params, { targetLabel: "t", checks: '[{"type":"file-present","path":"/a"}]' }),
    ).not.toThrow();
    expect(() =>
      assertArgsAgainstSchema(params, { targetLabel: "t", checks: [{ type: "file-present", path: "/a" }] }),
    ).not.toThrow();
  });

  it("review-fix-loop：targetType/target 必填 + batch1/agents oneOf 互斥 + minLength:1 + additionalProperties:false", async () => {
    const source = readBuilt("review-fix-loop");
    expect(await checkScriptStatic(source)).toEqual([]);
    const params = parametersOf("review-fix-loop");
    expect(params.required).toEqual(["targetType", "target"]);
    expect(params.additionalProperties).toBe(false);
    expect(params.oneOf).toEqual([{ required: ["batch1"] }, { required: ["agents"] }]);
    expect(params.anyOf).toBeUndefined();
    const patternProps = params.patternProperties as Record<string, Record<string, unknown>>;
    expect(patternProps["^batch\\d+$"]?.minLength).toBe(1);

    // 缺 batch1 与 agents → oneOf 拒绝；batch1+agents 同传 → oneOf 互斥拒绝（不再拖到 run 创建后）
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main" })).toThrow(WorkflowOpError);
    expect(() =>
      assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md", agents: "/b.md" }),
    ).toThrow(WorkflowOpError);
    // batch1 / agents 单独传均可过
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md" })).not.toThrow();
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", agents: "/a.md" })).not.toThrow();
    // minLength:1：batch1 与动态 batchN（含 patternProperties 覆盖的 batch2）空串均被拒绝
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "" })).toThrow(WorkflowOpError);
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", agents: "" })).toThrow(WorkflowOpError);
    expect(() =>
      assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md", batch2: "" }),
    ).toThrow(WorkflowOpError);
    // 动态 batch2..batchN 命中 patternProperties，不被 additionalProperties:false 误拒
    expect(() =>
      assertArgsAgainstSchema(params, {
        targetType: "git-diff",
        target: "main",
        batch1: "/a.md",
        batch2: "/b.md",
        batch10: "/c.md",
      }),
    ).not.toThrow();
    // 未声明的未知键被 additionalProperties:false 拒绝
    expect(() =>
      assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md", batchl: "/typo.md" }),
    ).toThrow(WorkflowOpError);
    expect(() =>
      assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md", unexpectedKey: 1 }),
    ).toThrow(WorkflowOpError);
  });

  it("review-fix-loop 严格类型契约：字符串数字/布尔被 AJV 前置拒绝，JSON number/boolean 通过且 description 明示", () => {
    const params = parametersOf("review-fix-loop");
    const base = { targetType: "git-diff", target: "main", batch1: "/a.md" };
    const props = params.properties as Record<string, Record<string, unknown>>;
    for (const key of ["maxRounds", "stuckThreshold", "maxFixAttempts", "convergeNewIssues", "convergeRounds"]) {
      expect(String(props[key]?.description)).toContain("JSON number");
      expect(() => assertArgsAgainstSchema(params, { ...base, [key]: "5" })).toThrow(WorkflowOpError);
      expect(() => assertArgsAgainstSchema(params, { ...base, [key]: 5 })).not.toThrow();
    }
    for (const key of ["autoCommit", "skipCleanAgents", "recheckAfterFix", "fallowScan"]) {
      expect(String(props[key]?.description)).toContain("JSON boolean");
      expect(() => assertArgsAgainstSchema(params, { ...base, [key]: "false" })).toThrow(WorkflowOpError);
      expect(() => assertArgsAgainstSchema(params, { ...base, [key]: false })).not.toThrow();
    }
  });

  it("engine.start 经 assertArgsAgainstSchema 在创建 run 前拒绝非法 args（零 ports / 零文件副作用）", async () => {
    for (const [name, args] of [
      ["merge", {}],
      ["merge", { worktree: 42 }],
      ["wait-until", { targetLabel: "t" }],
      ["wait-until", { checks: [{ type: "file-present", path: "/a" }] }],
      ["review-fix-loop", { targetType: "git-diff", target: "main" }],
      ["review-fix-loop", { targetType: "git-diff", target: "main", batch1: "/a.md", agents: "/b.md" }],
      ["review-fix-loop", { targetType: "git-diff", target: "main", batch1: "" }],
    ] as const) {
      const engine = new WorkflowEngine({ ports: {} as WorkflowPorts });
      const err = await captureAsyncError(() =>
        engine.start({ mainSessionId: "sess-schema-test", scriptSource: readBuilt(name), args }),
      );
      expect(err).toBeInstanceOf(WorkflowOpError);
      const opErr = err as WorkflowOpError;
      expect(opErr.code).toBe("invalid_params");
      expect(opErr.detail?.reason).toBe("args_invalid");
    }
  });
});

// ── P1-6：wait-until 5 个参数非法分支抛错，正常超时仍返回停回报告 ─────────────

const VALID_CHECKS = [{ type: "file-present", path: "/virtual/marker" }];

function runWaitUntilShared(argsObj: Record<string, unknown>, worldRun: ReturnType<typeof vi.fn>): Promise<unknown> {
  const sharedTs = readFileSync(join(WORKFLOWS_DIR, "project-src", "wait-until.shared.ts"), "utf8");
  const jsCode = ts.transpileModule(sharedTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const facades = makeFacades();
  const fn = new AsyncFunction(...WORKFLOW_FACADE_NAMES, "world", "report", "artifact", "args", jsCode);
  return fn(...WORKFLOW_FACADE_NAMES.map((n) => facades[n]), { run: worldRun }, vi.fn(), { table: vi.fn() }, argsObj);
}

describe("P1-6 wait-until 参数校验失败抛错（不返回 completed 报告）", () => {
  it("shared 5 个参数非法分支抛 Error，message 等于原 conclusion 文案，且不执行任何检查/轮询命令", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { targetLabel: "t", checks: VALID_CHECKS, bogus: 1 },
        "未知参数「bogus」——等待未启动。合法参数：targetLabel、checks、pollSeconds、maxRounds、cwd。修正参数后重新发起。",
      ],
      [
        { checks: VALID_CHECKS },
        "参数 targetLabel 缺失（等待目标的一句中文描述，进结论文案）——等待未启动。补上后重新发起。",
      ],
      [
        { targetLabel: "t", checks: [] },
        "checks 参数非法——等待未启动。checks 为空数组——至少声明一个检查条件",
      ],
      [
        { targetLabel: "t", checks: VALID_CHECKS, pollSeconds: 1 },
        '参数 pollSeconds 非法（须为 ≥5 的数字；实际 1）——等待未启动。修正后重新发起。',
      ],
      [
        { targetLabel: "t", checks: VALID_CHECKS, maxRounds: 0 },
        '参数 maxRounds 非法（须为 ≥1 的数字；实际 0）——等待未启动。修正后重新发起。',
      ],
    ];
    for (const [input, expectedMessage] of cases) {
      const worldRun = vi.fn();
      const err = await captureAsyncError(() => runWaitUntilShared(input, worldRun));
      expect(err.message).toBe(expectedMessage);
      expect(worldRun).not.toHaveBeenCalled();
    }
  });

  it("pi 产物 wait-until.js 参数非法抛错（不产出 completed 报告、零 proc.exec 执行）", async () => {
    const source = readBuilt("wait-until");
    const procCalls: unknown[] = [];
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ checks: VALID_CHECKS }, /参数 targetLabel 缺失/],
      [{ targetLabel: "t", checks: "not-json" }, /checks 参数非法——等待未启动。/],
      [{ targetLabel: "t", checks: VALID_CHECKS, pollSeconds: 1 }, /pollSeconds 非法.*等待未启动/],
      [{ targetLabel: "t", checks: VALID_CHECKS, maxRounds: 0 }, /maxRounds 非法.*等待未启动/],
    ];
    for (const [rawArgs, expected] of cases) {
      procCalls.length = 0;
      const facades = makeFacades({
        $ARGS: rawArgs,
        effect: async (name: string, input: unknown) => {
          if (name === "proc.exec") {
            procCalls.push(input);
            return { ok: true, value: { exitCode: 1, stdout: "", stderr: "", timedOut: false } };
          }
          return { ok: true, value: {} };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(source, facades));
      expect(err.message).toMatch(expected);
      expect(procCalls).toEqual([]);
    }
  });

  it("正常轮询超时停回仍 return waitReport（不 throw）", async () => {
    const worldRun = vi.fn(async (_cmd: string, argsArr: string[]) => {
      // runIn 形态：["-c", script, "_", CWD, ...argv] → argv[0] 在 argsArr[4]
      const inner = argsArr[4];
      if (inner === "sleep") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    const result = await runWaitUntilShared(
      { targetLabel: "等待标记落盘", checks: VALID_CHECKS, pollSeconds: 5, maxRounds: 1 },
      worldRun,
    );
    expect(isRecord(result)).toBe(true);
    const report = result as { conclusion: string; findings: unknown[] };
    expect(report.conclusion).toContain("超时");
    expect(report.conclusion).not.toContain("参数");
    expect(report.findings).toHaveLength(1);
  });
});

// ── 环境探针退役：子进程 node 与 PATH 由宿主环境契约保证，脚本不自行探测或改写 env ──

type EffectInput = { cmd: string; args?: unknown[]; cwd?: unknown; timeoutMs?: unknown; env?: unknown };

function argsOf(call: EffectInput | undefined): string[] {
  return call && Array.isArray(call.args) ? call.args.map(String) : [];
}

const ENV_PROBE_BANNED_TOKENS = [
  "NODE_PROBES",
  "nodeAbs",
  "hookNodeBinDir",
  "hookNodeDirProbe",
  "ELECTRON_RUN_AS_NODE",
  "TAIJI_AGENT_ENGINE_NODE",
  "mktemp",
] as const;

describe("环境探针退役（3 个仓私有脚本产物与 shared 源反向锁 + mock proc.exec 前段推进）", () => {
  for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"] as const) {
    it(`${name}：产物与 shared 源均不含 node/PATH 探针、env 改写与 mktemp wrapper`, () => {
      const built = readBuilt(name);
      const shared = readFileSync(join(WORKFLOWS_DIR, "project-src", `${name}.shared.ts`), "utf8");
      for (const token of ENV_PROBE_BANNED_TOKENS) {
        expect(built, `${name} 产物残留 ${token}`).not.toContain(token);
        expect(shared, `${name} shared 残留 ${token}`).not.toContain(token);
      }
      for (const text of [built, shared]) {
        expect(text).not.toContain("PATH=");
        expect(text).not.toContain("Library/pnpm");
        expect(text).not.toContain("export ");
        expect(text).not.toContain("unset ");
      }
      // runNode 薄封装自身片段不含 env 改写（转发 "node" 或经 runAt 以 "node" 为命令）
      const runNodeLine = built.split("\n").find((l) => l.startsWith("const runNode = ")) ?? "";
      expect(runNodeLine).toContain('"node"');
    });

    it(`${name}.js：不做 node 路径预探，首次 proc.exec 即 runNode 直调 "node" 并推进到参数校验`, async () => {
      const procInputs: EffectInput[] = [];
      const facades = makeFacades({
        $ARGS: {},
        effect: async (effectName: string, input: unknown) => {
          if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
          const call = input as EffectInput;
          procInputs.push(call);
          const cmdArgs = argsOf(call);
          if (call.cmd === "bash" && cmdArgs[3] === "node" && String(cmdArgs.at(-1)).includes("homedir()")) {
            return { ok: true, value: { exitCode: 0, stdout: "/mock-home", stderr: "", timedOut: false } };
          }
          return { ok: true, value: { exitCode: 1, stdout: "", stderr: "mock-stop", timedOut: false } };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(readBuilt(name), facades));
      expect(err.message).toMatch(name === "merge" ? /参数 worktree 必传/ : /参数 base 必填/);
      // 无 NODE_PROBES / 钩子目录探针：第 1 次 proc.exec 就是 obsHome 的 runNode，随后即进入参数校验早退
      //（pi 构建期剥离 B-1 NODE_OBS_HASH 探针块）
      expect(procInputs).toHaveLength(1);
      const first = procInputs[0];
      expect(first?.cmd).toBe("bash");
      const a = argsOf(first);
      expect(a[0]).toBe("-c");
      expect(a[1]).toBe('exec "$@"');
      expect(a.slice(2, 5)).toEqual(["bash", "node", "-e"]);
      expect(String(a.at(-1))).toContain("homedir()");
      for (const c of procInputs) {
        expect(c.cwd).toBeUndefined();
        expect(c.env).toBeUndefined();
        const joined = argsOf(c).join(" ");
        expect(joined).not.toContain("export ");
        expect(joined).not.toContain("unset ");
        expect(joined).not.toContain("PATH=");
        expect(joined).not.toContain("command -v node");
        expect(joined).not.toContain(".nvm/versions/node");
      }
    });
  }

  it("源码层 AST：无 nodeAbs/hookNodeDirProbe/PATH_PREFIX 标识符；gate-scope-map 与 --base / timeoutMs 锁保持", () => {
    const collectIdentifiers = (src: string): Set<string> => {
      const sf = ts.createSourceFile("built.js", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const names = new Set<string>();
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) names.add(node.text);
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return names;
    };
    for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"]) {
      const ids = collectIdentifiers(readBuilt(name));
      for (const bad of ["nodeAbs", "hookNodeDirProbe", "hookNodeBinDir", "NODE_PROBES", "PATH_PREFIX", "commitShScript"]) {
        expect(ids.has(bad), `${name} AST 残留标识符 ${bad}`).toBe(false);
      }
    }
    const gates = readBuilt("dev-merge-gates");
    expect(gates).toContain('runNode(["scripts/gate-scope-map.mjs", "--failed", failedGroups.join(","), "--from-sha", fromSha, "--base", base, "--json"], { timeoutMs: 120_000 })');
    expect(/await runNode\(\s*rerunOnly === null/.test(gates)).toBe(true);
    expect(gates).toContain("{ timeoutMs: 1_800_000 }");
  });
});

// ── 执行层薄包装契约：只经 cd 切 cwd、不改 env/PATH、不注入默认墙钟、pr-lifecycle commit 收口 ──

type ShRunResult = { exitCode: number; stdout: string; stderr: string };

type ExecLayerHarness = {
  runSh: (cmd: string, a?: readonly string[], opts?: { timeoutMs?: number }) => Promise<ShRunResult>;
  runNode: (nodeArgs: string[], opts?: { timeoutMs?: number; cwd?: "main" | "feature" }) => Promise<ShRunResult>;
  commitGit?: (msg: string) => Promise<ShRunResult>;
  getWt: () => string;
  setWt: (v: string) => void;
};

function buildExecLayerHarness(
  name: "merge" | "pr-lifecycle" | "dev-merge-gates",
  worldRun: (...args: unknown[]) => Promise<ShRunResult>,
): ExecLayerHarness {
  const sharedTs = readFileSync(join(WORKFLOWS_DIR, "project-src", `${name}.shared.ts`), "utf8");
  const start = sharedTs.indexOf('let wt = "";');
  const endMarker = name === "merge"
    ? "// 文件读探针"
    : name === "pr-lifecycle"
      ? "// 观测层源 hash 探针"
      : "// 参数/装配早退的观测收尾";
  const end = sharedTs.indexOf(endMarker, start);
  if (start < 0 || end <= start) throw new Error(`${name}.shared.ts 执行层片段定位失败`);
  const snippet = sharedTs.slice(start, end);
  const retExpr = name === "pr-lifecycle"
    ? "{ runSh, runNode, commitGit, getWt: () => wt, setWt: (v: string) => { wt = v; } }"
    : "{ runSh, runNode, getWt: () => wt, setWt: (v: string) => { wt = v; } }";
  const tail = `return ${retExpr};`;
  const js = ts.transpileModule(`${snippet}\n${tail}\n`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const make = new Function("world", "mainWt", "featWt", js) as (w: unknown, m: string, f: string) => ExecLayerHarness;
  return make({ run: worldRun }, "/ws/main", "/ws/feat-wt");
}

describe("runSh / runNode / commitGit 纯 cwd 执行层契约", () => {
  for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"] as const) {
    it(`${name}：runSh/runNode 脚本体只含 cd 与 exec（零 export/unset/PATH=），world.run 第三参不含 cwd/env`, async () => {
      const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
      const h = buildExecLayerHarness(name, worldRun);
      h.setWt("/ws/feat-wt");

      await h.runSh("git", ["status"], { timeoutMs: 4321 });
      const shCall = worldRun.mock.calls.at(-1);
      expect(shCall?.[0]).toBe("bash");
      expect(shCall?.length).toBe(3);
      const shArgs = shCall?.[1] as string[];
      expect(shArgs).toEqual(["-c", 'cd \'/ws/feat-wt\' && exec "$@"', "bash", "git", "status"]);
      expect(shCall?.[2]).toEqual({ timeoutMs: 4321 });

      await h.runNode(["scripts/foo.mjs"], { timeoutMs: 1000 });
      const nCall = worldRun.mock.calls.at(-1);
      const nArgs = nCall?.[1] as string[];
      expect(nArgs).toEqual(["-c", 'cd \'/ws/feat-wt\' && exec "$@"', "bash", "node", "scripts/foo.mjs"]);
      expect(nCall?.[2]).toEqual({ timeoutMs: 1000 });
      expect(h.getWt()).toBe("/ws/feat-wt");

      // 不传 timeoutMs 时不注入默认墙钟（ADR-0190）：world.run 只收 2 参
      await h.runNode(["-e", "1"]);
      expect(worldRun.mock.calls.at(-1)?.length).toBe(2);
      expect(h.getWt()).toBe("/ws/feat-wt");

      h.setWt("");
      await h.runSh("git", ["status"]);
      expect((worldRun.mock.calls.at(-1)?.[1] as string[])[1]).toBe('exec "$@"');
      expect(worldRun.mock.calls.at(-1)?.length).toBe(2);

      for (const call of worldRun.mock.calls) {
        for (const arg of call) {
          if (typeof arg !== "string" && (!arg || typeof arg !== "object")) continue;
          const s = typeof arg === "string" ? arg : JSON.stringify(arg);
          expect(s).not.toContain("export ");
          expect(s).not.toContain("unset ");
          expect(s).not.toContain("PATH=");
        }
      }
    });
  }

  it("merge：runNode({cwd:'main'|'feature'}) 只影响当次子进程目录，不改写全局 wt", async () => {
    const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
    const h = buildExecLayerHarness("merge", worldRun);
    h.setWt("/ws/feat-wt");

    await h.runNode(["scripts/select-affected-e2e.mjs", "--release"], { timeoutMs: 120_000, cwd: "main" });
    let lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toBe('cd \'/ws/main\' && exec "$@"');
    expect(lastArgs.slice(2)).toEqual(["bash", "node", "scripts/select-affected-e2e.mjs", "--release"]);
    expect(worldRun.mock.calls.at(-1)?.[2]).toEqual({ timeoutMs: 120_000 });
    expect(h.getWt()).toBe("/ws/feat-wt");

    await h.runSh("git", ["status"]);
    lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toBe('cd \'/ws/feat-wt\' && exec "$@"');

    await h.runNode(["x.mjs"], { cwd: "feature" });
    lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toBe('cd \'/ws/feat-wt\' && exec "$@"');
    expect(lastArgs.slice(2)).toEqual(["bash", "node", "x.mjs"]);
    expect(h.getWt()).toBe("/ws/feat-wt");
  });

  it("pr-lifecycle：commitGit 以 argv 直传 git commit -m（不经 sh -c / PATH 前缀）且带 2h timeoutMs", async () => {
    const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
    const h = buildExecLayerHarness("pr-lifecycle", worldRun);
    h.setWt("/ws/feat-wt");

    await h.commitGit?.("fix: a 'quoted' message");
    const call = worldRun.mock.calls.at(-1);
    expect(call?.[0]).toBe("bash");
    expect(call?.[1]).toEqual([
      "-c",
      'cd \'/ws/feat-wt\' && exec "$@"',
      "bash",
      "git",
      "commit",
      "-m",
      "fix: a 'quoted' message",
    ]);
    expect(call?.[2]).toEqual({ timeoutMs: 7_200_000 });
    expect(h.getWt()).toBe("/ws/feat-wt");
  });

  it("pr-lifecycle：shared 源与 pi 产物中 git commit 仅出现在唯一 commitGit 辅助函数内，且被 5 处统一调用", () => {
    const shared = readFileSync(join(WORKFLOWS_DIR, "project-src", "pr-lifecycle.shared.ts"), "utf8");
    const built = readBuilt("pr-lifecycle");
    const countCommitRunShCalls = (src: string, kind: ts.ScriptKind): number => {
      const sf = ts.createSourceFile("s", src, ts.ScriptTarget.Latest, true, kind);
      let count = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "runSh") {
          const serialized = src.slice(node.getStart(sf), node.getEnd());
          if (serialized.includes('"commit"')) count++;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return count;
    };
    for (const [src, kind] of [[shared, ts.ScriptKind.TS], [built, ts.ScriptKind.JS]] as const) {
      expect(src).not.toContain("commitShScript");
      expect(src).not.toContain("PATH=");
      expect(src).not.toContain("Library/pnpm");
      expect(countCommitRunShCalls(src, kind)).toBe(1);
      expect(src).toContain('runSh("git", ["commit", "-m", msg], { timeoutMs: 7_200_000 })');
      expect(src.split("await commitGit(").length - 1).toBe(5);
    }
  });
});
