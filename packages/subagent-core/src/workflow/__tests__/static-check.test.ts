// static-check 单测——workflow 脚本沙箱静态检查（纯函数，acorn AST）的规则正反例。
//
// 断言面 = checkScriptStatic 的对外行为：
// - 六条禁令规则（clock_access / random_access / dynamic_import / process_access /
//   require_access / effect_required）逐条正反例 + 1-based 行号/列号；
// - facade 允许名单内的合法调用全部放行；
// - 写/执行类 API 违规、读类 API 放行；
// - 多条违规混合时的聚合顺序与行号；
// - 解析失败产出结构化 parse_error（不抛异常）；
// - 纯静态（不执行脚本）+ 幂等（无跨调用状态）。

import { describe, expect, it } from "vitest";

import {
  checkScriptStatic,
  SCRIPT_STATIC_RULE_IDS,
  WORKFLOW_FACADE_NAMES,
  type ScriptStaticRuleId,
} from "../sandbox/static-check.ts";

/** 违规 (ruleId, line) 对序列（保持返回顺序）。 */
const pairsOf = (source: string): Array<[ScriptStaticRuleId, number]> =>
  checkScriptStatic(source).map((violation) => [violation.ruleId, violation.line]);

/** 表驱动违规例：每条源码应恰好产出一条指定规则、位于第 1 行的违规。 */
function expectViolationAtLineOne(sources: readonly string[], ruleId: ScriptStaticRuleId): void {
  for (const source of sources) {
    const violations = checkScriptStatic(source);
    expect(violations.map((v) => v.ruleId), source).toEqual([ruleId]);
    expect(violations[0]?.line, source).toBe(1);
    expect(violations[0]?.column, source).toBeGreaterThanOrEqual(1);
    expect(violations[0]?.message, source).toMatch(/not allowed|must go through/);
  }
}

/** 表驱动放行例：每条源码应零违规。 */
function expectClean(sources: readonly string[]): void {
  for (const source of sources) {
    expect(checkScriptStatic(source), source).toEqual([]);
  }
}

describe("导出契约：ruleId 词表与 facade 允许名单", () => {
  it("SCRIPT_STATIC_RULE_IDS 覆盖七条规则且无重复", () => {
    expect([...SCRIPT_STATIC_RULE_IDS]).toEqual([
      "clock_access",
      "random_access",
      "dynamic_import",
      "process_access",
      "require_access",
      "effect_required",
      "parse_error",
    ]);
    expect(new Set(SCRIPT_STATIC_RULE_IDS).size).toBe(SCRIPT_STATIC_RULE_IDS.length);
  });

  it("WORKFLOW_FACADE_NAMES 是脚本顶层可见的宿主注入名（含只读 fs/os/path 读通道）", () => {
    expect([...WORKFLOW_FACADE_NAMES]).toEqual([
      "$ARGS",
      "$CTX",
      "agent",
      "effect",
      "phase",
      "log",
      "signal",
      "fs",
      "os",
      "path",
    ]);
  });
});

describe("clock_access（禁时钟）", () => {
  it.each([
    "const t = Date.now();",
    "const d = new Date();",
    "const d = new Date(1700000000000);",
    "const s = Date();",
    "const t = performance.now();",
    "const t0 = performance.timeOrigin;",
    "const t = globalThis.Date.now();",
    'const t = Date["now"]();',
  ])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "clock_access");
  });

  it("文案指向冻结的 $CTX.createdAt", () => {
    const [violation] = checkScriptStatic("const t = Date.now();");
    expect(violation?.message).toContain("$CTX.createdAt");
  });

  it.each([
    "const t = $CTX.createdAt;",
    'const t = Date.parse("2024-01-01T00:00:00Z");',
    "const t = $CTX.createdAt + 1000;",
  ])("放行：%s", (source) => {
    expectClean([source]);
  });
});

describe("random_access（禁随机）", () => {
  it.each([
    "const r = Math.random();",
    "const id = crypto.randomUUID();",
    "const bytes = crypto.randomBytes(8);",
    "const n = crypto.randomInt(10);",
    "crypto.getRandomValues(buf);",
    "const id = globalThis.crypto.randomUUID();",
    'const r = Math["random"]();',
  ])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "random_access");
  });

  it("文案指向 $CTX.runId / effect()", () => {
    const [violation] = checkScriptStatic("Math.random();");
    expect(violation?.message).toContain("$CTX.runId");
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(["const id = $CTX.runId;", "const m = Math.max(1, 2);", "const seed = $ARGS.seed;"])("放行：%s", (source) => {
    expectClean([source]);
  });
});

describe("dynamic_import（禁动态 import）", () => {
  it.each(['const m = await import("node:fs");', "const m = await import(spec);", "import(x);"])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "dynamic_import");
  });

  it("文案指向 effect() 替代", () => {
    const [violation] = checkScriptStatic('await import("node:fs");');
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(['const s = "import(";', "// await import(x) in a comment", 'const label = `import(${spec})`;'])(
    "放行：%s",
    (source) => {
      expectClean([source]);
    },
  );
});

describe("process_access（禁 process 通道）", () => {
  it.each([
    "const env = process.env;",
    "const cwd = process.cwd();",
    "process.exit(1);",
    "const p = process;",
    'const env = process["env"];',
    "const env = globalThis.process.env;",
    "const env = process[dynamicKey];",
  ])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "process_access");
  });

  it("文案列出 facade 允许名单", () => {
    const [violation] = checkScriptStatic("process.cwd();");
    expect(violation?.message).toContain("$ARGS / $CTX / agent / effect / phase / log / signal");
  });

  it.each([
    'log("process.env is not available");',
    'const cfg = { process: "ok" }; log(cfg.process);',
    "const process_ = 1;",
  ])("放行：%s", (source) => {
    expectClean([source]);
  });
});

describe("require_access（禁本地 require）", () => {
  it.each([
    'const fs = require("node:fs");',
    'const h = require("./helper");',
    'const m = module.require("fs");',
    'const r = createRequire(import.meta.url);',
    "const f = require.resolve;",
  ])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "require_access");
  });

  it("文案说明单文件契约与 effect() 替代", () => {
    const [violation] = checkScriptStatic('require("node:fs");');
    expect(violation?.message).toContain("single-file");
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(["const requirement = 1;", "const f = obj.require;"])("放行：%s", (source) => {
    expectClean([source]);
  });
});

describe("effect_required（写/执行类 API 必须经 effect）", () => {
  it.each([
    'fs.writeFileSync("out.json", data);',
    'await fs.promises.writeFile("out.json", data);',
    'await fsPromises.appendFile("out.json", data);',
    'child_process.execSync("ls");',
    'writeFileSync("out.json", data);',
    'execSync("rm -rf build");',
    'spawn("git", ["push"]);',
    'fs.mkdirSync("dir");',
    'fs.rmSync("dir", { recursive: true });',
    'Bun.write("out.json", data);',
    'Deno.writeTextFile("out.json", data);',
    'globalThis.fs.writeFileSync("out.json", data);',
  ])("命中：%s", (source) => {
    expectViolationAtLineOne([source], "effect_required");
  });

  it("文案说明改用 await effect(name, input)", () => {
    const [violation] = checkScriptStatic('fs.writeFileSync("out.json", data);');
    expect(violation?.message).toContain("fs.writeFileSync");
    expect(violation?.message).toContain('await effect("<name>", { ... })');
  });

  it.each([
    'const data = fs.readFileSync("in.json", "utf8");',
    'const data = await fs.promises.readFile("in.json", "utf8");',
    'const names = fs.readdirSync(".");',
    'const st = fs.statSync("in.json");',
    'const ok = fs.existsSync("in.json");',
    'const data = await Bun.file("in.json").text();',
    'const out = await effect("fs.write", { path: "out.json", data });',
    'const out = await effect("git.commit", { message: "msg" });',
  ])("放行（读类 / effect 调用）：%s", (source) => {
    expectClean([source]);
  });

  it("泛名 write/open 只在 IO 命名空间下判定（本地同名 helper 不误报）", () => {
    expectClean(["function write(line) { log(line); } write(\"ok\");"]);
    expectViolationAtLineOne(["fs.openSync(\"in.json\", \"r\");"], "effect_required");
  });
});

describe("facade 合法调用", () => {
  it("全部 facade 标识符放行的完整脚本（含只读 fs/os/path 读通道）", () => {
    const source = [
      "const runId = $CTX.runId;",
      "const createdAt = $CTX.createdAt;",
      'phase("collect");',
      'log("starting", runId, createdAt);',
      'const res = await agent({ prompt: "summarize", name: "summarizer" });',
      "if (signal.aborted) throw new Error(\"aborted\");",
      'const out = await effect("fs.write", { path: $ARGS.path, data: res });',
      'const raw = fs.readFileSync(path.join(os.tmpdir(), "x.json"), "utf8");',
      "return { runId, out, raw };",
    ].join("\n");
    expect(checkScriptStatic(source)).toEqual([]);
  });
});

describe("行号 / 列号与多违规聚合", () => {
  it("跨行源码行号 1-based；多条违规按源码序聚合", () => {
    const source = [
      'phase("x");',
      "const a = Date.now();",
      "const b = Math.random();",
      'const c = await import("./y");',
      "const d = process.env.FOO;",
      'const e = require("./z");',
      'fs.writeFileSync("p", "d");',
    ].join("\n");
    expect(pairsOf(source)).toEqual([
      ["clock_access", 2],
      ["random_access", 3],
      ["dynamic_import", 4],
      ["process_access", 5],
      ["require_access", 6],
      ["effect_required", 7],
    ]);
  });

  it("同一行多条违规全量产出（不短路）", () => {
    const source = 'const a = Date.now(); const b = Math.random(); process.exit(1);';
    expect(pairsOf(source)).toEqual([
      ["clock_access", 1],
      ["random_access", 1],
      ["process_access", 1],
    ]);
  });

  it("列号 1-based（指向违规节点起始列）", () => {
    const violations = checkScriptStatic("  const t = Date.now();");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(1);
    expect(violations[0]?.column).toBe(13);
  });

  it("成员链只报一次（外层成员路径，内层不重复）", () => {
    const violations = checkScriptStatic('fs.promises.writeFile("out.json", data);');
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain("fs.promises.writeFile");
  });
});

describe("parse_error（解析失败产出结构化违规，不抛异常）", () => {
  it("语法错误 → 单条 parse_error，行号来自 acorn loc", () => {
    const violations = checkScriptStatic("const a = ;");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("parse_error");
    expect(violations[0]?.line).toBe(1);
    expect(violations[0]?.column).toBe(11);
    expect(violations[0]?.message).toContain("does not parse");
  });

  it("多行源码解析错误的行号 = 出错所在行", () => {
    const violations = checkScriptStatic("const a = 1;\nconst b = 2;\nconst c = ;");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("parse_error");
    expect(violations[0]?.line).toBe(3);
  });

  it("空脚本合法（零违规）", () => {
    expectClean(["", "   \n"]);
  });
});

describe("纯静态与幂等", () => {
  it("不执行脚本（throw / 顶层副作用不炸调用方）", () => {
    expect(checkScriptStatic('throw new Error("boom");')).toEqual([]);
    expect(checkScriptStatic("globalThis.__sideEffect = 1;")).toEqual([]);
  });

  it("同源两次调用结果一致（无跨调用状态）", () => {
    const source = 'require("./x"); const t = Date.now(); Math.random(); process.exit(1);';
    const first = checkScriptStatic(source);
    const second = checkScriptStatic(source);
    expect(second).toEqual(first);
    expect(first).toHaveLength(4);
  });

  it("注释与字符串字面量里的违规词不误报（AST 判定而非正则）", () => {
    const source = [
      "// Date.now() Math.random() process.env require('fs') import('x')",
      'const s = "require(\\"fs\\") import(1) process.env";',
      "/* fs.writeFileSync('a', 'b') */",
    ].join("\n");
    expectClean([source]);
  });
});
