// 内置 workflow P1-6（参数 schema + 参数非法抛错）与 P2-8（nodeAbs 优先解析 + 统一 node 执行器）回归测试。
// 纯内存 mock（AsyncFunction + mock facade/effect + typescript.transpileModule 直跑 shared 源）：
// 不启动 worker / 引擎 / 子进程，不写临时目录文件，不走真实时钟等待。

import { readFileSync } from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { parseResourceMeta } from "../shared/meta-parser.ts";
import { checkScriptStatic, WORKFLOW_FACADE_NAMES } from "../workflow/sandbox/static-check.ts";
import { WorkflowOpError } from "../workflow/application/errors.ts";
import { WorkflowEngine } from "../workflow/engine/engine.ts";
import { assertArgsAgainstSchema } from "../workflow/engine/engine-support.ts";
import type { WorkflowPorts } from "../workflow/engine/ports.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = join(TEST_DIR, "..", "..", "workflows");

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
  return readFileSync(join(WORKFLOWS_DIR, `${name}.js`), "utf8");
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

  it("review-fix-loop：targetType/target 必填 + batch1/agents oneOf 互斥 + minLength:1 + additionalProperties:false", () => {
    const source = readBuilt("review-fix-loop");
    expect(checkScriptStatic(source)).toEqual([]);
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

// ── P2-8：TAIJI_AGENT_ENGINE_NODE 第一优先 + nodeAbs 先于一切 node 调用解析 ───

type EffectInput = { cmd: string; args?: unknown[]; cwd?: unknown; timeoutMs?: number };

const ELECTRON_ABS = "/mock-app/TaiJi.app/Contents/MacOS/Electron";
const NVM_HOOK_BIN = "/mock-home/.nvm/versions/node/v22.11.0/bin";

function isHookDirProbeScript(s: string): boolean {
  return s.includes("best=") && s.includes("mktemp -d") && s.includes(".nvm/versions/node");
}

function argsOf(call: EffectInput | undefined): string[] {
  return call && Array.isArray(call.args) ? call.args.map(String) : [];
}

describe("P2-8 内置脚本 nodeAbs 解析与 node 执行器（mock effect 驱动内置 pi 产物前段）", () => {
  for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"] as const) {
    it(`${name}.js：TAIJI_AGENT_ENGINE_NODE 可执行(-x)时作为第一候选命中，runNode 跑 Electron 带 ELECTRON_RUN_AS_NODE=1，钩子目录探针独立`, async () => {
      const envNode = ELECTRON_ABS;
      const procInputs: EffectInput[] = [];
      const unexpected: string[] = [];
      const facades = makeFacades({
        $ARGS: {},
        effect: async (effectName: string, input: unknown) => {
          if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
          const call = input as EffectInput;
          procInputs.push(call);
          const cmdArgs = argsOf(call);
          const wrapperScript = String(cmdArgs[1] ?? "");
          const innerScript = String(cmdArgs.at(-1) ?? "");
          let value = { exitCode: 1, stdout: "", stderr: "not-mocked", timedOut: false };
          if (cmdArgs[3] === "sh" && isHookDirProbeScript(innerScript)) {
            value = { exitCode: 0, stdout: `${NVM_HOOK_BIN}\n`, stderr: "", timedOut: false };
          } else if (cmdArgs[3] === "sh" && innerScript.includes("TAIJI_AGENT_ENGINE_NODE") && innerScript.includes("[ -x")) {
            value = { exitCode: 0, stdout: `${envNode}\n`, stderr: "", timedOut: false };
          } else if (cmdArgs[3] === "sh" && (innerScript.includes("command -v node") || innerScript.includes(".nvm/versions/node"))) {
            value = { exitCode: 0, stdout: "/usr/local/bin/node\n", stderr: "", timedOut: false };
          } else if (wrapperScript.includes("export ELECTRON_RUN_AS_NODE=1") && cmdArgs[3] === envNode && innerScript.includes("homedir()")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else {
            unexpected.push(innerScript || wrapperScript);
          }
          return { ok: true, value };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(readBuilt(name), facades));
      expect(err.message).toMatch(name === "merge" ? /参数 worktree 必传/ : /参数 base 必填/);
      expect(unexpected).toEqual([]);
      const hasHookProbe = name !== "dev-merge-gates";
      expect(procInputs).toHaveLength(hasHookProbe ? 3 : 2);
      // 首个 env 探针是 -x 可执行位检查，且非 node runSh 剥除了 ELECTRON_RUN_AS_NODE
      expect(String(procInputs[0]?.args?.at(-1) ?? "")).toContain('[ -x "$TAIJI_AGENT_ENGINE_NODE" ]');
      expect(String(procInputs[0]?.args?.[1] ?? "")).toContain("unset ELECTRON_RUN_AS_NODE");
      if (hasHookProbe) {
        const hookScript = String(procInputs[1]?.args?.at(-1) ?? "");
        expect(isHookDirProbeScript(hookScript)).toBe(true);
        // 钩子目录探针绝不读 $TAIJI_AGENT_ENGINE_NODE 所在目录；兜底 wrapper 参数传入已解析的 nodeAbs
        expect(hookScript).not.toContain("TAIJI_AGENT_ENGINE_NODE");
        expect(hookScript).toContain(`'${envNode}'`);
      }
      const obsHomeArgs = argsOf(procInputs.at(-1));
      expect(obsHomeArgs[3]).toBe(envNode);
      expect(String(obsHomeArgs.at(-1))).toContain("homedir()");
      expect(String(obsHomeArgs[1])).toContain("export ELECTRON_RUN_AS_NODE=1");
      expect(String(obsHomeArgs[1])).not.toContain("unset ELECTRON_RUN_AS_NODE");
      for (const c of procInputs) expect(c.cwd).toBeUndefined();
    });

    it(`${name}.js：TAIJI_AGENT_ENGINE_NODE 未命中（空/不可执行）时回落 PATH command -v，探 home 经 runNode 绝对路径`, async () => {
      const procInputs: EffectInput[] = [];
      const unexpected: string[] = [];
      const facades = makeFacades({
        $ARGS: {},
        effect: async (effectName: string, input: unknown) => {
          if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
          const call = input as EffectInput;
          procInputs.push(call);
          const cmdArgs = argsOf(call);
          const wrapperScript = String(cmdArgs[1] ?? "");
          const innerScript = String(cmdArgs.at(-1) ?? "");
          let value = { exitCode: 1, stdout: "", stderr: "not-mocked", timedOut: false };
          if (cmdArgs[3] === "sh" && isHookDirProbeScript(innerScript)) {
            value = { exitCode: 0, stdout: `${NVM_HOOK_BIN}\n`, stderr: "", timedOut: false };
          } else if (cmdArgs[3] === "sh" && innerScript.includes("TAIJI_AGENT_ENGINE_NODE")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else if (cmdArgs[3] === "sh" && innerScript.includes("command -v node")) {
            value = { exitCode: 0, stdout: "/fallback-node/bin/node\n", stderr: "", timedOut: false };
          } else if (wrapperScript.includes("export ELECTRON_RUN_AS_NODE=1") && cmdArgs[3] === "/fallback-node/bin/node" && innerScript.includes("homedir()")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else {
            unexpected.push(innerScript || wrapperScript);
          }
          return { ok: true, value };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(readBuilt(name), facades));
      expect(err.message).toMatch(name === "merge" ? /参数 worktree 必传/ : /参数 base 必填/);
      expect(unexpected).toEqual([]);
      expect(procInputs).toHaveLength(name !== "dev-merge-gates" ? 4 : 3);
      const obsHomeArgs = argsOf(procInputs.at(-1));
      expect(obsHomeArgs[3]).toBe("/fallback-node/bin/node");
      expect(String(obsHomeArgs.at(-1))).toContain("homedir()");
      for (const c of procInputs) expect(c.cwd).toBeUndefined();
    });
  }

  it("dev-merge-gates.js：nodeAbs 全候选落空立即 failObs('setup-failure')，不进入 obsHome 探针或 existsViaNode", async () => {
    const procInputs: EffectInput[] = [];
    const facades = makeFacades({
      $ARGS: { base: "main" },
      effect: async (effectName: string, input: unknown) => {
        if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
        procInputs.push(input as EffectInput);
        return { ok: true, value: { exitCode: 1, stdout: "", stderr: "", timedOut: false } };
      },
    });
    const err = await captureAsyncError(() => runScriptBody(readBuilt("dev-merge-gates"), facades));
    expect(err.message).toContain("无法定位 node 可执行文件");
    expect(err.message).toContain("恢复");
    // 恰好只跑了 4 条 NODE_PROBES 探针，无任何空 nodeAbs（args[3]==""）的 runNode 调用
    expect(procInputs).toHaveLength(4);
    for (const c of procInputs) {
      const a = argsOf(c);
      expect(a[3]).toBe("sh");
      expect(c.cwd).toBeUndefined();
    }
  });

  it("源码层：三个项目脚本无残留裸 runSh('node') / world.run('node') 调用，dev-merge-gates 保留 timeoutMs 透传", () => {
    // AST 精确扫描 CallExpression（不受注释里提及 runSh("node") 字样的干扰）
    const hasNodeExecCall = (src: string): boolean => {
      const sf = ts.createSourceFile("built.js", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      let found = false;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const arg0 = node.arguments[0];
          if (arg0 !== undefined && ts.isStringLiteral(arg0) && arg0.text === "node") {
            const callee = node.expression;
            if (ts.isIdentifier(callee) && callee.text === "runSh") found = true;
            if (ts.isPropertyAccessExpression(callee) && callee.name.text === "run" && ts.isIdentifier(callee.expression) && callee.expression.text === "world") {
              found = true;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return found;
    };
    for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"]) {
      const built = readBuilt(name);
      expect(hasNodeExecCall(built)).toBe(false);
    }
    const gates = readBuilt("dev-merge-gates");
    expect(gates).toContain('runNode(["scripts/gate-scope-map.mjs", "--failed", failedGroups.join(","), "--from-sha", fromSha, "--base", base, "--json"], { timeoutMs: 120_000 })');
    expect(/await runNode\(\s*rerunOnly === null/.test(gates)).toBe(true);
    expect(gates).toContain("{ timeoutMs: 1_800_000 }");
  });
});

// ── 任务 1/2/4 回归：runAt 局部 cwd / hookNodeBinDir 与 nodeAbs 分离 / ELECTRON_RUN_AS_NODE 分流 ──

type ShRunResult = { exitCode: number; stdout: string; stderr: string };

type ExecLayerHarness = {
  runSh: (cmd: string, a?: readonly string[], opts?: { timeoutMs?: number }) => Promise<ShRunResult>;
  runNode: (nodeArgs: string[], opts?: { timeoutMs?: number; cwd?: string }) => Promise<ShRunResult>;
  getWt: () => string;
  setWt: (v: string) => void;
  setNodeAbs: (v: string) => void;
  setHookNodeBinDir?: (v: string) => void;
  PATH_PREFIX?: () => string;
  commitShScript?: (argv: string[]) => string;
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
  let tail: string;
  if (name === "merge") {
    tail = "return { runSh, runNode, getWt: () => wt, setWt: (v: string) => { wt = v; }, setNodeAbs: (v: string) => { nodeAbs = v; }, setHookNodeBinDir: (v: string) => { hookNodeBinDir = v; }, PATH_PREFIX };";
  } else if (name === "pr-lifecycle") {
    const cmMatch = sharedTs.match(/const commitShScript = [\s\S]*?\n\};/);
    const shqMatch = sharedTs.match(/const shq = \(s: string\): string =>[^\n]+\n/);
    if (!cmMatch || !shqMatch) throw new Error("pr-lifecycle commitShScript/shq 片段提取失败");
    tail = `${shqMatch[0]}\n${cmMatch[0]}\nreturn { runSh, runNode, getWt: () => wt, setWt: (v: string) => { wt = v; }, setNodeAbs: (v: string) => { nodeAbs = v; }, setHookNodeBinDir: (v: string) => { hookNodeBinDir = v; }, commitShScript };`;
  } else {
    tail = "return { runSh, runNode, getWt: () => wt, setWt: (v: string) => { wt = v; }, setNodeAbs: (v: string) => { nodeAbs = v; } };";
  }
  const js = ts.transpileModule(`${snippet}\n${tail}\n`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const make = new Function("world", "mainWt", "featWt", js) as (w: unknown, m: string, f: string) => ExecLayerHarness;
  return make({ run: worldRun }, "/ws/main", "/ws/feat-wt");
}

describe("runAt / runNode / hookNodeBinDir / ELECTRON_RUN_AS_NODE 共享执行层契约", () => {
  for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"] as const) {
    it(`${name}：runSh 剥 ELECTRON_RUN_AS_NODE 与 cwd 键；runNode 置 1 且不污染 wt、不透传 opts.cwd`, async () => {
      const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
      const h = buildExecLayerHarness(name, worldRun);
      h.setNodeAbs(ELECTRON_ABS);
      h.setWt("/ws/feat-wt");

      await h.runSh("git", ["status"], { timeoutMs: 4321 });
      const shCall = worldRun.mock.calls.at(-1);
      expect(shCall?.[0]).toBe("bash");
      const shArgs = shCall?.[1] as string[];
      expect(shArgs[0]).toBe("-c");
      expect(shArgs[1]).toBe("unset ELECTRON_RUN_AS_NODE; cd '/ws/feat-wt' && exec \"$@\"");
      expect(shArgs.slice(2)).toEqual(["bash", "git", "status"]);
      expect(shCall?.[2]).toEqual({ timeoutMs: 4321 });

      // 即使 JS 调用方塞入未知 cwd，runNode 也只经 cd 切换，world.run 第三参恒为干净 { timeoutMs }
      await h.runNode(["scripts/foo.mjs"], { timeoutMs: 1000, cwd: "/evil-cwd" });
      const nCall = worldRun.mock.calls.at(-1);
      const nArgs = nCall?.[1] as string[];
      expect(nArgs[1]).toBe("export ELECTRON_RUN_AS_NODE=1; cd '/ws/feat-wt' && exec \"$@\"");
      expect(nArgs.slice(2)).toEqual(["bash", ELECTRON_ABS, "scripts/foo.mjs"]);
      expect(nCall?.[2]).toEqual({ timeoutMs: 1000 });
      expect(h.getWt()).toBe("/ws/feat-wt");

      // 不传 timeoutMs 时 world.run 只收 2 参（防 zcode 规范化 undefined 为 null 拒收）
      await h.runNode(["-e", "1"]);
      expect(worldRun.mock.calls.at(-1)?.length).toBe(2);
      expect(h.getWt()).toBe("/ws/feat-wt");

      h.setWt("");
      await h.runSh("git", ["status"]);
      expect((worldRun.mock.calls.at(-1)?.[1] as string[])[1]).toBe('unset ELECTRON_RUN_AS_NODE; exec "$@"');
      expect(worldRun.mock.calls.at(-1)?.length).toBe(2);
    });
  }

  it("merge：runNode({cwd:'main'}) 只在子进程 cd mainWt，不改写全局 wt，后续 runSh 仍留在原目录", async () => {
    const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
    const h = buildExecLayerHarness("merge", worldRun);
    h.setNodeAbs(ELECTRON_ABS);
    h.setWt("/ws/feat-wt");

    await h.runNode(["scripts/select-affected-e2e.mjs", "--release"], { timeoutMs: 120_000, cwd: "main" });
    let lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toBe('export ELECTRON_RUN_AS_NODE=1; cd \'/ws/main\' && exec "$@"');
    expect(worldRun.mock.calls.at(-1)?.[2]).toEqual({ timeoutMs: 120_000 });
    expect(h.getWt()).toBe("/ws/feat-wt");

    await h.runSh("git", ["status"]);
    lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toBe('unset ELECTRON_RUN_AS_NODE; cd \'/ws/feat-wt\' && exec "$@"');

    await h.runNode(["x.mjs"], { cwd: "feature" });
    lastArgs = worldRun.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs[1]).toContain("cd '/ws/feat-wt'");
    expect(h.getWt()).toBe("/ws/feat-wt");
  });

  it("hookNodeBinDir 专供 PATH_PREFIX/commitShScript（与 Electron 所在 MacOS 目录彻底分离）", () => {
    const worldRun = vi.fn(async (..._args: unknown[]): Promise<ShRunResult> => ({ exitCode: 0, stdout: "", stderr: "" }));
    const mergeH = buildExecLayerHarness("merge", worldRun);
    mergeH.setNodeAbs(ELECTRON_ABS);
    mergeH.setHookNodeBinDir?.(NVM_HOOK_BIN);
    const pp = mergeH.PATH_PREFIX?.() ?? "";
    expect(pp.startsWith(`PATH='${NVM_HOOK_BIN}':"$HOME"/Library/pnpm:"$PATH" `)).toBe(true);
    expect(pp).not.toContain("MacOS");
    mergeH.setHookNodeBinDir?.("");
    expect(mergeH.PATH_PREFIX?.()).toBe('PATH="$HOME"/Library/pnpm:"$PATH" ');

    const prlH = buildExecLayerHarness("pr-lifecycle", worldRun);
    prlH.setNodeAbs(ELECTRON_ABS);
    prlH.setHookNodeBinDir?.(NVM_HOOK_BIN);
    const cm = prlH.commitShScript?.(["commit", "-m", "fix"]) ?? "";
    expect(cm.startsWith(`PATH='${NVM_HOOK_BIN}':"$HOME"/Library/pnpm:"$PATH" git `)).toBe(true);
    expect(cm).not.toContain("MacOS");
    prlH.setHookNodeBinDir?.("");
    expect(prlH.commitShScript?.(["commit"]).startsWith('PATH="$HOME"/Library/pnpm:"$PATH" git ')).toBe(true);

    // 静态防线：merge 不再残留旧 nodeBinDir 函数，三处钩子 PATH 均不取 dirname(nodeAbs)
    expect(readBuilt("merge")).not.toMatch(/const nodeBinDir\b/);
    for (const name of ["merge", "pr-lifecycle"] as const) {
      const src = readBuilt(name);
      expect(src).not.toContain("nodeAbs.slice(0, nodeAbs.lastIndexOf");
      const start = src.indexOf("const hookNodeDirProbe = ");
      const end = src.indexOf('].join("; ");', start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const probeSrc = src.slice(start, end);
      expect(probeSrc).not.toContain("TAIJI_AGENT_ENGINE_NODE");
      expect(probeSrc).toContain('[ -x "$d/node" ]');
      expect(probeSrc).toContain("chmod +x");
      expect(probeSrc.indexOf(".nvm/versions/node")).toBeLessThan(probeSrc.indexOf("command -v node"));
      expect(probeSrc.indexOf("command -v node")).toBeLessThan(probeSrc.indexOf("/usr/local/bin"));
    }
  });
});
