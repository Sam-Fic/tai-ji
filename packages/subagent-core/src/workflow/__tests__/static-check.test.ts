// static-check 单测——workflow 脚本沙箱静态检查（纯函数，acorn AST）的规则正反例。
//
// 断言面 = checkScriptStatic 的对外行为：
// - 禁令规则（clock_access / random_access / dynamic_import / import_export / process_access /
//   require_access / facade_shadow / effect_required）逐条正反例 + 1-based 行号/列号；
// - facade 允许名单内的合法调用全部放行；
// - 写/执行类 API 违规、读类 API 放行；
// - 多条违规混合时的聚合顺序与行号；
// - 解析失败产出结构化 parse_error（不抛异常）；
// - 纯静态（不执行脚本）+ 幂等（无跨调用状态）。
//
// 形态注记：checkScriptStatic 是 async（acorn 经函数内动态 import 懒加载，见
// static-check.ts 头注）——本文件全部断言 await 化，规则语义与同步时代一致。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseResourceMeta } from "../../shared/meta-parser.ts";
import { checkScriptStatic, SCRIPT_STATIC_RULE_IDS, type ScriptStaticRuleId } from "../sandbox/static-check.ts";
import { WORKFLOW_FACADE_NAMES } from "../sandbox/facade-names.ts";

/** 违规 (ruleId, line) 对序列（保持返回顺序）。 */
const pairsOf = async (source: string): Promise<Array<[ScriptStaticRuleId, number]>> =>
  (await checkScriptStatic(source)).map((violation) => [violation.ruleId, violation.line]);

/** 表驱动违规例：每条源码应恰好产出一条指定规则、位于第 1 行的违规。 */
async function expectViolationAtLineOne(sources: readonly string[], ruleId: ScriptStaticRuleId): Promise<void> {
  for (const source of sources) {
    const violations = await checkScriptStatic(source);
    expect(violations.map((v) => v.ruleId), source).toEqual([ruleId]);
    expect(violations[0]?.line, source).toBe(1);
    expect(violations[0]?.column, source).toBeGreaterThanOrEqual(1);
    expect(violations[0]?.message, source).toMatch(/not allowed|must go through/);
  }
}

/** 表驱动放行例：每条源码应零违规。 */
async function expectClean(sources: readonly string[]): Promise<void> {
  for (const source of sources) {
    expect(await checkScriptStatic(source), source).toEqual([]);
  }
}

describe("导出契约：ruleId 词表与 facade 允许名单", () => {
  it("SCRIPT_STATIC_RULE_IDS 覆盖九条规则且无重复", () => {
    expect([...SCRIPT_STATIC_RULE_IDS]).toEqual([
      "clock_access",
      "random_access",
      "dynamic_import",
      "import_export",
      "process_access",
      "require_access",
      "facade_shadow",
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
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "clock_access");
  });

  it("文案指向冻结的 $CTX.createdAt", async () => {
    const [violation] = await checkScriptStatic("const t = Date.now();");
    expect(violation?.message).toContain("$CTX.createdAt");
  });

  it.each([
    "const t = $CTX.createdAt;",
    'const t = Date.parse("2024-01-01T00:00:00Z");',
    "const t = $CTX.createdAt + 1000;",
  ])("放行：%s", async (source) => {
    await expectClean([source]);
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
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "random_access");
  });

  it("文案指向 $CTX.runId / effect()", async () => {
    const [violation] = await checkScriptStatic("Math.random();");
    expect(violation?.message).toContain("$CTX.runId");
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(["const id = $CTX.runId;", "const m = Math.max(1, 2);", "const seed = $ARGS.seed;"])("放行：%s", async (source) => {
    await expectClean([source]);
  });
});

describe("dynamic_import（禁动态 import）", () => {
  it.each(['const m = await import("node:fs");', "const m = await import(spec);", "import(x);"])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "dynamic_import");
  });

  it("文案指向 effect() 替代", async () => {
    const [violation] = await checkScriptStatic('await import("node:fs");');
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(['const s = "import(";', "// await import(x) in a comment", 'const label = `import(${spec})`;'])(
    "放行：%s",
    async (source) => {
      await expectClean([source]);
    },
  );
});

describe("import_export（禁静态 import/export 模块语法）", () => {
  it.each([
    'import x from "node:fs";',
    'import { readFileSync } from "node:fs";',
    'import * as pathMod from "node:path";',
    'import "./side-effect";',
    'export const x = 1;',
    'export { a } from "./mod";',
    'export { a as b } from "./mod";',
    'export default function () {};',
    'export default 42;',
    'export * from "./other";',
    'export { readFile } from "node:fs";',
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "import_export");
  });

  it("文案说明 AsyncFunction 单文件边界并指向内联 / effect 替代", async () => {
    const [violation] = await checkScriptStatic('import x from "node:fs";');
    expect(violation?.message).toContain("single-file");
    expect(violation?.message).toContain("effect(name, input)");
  });

  it("顶层 import 绑定或 export 声明同名 facade 时只报 import_export（不重复报 facade_shadow）", async () => {
    expect((await checkScriptStatic('import fs from "node:fs";')).map((v) => v.ruleId)).toEqual(["import_export"]);
    expect((await checkScriptStatic("export const path = 1;")).map((v) => v.ruleId)).toEqual(["import_export"]);
  });

  it("本地声明后 export { a } 位于第 2 行报 import_export", async () => {
    const violations = await checkScriptStatic("const a = 1;\nexport { a };");
    expect(violations.map((v) => [v.ruleId, v.line])).toEqual([["import_export", 2]]);
  });
});

describe("facade_shadow（禁顶层声明覆盖沙箱 facade 形参）", () => {
  it.each([
    "const fs = 1;",
    "let path = 1;",
    "var log = 1;",
    "const $ARGS = {};",
    "const $CTX = {};",
    "let [os, ...rest] = [1];",
    "const { path } = obj;",
    "const { fs: fs } = obj;",
    "const { a: effect } = obj;",
    "const { phase = 1 } = obj;",
    "const a = 1, agent = 2;",
    "function agent() {}",
    "class path {}",
    "function effect() { const fs = 2; return fs; }",
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "facade_shadow");
  });

  it("单个声明同时绑定多个 facade 名时按绑定逐个报 facade_shadow", async () => {
    const violations = await checkScriptStatic("let [os, ...signal] = [1];");
    expect(violations.map((v) => v.ruleId)).toEqual(["facade_shadow", "facade_shadow"]);
    expect(violations[0]?.message).toContain('"os"');
    expect(violations[1]?.message).toContain('"signal"');
  });

  it("文案指向改名或移入嵌套作用域", async () => {
    const [violation] = await checkScriptStatic("const fs = 1;");
    expect(violation?.message).toContain("fs");
    expect(violation?.message).toContain("rename");
  });

  it("解构属性键同名但绑定标识符不同名不误拦（const { path: x } 绑定的是 x）", async () => {
    await expectClean([
      "const { path: x } = obj; log(x);",
      "const { fs: localFs, os: localOs } = obj; log(localFs, localOs);",
    ]);
  });

  it("嵌套函数 / 块 / 循环头 / catch 参数等子作用域同名放行（不覆盖 AsyncFunction 形参）", async () => {
    await expectClean([
      "function inner() { const fs = 1; return fs; } log(inner());",
      "const fn = () => { const agent = () => 1; return agent(); }; log(fn());",
      "{ const path = 'p'; log(path); }",
      "for (const fs of [1]) { log(fs); }",
      "try { log(1); } catch (fs) { log(fs); }",
      "function outer(path) { return path; } log(outer('x'));",
    ]);
  });

  it("同时违反多条规则时按源码节点序聚合（如 const fs = require(...)）", async () => {
    expect(await pairsOf('const fs = require("node:fs");')).toEqual([
      ["facade_shadow", 1],
      ["require_access", 1],
    ]);
  });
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
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "process_access");
  });

  it("文案列出 facade 允许名单", async () => {
    const [violation] = await checkScriptStatic("process.cwd();");
    expect(violation?.message).toContain("$ARGS / $CTX / agent / effect / phase / log / signal");
  });

  it.each([
    'log("process.env is not available");',
    'const cfg = { process: "ok" }; log(cfg.process);',
    "const process_ = 1;",
  ])("放行：%s", async (source) => {
    await expectClean([source]);
  });
});

describe("require_access（禁本地 require）", () => {
  it.each([
    'const nodeFs = require("node:fs");',
    'const h = require("./helper");',
    'const m = module.require("fs");',
    'const r = createRequire(import.meta.url);',
    "const f = require.resolve;",
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "require_access");
  });

  it("文案说明单文件契约与 effect() 替代", async () => {
    const [violation] = await checkScriptStatic('require("node:fs");');
    expect(violation?.message).toContain("single-file");
    expect(violation?.message).toContain("effect(name, input)");
  });

  it.each(["const requirement = 1;", "const f = obj.require;"])("放行：%s", async (source) => {
    await expectClean([source]);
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
  ])("命中：%s", async (source) => {
    await expectViolationAtLineOne([source], "effect_required");
  });

  it("文案说明改用 await effect(name, input)", async () => {
    const [violation] = await checkScriptStatic('fs.writeFileSync("out.json", data);');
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
  ])("放行（读类 / effect 调用）：%s", async (source) => {
    await expectClean([source]);
  });

  it("泛名 write/open 只在 IO 命名空间下判定（本地同名 helper 不误报）", async () => {
    await expectClean(["function write(line) { log(line); } write(\"ok\");"]);
    await expectViolationAtLineOne(["fs.openSync(\"in.json\", \"r\");"], "effect_required");
  });
});

describe("facade 合法调用", () => {
  it("全部 facade 标识符放行的完整脚本（含只读 fs/os/path 读通道）", async () => {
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
    expect(await checkScriptStatic(source)).toEqual([]);
  });
});

describe("行号 / 列号与多违规聚合", () => {
  it("跨行源码行号 1-based；多条违规按源码序聚合", async () => {
    const source = [
      'phase("x");',
      "const a = Date.now();",
      "const b = Math.random();",
      'const c = await import("./y");',
      "const d = process.env.FOO;",
      'const e = require("./z");',
      'fs.writeFileSync("p", "d");',
    ].join("\n");
    expect(await pairsOf(source)).toEqual([
      ["clock_access", 2],
      ["random_access", 3],
      ["dynamic_import", 4],
      ["process_access", 5],
      ["require_access", 6],
      ["effect_required", 7],
    ]);
  });

  it("同一行多条违规全量产出（不短路）", async () => {
    const source = 'const a = Date.now(); const b = Math.random(); process.exit(1);';
    expect(await pairsOf(source)).toEqual([
      ["clock_access", 1],
      ["random_access", 1],
      ["process_access", 1],
    ]);
  });

  it("列号 1-based（指向违规节点起始列）", async () => {
    const violations = await checkScriptStatic("  const t = Date.now();");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(1);
    expect(violations[0]?.column).toBe(13);
  });

  it("成员链只报一次（外层成员路径，内层不重复）", async () => {
    const violations = await checkScriptStatic('fs.promises.writeFile("out.json", data);');
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain("fs.promises.writeFile");
  });
});

describe("parse_error（解析失败产出结构化违规，不抛异常）", () => {
  it("语法错误 → 单条 parse_error，行号来自 acorn loc", async () => {
    const violations = await checkScriptStatic("const a = ;");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("parse_error");
    expect(violations[0]?.line).toBe(1);
    expect(violations[0]?.column).toBe(11);
    expect(violations[0]?.message).toContain("does not parse");
  });

  it("多行源码解析错误的行号 = 出错所在行", async () => {
    const violations = await checkScriptStatic("const a = 1;\nconst b = 2;\nconst c = ;");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("parse_error");
    expect(violations[0]?.line).toBe(3);
  });

  it("空脚本合法（零违规）", async () => {
    await expectClean(["", "   \n"]);
  });
});

describe("纯静态与幂等", () => {
  it("不执行脚本（throw / 顶层副作用不炸调用方）", async () => {
    expect(await checkScriptStatic('throw new Error("boom");')).toEqual([]);
    expect(await checkScriptStatic("globalThis.__sideEffect = 1;")).toEqual([]);
  });

  it("同源两次调用结果一致（无跨调用状态）", async () => {
    const source = 'require("./x"); const t = Date.now(); Math.random(); process.exit(1);';
    const [first, second] = await Promise.all([checkScriptStatic(source), checkScriptStatic(source)]);
    expect(second).toEqual(first);
    expect(first).toHaveLength(4);
  });

  it("注释与字符串字面量里的违规词不误报（AST 判定而非正则）", async () => {
    const source = [
      "// Date.now() Math.random() process.env require('fs') import('x')",
      'const s = "require(\\"fs\\") import(1) process.env";',
      "/* fs.writeFileSync('a', 'b') */",
    ].join("\n");
    await expectClean([source]);
  });
});

// ---- 以下为原 builtin-script-static.test.ts：内置 workflow 脚本静态检查门禁 ----
// review-fix-loop.js 是 pi worker 沙箱脚本（单文件 AsyncFunction 体）：确定性约束
// （禁时钟 / 随机 / 动态 import / process / require；写与执行只能经 effect()）由
// checkScriptStatic 静态把关。本用例把「迁移后的内置产物 0 违规」固化为常驻断言——
// 任何把 Date.now / process.cwd / fs.writeFileSync / require 重新引入脚本的改动即红。

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = join(__dirname, "..", "..", "..", "workflows");

describe("内置 workflow 脚本静态检查", () => {
  it("review-fix-loop.js 通过 checkScriptStatic（空违规列表）", async () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    expect(await checkScriptStatic(source)).toEqual([]);
  });

  it("review-fix-loop.js @pi-meta 可被 parseResourceMeta 解析为非 null 的 workflow meta", () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    const meta = parseResourceMeta(source, "workflow");
    expect(meta).not.toBeNull();
    expect(meta?.name).toBe("review-fix-loop");
  });

  it("review-fix-loop.js parameters schema：oneOf 互斥、batchN minLength:1、数字/布尔 description 明示 JSON 严格类型", () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    const meta = parseResourceMeta(source, "workflow");
    expect(meta?.kind).toBe("workflow");
    if (meta === null || meta.kind !== "workflow" || meta.parameters === undefined) {
      throw new Error("review-fix-loop 缺少 workflow parameters");
    }
    const p = meta.parameters;
    expect(p.oneOf).toEqual([{ required: ["batch1"] }, { required: ["agents"] }]);
    expect(p.anyOf).toBeUndefined();
    const patternProps = p.patternProperties as Record<string, Record<string, unknown>>;
    expect(patternProps["^batch\\d+$"]?.minLength).toBe(1);
    const props = p.properties as Record<string, Record<string, unknown>>;
    for (const key of ["maxRounds", "stuckThreshold", "maxFixAttempts", "convergeNewIssues", "convergeRounds"]) {
      expect(props[key]?.type).toBe("integer");
      expect(String(props[key]?.description)).toContain("JSON number");
    }
    for (const key of ["autoCommit", "skipCleanAgents", "recheckAfterFix", "fallowScan", "zeroSuggestions"]) {
      expect(props[key]?.type).toBe("boolean");
      expect(String(props[key]?.description)).toContain("JSON boolean");
    }
    // 默认终止判据契约锁定：must-fix 清零即停为默认（default:false），描述文本含 must-fix 驱动含义
    expect(props.zeroSuggestions?.default).toBe(false);
    expect(String(props.zeroSuggestions?.description)).toContain("must-fix");
  });
});
