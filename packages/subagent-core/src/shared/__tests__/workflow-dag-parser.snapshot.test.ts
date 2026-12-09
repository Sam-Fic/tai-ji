// workflow-dag-parser 快照锁定（DAG 可视化验收 V2-1，设计 §4）
//
// 对仓内 11 个可解析产物（packages/subagent-core/workflows/*.js 7 个 + 仓根
// .agents/workflows/{dev-merge-gates,merge,pr-lifecycle,wait-until}.js 4 个）跑
// parseWorkflowDag，快照锁定每产物的：节点数 / 节点 id 集 / 边集 / 分区清单。
// 节点 id 内嵌源码行号列号——产物脚本变动即快照红，属预期信号（有意变更时更新快照）。
//
// 预期形态（以分析器事实为准，设计稿估算与实际偏差已在阶段 2 报告登记）：
// batch 1 / fan-out 2 / chain 3 / map-reduce 2 / parallel 1 / review-fix-loop 7 /
// scatter-gather 3 / dev-merge-gates 8 / merge 5 / pr-lifecycle 10 / wait-until 0。
// wait-until 零派发点 → 0 节点且不报错（纯门禁脚本契约）。
//
// .agents 是 workspace 级 symlink（不入 git）——本地恒跑，CI checkout 无此文件时
// 该 4 条用例显式 skip（fixture 可用性问题，与 workflow-dag-parser.test.ts 同先例）。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseWorkflowDag, type WorkflowDag } from "../workflow-dag-parser.ts";

/** 仓根（src/shared/__tests__ 上溯 5 层）。 */
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");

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
  "dev-merge-gates": 8,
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
    const committer = gates.nodes.find((n) => n.templateName.startsWith("dmg-committer"));
    expect(committer?.phaseCertainty).toBe("dynamic");
    expect(committer?.possiblePhases?.some((p) => p.includes("gates"))).toBe(true);
    expect(committer?.possiblePhases?.some((p) => p.includes("修复执行"))).toBe(true);
  });

  it("V2-1 锚定：merge rescueOnce 三节点 multi（rescue-* 模板互异）", () => {
    const path = join(REPO_ROOT, ".agents", "workflows", "merge.js");
    if (!existsSync(path)) return; // CI 无 fixture（上方快照用例已 skip 同因）
    const dag = parseOrThrow(readFileSync(path, "utf8"));
    const rescue = dag.nodes.filter((n) => n.templateName.startsWith("rescue-"));
    expect(rescue).toHaveLength(3);
    expect(rescue.every((n) => n.phaseCertainty === "multi")).toBe(true);
    expect(new Set(rescue.map((n) => n.templateName)).size).toBe(3);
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
