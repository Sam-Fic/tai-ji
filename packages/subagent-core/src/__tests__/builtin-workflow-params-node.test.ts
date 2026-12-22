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

  it("review-fix-loop：targetType/target 必填 + batch1/agents anyOf + batchN patternProperties + additionalProperties:false", () => {
    const source = readBuilt("review-fix-loop");
    expect(checkScriptStatic(source)).toEqual([]);
    const params = parametersOf("review-fix-loop");
    expect(params.required).toEqual(["targetType", "target"]);
    expect(params.additionalProperties).toBe(false);
    expect(params.anyOf).toEqual([{ required: ["batch1"] }, { required: ["agents"] }]);

    // 缺 batch1 与 agents → anyOf 拒绝
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main" })).toThrow(WorkflowOpError);
    // batch1 / agents 单独传均可过
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", batch1: "/a.md" })).not.toThrow();
    expect(() => assertArgsAgainstSchema(params, { targetType: "git-diff", target: "main", agents: "/a.md" })).not.toThrow();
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

  it("engine.start 经 assertArgsAgainstSchema 在创建 run 前拒绝非法 args（零 ports / 零文件副作用）", async () => {
    for (const [name, args] of [
      ["merge", {}],
      ["merge", { worktree: 42 }],
      ["wait-until", { targetLabel: "t" }],
      ["wait-until", { checks: [{ type: "file-present", path: "/a" }] }],
      ["review-fix-loop", { targetType: "git-diff", target: "main" }],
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

type EffectInput = { cmd: string; args?: unknown[]; timeoutMs?: number };

describe("P2-8 内置脚本 nodeAbs 解析与 node 执行器（mock effect 驱动内置 pi 产物前段）", () => {
  for (const name of ["merge", "pr-lifecycle", "dev-merge-gates"] as const) {
    it(`${name}.js：TAIJI_AGENT_ENGINE_NODE 有效时作为第一候选直接命中，探 home 经解析后的 runNode 执行`, async () => {
      const envNode = "/mock-engine-runtime/Electron";
      const procInputs: EffectInput[] = [];
      const unexpected: string[] = [];
      const facades = makeFacades({
        $ARGS: {},
        effect: async (effectName: string, input: unknown) => {
          if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
          const call = input as EffectInput;
          procInputs.push(call);
          const cmdArgs = Array.isArray(call.args) ? call.args.map(String) : [];
          const script = cmdArgs[cmdArgs.length - 1] ?? "";
          let value = { exitCode: 1, stdout: "", stderr: "not-mocked", timedOut: false };
          if (script.includes("TAIJI_AGENT_ENGINE_NODE") && script.includes("[ -f")) {
            value = { exitCode: 0, stdout: `${envNode}\n`, stderr: "", timedOut: false };
          } else if (script.includes("command -v node") || script.includes(".nvm/versions/node")) {
            value = { exitCode: 0, stdout: "/usr/local/bin/node\n", stderr: "", timedOut: false };
          } else if (script.includes("process.stdout.write") && script.includes("homedir()")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else {
            unexpected.push(script);
          }
          return { ok: true, value };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(readBuilt(name), facades));
      expect(err.message).toMatch(name === "merge" ? /参数 worktree 必传/ : /参数 base 必填/);
      expect(unexpected).toEqual([]);
      // 第一候选命中即 break：只跑 1 次 env 探针 + 1 次 obs home node 探针，不再探测 PATH/nvm
      expect(procInputs).toHaveLength(2);
      const obsHomeCmd = String(procInputs[1]?.args?.at(-1) ?? "");
      expect(obsHomeCmd.startsWith(`'${envNode}' '-e' `)).toBe(true);
      expect(obsHomeCmd).toContain("homedir()");
    });

    it(`${name}.js：TAIJI_AGENT_ENGINE_NODE 未命中（空/不存在）时回落 PATH command -v，探 home 经 runNode 绝对路径`, async () => {
      const procInputs: EffectInput[] = [];
      const unexpected: string[] = [];
      const facades = makeFacades({
        $ARGS: {},
        effect: async (effectName: string, input: unknown) => {
          if (effectName !== "proc.exec" || !isRecord(input)) return { ok: true, value: {} };
          const call = input as EffectInput;
          procInputs.push(call);
          const cmdArgs = Array.isArray(call.args) ? call.args.map(String) : [];
          const script = cmdArgs[cmdArgs.length - 1] ?? "";
          let value = { exitCode: 1, stdout: "", stderr: "not-mocked", timedOut: false };
          if (script.includes("TAIJI_AGENT_ENGINE_NODE") && script.includes("[ -f")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else if (script.includes("command -v node")) {
            value = { exitCode: 0, stdout: "/fallback-node/bin/node\n", stderr: "", timedOut: false };
          } else if (script.includes("process.stdout.write") && script.includes("homedir()")) {
            value = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          } else {
            unexpected.push(script);
          }
          return { ok: true, value };
        },
      });
      const err = await captureAsyncError(() => runScriptBody(readBuilt(name), facades));
      expect(err.message).toMatch(name === "merge" ? /参数 worktree 必传/ : /参数 base 必填/);
      expect(unexpected).toEqual([]);
      expect(procInputs).toHaveLength(3);
      expect(String(procInputs[1]?.args?.at(-1) ?? "")).toContain("command -v node");
      expect(String(procInputs[2]?.args?.at(-1) ?? "").startsWith("'/fallback-node/bin/node' '-e' ")).toBe(true);
    });
  }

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
