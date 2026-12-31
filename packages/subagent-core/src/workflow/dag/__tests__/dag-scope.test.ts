// dag-scope 单测：作用域树 + phase 事实判定器（纯 AST 逻辑，经 acorn 解析小脚本喂入）。
// 解析入口复用 script-analysis 的 parseWorkflowScriptSource（与 parser 同参数同树）。

import { describe, expect, it } from "vitest";

import {
  buildScopeTree,
  childNodes,
  collectCallSites,
  inLoopContext,
  isTerminatingStmt,
  literalStringOf,
  phaseFacts,
  scopeAt,
  spanContains,
  type DagScope,
} from "../dag-scope.ts";
import type { AcornNode } from "../dialect-ast.ts";
import {
  WORKFLOW_DIALECT_RULES,
  analyzeWorkflowScript,
  parseWorkflowScriptSource,
} from "../script-analysis.ts";
import { ORCHESTRATION_NAMES } from "../dialect-ast.ts";

function parse(source: string): AcornNode {
  return parseWorkflowScriptSource(source);
}

/** 解析 + 作用域树 + 调用点表 + 首个 agent 调用点定位（phaseFacts/inLoopContext 共用底座——metrics 重复块消重收敛）。 */
function analyzeAgentCall(source: string): { root: DagScope; callSites: Map<string, AcornNode[]>; agent: AcornNode; scope: DagScope } {
  const ast = parse(source);
  const root = buildScopeTree(ast);
  const callSites = collectCallSites(ast);
  const agent = callOf(ast, "agent");
  const scope = scopeAt(root, agent.start);
  return { root, callSites, agent, scope };
}

function callOf(ast: AcornNode, calleeName: string): AcornNode {
  const hits: AcornNode[] = [];
  const walk = (n: AcornNode): void => {
    if (n.type === "CallExpression") {
      const callee = n.callee as AcornNode;
      if (callee.type === "Identifier" && callee.name === calleeName) hits.push(n);
    }
    for (const child of childNodes(n)) walk(child);
  };
  walk(ast);
  if (hits.length === 0) throw new Error(`call not found: ${calleeName}`);
  return hits[0];
}

describe("共享 AST 谓词", () => {
  it("literalStringOf：无表达式模板取 cooked 值；带表达式模板 → undefined", () => {
    const plain = parse("phase(`plain-lit`)");
    const plainArg = (callOf(plain, "phase").arguments as AcornNode[])[0];
    expect(plainArg.type).toBe("TemplateLiteral");
    expect(literalStringOf(plainArg)).toBe("plain-lit");

    const dynamic = parse("phase(`pre-${x}`)");
    const dynamicArg = (callOf(dynamic, "phase").arguments as AcornNode[])[0];
    expect(literalStringOf(dynamicArg)).toBeUndefined();
  });

  it("literalStringOf：字符串字面量与非字面量节点", () => {
    const ast = parse("phase('str')");
    const arg = (callOf(ast, "phase").arguments as AcornNode[])[0];
    expect(literalStringOf(arg)).toBe("str");
    expect(literalStringOf(undefined)).toBeUndefined();
  });

  it("isTerminatingStmt：return / throw / 末句终止块 / 两臂均终止的 if", () => {
    const ret = parse("function f() { return 1 }");
    const fnBody = ((ret as AcornNode).body as AcornNode[]).find((n) => n.type === "FunctionDeclaration");
    expect(isTerminatingStmt(fnBody)).toBe(false);

    const block = parse("function f() { { return 1 } }");
    const innerBlock = findFirst(block, "BlockStatement", 1);
    expect(isTerminatingStmt(innerBlock)).toBe(true);

    const blockNotTerminating = findFirst(parse("function f() { { x() } }"), "BlockStatement", 1);
    expect(isTerminatingStmt(blockNotTerminating)).toBe(false);

    const bothArms = parse("function f() { if (c) { return 1 } else { throw 2 } }");
    const ifStmt = findFirst(bothArms, "IfStatement", 0);
    expect(isTerminatingStmt(ifStmt)).toBe(true);

    const noElse = parse("function f() { if (c) { return 1 } }");
    expect(isTerminatingStmt(findFirst(noElse, "IfStatement", 0))).toBe(false);
    expect(isTerminatingStmt(undefined)).toBe(false);
  });

  it("spanContains 闭区间判定", () => {
    expect(spanContains(0, 5, 0)).toBe(true);
    expect(spanContains(0, 5, 5)).toBe(true);
    expect(spanContains(0, 5, 6)).toBe(false);
  });
});

function findFirst(ast: AcornNode, type: string, skip: number): AcornNode {
  const hits: AcornNode[] = [];
  const walk = (n: AcornNode): void => {
    if (n.type === type) hits.push(n);
    for (const child of childNodes(n)) walk(child);
  };
  walk(ast);
  const hit = hits[skip];
  if (hit === undefined) throw new Error(`node not found: ${type}#${skip}`);
  return hit;
}

describe("作用域树", () => {
  it("顶层与具名函数各成作用域；scopeAt 向下递归命中最内层（含 child descent）", () => {
    const ast = parse(`
phase('setup')
function helper() {
  phase('inner')
}
`);
    const root = buildScopeTree(ast);
    expect(root.fn).toBeUndefined();
    expect(root.children).toHaveLength(1);
    const fnNode = findFirst(ast, "FunctionDeclaration", 0);
    const inside = scopeAt(root, (fnNode.body as AcornNode).start + 2);
    expect(inside.fn).toBe(fnNode);
    expect(inside.name).toBe("helper");
    // 顶层位置兜底回 root
    expect(scopeAt(root, 0)).toBe(root);
  });

  it("变量声明的箭头函数取绑定名；非声明位置的匿名函数 name 缺席", () => {
    const ast = parse(`
const bound = () => {
  phase('from-bound')
}
wrap(() => {
  phase('from-anon')
})
`);
    const root = buildScopeTree(ast);
    const names = root.children.map((c) => c.name).sort();
    expect(names).toEqual(["bound", undefined]);
    const boundScope = root.children.find((c) => c.name === "bound");
    expect(boundScope).toBeDefined();
    const anonScope = root.children.find((c) => c.name === undefined);
    expect(anonScope).toBeDefined();
  });

  it("循环登记：body 全 span 保守收集 phase 名（collectPhaseCallsInSpan 含嵌套块）", () => {
    const ast = parse(`
while (c) {
  phase('in-loop')
  if (x) {
    phase('nested')
  }
}
`);
    const root = buildScopeTree(ast);
    expect(root.loops).toHaveLength(1);
    const loop = root.loops[0];
    expect(loop.bodyPhaseNames).toEqual(["in-loop", "nested"]);
    // 循环体内的 phase 直呼登记在本层 phaseCalls（collectOwnLayer 不深入循环）
    expect(root.phaseCalls.map((c) => c.name)).toEqual(["in-loop", "nested"]);
  });

  it("条件臂标注：phase 直呼按最内条件臂 span 标 armStart/armEnd（switch 含 default 判定）", () => {
    const ast = parse(`
switch (v) {
  case 1:
    phase('one')
    break
  default:
    phase('def')
}
if (c) {
  phase('then-arm')
} else {
  phase('else-arm')
}
`);
    const root = buildScopeTree(ast);
    const regions = root.conditionalRegions;
    expect(regions).toHaveLength(2);
    const switchRegion = regions.find((r) => r.hasElse === true);
    expect(switchRegion).toBeDefined();
    const ifRegion = regions.find((r) => r.hasElse === true && r !== switchRegion);
    expect(ifRegion).toBeDefined();
    // 每个条件臂内的 phase 直呼带臂 span
    for (const call of root.phaseCalls) {
      expect(call.armStart).toBeDefined();
      expect(call.armEnd).toBeDefined();
    }
  });

  it("无 else 的 if → 条件区域 hasElse=false；其臂内 phase 标 multi 依据在案", () => {
    const ast = parse(`
if (c) {
  phase('maybe')
}
`);
    const root = buildScopeTree(ast);
    expect(root.conditionalRegions).toHaveLength(1);
    expect(root.conditionalRegions[0]?.hasElse).toBe(false);
    expect(root.phaseCalls[0]?.armStart).toBeDefined();
  });

  it("collectCallSites：裸 Identifier callee 按名分组（全程序一次收集）", () => {
    const ast = parse(`
function h() {}
h()
h()
obj.h()
`);
    const sites = collectCallSites(ast);
    expect(sites.get("h")).toHaveLength(2);
    expect(sites.get("obj")).toBeUndefined();
  });
});

describe("phaseFacts（sound-or-multi 判定器）", () => {
  function factsFor(source: string): { phases: Set<string>; dynamic: boolean; multi: boolean } & { root: DagScope } {
    const { root, callSites, agent, scope } = analyzeAgentCall(source);
    return { ...phaseFacts(root, callSites, scope, agent.start, 0), root };
  }

  it("循环体内派发 → dynamic（循环每回合可能切 phase，集合 = 循环体全集）", () => {
    const result = factsFor(`
while (c) {
  phase('each')
  agent({ prompt: 'p', name: 'worker' })
}
`);
    expect(result.dynamic).toBe(true);
    expect(result.multi).toBe(true);
    expect([...result.phases]).toEqual(["each"]);
  });

  it("本层直线路径 phase → 单元素 non-dynamic（词法顺序可达）", () => {
    const result = factsFor(`
phase('setup')
agent({ prompt: 'p', name: 'a' })
`);
    expect(result.dynamic).toBe(false);
    expect([...result.phases]).toEqual(["setup"]);
  });

  it("匿名函数作用域 → 词法穿透父层合并（mergeParentFact）", () => {
    const result = factsFor(`
phase('outer')
wrap(() => {
  agent({ prompt: 'p', name: 'inline' })
})
`);
    expect(result.dynamic).toBe(false);
    expect([...result.phases]).toEqual(["outer"]);
  });

  it("具名函数无调用点 → 声明处上下文穿透（未调用函数不产生实例）", () => {
    const result = factsFor(`
phase('declared-context')
function unusedHelper() {
  agent({ prompt: 'p', name: 'n' })
}
`);
    expect([...result.phases]).toEqual(["declared-context"]);
    expect(result.dynamic).toBe(false);
  });

  it("具名函数有调用点 → 并集全部调用点事实（多调用点各算）", () => {
    const result = factsFor(`
function helper() {
  agent({ prompt: 'p', name: 'n' })
}
phase('a')
helper()
helper()
`);
    expect([...result.phases]).toEqual(["a"]);
    expect(result.dynamic).toBe(false);
    expect(result.multi).toBe(false);
  });

  it("调用点在循环内 → 调用点事实 dynamic 传播（每回合语义不定）", () => {
    const result = factsFor(`
function helper() {
  agent({ prompt: 'p', name: 'n' })
}
while (c) {
  phase('each')
  helper()
}
`);
    expect(result.dynamic).toBe(true);
    expect(result.multi).toBe(true);
    expect([...result.phases]).toEqual(["each"]);
  });

  it("本地条件臂事实与调用点事实取并集（merged 起点为 local.phases）", () => {
    const ast = parse(`
function helper() {
  if (c) {
    phase('maybe')
  }
  agent({ prompt: 'p', name: 'n' })
}
phase('a')
helper()
`);
    const root = buildScopeTree(ast);
    const callSites = collectCallSites(ast);
    const agent = callOf(ast, "agent");
    const scope = scopeAt(root, agent.start);
    const fact = phaseFacts(root, callSites, scope, agent.start, 0);
    expect([...fact.phases].sort()).toEqual(["a", "maybe"]);
    // 条件区域无 else → multi（不猜 single）
    expect(fact.multi).toBe(true);
  });
});

describe("inLoopContext（循环携带上下文，边过滤）", () => {
  function loopContextOf(source: string): boolean {
    const { root, callSites, agent, scope } = analyzeAgentCall(source);
    return inLoopContext(root, callSites, scope, agent.start, 0);
  }

  it("词法位置在循环内 → true", () => {
    expect(
      loopContextOf(`
while (c) {
  agent({ prompt: 'p', name: 'w' })
}
`),
    ).toBe(true);
  });

  it("具名函数调用点在循环内 → true（任一调用点循环携带即携带）", () => {
    expect(
      loopContextOf(`
function helper() {
  agent({ prompt: 'p', name: 'n' })
}
while (c) {
  helper()
}
`),
    ).toBe(true);
  });

  it("具名函数无调用点 → 声明位置穿透父层", () => {
    expect(
      loopContextOf(`
function unused() {
  agent({ prompt: 'p', name: 'n' })
}
`),
    ).toBe(false);
  });

  it("匿名函数 → 声明位置穿透（不在循环 → false）", () => {
    expect(
      loopContextOf(`
wrap(() => {
  agent({ prompt: 'p', name: 'm' })
})
`),
    ).toBe(false);
  });

  it("匿名函数声明在循环内 → true", () => {
    expect(
      loopContextOf(`
while (c) {
  wrap(() => {
    agent({ prompt: 'p', name: 'm' })
  })
}
`),
    ).toBe(true);
  });
});

// dialect-rules 单测：R-A / R-B / R-F / R-G 判据族（经 analyzeWorkflowScript 全管线喂入，
// 规则检测与其上游收集共用同一 acorn 树——与 parser 同参同源）。

function findingsOf(source: string) {
  const result = analyzeWorkflowScript(source);
  if (!result.ok) throw new Error(`parse failed: ${result.message}`);
  return result.analysis;
}

function ruleFindings(source: string, ruleId: string) {
  return findingsOf(source).findings.filter((f) => f.ruleId === ruleId);
}

describe("规则表登记", () => {
  it("四条规则的 id 闭集与 severity 登记（lint 展示面 SSOT）", () => {
    expect(WORKFLOW_DIALECT_RULES.map((r) => [r.id, r.severity])).toEqual([
      ["R-A", "error"],
      ["R-B", "error"],
      ["R-F", "error"],
      ["R-G", "warning"],
    ]);
  });
});

describe("R-A：注入名只许裸 callee", () => {
  it("合法形态不报：裸调用 / 属性名位置（MemberExpression property / 对象 key）", () => {
    const ok = findingsOf(`
agent({ prompt: 'p', name: 'a' })
const o = { agent: 1, effect: 2, phase: 3 }
console.log(obj.agent)
`);
    expect(ok.findings.filter((f) => f.ruleId === "R-A")).toHaveLength(0);
  });

  it("作值使用（赋值 / 传参 / 数组元素）→ error", () => {
    const f = ruleFindings(`
const x = agent
wrap(effect)
const arr = [phase]
`, "R-A");
    expect(f).toHaveLength(3);
    expect(f.every((x) => x.severity === "error")).toBe(true);
  });

  it("error 级 finding 置 unsupported=true（parser 据此拒绝）", () => {
    const a = findingsOf("const x = agent");
    expect(a.unsupported).toBe(true);
  });
});

describe("R-B：phase() 实参必须字符串字面量", () => {
  it("零参 → error（缺分区名）", () => {
    const f = ruleFindings("phase()", "R-B");
    expect(f).toHaveLength(1);
    expect(f[0]?.severity).toBe("error");
    expect(f[0]?.message).toContain("缺少分区名");
  });

  it("非字面量实参（变量 / 拼接模板）→ error；带表达式模板不可静态可见", () => {
    const f = ruleFindings(`
const n = 'x'
phase(n)
phase(\`pre-\${n}\`)
`, "R-B");
    expect(f).toHaveLength(2);
  });

  it("字面量与无表达式模板放行，且登记 phaseLiterals 首现序", () => {
    const a = findingsOf(`
phase('first')
phase(\`second\`)
`);
    expect(a.findings.filter((f) => f.ruleId === "R-B")).toHaveLength(0);
    expect(a.phaseLiterals).toEqual(["first", "second"]);
  });
});

describe("R-F：禁 shadow 注入名", () => {
  it("函数声明名 / 形参 / 变量绑定 / 解构变量 / 解构形参 → 逐形态 error（同名去重）", () => {
    const decl = ruleFindings("function agent() {}", "R-F");
    expect(decl.map((x) => x.message)).toEqual([expect.stringContaining("函数")]);

    const param = ruleFindings("const fn = (effect) => effect", "R-F");
    expect(param.map((x) => x.message)).toEqual([expect.stringContaining("形参")]);

    const variable = ruleFindings("const phase = 1", "R-F");
    expect(variable.map((x) => x.message)).toEqual([expect.stringContaining("变量")]);

    const destructuredVar = ruleFindings("const { phase } = o", "R-F");
    expect(destructuredVar.map((x) => x.message)).toEqual([expect.stringContaining("解构变量")]);

    const destructuredParam = ruleFindings("const g = ({ agent }) => agent", "R-F");
    expect(destructuredParam.map((x) => x.message)).toEqual([expect.stringContaining("解构形参")]);

    // shadow 也是 error → unsupported
    expect(findingsOf("const effect = 1").unsupported).toBe(true);
  });

  it("同名去重：两处 shadow 同名只报首见（shadowReported 集合判定）", () => {
    const f = ruleFindings(`
function agent() {}
const fn = ({ agent }) => agent
`, "R-F");
    expect(f).toHaveLength(1);
  });

  it("非注入名不受限（普通名自由声明）", () => {
    const a = findingsOf(`
function helper() {}
const x = 1
const { y } = o
`);
    expect(a.findings).toHaveLength(0);
  });
});

describe("R-G：派发 helper 调用点第一实参可显示性（warning）", () => {
  it("helper（体内直呼 agent）的调用点非字面量实参 → warning（不阻断）", () => {
    const a = findingsOf(`
function reviewer(name) {
  agent({ prompt: name, name: 'r' })
}
reviewer(computeName())
`);
    const warnings = a.findings.filter((f) => f.ruleId === "R-G");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.severity).toBe("warning");
    expect(a.unsupported).toBe(false); // warning 不置 unsupported
    expect(a.dispatchHelperNames).toEqual(["reviewer"]);
  });

  it("字面量 / 模板 / 标识符 / 对象实参放行", () => {
    const a = findingsOf(`
function reviewer(name) {
  agent({ prompt: name, name: 'r' })
}
reviewer('lit')
reviewer(\`tpl-\${x}\`)
reviewer(ident)
reviewer({ prompt: 'p' })
`);
    expect(a.findings.filter((f) => f.ruleId === "R-G")).toHaveLength(0);
    // helper 体内直呼是实现点：不登记为 direct 派发点，由 helper 调用点承载
    expect(a.dispatchSites.every((s) => s.kind === "dispatch-helper-call")).toBe(true);
  });
});

describe("注入名闭集", () => {
  it("ORCHESTRATION_NAMES = agent / effect / phase（判定面闭集）", () => {
    expect(ORCHESTRATION_NAMES).toEqual(["agent", "effect", "phase"]);
  });
});

describe("analyzeWorkflowScript 错误臂", () => {
  it("acorn 语法错误 → parse_failed（不抛）", () => {
    const result = analyzeWorkflowScript("const = broken {");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("parse_failed");
  });
});
