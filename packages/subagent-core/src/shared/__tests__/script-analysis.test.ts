import { describe, expect, it } from "vitest";
import {
  WORKFLOW_DIALECT_RULES,
  analyzeWorkflowScript,
  type DialectFinding,
  type WorkflowScriptAnalysis,
} from "../script-analysis.ts";

/** 快捷：分析内联脚本（parse 失败直接抛——断言建立在分析成功前提上）。 */
function analyze(src: string): WorkflowScriptAnalysis {
  const r = analyzeWorkflowScript(src);
  if (!r.ok) throw new Error(`fixture parse failed: ${r.message}`);
  return r.analysis;
}

const errorsOf = (findings: DialectFinding[]): DialectFinding[] => findings.filter((f) => f.severity === "error");
const ruleOf = (findings: DialectFinding[], id: string): DialectFinding[] => findings.filter((f) => f.ruleId === id);

describe("script-analysis: 方言内脚本（T1 完整性正向）", () => {
  it("直呼 + 构造点链式 + parallel 数组/map 链：三类派发点登记、零 finding", () => {
    const a = analyze(`
phase("审查");
const h = agent("reviewer", "你是审查员");
const r1 = await h.ask("审查一");
const r2 = await agent("fixer", "你是修复员").ask("修复一");
await parallel([agent({ description: "a", prompt: "x" }), agent({ description: "b", prompt: "y" })]);
const items = [1, 2];
await parallel(items.map((i) => agent({ description: "m" + i, prompt: "p" })));
`);
    expect(a.unsupported).toBe(false);
    expect(a.findings).toHaveLength(0);
    const kinds = a.dispatchSites.map((s) => s.kind).sort();
    expect(kinds).toEqual(["chained-ask", "chained-ask", "direct", "direct", "direct"]);
    // 构造点：两个（h 与直接链的 agent("fixer", ...)——直接链也登记构造（bindingName 缺席））
    expect(a.constructions.map((c) => c.nameLiteral)).toContain("reviewer");
    expect(a.phaseLiterals).toEqual(["审查"]);
  });

  it("chained-ask 列号 = ask 属性起点列（与 V8 帧列对拍的口径）", () => {
    const a = analyze(`const h = agent("a", "b");\nconst r = await h.ask("x");`);
    const ask = a.dispatchSites.find((s) => s.kind === "chained-ask");
    expect(ask).toBeDefined();
    expect(ask?.line).toBe(2);
    // 行内 `const r = await h.ask(` —— ask 起点列（1-based）
    expect(ask?.column).toBe(19);
  });

  it("派发 helper（const 箭头形态）：调用点登记为 dispatch-helper-call，体内实现点不双产", () => {
    const a = analyze(`
const failFast = async (spec) => { return await agent(spec); };
const x = await failFast({ description: "ff", prompt: "p" });
const y = await failFast({ description: "ff2", prompt: "p2" });
`);
    expect(a.dispatchHelperNames).toEqual(["failFast"]);
    const helperCalls = a.dispatchSites.filter((s) => s.kind === "dispatch-helper-call");
    expect(helperCalls).toHaveLength(2);
    expect(a.dispatchSites.filter((s) => s.kind === "direct")).toHaveLength(0);
  });

  it("派发 helper（FunctionDeclaration 形态）+ R-G：第一实参静态可取不告警，函数调用实参告警", () => {
    const a = analyze(`
function dispatchReviewer(name, prompt) { return agent({ description: name, prompt }); }
const a1 = await dispatchReviewer("rev-a", "p");
const a2 = await dispatchReviewer(buildName(), "p");
`);
    expect(a.dispatchHelperNames).toEqual(["dispatchReviewer"]);
    expect(ruleOf(a.findings, "R-G")).toHaveLength(1); // 仅 buildName() 形态告警
    expect(a.unsupported).toBe(false); // R-G 是 warning
  });

  it("嵌套 helper：调用点在非 helper 外层函数内正常登记，体内实现点不双产", () => {
    const a = analyze(`
async function outer() {
  const inner = async (name) => { return await agent({ description: name, prompt: "p" }); };
  return await inner("in");
}
const o = await outer();
`);
    expect(a.dispatchHelperNames).toEqual(["inner"]); // outer 自身体无直呼，不是 helper
    expect(a.dispatchSites.filter((s) => s.kind === "dispatch-helper-call")).toHaveLength(1); // inner 调用点
    expect(a.dispatchSites.filter((s) => s.kind === "direct")).toHaveLength(0);
    expect(a.findings).toHaveLength(0);
  });

  it("phase 字面量收集：字面串与零表达式模板；重复名保留首现序", () => {
    const a = analyze(`phase("甲"); phase(\`乙\`); phase("甲");`);
    expect(a.phaseLiterals).toEqual(["甲", "乙", "甲"]);
  });
});

describe("script-analysis: R-A 裸调用限定", () => {
  it("值传递 / 简写属性 / computed 成员 → error；裸 callee 与 execute 解构例外不报", () => {
    const a = analyze(`
module.exports.execute = async ({ agent, parallel }) => {
  const pass = agent;           // error：赋值
  const list = [parallel];      // error：数组元素
  const wrapped = { agent };    // error：简写属性（值位置）
  const keyed = x[agent];       // error：computed 成员
  await agent({ description: "ok", prompt: "p" });
  await parallel([]);
};
`);
    const ra = ruleOf(a.findings, "R-A");
    expect(ra).toHaveLength(4);
    expect(a.unsupported).toBe(true);
    // callee 位置与解构形参本身不产生 R-A/R-F
    expect(ruleOf(a.findings, "R-F")).toHaveLength(0);
  });

  it("成员访问的属性名（x.agent）不是引用，不报", () => {
    const a = analyze(`const v = obj.agent;\nconst w = obj.agent();`);
    expect(ruleOf(a.findings, "R-A")).toHaveLength(0);
  });
});

describe("script-analysis: R-B phase 字面量", () => {
  it("动态实参与零参 → error", () => {
    const a = analyze(`phase(process.env.P); phase();`);
    expect(ruleOf(a.findings, "R-B")).toHaveLength(2);
    expect(a.unsupported).toBe(true);
  });
});

describe("script-analysis: R-C parallel/pipeline 实参形态", () => {
  it("预构数组变量 → error（引擎接受但静态不可见的封堵）", () => {
    const a = analyze(`await parallel(prebuilt);`);
    expect(ruleOf(a.findings, "R-C")).toHaveLength(1);
  });

  it("展开成员 / 空位 / 非箭头 map 回调 → error", () => {
    const a = analyze(`await parallel([...rest]); await parallel([,,]); await parallel(items.map(function (x) { return agent({ description: x }); }));`);
    expect(ruleOf(a.findings, "R-C")).toHaveLength(3);
  });

  it("嵌套 parallel 与构造点混入成员 → error", () => {
    const a = analyze(`
await parallel([agent({ description: "a", prompt: "1" }), parallel([])]);
await parallel([agent("n", "p")]);
`);
    expect(ruleOf(a.findings, "R-C")).toHaveLength(2);
  });

  it("map 箭头回调恰好返回一个直呼 → 合法；回调里塞构造点 → error", () => {
    const okA = analyze(`await parallel(items.map((x) => agent({ description: "d" + x, prompt: "p" })));`);
    expect(okA.findings).toHaveLength(0);
    const badA = analyze(`await parallel(handles.map((h) => agent("n", "p")));`);
    expect(ruleOf(badA.findings, "R-C")).toHaveLength(1);
  });

  it("pipeline：合法箭头链通过；非箭头成员 → error", () => {
    const okP = analyze(`await pipeline([(x) => agent({ description: "a", prompt: x })]);`);
    expect(okP.findings).toHaveLength(0);
    const badP = analyze(`await pipeline([notArrow]);`);
    expect(ruleOf(badP.findings, "R-C")).toHaveLength(1);
  });
});

describe("script-analysis: R-D 链式来源限定", () => {
  it("直接链与 const 绑定 → 通过；函数返回值来源 → error", () => {
    const good = analyze(`
const r1 = await agent("a", "b").ask("x");
const h = agent("c", "d");
const r2 = await h.ask("y");
`);
    expect(good.findings).toHaveLength(0);
    const bad = analyze(`const w = maybe();\nconst r = await w.ask("x");`);
    expect(ruleOf(bad.findings, "R-D")).toHaveLength(1);
  });

  it("模板名构造点（含插值，真实产物普遍形态）：直接链与 const 绑定均通过，nameLiteral 记源文本", () => {
    const a = analyze([
      'const h = agent(`reviewer-${n}-r${round}`, "你是审查员");',
      'const r1 = await h.ask("x");',
      'const r2 = await agent(`fixer-${n}`, "你是修复员").ask("y");',
    ].join("\n"));
    expect(a.findings).toHaveLength(0);
    // 绑定形态登记构造点：插值模板名无静态值 → nameLiteral = 源文本切片（含反引号与插值）
    expect(a.constructions.map((c) => c.nameLiteral)).toContainEqual("`reviewer-${n}-r${round}`");
    expect(a.constructions[0]?.bindingName).toBe("h");
  });

  it("let 声明后赋值形态（h = agent(...)）：绑定登记，R-D 同样通过", () => {
    const a = analyze([
      "let h;",
      'h = agent("agg", "聚合 agent");',
      'const r = await h.ask("x");',
    ].join("\n"));
    expect(a.findings).toHaveLength(0);
    expect(a.constructions.map((c) => c.bindingName)).toContain("h");
  });
});

describe("script-analysis: R-F shadow 禁止", () => {
  it("函数名 / 变量 / 形参 / 解构形参 → error（同名去重一次）", () => {
    const a = analyze(`
function agent() {}
const parallel = 1;
async function go(pipeline) {}
const { phase } = opts;
const { agent: agent2 } = opts;
`);
    const rf = ruleOf(a.findings, "R-F");
    expect(rf).toHaveLength(4); // agent/parallel/pipeline/phase 各一次；agent2 重命名不遮蔽不报
    expect(a.unsupported).toBe(true);
  });

  it("解构声明 const { phase } = opts 同样遮蔽；重命名别名不报", () => {
    const a = analyze(`const { phase } = opts;\nconst { agent: agent2 } = opts;`);
    const rf = ruleOf(a.findings, "R-F");
    expect(rf).toHaveLength(1);
    expect(rf[0]?.message).toContain("phase");
  });

  it("module.exports.execute 的解构形参是唯一例外（三段与两段两种 left 形态）", () => {
    const three = analyze(`
module.exports.execute = async ({ agent, parallel, phase }) => {
  await agent({ description: "x", prompt: "p" });
};
`);
    expect(three.findings).toHaveLength(0);
    const two = analyze(`
exports.execute = async ({ agent }) => {
  await agent({ description: "x", prompt: "p" });
};
`);
    expect(two.findings).toHaveLength(0);
  });
});

describe("script-analysis: parse_failed 与规则表", () => {
  it("acorn 语法错误 → parse_failed（不产半个分析）", () => {
    const r = analyzeWorkflowScript("const = 1;");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("parse_failed");
  });

  it("规则表闭集与 severity 契约：R-A/R-B/R-C/R-D/R-F error，R-G warning", () => {
    expect(WORKFLOW_DIALECT_RULES.map((r) => r.id).sort()).toEqual(["R-A", "R-B", "R-C", "R-D", "R-F", "R-G"]);
    for (const r of WORKFLOW_DIALECT_RULES) {
      if (r.id === "R-G") expect(r.severity).toBe("warning");
      else expect(r.severity).toBe("error");
    }
  });
});
