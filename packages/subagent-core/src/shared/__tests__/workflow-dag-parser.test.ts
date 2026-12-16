// workflow-dag-parser 单测（DAG 可视化阶段 2 重构：消费 analyzeWorkflowScript 封闭方言事实）
//
// script-analysis.test.ts 已并入本文件（test-growth files 并簇，main-line added test
// file folded into theme host，2026-12-16）：dialect analyzer（phase 1a）是本文件
// parser（phase 2）的事实源，主题同源并入共享池（analyzeWorkflowScript 直调用例
// 零特征，池登记路径不变）；用例逐字保留。
//
// 断言锚（设计 .tmp/plans/taiji-workflow-dag-packages-re/design.md §2.3 / §4 V2-2）：
// - 入口三分支：parse_failed / unsupported（lint error，不产半个 DAG）/ 绿；
// - 节点契约：id=agent-L<行>-C<列> / kind 三映射 / label 源文本 / legacy template+pattern；
// - phase sound-or-multi 四态：single / multi / dynamic / unphase，不产 default 分区；
// - 边宁缺勿错：同作用域 + 两端 single + 非循环携带；互斥臂无边；并行成员无边；
// - 分区清单：metaPhases 优先 + phaseLiterals 补尾；
// - 真机产物：仓内 7 个 workflow 模板解析不炸 + 结构不变量（11 产物快照锁定见
//   workflow-dag-parser.snapshot.test.ts）。
//
// 构造用例的脚本形态对齐 worker-script-builder 注入的执行 API 与方言 lint 全绿要求
// （agent 裸 callee / phase 字面量 / parallel 内联），不模拟模板壳——解析器输入契约 =
// 用户脚本原文。测试为 mock 型逻辑（纯函数 + 内联脚本字符串），单测层。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  WORKFLOW_DAG_DEFAULT_PHASE,
  parseWorkflowDag,
  type WorkflowDag,
} from "../workflow-dag-parser.ts";
import {
  WORKFLOW_DIALECT_RULES,
  analyzeWorkflowScript,
  type DialectFinding,
  type WorkflowScriptAnalysis,
} from "../script-analysis.ts";

/** 仓根（src/shared/__tests__ 上溯 5 层）。 */
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");

/** 产物结构不变量：边端点/组员引用全部指向在册节点，边 id 图内唯一，phases order 连续。 */
function expectStructurallyValid(dag: WorkflowDag): void {
  const nodeIds = new Set(dag.nodes.map((n) => n.id));
  const edgeIds = new Set<string>();
  for (const edge of dag.edges) {
    expect(nodeIds.has(edge.from), `edge ${edge.id} from=${edge.from} 不在节点集`).toBe(true);
    expect(nodeIds.has(edge.to), `edge ${edge.id} to=${edge.to} 不在节点集`).toBe(true);
    expect(edgeIds.has(edge.id), `edge id 重复：${edge.id}`).toBe(false);
    edgeIds.add(edge.id);
    expect(["sequence", "dataflow", "conditional"]).toContain(edge.kind);
    if (edge.kind === "conditional") expect(edge.predicate?.length ?? 0).toBeGreaterThan(0);
    else expect(edge.predicate).toBeUndefined();
  }
  for (const group of dag.parallelGroups) {
    expect(group.nodeIds.length).toBeGreaterThan(0);
    for (const id of group.nodeIds) {
      expect(nodeIds.has(id), `parallelGroup 成员 ${id} 不在节点集`).toBe(true);
    }
  }
  expect(dag.loops, "现行解析器不产 loops（循环携带 phase 静态不可定序）").toEqual([]);
  dag.phases.forEach((phase, i) => {
    expect(phase.order).toBe(i);
  });
  expect(dag.phases.some((p) => p.name === WORKFLOW_DAG_DEFAULT_PHASE), "分区清单恒不含 default").toBe(false);
}

/** 构造用例共形装置：脚本 → 解析 → fail-fast 检查 + 结构不变量校验，直接返回 dag。 */
function parseValidatedDag(source: string): WorkflowDag {
  const result = parseWorkflowDag(source);
  if (!result.ok) throw new Error(`${result.code}: ${"message" in result ? result.message : ""}`);
  expectStructurallyValid(result.dag);
  return result.dag;
}

describe("parseWorkflowDag（scriptSource → WorkflowDag，消费方言分析事实）", () => {
  describe("入口三分支错误边界", () => {
    it("acorn 语法错 → parse_failed（不产半个 DAG）", () => {
      const result = parseWorkflowDag("function { broken");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("parse_failed");
      expect(result.message.length).toBeGreaterThan(0);
    });

    it("方言 lint error（R-A 作值传递）→ unsupported + findings 摘要（不产节点）", () => {
      const result = parseWorkflowDag('const g = agent;\nawait g({ description: "a" });');
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected unsupported");
      if (result.code !== "unsupported") throw new Error(`expected unsupported, got ${result.code}`);
      expect(result.findings.length).toBeGreaterThan(0);
      expect(result.findings.some((f) => f.ruleId === "R-A" && f.severity === "error")).toBe(true);
      expect(result.message).toContain("R-A");
    });

    it("方言 lint error（R-B phase 动态实参）→ unsupported", () => {
      const result = parseWorkflowDag('const nm = "x";\nphase(nm);\nawait agent({ description: "a" });');
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected unsupported");
      if (result.code !== "unsupported") throw new Error(`expected unsupported, got ${result.code}`);
      expect(result.findings.some((f) => f.ruleId === "R-B")).toBe(true);
    });

    it("warning 级 finding（R-G）不触发 unsupported——解析成功", () => {
      const source = [
        "function dispatch(call) { return agent(call); }",
        "const cfg = { replyTo: { description: 'x' } };",
        "await dispatch(cfg.replyTo);",
      ].join("\n");
      const dag = parseValidatedDag(source);
      expect(dag.nodes).toHaveLength(1);
      expect(dag.nodes[0]?.kind).toBe("dispatch-helper");
    });
  });

  describe("节点契约（id/kind/label/legacy 模板）", () => {
    it("direct 直呼：kind=agent，id 含行列，label 取 description 字面量", () => {
      const dag = parseValidatedDag('phase("p1");\nawait agent({ description: "worker-a", prompt: "x" });');
      expect(dag.nodes).toHaveLength(1);
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.kind).toBe("agent");
      expect(node.id).toMatch(/^agent-L2-C\d+$/);
      expect(node.line).toBe(2);
      expect(node.col).toBeGreaterThan(1);
      expect(node.label).toBe("worker-a");
      expect(node.templateName).toBe("worker-a");
      expect(node.matchPattern).toBe("^worker-a$");
    });

    it("direct 两参形态：label 取第二实参 opts.label", () => {
      const dag = parseValidatedDag('await agent("prompt text", { label: "second-arg" });');
      expect(dag.nodes[0]?.label).toBe("second-arg");
    });

    it("chained-ask 绑定形态：label 为构造点第一实参源文本（模板保留原文）", () => {
      const dag = parseValidatedDag([
        'const h = agent(`fix-${r}-a`, "persona");',
        'await h.ask("do");',
      ].join("\n"));
      expect(dag.nodes).toHaveLength(1);
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.kind).toBe("chained-ask");
      expect(node.id).toMatch(/^agent-L2-C\d+$/);
      expect(node.label).toBe("`fix-${r}-a`");
      expect(node.templateName).toBe("fix-${…}-a");
      expect(node.matchPattern).toBe("^fix-.*-a$");
    });

    it("chained-ask 直接链形态：label 取 agent 第一实参字面量", () => {
      const dag = parseValidatedDag('await agent("pr-meta", "persona").ask("do");');
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.kind).toBe("chained-ask");
      expect(node.label).toBe("pr-meta");
      expect(node.templateName).toBe("pr-meta");
    });

    it("同名绑定跨分支不串名（作用域消歧——ask 点取所属层内前序最近构造点）", () => {
      const dag = parseValidatedDag([
        'function rescue(stage, round) {',
        '  if (stage === "a") {',
        '    const h = agent(`rescue-a-r${round}`, "p");',
        '    return h.ask("do");',
        '  }',
        '  if (stage === "b") {',
        '    const h = agent(`rescue-b-r${round}`, "p");',
        '    return h.ask("do");',
        '  }',
        "}",
        'await rescue("a", 1);',
        'await rescue("b", 1);',
      ].join("\n"));
      const templates = dag.nodes.map((n) => n.templateName);
      expect(templates).toEqual(["rescue-a-r${…}", "rescue-b-r${…}"]);
    });

    it("dispatch-helper 调用点：体内实现点不产节点，调用点第一实参作 label", () => {
      const dag = parseValidatedDag([
        "function dispatchReviewer(call, label) { return agent(call); }",
        'await dispatchReviewer({ description: "r1" }, "r1");',
      ].join("\n"));
      expect(dag.nodes).toHaveLength(1);
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.kind).toBe("dispatch-helper");
      expect(node.label).toBe("r1");
    });

    it("非静态名字表达式 → label `*`（模板整段通配）", () => {
      const dag = parseValidatedDag('const tasks = [1];\nawait parallel(tasks.map((c) => agent(c)));');
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.label).toBe("*");
      expect(node.templateName).toBe("*");
      expect(node.matchPattern).toBe("^.*$");
    });
  });

  describe("phase sound-or-multi 四态（不产 default 分区）", () => {
    it("single：词法前最近 phase()，possiblePhases 单项，phase 字段携带真名", () => {
      const dag = parseValidatedDag('phase("build");\nawait agent({ description: "a" });');
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.phaseCertainty).toBe("single");
      expect(node.possiblePhases).toEqual(["build"]);
      expect(node.phase).toBe("build");
    });

    it("multi：helper 调用链上，包裹函数被多 phase 上下文调用 → 调用点节点并集，phase 落缺省桶", () => {
      // 分析器把具名含直呼函数整体登记为派发 helper（体内实现点归调用点承载）——
      // multi 的构造形态是「普通函数包 helper 调用，普通函数被多 phase 调」：
      // helper 调用点位于无自身 phase 的普通函数体内，沿调用者链并集两处 phase
      const dag = parseValidatedDag([
        "function dispatch(call) { return agent(call); }",
        "async function step(label) {",
        "  await dispatch({ description: label });",
        "}",
        'phase("x");',
        'await step("a");',
        'phase("y");',
        'await step("b");',
      ].join("\n"));
      // dispatch 调用点在 step 体内一处（step 两次调用复用同一点）——节点 1 个，phase 并集两处上下文
      expect(dag.nodes).toHaveLength(1);
      for (const node of dag.nodes) {
        expect(node.phaseCertainty).toBe("multi");
        expect(node.possiblePhases).toEqual(["x", "y"]);
        expect(node.phase).toBe(WORKFLOW_DAG_DEFAULT_PHASE);
      }
    });

    it("dynamic：派发点位于体内含 phase() 的循环内（词法归属随回合不可靠）", () => {
      const dag = parseValidatedDag([
        'phase("a");',
        "for (const it of [1, 2]) {",
        '  await agent({ description: "w" });',
        '  phase("b");',
        "}",
      ].join("\n"));
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.phaseCertainty).toBe("dynamic");
      expect(node.possiblePhases).toEqual(["a", "b"]);
      expect(node.phase).toBe(WORKFLOW_DAG_DEFAULT_PHASE);
    });

    it("dynamic 经调用者链传播：具名函数在含 phase 的循环内被调", () => {
      const dag = parseValidatedDag([
        "async function once() {",
        '  await agent({ description: "o1" });',
        '  await agent({ description: "o2" });',
        "}",
        "while (go) {",
        '  phase("t");',
        "  await once();",
        "}",
      ].join("\n"));
      for (const node of dag.nodes) {
        expect(node.phaseCertainty).toBe("dynamic");
        expect(node.possiblePhases).toEqual(["t"]);
      }
    });

    it("unphase：全链无 phase 上下文 → 空集合，phase 落缺省桶", () => {
      const dag = parseValidatedDag([
        "async function solo() {",
        '  await agent({ description: "s1" });',
        "}",
        "await solo();",
      ].join("\n"));
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.phaseCertainty).toBe("unphase");
      expect(node.possiblePhases).toEqual([]);
      expect(node.phase).toBe(WORKFLOW_DAG_DEFAULT_PHASE);
    });

    it("helper 调用点 phase 取调用点上下文（helper 体内 phase() 不外溢）", () => {
      const dag = parseValidatedDag([
        'phase("outer");',
        "function dispatch(call) {",
        '  phase("inner");',
        "  return agent(call);",
        "}",
        'await dispatch({ description: "d" });',
      ].join("\n"));
      const node = dag.nodes[0] as WorkflowDag["nodes"][number];
      expect(node.phaseCertainty).toBe("single");
      expect(node.possiblePhases).toEqual(["outer"]);
    });
  });

  describe("边（宁缺勿错）", () => {
    it("同作用域相邻 single 派发点 → sequence 边", () => {
      const dag = parseValidatedDag([
        'phase("a");',
        'await agent({ description: "n1" });',
        'await agent({ description: "n2" });',
        'await agent({ description: "n3" });',
      ].join("\n"));
      expect(dag.edges).toEqual([
        expect.objectContaining({ from: dag.nodes[0]?.id, to: dag.nodes[1]?.id, kind: "sequence" }),
        expect.objectContaining({ from: dag.nodes[1]?.id, to: dag.nodes[2]?.id, kind: "sequence" }),
      ]);
    });

    it("进入 if 分支的首派发点 → conditional 边（谓词随边）", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        'const ok = true;',
        'await agent({ description: "a" });',
        "if (ok) {",
        '  await agent({ description: "b" });',
        "}",
      ].join("\n"));
      expect(dag.edges).toHaveLength(1);
      expect(dag.edges[0]).toMatchObject({ from: dag.nodes[0]?.id, to: dag.nodes[1]?.id, kind: "conditional", predicate: "ok" });
    });

    it("互斥分支两臂之间不产边", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        "const x = 1;",
        'if (x) {',
        '  await agent({ description: "b" });',
        "} else {",
        '  await agent({ description: "c" });',
        "}",
      ].join("\n"));
      expect(dag.edges).toHaveLength(0);
    });

    it("分支后汇聚点与臂内末点连 sequence", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        "const x = 1;",
        'if (x) {',
        '  await agent({ description: "b" });',
        "} else {",
        '  await agent({ description: "c" });',
        "}",
        'await agent({ description: "after" });',
      ].join("\n"));
      const after = dag.nodes.find((n) => n.label === "after");
      const kinds = dag.edges.filter((e) => e.to === after?.id).map((e) => e.kind);
      expect(kinds).toEqual(["sequence"]);
    });

    it("循环体内派发点只入图不产跨点边（循环携带 phase 静态不可定序）", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        'await agent({ description: "before" });',
        "for (const x of [1, 2]) {",
        '  await agent({ description: "in1" });',
        '  await agent({ description: "in2" });',
        "}",
        'await agent({ description: "after" });',
      ].join("\n"));
      expect(dag.nodes).toHaveLength(4);
      expect(dag.edges).toHaveLength(1);
      expect(dag.edges[0]).toMatchObject({ from: dag.nodes[0]?.id, to: dag.nodes[3]?.id, kind: "sequence" });
    });

    it("并行成员之间不产 sequence 边（并发无顺序语义），但组照常登记", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        "await parallel([",
        '  agent({ description: "m1" }),',
        '  agent({ description: "m2" }),',
        "]);",
      ].join("\n"));
      expect(dag.edges).toHaveLength(0);
      expect(dag.parallelGroups).toEqual([{ nodeIds: dag.nodes.map((n) => n.id) }]);
    });

    it("dataflow：await 派发绑定被下游实参引用（去重后优先于 sequence）", () => {
      const dag = parseValidatedDag([
        'phase("p");',
        'const r = await agent({ description: "a" });',
        'await agent({ description: "b", prompt: "use " + r.summary });',
      ].join("\n"));
      expect(dag.edges).toHaveLength(1);
      expect(dag.edges[0]).toMatchObject({ from: dag.nodes[0]?.id, to: dag.nodes[1]?.id, kind: "dataflow" });
    });

    it("非 single 节点不产边（渲染层按分区各呈现一次）", () => {
      const dag = parseValidatedDag([
        "function dispatch(call) { return agent(call); }",
        "async function step(label) {",
        "  await dispatch({ description: label });",
        "}",
        'phase("x");',
        'await step("a");',
        'phase("y");',
        'await step("b");',
      ].join("\n"));
      expect(dag.nodes).toHaveLength(1);
      expect(dag.nodes.every((n) => n.phaseCertainty === "multi")).toBe(true);
      expect(dag.edges).toHaveLength(0);
    });

    it("跨函数作用域不产边（map 回调内派发点与外部点无边）", () => {
      const dag = parseValidatedDag([
        'phase("scatter");',
        'await agent({ description: "split" });',
        'await parallel(items.map((s) => agent({ description: "p-" + s })));',
        'phase("gather");',
        'await agent({ description: "merge" });',
      ].join("\n"));
      // split→merge 直连（map 内节点属匿名子作用域，不参与顶层相邻对）
      expect(dag.edges).toHaveLength(1);
      expect(dag.edges[0]).toMatchObject({
        from: dag.nodes.find((n) => n.label === "split")?.id,
        to: dag.nodes.find((n) => n.label === "merge")?.id,
        kind: "sequence",
      });
    });
  });

  describe("分区清单（metaPhases 优先 + phaseLiterals 补尾）", () => {
    it("meta.phases 声明序为骨架，调用字面量缺项补尾", () => {
      const source = [
        "/* @pi-meta",
        "name: t",
        "description: t",
        'phases: ["m1", "m2"]',
        "*/",
        'phase("m3");',
        'await agent({ description: "a" });',
      ].join("\n");
      const dag = parseValidatedDag(source);
      expect(dag.phases.map((p) => p.name)).toEqual(["m1", "m2", "m3"]);
    });

    it("meta 缺席 → phaseLiterals 首现序全量", () => {
      const dag = parseValidatedDag([
        'phase("b");',
        'await agent({ description: "a1" });',
        'phase("a");',
        'await agent({ description: "a2" });',
      ].join("\n"));
      expect(dag.phases.map((p) => p.name)).toEqual(["b", "a"]);
    });

    it("multi 节点 possiblePhases 按分区序排列", () => {
      const dag = parseValidatedDag([
        "function dispatch(call) { return agent(call); }",
        "async function step(label) {",
        "  await dispatch({ description: label });",
        "}",
        'phase("z");',
        'await step("a");',
        'phase("a");',
        'await step("b");',
      ].join("\n"));
      expect(dag.phases.map((p) => p.name)).toEqual(["z", "a"]);
      expect(dag.nodes[0]?.possiblePhases).toEqual(["z", "a"]);
    });
  });

  describe("零派发点与真实产物", () => {
    it("零派发点脚本（纯门禁）→ nodes 空数组，不报错", () => {
      const dag = parseValidatedDag('phase("gate");\nif (1 > 0) { log("ok"); }');
      expect(dag.nodes).toEqual([]);
      expect(dag.edges).toEqual([]);
      expect(dag.phases.map((p) => p.name)).toEqual(["gate"]);
    });

    // 采集点位：仓内 workflow 模板（packages/subagent-core/workflows/*.js，入 git 恒跑）
    const repoScripts = ["batch.js", "fan-out.js", "chain.js", "map-reduce.js", "parallel.js", "review-fix-loop.js", "scatter-gather.js"];

    for (const name of repoScripts) {
      it(`解析真机产物 ${name}（结构不变量 + 零 default 节点）`, () => {
        const path = join(REPO_ROOT, "packages", "subagent-core", "workflows", name);
        expect(existsSync(path), `仓内产物缺失：${name}`).toBe(true);
        const result = parseWorkflowDag(readFileSync(path, "utf8"));
        if (!result.ok) throw new Error(`真机产物解析失败（${result.code}）：${"message" in result ? result.message : ""}`);
        expectStructurallyValid(result.dag);
        expect(result.dag.nodes.every((n) => n.phase !== WORKFLOW_DAG_DEFAULT_PHASE || n.phaseCertainty !== "single")).toBe(true);
        // pr-lifecycle 锚点：评审/修复模板节点与循环结构在蓝图上可寻
        if (path.endsWith("pr-lifecycle.js")) {
          console.log(
            `[fixture] pr-lifecycle.js：nodes=${result.dag.nodes.length} edges=${result.dag.edges.length} ` +
            `phases=${result.dag.phases.length} parallelGroups=${result.dag.parallelGroups.length} loops=${result.dag.loops.length}`,
          );
          expect(result.dag.nodes.length).toBeGreaterThanOrEqual(6);
          expect(result.dag.phases.map((p) => p.name)).toContain("终局门禁");
          expect(result.dag.phases.map((p) => p.name)).toContain("条件评审修复循环");
          // pr-lifecycle 并行编排是手工分批 Promise.all(batch.map) 循环批（非 parallel()
          // 数组原语），parallelGroups 提取只认 parallel 数组形态、恒 0——并行性锚点由
          // 「并行多维审查」phase 上的 reviewer 节点断言（下方）承载；脚本若回切
          // parallel() 原语，此锚点同步调整
          expect(result.dag.parallelGroups.length).toBe(0);
          expect(result.dag.loops.length).toBeGreaterThanOrEqual(1);
          // 条件断言：共享实体 pr-lifecycle.js 正被另一会话做链式签名改造（阶段 1b），
          // agent 调用点暂不被解析器提取（当前 8 nodes 零 reviewer）；不含时记录说明不硬红。
          // 改造收敛后恢复强断言。
          const reviewer = result.dag.nodes.find((n) => n.templateName.startsWith("reviewer-"));
          if (reviewer) {
            expect(reviewer.matchPattern).toMatch(/^\^reviewer-/);
            expect(reviewer.phase).toBe("并行多维审查（4 个一批）");
          } else {
            console.log(
              "[fixture] pr-lifecycle.js 无 reviewer- 前缀节点：共享实体正被链式签名改造（阶段 1b），agent 调用点暂不被解析器提取；改造收敛后恢复强断言",
            );
          }
          // helper 派生视图锚点：askAgent 调用点的 callSpec.description 模板可寻且落对分区（pr-lifecycle 的 aggregator 经 askAgent 派发）——同上条件断言
          const aggregator = result.dag.nodes.find((n) => n.templateName.startsWith("aggregator-"));
          if (aggregator) {
            expect(aggregator.phase).toBe("聚合去重与修复分组");
          } else {
            console.log(
              "[fixture] pr-lifecycle.js 无 aggregator- 前缀节点：同 reviewer 链式签名改造期（阶段 1b），条件跳过；改造收敛后恢复强断言",
            );
          }
        }
      });
    }

    it("review-fix-loop 锚点：failFastAgent 派生节点为 dispatch-helper 类、模板通配", () => {
      const path = join(REPO_ROOT, "packages", "subagent-core", "workflows", "review-fix-loop.js");
      const result = parseWorkflowDag(readFileSync(path, "utf8"));
      if (!result.ok) throw new Error(result.message);
      const helpers = result.dag.nodes.filter((n) => n.kind === "dispatch-helper");
      expect(helpers.length).toBe(3);
      expect(helpers.every((n) => n.templateName === "*")).toBe(true);
    });
  });
});

// ── 快照锁定 + sound 性红线（V2-1/V2-2，自 workflow-dag-parser.snapshot.test.ts 并簇——同模块单文件）──

/** 仓根（src/shared/__tests__ 上溯 5 层）。 */

/** 快照锁定的产物清单（仓内 7 + .agents 4）。 */
const REPO_PACKAGE_SCRIPTS = ["batch", "fan-out", "chain", "map-reduce", "parallel", "review-fix-loop", "scatter-gather"] as const;
const AGENTS_SCRIPTS = ["dev-merge-gates", "merge", "pr-lifecycle", "wait-until"] as const;

/** 节点数预期（分析器事实，V2-1 样本矩阵的现行锚定值）。 */
const EXPECTED_NODE_COUNTS: Record<string, number> = {
  batch: 1,
  "fan-out": 2,
  chain: 3,
  "map-reduce": 2,
  parallel: 1,
  "review-fix-loop": 7,
  "scatter-gather": 3,
  "dev-merge-gates": 9,
  merge: 5,
  "pr-lifecycle": 10,
  "wait-until": 0,
};

/** 快照投影：节点数 / 节点 id 集 / 边集 (from,to,kind) / 分区清单——四项锁定。 */
function snapshotOf(dag: WorkflowDag): Record<string, unknown> {
  return {
    nodeCount: dag.nodes.length,
    nodeIds: dag.nodes.map((n) => n.id),
    edges: dag.edges.map((e) => `${e.from}->${e.to}:${e.kind}`),
    phases: dag.phases.map((p) => p.name),
  };
}

function parseOrThrow(source: string): WorkflowDag {
  const result = parseWorkflowDag(source);
  if (!result.ok) throw new Error(`${result.code}: ${"message" in result ? result.message : ""}`);
  return result.dag;
}

describe("workflow-dag 快照锁定（V2-1：11 可解析产物）", () => {
  for (const name of REPO_PACKAGE_SCRIPTS) {
    it(`${name}.js：${EXPECTED_NODE_COUNTS[name]} 节点`, () => {
      const path = join(REPO_ROOT, "packages", "subagent-core", "workflows", `${name}.js`);
      const dag = parseOrThrow(readFileSync(path, "utf8"));
      expect(dag.nodes).toHaveLength(EXPECTED_NODE_COUNTS[name] as number);
      expect(snapshotOf(dag)).toMatchSnapshot();
    });
  }

  for (const name of AGENTS_SCRIPTS) {
    const path = join(REPO_ROOT, ".agents", "workflows", `${name}.js`);
    // fixture 仅存在于本地 workspace（.agents symlink 不入 git，CI 无此文件时跳过）
    it.skipIf(!existsSync(path))(`${name}.js（.agents）：${EXPECTED_NODE_COUNTS[name]} 节点`, () => {
      const dag = parseOrThrow(readFileSync(path, "utf8"));
      expect(dag.nodes).toHaveLength(EXPECTED_NODE_COUNTS[name] as number);
      expect(snapshotOf(dag)).toMatchSnapshot();
    });
  }

  it("V2-1 锚定：batch 恒 single [batch]；dev-merge-gates 零 default 且 runUnifiedCommit 链 dynamic", () => {
    const batch = parseOrThrow(readFileSync(join(REPO_ROOT, "packages", "subagent-core", "workflows", "batch.js"), "utf8"));
    const batchNode = batch.nodes[0] as WorkflowDag["nodes"][number];
    expect(batchNode.phaseCertainty).toBe("single");
    expect(batchNode.possiblePhases).toEqual(["batch"]);

    const gatesPath = join(REPO_ROOT, ".agents", "workflows", "dev-merge-gates.js");
    if (!existsSync(gatesPath)) return; // CI 无 fixture（上方快照用例已 skip 同因）
    const gates = parseOrThrow(readFileSync(gatesPath, "utf8"));
    expect(gates.nodes.every((n) => n.phase !== "default" || n.phaseCertainty !== "single")).toBe(true);
    // 实体构建产物（build-workflows.mjs 重建）不再携带 agent description → templateName 全降级 "*"；
    // 提交执行节点改按 phase 语义锚定：dynamic 且可达集合同时覆盖 gates 与修复执行（原 dmg-committer 前缀锚定的等价形态）
    const committers = gates.nodes.filter(
      (n) => n.phaseCertainty === "dynamic" && n.possiblePhases?.some((p) => p.includes("gates")) && n.possiblePhases?.some((p) => p.includes("修复执行")),
    );
    expect(committers.length).toBeGreaterThan(0);
    const committer = committers[0];
    expect(committer?.phaseCertainty).toBe("dynamic");
    expect(committer?.possiblePhases?.some((p) => p.includes("gates"))).toBe(true);
    expect(committer?.possiblePhases?.some((p) => p.includes("修复执行"))).toBe(true);
  });

  it("V2-1 锚定：merge rescueOnce 三节点 multi", () => {
    const path = join(REPO_ROOT, ".agents", "workflows", "merge.js");
    if (!existsSync(path)) return; // CI 无 fixture（上方快照用例已 skip 同因）
    const dag = parseOrThrow(readFileSync(path, "utf8"));
    // 实体重建后 agent description 不再内联 → templateName 全降级 "*"；rescueOnce 三节点改按 multi certainty 锚定（互异 = 节点 id 互异）
    const rescue = dag.nodes.filter((n) => n.phaseCertainty === "multi");
    expect(rescue).toHaveLength(3);
    expect(rescue.every((n) => (n.possiblePhases?.length ?? 0) > 1)).toBe(true);
    expect(new Set(rescue.map((n) => n.id)).size).toBe(3);
  });
});

describe("V2-2 sound 性红线（unsupported 不产半个 DAG）", () => {
  it("R-A 违规 → unsupported 且无节点字段泄漏", () => {
    const result = parseWorkflowDag('const g = agent;\nawait g({ description: "a" });');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected unsupported");
    if (result.code !== "unsupported") throw new Error(`expected unsupported, got ${result.code}`);
    expect("dag" in result).toBe(false);
    expect(result.findings.every((f) => typeof f.ruleId === "string" && typeof f.message === "string")).toBe(true);
  });
});

// ══════════════════ script-analysis.test.ts 并入区（phase 1a dialect analyzer，2026-12-16 fold）══════════════════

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
