import { describe, expect, it } from "vitest";
import { parseWorkflowDag } from "../workflow-dag-parser.ts";
import { parseStaticDag } from "../parse-static-dag.ts";
import { attributeInstances } from "../../application/instance-attribution.ts";
import type { WorkflowDagNode, WorkflowStaticDag, WorkflowStepView } from "@zhushanwen/extension-protocol/workflow-contract";

/** 行号定位辅助：脚本内找到标记所在 1-based 行。 */
function lineOf(source: string, marker: string): number {
  const idx = source.indexOf(marker);
  if (idx < 0) throw new Error(`marker not found: ${marker}`);
  return source.slice(0, idx).split("\n").length;
}

const FORK_JOIN = `// fork-join probe
phase('准备')
const a = await agent({ prompt: 'p1', name: 'alpha' })
const [c, d] = await Promise.all([
  agent({ prompt: 'p3', name: 'charlie', model: 'faux/faux-1-b' }),
  agent({ prompt: 'p4', name: 'delta', model: 'faux/faux-1-c' }),
])
const sum = await agent({ prompt: c.value + d.value, name: 'merger' })
const done = await effect('git.exec', { cmd: 'status' })
return [a, c, d, sum, done]
`;

describe("parseWorkflowDag · workflow2 蓝图（agent + effect 节点）", () => {
  it("agent 直呼与 effect 直呼都产节点：kind/坐标/名字三元组正确，effect 名取第一实参字面量", () => {
    const source = `const a = await agent({ prompt: 'p', name: 'alpha' })
const e = await effect('git.exec', { cmd: 'status' })
return [a, e]
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dag.nodes.map((n) => n.kind)).toEqual(["agent", "effect"]);
    expect(result.dag.nodes.map((n) => n.id)).toEqual([
      expect.stringMatching(/^agent-L1-C\d+$/),
      expect.stringMatching(/^effect-L2-C\d+$/),
    ]);
    const [agentNode, effectNode] = result.dag.nodes;
    expect(agentNode?.label).toBe("alpha");
    expect(agentNode?.templateName).toBe("alpha");
    expect(agentNode?.matchPattern).toBe("^alpha$");
    expect(effectNode?.label).toBe("git.exec");
    expect(effectNode?.templateName).toBe("git.exec");
    expect(effectNode?.matchPattern).toBe("^git\\.exec$");
    expect(agentNode?.line).toBe(1);
    expect(effectNode?.line).toBe(2);
    expect(agentNode?.col).toBeGreaterThan(0);
    // callee 起始列 + 1：与 worker 栈帧同基（列零偏移实证的静态侧锚）
    const line1 = source.split("\n")[0] ?? "";
    expect(agentNode?.col).toBe(line1.indexOf("agent") + 1);
  });

  it("纯 effect 脚本也有静态骨架（用户痛点形态：git.exec 等 effect 链）", () => {
    const source = `phase('构建')
await effect('a.check', {})
await effect('b.build', {})
return 1
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dag.nodes.map((n) => n.kind)).toEqual(["effect", "effect"]);
    expect(result.dag.edges).toHaveLength(1);
    expect(result.dag.edges[0].kind).toBe("sequence");
  });

  it("并行分叉汇合：Promise.all 成员进 parallelGroups，成员间无 sequence 边，汇合节点收 dataflow 边", () => {
    const result = parseWorkflowDag(FORK_JOIN);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { nodes, edges, parallelGroups } = result.dag;
    const byLabel = new Map(nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("charlie")).toBeDefined();
    expect(byLabel.get("delta")).toBeDefined();
    expect(byLabel.get("merger")).toBeDefined();
    // 分叉成员成组（Promise.all 数组字面量成员）
    expect(parallelGroups).toHaveLength(1);
    const groupIds = new Set(parallelGroups[0]);
    expect(groupIds.has(byLabel.get("charlie")?.id ?? "")).toBe(true);
    expect(groupIds.has(byLabel.get("delta")?.id ?? "")).toBe(true);
    // 成员间无顺序边（并行无序）
    const memberPairs = edges.filter(
      (e) => groupIds.has(e.from) && groupIds.has(e.to),
    );
    expect(memberPairs).toHaveLength(0);
    // 语句级分叉补边：语句前驱（alpha）→ 每个成员都有入边（相邻对只连首个成员，
    // 不补边则单分叉扇出画布上缺一条入边，D-C 总线收编 ≥2 条成族也结构性无法成族）
    const fromAlpha = edges.filter((e) => e.from === byLabel.get("alpha")?.id);
    expect(fromAlpha.map((e) => e.to).sort()).toEqual(
      [byLabel.get("charlie")?.id ?? "", byLabel.get("delta")?.id ?? ""].sort(),
    );
    // 汇合：c/d 的绑定被 merger 实参引用 → dataflow 边（合并后仍为 dataflow，非 sequence 假边；
    // 语句级汇合补边产 sequence 候选，dedupe dataflow 优先级更高）
    const intoMerger = edges.filter((e) => e.to === byLabel.get("merger")?.id);
    expect(intoMerger.length).toBeGreaterThanOrEqual(2);
    expect(intoMerger.every((e) => e.kind === "dataflow")).toBe(true);
  });

  it("Promise.all 汇合补边：成员无绑定引用时后继仍从每个成员收 sequence 边（汇合不丢）", () => {
    const source = `phase('跑')
const [x, y] = await Promise.all([
  agent({ prompt: 'p', name: 'x1' }),
  agent({ prompt: 'p', name: 'y1' }),
])
const done = await effect('time.now', {})
return done
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byLabel = new Map(result.dag.nodes.map((n) => [n.label, n] as const));
    // x/y 无绑定被后继引用（后继无实参引用）→ 语句级汇合补边保证两条入边都在
    const intoDone = result.dag.edges.filter((e) => e.to === byLabel.get("time.now")?.id);
    expect(intoDone.map((e) => e.from).sort()).toEqual(
      [byLabel.get("x1")?.id ?? "", byLabel.get("y1")?.id ?? ""].sort(),
    );
    expect(intoDone.every((e) => e.kind === "sequence")).toBe(true);
  });

  it("循环体内多次调用同一调用点仍是一个节点（运行多次只增加挂接实例）", () => {
    const source = `for (const item of items) {
  const r = await agent({ prompt: item, name: 'worker' })
  results.push(r)
}
return results
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dag.nodes).toHaveLength(1);
    // 循环携带上下文：不产跨点边（宁缺勿错），节点如实入图
    expect(result.dag.edges).toHaveLength(0);
  });

  it("条件分支：进入 then/else 臂首各连 conditional（谓词随边），互斥两臂之间无边", () => {
    const source = `phase('运行')
const a = await agent({ prompt: 'p', name: 'gate' })
if (cond) {
  const b = await agent({ prompt: 'p', name: 'left' })
} else {
  const c = await agent({ prompt: 'p', name: 'right' })
}
const z = await agent({ prompt: 'p', name: 'after' })
return [a, z]
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byLabel = new Map(result.dag.nodes.map((n) => [n.label, n] as const));
    const conditional = result.dag.edges.filter((e) => e.kind === "conditional");
    // if/else 两臂首点各有条件入边（then 谓词 cond，else 谓词 !(cond)），两臂尾各自汇聚到 after
    expect(conditional).toHaveLength(2);
    expect(conditional.every((e) => e.from === byLabel.get("gate")?.id)).toBe(true);
    expect(new Set(conditional.map((e) => e.to))).toEqual(new Set([byLabel.get("left")?.id, byLabel.get("right")?.id]));
    expect(conditional.some((e) => e.predicate === "cond")).toBe(true);
    expect(conditional.some((e) => e.predicate?.includes("!") && e.predicate.includes("cond"))).toBe(true);
    expect(pairsOf(result.dag)).toContain("left->after:sequence");
    expect(pairsOf(result.dag)).toContain("right->after:sequence");
    const labelOf = (id: string | undefined): string | undefined =>
      result.dag.nodes.find((n) => n.id === id)?.label;
    // 互斥臂之间无边（left→right / right→left 均不存在）
    expect(result.dag.edges.some((e) => labelOf(e.from) === "left" && labelOf(e.to) === "right")).toBe(false);
    expect(result.dag.edges.some((e) => labelOf(e.from) === "right" && labelOf(e.to) === "left")).toBe(false);
  });

  it("phase 归属：字面量词法归属 single；metaPhases 声明序为分区骨架", () => {
    const source = `/* @pi-meta
name: probe
phases: [Review, Aggregate]
*/
phase('Review')
const a = await agent({ prompt: 'p', name: 'r1' })
phase('Aggregate')
const b = await agent({ prompt: 'p', name: 'm1' })
return [a, b]
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dag.phases.map((p) => p.name)).toEqual(["Review", "Aggregate"]);
    const byLabel = new Map(result.dag.nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("r1")?.phase).toBe("Review");
    expect(byLabel.get("r1")?.phaseCertainty).toBe("single");
    expect(byLabel.get("m1")?.phase).toBe("Aggregate");
  });

  it("helper 体内直呼归 helper 调用点承载（实现点帧沿链外挂到调用点节点）", () => {
    const source = `const helper = async (label) => {
  return agent({ prompt: 'p', name: label })
}
const x = await helper('worker-1')
const y = await helper('worker-2')
return [x, y]
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 两个 helper 调用点各成一节点；helper 体内的实现点（line 2）不单独成节点
    expect(result.dag.nodes).toHaveLength(2);
    expect(result.dag.nodes.every((n) => n.kind === "agent")).toBe(true);
    expect(result.dag.nodes.map((n) => n.line)).toEqual([
      lineOf(source, "await helper('worker-1')"),
      lineOf(source, "await helper('worker-2')"),
    ]);
  });

  it("方言违规归 unsupported（agent 作值传递 → 派发不可见，不产半个 DAG）", () => {
    const source = `const x = agent
return x
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(false);
    if (result.ok || result.code !== "unsupported") throw new Error(`expected unsupported, got ${JSON.stringify(result).slice(0, 120)}`);
    expect(result.findings.some((f) => f.ruleId === "R-A")).toBe(true);
  });

  it("acorn 语法错归 parse_failed；零派发点脚本产空 nodes（渲染层空画布不报错）", () => {
    expect(parseWorkflowDag("const = ;").ok).toBe(false);
    const gate = parseWorkflowDag("return $ARGS.count");
    if (!gate.ok) throw new Error(`expected ok, got ${gate.code}`);
    expect(gate.dag.nodes).toHaveLength(0);
  });

  it("parseStaticDag：非字符串/空串/解析失败如实 undefined（视图回落列表判据）", () => {
    expect(parseStaticDag(undefined)).toBeUndefined();
    expect(parseStaticDag("")).toBeUndefined();
    expect(parseStaticDag("const = ;")).toBeUndefined();
    expect(parseStaticDag(FORK_JOIN)).toBeDefined();
  });
});

describe("parseWorkflowDag · 帧坐标对拍锚（acorn callee 列 + 1 = 栈帧列）", () => {
  it("多行缩进与嵌套调用点的 col 均为 callee 起始 0-based 列 + 1", () => {
    const source = `phase('准备')
const a = await agent({ prompt: 'p1', name: 'alpha' })
if (x) {
  const b = await effect('git.exec', {})
}
return a
`;
    const result = parseWorkflowDag(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lines = source.split("\n");
    const agentNode = result.dag.nodes.find((n) => n.kind === "agent");
    const effectNode = result.dag.nodes.find((n) => n.kind === "effect");
    expect(agentNode?.col).toBe(lines[1]?.indexOf("agent") + 1);
    expect(effectNode?.col).toBe(lines[3]?.indexOf("effect") + 1);
    expect(agentNode?.line).toBe(2);
    expect(effectNode?.line).toBe(4);
  });
});

/** 测试辅助：label 对边集（按 kind+predicate 规范化便于精确集合断言）。 */
function pairsOf(dag: { nodes: Array<{ id: string; label?: string }>; edges: Array<{ from: string; to: string; kind: string; predicate?: string }> }): string[] {
  const label = (id: string): string => dag.nodes.find((n) => n.id === id)?.label ?? id;
  return dag.edges.map((e) => `${label(e.from)}->${label(e.to)}:${e.kind}`).sort();
}

describe("parseWorkflowDag · P1-1 分支拓扑边（then/else/join 精确边集与终止语句）", () => {
  it("无 else 的 if：pre→then首 conditional、then尾→join sequence、补 pre→join conditional 跳过边", () => {
    const source = `phase("Main")
const a = await agent({ name: "pre", prompt: "1" })
if ($ARGS.flag) {
  await agent({ name: "opt", prompt: "2" })
}
const b = await agent({ name: "post", prompt: "3" })
return [a, b]
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(pairsOf(r.dag)).toEqual(["opt->post:sequence", "pre->opt:conditional", "pre->post:conditional"]);
    const skip = r.dag.edges.find((e) => e.kind === "conditional" && r.dag.nodes.find((n) => n.id === e.to)?.label === "post");
    expect(skip?.predicate).toContain("flag");
    expect(skip?.predicate).toContain("!");
  });

  it("if/else 两臂节点数不对称（2 then + 1 else）：else 首有入边、两臂尾均达 join，无跨臂假边", () => {
    const source = `phase("Main")
await agent({ name: "pre", prompt: "1" })
if ($ARGS.flag) {
  await agent({ name: "then1", prompt: "2" })
  await agent({ name: "then2", prompt: "3" })
} else {
  await agent({ name: "else1", prompt: "4" })
}
await agent({ name: "post", prompt: "5" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(pairsOf(r.dag)).toEqual([
      "else1->post:sequence",
      "pre->else1:conditional",
      "pre->then1:conditional",
      "then1->then2:sequence",
      "then2->post:sequence",
    ]);
    const elseEdge = r.dag.edges.find((e) => r.dag.nodes.find((n) => n.id === e.to)?.label === "else1");
    expect(elseEdge?.kind).toBe("conditional");
    expect(elseEdge?.predicate).toContain("flag");
  });

  it("早返回守卫 return / throw：不产臂尾到 join 的假 sequence，补 pre→join 条件边", () => {
    for (const term of ["return 0", "throw new Error('stop')"]) {
      const source = `phase("Main")
await agent({ name: "start", prompt: "1" })
if ($ARGS.stop) {
  await agent({ name: "cleanup", prompt: "2" })
  ${term}
}
await agent({ name: "mainWork", prompt: "3" })
`;
      const r = parseWorkflowDag(source);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(pairsOf(r.dag)).toEqual(["start->cleanup:conditional", "start->mainWork:conditional"]);
    }
  });

  it("return agent(...) 的调用点语句终止控制流：其后无 sequence 出边", () => {
    const source = `const a = await agent({ name: "a", prompt: "1" })
if ($ARGS.stop) {
  return await agent({ name: "ret", prompt: "2" })
}
const c = await agent({ name: "c", prompt: "3" })
return [a, c]
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const outgoingRet = r.dag.edges.filter((e) => r.dag.nodes.find((n) => n.id === e.from)?.label === "ret");
    expect(outgoingRet).toHaveLength(0);
    expect(pairsOf(r.dag)).toContain("a->ret:conditional");
    expect(pairsOf(r.dag)).toContain("a->c:conditional");
  });

  it("终止性 if/else（两臂均 return/throw）：分支整体不落入下游，无死代码假边", () => {
    const source = `await agent({ name: "start", prompt: "1" })
if ($ARGS.stop) {
  await agent({ name: "t", prompt: "2" })
  return 1
} else {
  await agent({ name: "e", prompt: "3" })
  throw new Error("x")
}
await agent({ name: "unreached", prompt: "4" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(pairsOf(r.dag)).toEqual(["start->e:conditional", "start->t:conditional"]);
  });

  it("嵌套 if：pre→deep 谓词包含内外层条件，分支边全局去重", () => {
    const source = `await agent({ name: "pre", prompt: "1" })
if (outerCond) {
  if (innerCond) {
    await agent({ name: "deep", prompt: "2" })
  }
}
await agent({ name: "post", prompt: "3" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const deepEdge = r.dag.edges.find((e) => r.dag.nodes.find((n) => n.id === e.to)?.label === "deep");
    expect(deepEdge?.kind).toBe("conditional");
    expect(deepEdge?.predicate).toContain("innerCond");
    expect(deepEdge?.predicate).toContain("outerCond");
    expect(r.dag.edges.length).toBe(new Set(r.dag.edges.map((e) => `${e.from}${e.to}${e.kind}`)).size);
    expect(pairsOf(r.dag)).toContain("deep->post:sequence");
  });

  it("分支内 Promise.all 混合：臂内并行成员无 sequence 且各自扇出/汇聚到臂内下游", () => {
    const source = `phase("P")
await agent({ name: "pre", prompt: "0" })
if (flag) {
  const [a1, a2] = await Promise.all([
    agent({ name: "a1", prompt: "1" }),
    agent({ name: "a2", prompt: "2" }),
  ])
  await agent({ name: "inJoin", prompt: a1.value + a2.value })
} else {
  await agent({ name: "b1", prompt: "3" })
}
await agent({ name: "post", prompt: "4" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const pairList = pairsOf(r.dag);
    expect(pairList).not.toContain("a1->a2:sequence");
    expect(pairList).not.toContain("a2->a1:sequence");
    expect(pairList).not.toContain("inJoin->b1:sequence");
    expect(pairList).not.toContain("a2->b1:sequence");
    expect(pairList).toContain("inJoin->post:sequence");
    expect(pairList).toContain("b1->post:sequence");
    const idOf = (label: string): string => r.dag.nodes.find((n) => n.label === label)?.id ?? "";
    const targetsOf = (label: string): string[] => r.dag.edges.filter((e) => e.from === idOf(label)).map((e) => e.to).sort();
    expect(targetsOf("pre")).toEqual([idOf("a1"), idOf("a2"), idOf("b1")].sort());
    expect(r.dag.edges.filter((e) => e.to === idOf("inJoin")).map((e) => e.from).sort()).toEqual([idOf("a1"), idOf("a2")].sort());
  });
});

describe("parseWorkflowDag · P1-2 Promise.allSettled 并行跨度", () => {
  it("allSettled 成员进 parallelGroups、成员间无 sequence、有扇出汇聚边与 dataflow 边", () => {
    const source = `phase("Main")
const pre = await agent({ name: "pre", prompt: "1" })
const [r1, r2] = await Promise.allSettled([
  agent({ name: "p1", prompt: "2" }),
  agent({ name: "p2", prompt: "3" }),
])
const post = await agent({ name: "post", prompt: r1.status })
return [pre, r2, post]
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const idOf = (label: string): string => r.dag.nodes.find((n) => n.label === label)?.id ?? "";
    expect(r.dag.parallelGroups.some((g) => g.includes(idOf("p1")) && g.includes(idOf("p2")))).toBe(true);
    expect(pairsOf(r.dag)).not.toContain("p1->p2:sequence");
    expect(pairsOf(r.dag)).not.toContain("p2->p1:sequence");
    const fromPre = r.dag.edges.filter((e) => e.from === idOf("pre")).map((e) => e.to).sort();
    expect(fromPre).toEqual([idOf("p1"), idOf("p2")].sort());
    const intoPost = r.dag.edges.filter((e) => e.to === idOf("post"));
    expect(intoPost.map((e) => e.from).sort()).toEqual([idOf("p1"), idOf("p2")].sort());
    expect(intoPost.some((e) => e.kind === "dataflow")).toBe(true);
  });
});

describe("parseWorkflowDag · P2-2 分支内 phase() 的 sound-or-multi 归属", () => {
  it("if/else 两臂各自 phase()：臂内后续为 single 本臂阶段，分支外 post 为 multi 含两臂阶段", () => {
    const source = `phase("Init")
await agent({ name: "pre", prompt: "1" })
if ($ARGS.x) {
  phase("BranchA")
  await agent({ name: "inA", prompt: "2" })
} else {
  phase("BranchB")
  await agent({ name: "inB", prompt: "3" })
}
await agent({ name: "post", prompt: "4" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const byLabel = new Map(r.dag.nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("inA")?.phaseCertainty).toBe("single");
    expect(byLabel.get("inA")?.possiblePhases).toEqual(["BranchA"]);
    expect(byLabel.get("inB")?.phaseCertainty).toBe("single");
    expect(byLabel.get("inB")?.possiblePhases).toEqual(["BranchB"]);
    expect(byLabel.get("post")?.phaseCertainty).toBe("multi");
    expect(byLabel.get("post")?.possiblePhases).toEqual(expect.arrayContaining(["BranchA", "BranchB"]));
  });

  it("无 else 条件 phase()：下游可能走未设该阶段的路径 → multi 而非 single PB", () => {
    const source = `if (flag) { phase("PB") }
await agent({ name: "after", prompt: "1" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = r.dag.nodes.find((n) => n.label === "after");
    expect(after?.phaseCertainty).toBe("multi");
    expect(after?.possiblePhases).toContain("PB");
  });

  it("分支后无条件 phase() 重置词法阶段：下游恢复 single", () => {
    const source = `if (flag) { phase("PB") }
phase("PC")
await agent({ name: "after", prompt: "1" })
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = r.dag.nodes.find((n) => n.label === "after");
    expect(after?.phaseCertainty).toBe("single");
    expect(after?.possiblePhases).toEqual(["PC"]);
  });
});

describe("parseWorkflowDag · P2-5 helper 调用点名字模板与内层 agent opts.name 同源", () => {
  it("helper 内层固定 name：matchPattern 用内层名模板而非第一实参字面量", () => {
    const source = `async function runReview(topic) {
  return await agent({ name: "reviewer", prompt: topic })
}
phase("Review")
const a = await runReview("auth module")
return a
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.dag.nodes).toHaveLength(1);
    const n = r.dag.nodes[0];
    expect(n?.matchPattern).toBe("^reviewer$");
    expect(n?.templateName).toBe("reviewer");
    expect(n?.label).toBe("reviewer");
  });

  it("helper 内层模板含形参：简单字面实参代入生成精确正则，变量实参生成变量段正则", () => {
    const source = `async function runOne(topic) {
  return await agent({ name: "worker-" + topic, prompt: topic })
}
const x = await runOne("auth")
const y = runOne(otherVar)
return [x, y]
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const byLabel = new Map(r.dag.nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("worker-auth")?.matchPattern).toBe("^worker-auth$");
    const wild = r.dag.nodes.find((n) => n.matchPattern === "^worker-.*$");
    expect(wild).toBeDefined();
    expect(wild?.templateName).toContain("worker-");
    expect(wild?.label).not.toBe("t");
  });

  it("const 箭头 helper 无字面 name（形参未传名/多分支不同 name）→ matchPattern 空串保守不匹配一切", () => {
    const source = `const multi = async (flag) => {
  if (flag) return agent({ name: "alpha", prompt: "a" })
  return agent({ name: "beta", prompt: "b" })
}
await multi(true)
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.dag.nodes).toHaveLength(1);
    expect(r.dag.nodes[0]?.matchPattern).toBe("");
    expect(r.dag.nodes[0]?.label).toBe("multi");
  });
});

describe("parseWorkflowDag · P2-6 无 phase() 脚本 unphase 可见且产边/并行组", () => {
  it("无 phase() 的 pre → Promise.all([a1,a2]) → post 全部落 default 桶并产 sequence/扇出/汇聚边与 parallelGroups", () => {
    const source = `const pre = await agent({ name: "pre", prompt: "1" })
const [a1, a2] = await Promise.all([
  agent({ name: "a1", prompt: pre }),
  agent({ name: "a2", prompt: pre }),
])
const post = await agent({ name: "post", prompt: "end" })
return [a1, a2, post]
`;
    const r = parseWorkflowDag(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.dag.nodes.every((n) => n.phaseCertainty === "unphase")).toBe(true);
    expect(r.dag.nodes.every((n) => n.phase === "default")).toBe(true);
    const pairList = pairsOf(r.dag);
    expect(pairList).not.toContain("a1->a2:sequence");
    const idOf = (label: string): string => r.dag.nodes.find((n) => n.label === label)?.id ?? "";
    expect(r.dag.edges.filter((e) => e.from === idOf("pre")).map((e) => e.to).sort()).toEqual([idOf("a1"), idOf("a2")].sort());
    expect(r.dag.edges.filter((e) => e.to === idOf("post")).length).toBeGreaterThanOrEqual(2);
    expect(r.dag.parallelGroups.some((g) => g.includes(idOf("a1")) && g.includes(idOf("a2")))).toBe(true);
  });
});

// workflow-dag-parser 分支补测：名字模板 / helper 形参代入 / 条件臂边 / switch 接线 /
// 同语句多派发点的互斥与序列判定（纯解析逻辑，零运行时）。

function okDag(source: string) {
  const result = parseWorkflowDag(source);
  if (!result.ok) throw new Error(`unexpected parse_failed: ${result.message}`);
  return result.dag;
}

describe("节点名字解析分支", () => {
  it("opts 无 name 键 → objectPropValue 落空 → 通配名 '*'（matchPattern ^.*$）", () => {
    const dag = okDag(`await agent({ prompt: 'p' })`);
    expect(dag.nodes[0]?.label).toBe("*");
    expect(dag.nodes[0]?.templateName).toBe("*");
    expect(dag.nodes[0]?.matchPattern).toBe("^.*$");
  });

  it("name 为带表达式模板 → 字面段 + 变量段（锚定 .* 段）", () => {
    const dag = okDag("await agent({ prompt: 'p', name: `pre-${x}` })");
    expect(dag.nodes[0]?.templateName).toContain("pre-");
    expect(dag.nodes[0]?.matchPattern).toMatch(/^\^pre-\.\*\$/);
  });

  it("agent 双实参形态：第一实参非对象、第二实参对象 → 名字取第二实参对象键", () => {
    const dag = okDag(`await agent('positional', { prompt: 'p', name: 'obj-name' })`);
    expect(dag.nodes[0]?.label).toBe("obj-name");
    expect(dag.nodes[0]?.templateName).toBe("obj-name");
    // 连字符不在正则转义类内，原样保留
    expect(dag.nodes[0]?.matchPattern).toBe("^obj-name$");
  });
});

describe("派发 helper 形参代入", () => {
  it("AssignmentPattern 形参：实参在场取实参；缺席取默认表达式（名字字面段随之变化）", () => {
    const dag = okDag(`
function reviewer(label = 'fallback') {
  agent({ prompt: label, name: label })
}
await reviewer('primary')
await reviewer()
`);
    const byLabel = new Map(dag.nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("primary")).toBeDefined();
    expect(byLabel.get("fallback")).toBeDefined();
    expect(byLabel.get("primary")?.matchPattern).toBe("^primary$");
    expect(byLabel.get("fallback")?.matchPattern).toBe("^fallback$");
  });

  it("模板名内形参标识符静态代入（substituteParamRefs 展开调用实参）", () => {
    const dag = okDag(`
function reviewer(p) {
  agent({ prompt: p, name: \`review-\${p}\` })
}
await reviewer('sec')
`);
    const node = dag.nodes[0];
    // 字面段代入保留（review- 前缀来自代入后的模板编译），表达式段恒为变量段
    expect(node?.templateName).toContain("review-");
    expect(node?.matchPattern).toBe("^review-.*$");
  });

  it("helper 调用缺内层 name 对象 → fallback 通配名", () => {
    const dag = okDag(`
function bare() {
  agent({ prompt: 'p' })
}
await bare('x')
`);
    // fallback label = helper 名，模板通配
    expect(dag.nodes[0]?.label).toBe("bare");
    expect(dag.nodes[0]?.templateName).toBe("*");
  });
});

describe("绑定形态分支", () => {
  it("ObjectPattern 解构绑定（const { a } = await agent(...)）→ 非 Identifier/ArrayPattern → 不登记", () => {
    const dag = okDag(`
const { a } = await agent({ prompt: 'p', name: 'src' })
const b = await agent({ prompt: a?.x ?? 'q', name: 'dst' })
`);
    expect(dag.nodes).toHaveLength(2);
    // 解构绑定不产绑定表 → dst 对 src 无 dataflow 边（语句级 sequence 兜底仍在）
    const dataflow = dag.edges.filter((e) => e.kind === "dataflow");
    expect(dataflow).toHaveLength(0);
  });

  it("非派发绑定（const y = compute()）→ 绑定目标缺席，不产边不炸", () => {
    const dag = okDag(`
const y = compute()
const z = await agent({ prompt: 'p', name: 'n' })
`);
    expect(dag.nodes).toHaveLength(1);
  });

  it("模板引用绑定（含成员访问）→ dataflow 边（collectIdentifierRefs 递归展开）", () => {
    const dag = okDag(`
const a = await agent({ prompt: 'p', name: 'alpha' })
const b = await agent({ prompt: \`pre-\${a.id}\`, name: 'beta' })
`);
    const alphaId = dag.nodes.find((n) => n.label === "alpha")?.id;
    const betaId = dag.nodes.find((n) => n.label === "beta")?.id;
    const dataflow = dag.edges.filter((e) => e.kind === "dataflow");
    expect(dataflow.some((e) => e.from === alphaId && e.to === betaId)).toBe(true);
  });
});

describe("控制流接线分支", () => {
  it("else 臂派发：两臂互斥不产交叉边，各自汇入后继（互斥跳过 sequence 候选）", () => {
    const dag = okDag(`
if (cond) {
  await agent({ prompt: 'p', name: 'then-a' })
} else {
  await agent({ prompt: 'q', name: 'else-b' })
}
const after = await agent({ prompt: 'r', name: 'after' })
`);
    const thenId = dag.nodes.find((n) => n.label === "then-a")?.id;
    const elseId = dag.nodes.find((n) => n.label === "else-b")?.id;
    const afterId = dag.nodes.find((n) => n.label === "after")?.id;
    // then/else 互斥：二者之间无边
    const cross = dag.edges.filter(
      (e) => (e.from === thenId && e.to === elseId) || (e.from === elseId && e.to === thenId),
    );
    expect(cross).toHaveLength(0);
    // 两臂各自可达 after
    const froms = dag.edges.filter((e) => e.to === afterId).map((e) => e.from);
    expect(froms).toContain(thenId);
    expect(froms).toContain(elseId);
  });

  it("块语句臂（if 带 brace）→ wireList 内层接线（入口与汇出保持）", () => {
    const dag = okDag(`
const before = await agent({ prompt: 'p', name: 'before' })
if (cond) {
  await agent({ prompt: 'q', name: 'in-block' })
}
const after = await agent({ prompt: 'r', name: 'after' })
`);
    const inBlock = dag.nodes.find((n) => n.label === "in-block")?.id;
    const afterId = dag.nodes.find((n) => n.label === "after")?.id;
    const intoAfter = dag.edges.filter((e) => e.to === afterId);
    expect(intoAfter.map((e) => e.from)).toContain(inBlock);
  });

  it("switch 语句：各 case 末尾汇入后继（case 接线）", () => {
    const dag = okDag(`
switch (v) {
  case 1:
    await agent({ prompt: 'p', name: 'case-a' })
    break
  case 2:
    await agent({ prompt: 'q', name: 'case-b' })
    break
}
const after = await agent({ prompt: 'r', name: 'after' })
`);
    const afterId = dag.nodes.find((n) => n.label === "after")?.id;
    const into = dag.edges.filter((e) => e.to === afterId).map((e) => e.from);
    const caseIds = dag.nodes.filter((n) => n.label?.startsWith("case-") === true).map((n) => n.id);
    for (const id of caseIds) expect(into).toContain(id);
  });

  it("无大括号循环体（stmtListOf 默认分支 [node]）→ 派发成图；循环携带边被过滤", () => {
    const dag = okDag(`
while (cond) agent({ prompt: 'p', name: 'looped' })
const after = await agent({ prompt: 'q', name: 'after' })
`);
    expect(dag.nodes.map((n) => n.label)).toEqual(["looped", "after"]);
    // 循环携带上下文的边不可靠 → 全部过滤
    expect(dag.edges).toHaveLength(0);
  });

  it("同语句两派发点（非互斥非并行）→ 语句内 sequence 候选边", () => {
    const dag = okDag(`wrap(agent({ prompt: 'p', name: 's1' }), agent({ prompt: 'q', name: 's2' }))`);
    const s1 = dag.nodes.find((n) => n.label === "s1")?.id;
    const s2 = dag.nodes.find((n) => n.label === "s2")?.id;
    const seq = dag.edges.filter((e) => e.from === s1 && e.to === s2 && e.kind === "sequence");
    expect(seq).toHaveLength(1);
  });
});

// ── 实例归属投影（attributeInstances；自 renderer instance-model 迁入的匹配语义回归 + view-ready wire 形态锁定）──

describe("attributeInstances · 实例归属投影（view-ready wire 形态）", () => {
  function stepView(stepIndex: number, overrides: Partial<WorkflowStepView> = {}): WorkflowStepView {
    return {
      stepIndex,
      kind: "agent",
      attempt: 1,
      name: `step-${stepIndex}`,
      inputHash: `h-${stepIndex}`,
      status: "done",
      startedAt: 1000 + stepIndex,
      model: { provider: "p", modelId: "m" },
      ...overrides,
    };
  }

  it("multi 节点含 phase=undefined 实例：挂接键恰覆盖全部实例（零丢失零重复；wire 键 = stepIndex:attempt）", () => {
    const node: WorkflowDagNode = {
      id: "agent-L2-C10", kind: "agent", templateName: "w", matchPattern: "^w$", phase: "default",
      line: 2, col: 10, phaseCertainty: "multi", possiblePhases: ["P1", "P2"],
    };
    const dag: WorkflowStaticDag = {
      nodes: [node], edges: [], phases: [{ name: "P1", order: 0 }, { name: "P2", order: 1 }], parallelGroups: [],
    };
    const steps = [
      stepView(0, { phase: "P1", dispatchChain: [{ line: 2, column: 10 }] }),
      stepView(1, { phase: undefined, dispatchChain: [{ line: 2, column: 10 }] }),
      stepView(2, { phase: "P2", dispatchChain: [{ line: 2, column: 10 }] }),
    ];
    const attr = attributeInstances(dag, steps);
    const attached = Object.entries(attr.byNode).flatMap(([, keys]) => keys).sort();
    expect(attached).toEqual(["0:1", "1:1", "2:1"]);
  });

  it("runtime 派生节点混合 undefined 与已知 phase：派生节点入库、无实例丢失（穷举多组 phase 组合）", () => {
    const combos: Array<Array<string | undefined>> = [
      [undefined], ["A"], [undefined, "A"], ["A", undefined, "A"], ["A", "B", undefined], [undefined, undefined],
    ];
    for (const phases of combos) {
      const steps = phases.map((ph, i) => stepView(i, {
        phase: ph, dispatchChain: [{ line: 50, column: 7 }],
      }));
      const dag: WorkflowStaticDag = { nodes: [], edges: [], phases: [], parallelGroups: [] };
      const attr = attributeInstances(dag, steps);
      const attached = Object.values(attr.byNode).flat();
      expect(attached.length, `phases=${JSON.stringify(phases)} 总数守恒`).toBe(steps.length);
      expect(new Set(attached).size).toBe(steps.length);
      expect(attr.derivedNodes.map((n) => n.id)).toEqual(["rt-L50-C7"]);
    }
  });

  it("matchPattern 空串节点在 legacy 匹配中跳过（不匹配一切），非空模板正常命中；unmatched 键引用步骤", () => {
    const emptyNode: WorkflowDagNode = { id: "agent-L1-C1", kind: "agent", templateName: "*", matchPattern: "", phase: "P", line: 1, col: 1 };
    const realNode: WorkflowDagNode = { id: "agent-L2-C1", kind: "agent", templateName: "real", matchPattern: "^real$", phase: "P", line: 2, col: 1 };
    const dag: WorkflowStaticDag = { nodes: [emptyNode, realNode], edges: [], phases: [], parallelGroups: [] };
    const attr = attributeInstances(dag, [
      stepView(0, { name: "real", phase: "P" }),
      stepView(1, { name: "unrelated", phase: "P" }),
    ]);
    expect(attr.byNode[realNode.id]).toEqual(["0:1"]);
    expect(attr.byNode[emptyNode.id]).toBeUndefined();
    expect(attr.unmatched.map((u) => u.stepKey)).toEqual(["1:1"]);
    expect(attr.unmatched[0]?.hitCount).toBe(0);
  });

  it("helper 内层固定 name：legacy 匹配落到 helper 调用点节点而非派生桶（无 dispatchChain 模拟 Bun 宿主）", () => {
    const source = `phase("Review")
async function runReview(topic) {
  return await agent({ name: "reviewer", prompt: topic })
}
const a = await runReview("auth module")
return a
`;
    const parsed = parseWorkflowDag(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const attr = attributeInstances(parsed.dag, [stepView(0, { name: "reviewer", phase: "Review" })]);
    const helperNode = parsed.dag.nodes[0];
    expect(attr.byNode[helperNode.id]).toEqual(["0:1"]);
    expect(attr.derivedNodes).toHaveLength(0);
    expect(attr.unmatched).toHaveLength(0);
  });

  it("helper 内层 name 带形参拼接且实参非字面量：变量段 matchPattern 命中运行时 step.name", () => {
    const source = `phase("Review")
async function runOne(topic) {
  return await agent({ name: "worker-" + topic, prompt: topic })
}
const t = $ARGS.topic
const a = await runOne(t)
return a
`;
    const parsed = parseWorkflowDag(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const attr = attributeInstances(parsed.dag, [stepView(0, { name: "worker-auth", phase: "Review" })]);
    expect(attr.byNode[parsed.dag.nodes[0]?.id ?? ""]).toEqual(["0:1"]);
    expect(attr.derivedNodes).toHaveLength(0);
  });
});

// ── MF 嵌套委托 helper（不动点传递闭包）与 effect helper kind 策略 ──

describe("parseWorkflowDag · 嵌套委托 helper（不动点传递闭包）", () => {
  it("外层 helper（委托内层 helper）顶层调用点成节点：体内对内层 helper 的调用不成节点，模板沿委托链代入", () => {
    const source = `phase("Review")
async function base(topic) {
  return await agent({ name: "worker-" + topic, prompt: topic })
}
async function outerA(t) {
  return await base("a-" + t)
}
async function outerB(t) {
  return await base("b-" + t)
}
const r1 = await outerA("x")
const r2 = await outerB("y")
return [r1, r2]
`;
    const dag = okDag(source);
    // 两个顶层 helper 调用点各成一节点；base 在 outerA/outerB 体内的调用点（实现点）不成节点
    expect(dag.nodes).toHaveLength(2);
    expect(dag.nodes.map((n) => n.line)).toEqual([
      lineOf(source, "await outerA(\"x\")"),
      lineOf(source, "await outerB(\"y\")"),
    ]);
    // 名字模板 = 沿委托链逐层代入后的内层 agent 名（worker-a-x / worker-b-y）
    const byTemplate = new Map(dag.nodes.map((n) => [n.templateName, n] as const));
    expect(byTemplate.get("worker-a-x")?.matchPattern).toBe("^worker-a-x$");
    expect(byTemplate.get("worker-b-y")?.matchPattern).toBe("^worker-b-y$");
    // 顶层顺序链：outerA 调用点 → outerB 调用点
    const seq = dag.edges.filter(
      (e) => e.kind === "sequence" && e.from === byTemplate.get("worker-a-x")?.id && e.to === byTemplate.get("worker-b-y")?.id,
    );
    expect(seq).toHaveLength(1);
  });

  it("外层 helper 调用点 Promise.all fan-out：成员进 parallelGroups，成员间无 sequence，前驱扇出汇聚保持", () => {
    const source = `async function base(topic) {
  return await agent({ name: "w-" + topic, prompt: topic })
}
async function outerA(t) {
  return await base("a-" + t)
}
async function outerB(t) {
  return await base("b-" + t)
}
phase("P")
const pre = await agent({ name: "pre", prompt: "0" })
const [x, y] = await Promise.all([outerA("1"), outerB("2")])
const post = await agent({ name: "post", prompt: x.value + y.value })
return [pre, x, y, post]
`;
    const dag = okDag(source);
    const labels = dag.nodes.map((n) => n.label ?? "");
    // 顶层可见节点：pre / outerA / outerB / post；outerA、outerB 体内的 base 调用不成节点
    expect(labels).toEqual(["pre", "w-a-1", "w-b-2", "post"]);
    const outerIds = dag.nodes.filter((n) => (n.label ?? "").startsWith("w-")).map((n) => n.id);
    // 并行组登记 + 成员间零顺序边
    expect(dag.parallelGroups).toHaveLength(1);
    expect([...dag.parallelGroups[0]].sort()).toEqual([...outerIds].sort());
    const memberSeq = dag.edges.filter(
      (e) => e.kind === "sequence" && outerIds.includes(e.from) && outerIds.includes(e.to),
    );
    expect(memberSeq).toHaveLength(0);
    // pre → 两成员扇出、两成员 → post 汇聚
    const preId = dag.nodes.find((n) => n.label === "pre")?.id;
    const postId = dag.nodes.find((n) => n.label === "post")?.id;
    for (const id of outerIds) {
      expect(dag.edges.some((e) => e.from === preId && e.to === id)).toBe(true);
      expect(dag.edges.some((e) => e.from === id && e.to === postId)).toBe(true);
    }
  });

  it("自递归/互递归（仅互调、无 agent/effect 直呼）不判 helper：不产节点不挂栈（闭包天然收敛）", () => {
    const source = `function ping(n) { return n <= 0 ? 0 : pong(n - 1) }
function pong(n) { return ping(n) }
const a = await agent({ name: "solo", prompt: "p" })
return [a, ping(3)]
`;
    const dag = okDag(source);
    expect(dag.nodes.map((n) => n.label)).toEqual(["solo"]);
  });
});

describe("parseWorkflowDag · effect helper kind 与 matchPattern（内层目标 kind 策略）", () => {
  it("纯 effect helper：节点 kind 'effect'、id effect 前缀、matchPattern 取 effect 第一实参模板", () => {
    const source = `phase("收尾")
async function runCheck(cmd) {
  return await effect("git." + cmd, {})
}
const a = await runCheck("status")
const b = await runCheck("diff")
return [a, b]
`;
    const dag = okDag(source);
    expect(dag.nodes).toHaveLength(2);
    const byLabel = new Map(dag.nodes.map((n) => [n.label, n] as const));
    expect(byLabel.get("git.status")?.kind).toBe("effect");
    expect(byLabel.get("git.status")?.id.startsWith("effect-L")).toBe(true);
    expect(byLabel.get("git.status")?.matchPattern).toBe("^git\\.status$");
    expect(byLabel.get("git.diff")?.kind).toBe("effect");
    expect(byLabel.get("git.diff")?.matchPattern).toBe("^git\\.diff$");
    // 两个调用点间顺序链保持
    expect(dag.edges.some((e) => e.kind === "sequence")).toBe(true);
  });

  it("纯 effect helper legacy 匹配：无 dispatchChain 的 effect 实例按名称模板挂到 kind 'effect' 节点", () => {
    const source = `async function runCheck(cmd) {
  return await effect("git." + cmd, {})
}
phase("收尾")
const a = await runCheck("status")
return a
`;
    const dag = okDag(source);
    const helperNode = dag.nodes[0];
    expect(helperNode?.kind).toBe("effect");
    const attr = attributeInstances(dag, [{
      stepIndex: 0,
      kind: "effect",
      attempt: 1,
      name: "git.status",
      inputHash: "h",
      status: "done",
      startedAt: 1,
      model: { provider: "p", modelId: "m" },
      phase: "收尾",
    }]);
    expect(attr.byNode[helperNode?.id ?? ""]).toEqual(["0:1"]);
    expect(attr.derivedNodes).toHaveLength(0);
  });

  it("effect helper 实参非字面量：变量段模板正则命中运行时 step.name（Bun legacy 主路径）", () => {
    const source = `async function runCheck(cmd) {
  return await effect("git." + cmd, {})
}
phase("收尾")
const c = $ARGS.cmd
const a = await runCheck(c)
return a
`;
    const dag = okDag(source);
    const n = dag.nodes[0];
    expect(n?.kind).toBe("effect");
    expect(n?.templateName).toBe("git.${…}");
    expect(n?.matchPattern).toBe("^git\\..*$");
    const attr = attributeInstances(dag, [{
      stepIndex: 0,
      kind: "effect",
      attempt: 1,
      name: "git.status",
      inputHash: "h",
      status: "done",
      startedAt: 1,
      model: { provider: "p", modelId: "m" },
      phase: "收尾",
    }]);
    expect(attr.byNode[n?.id ?? ""]).toEqual(["0:1"]);
    expect(attr.derivedNodes).toHaveLength(0);
  });

  it("混合 agent/effect 内层 helper：确定性策略 kind 'agent'，模板取 agent 族（不产半错图不 fail-fast）", () => {
    const source = `async function runBoth(topic) {
  const r = await agent({ name: "review-" + topic, prompt: topic })
  await effect("audit.log", {})
  return r
}
phase("P")
const a = await runBoth("auth")
return a
`;
    const dag = okDag(source);
    expect(dag.nodes).toHaveLength(1);
    const n = dag.nodes[0];
    expect(n?.kind).toBe("agent");
    expect(n?.templateName).toBe("review-auth");
    expect(n?.matchPattern).toBe("^review-auth$");
  });

  it("两层委托后 effect 直呼（outer→inner→effect）：kind 'effect' 沿链上推到最外层调用点", () => {
    const source = `async function inner(cmd) {
  return await effect("deploy." + cmd, {})
}
async function outer(cmd) {
  return await inner("canary-" + cmd)
}
phase("D")
const a = await outer("web")
return a
`;
    const dag = okDag(source);
    expect(dag.nodes).toHaveLength(1);
    const n = dag.nodes[0];
    expect(n?.kind).toBe("effect");
    expect(n?.id.startsWith("effect-L")).toBe(true);
    expect(n?.templateName).toBe("deploy.canary-web");
  });
});
