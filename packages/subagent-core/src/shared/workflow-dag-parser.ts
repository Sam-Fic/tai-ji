/**
 * Workflow DAG 静态解析器（设计 .tmp/plans/taiji-workflow-dag-packages-re/design.md §2.3）
 *
 * scriptSource（record `run-created` 携带的脚本全文）→ WorkflowDag 纯函数。
 * 入口经 analyzeWorkflowScript（封闭方言分析器，一次 acorn 解析）取事实，本文件只做
 * 消费与组装（作用域树与 phase 事实判定器拆分在 workflow-dag-parser-scope.ts——共享
 * AST 谓词随迁位）——不猜：词法猜 phase 与命运结算（collectAgentHelpers / settleByDependencyFate /
 * visitPhaseScopedFunction / workflow-dag-collapse）已整体退役，规则如下：
 *
 * - 节点 = 分析器 dispatchSites 逐一映射：direct → 'agent'、dispatch-helper-call →
 *   'dispatch-helper'、chained-ask → 'chained-ask'。id = `agent-L<行>-C<列>`（列 1-based，
 *   与 V8 CallSite 同基——运行时 callSite 事实字段的对拍锚）。'runtime' 为闭集兼容
 *   保留值，解析器不产。label = 名字表达式源文本形态（字面量去引号、模板保留原文，
 *   渲染层自行裁剪）：chained-ask 经构造点第一实参（绑定名回溯 constructions 或直接链
 *   AST），直呼取 opts.description/label，helper 调用点取第一实参。templateName/matchPattern
 *   保留仅供 legacy 记录匹配（渲染层挂接主通道 = 阶段 0 的 callSite/agentRef 事实字段）。
 * - phase 归属 sound-or-multi（不产 default 分区）：节点 phase 事实 = 静态可达 phase
 *   字面量集合（沿调用者链保守近似，判定器 phaseFacts）——能证单一 → single+[p]；证不了
 *   单一但集合非空 → multi+集合；调用点位于体内含 phase() 的循环内（或调用者链上任一
 *   层如此）→ dynamic+集合（循环每回合可能切 phase，词法归属不可靠）；全链无 phase 上下文
 *   → unphase+空集。节点的必选 phase 字段仅 single 携带真名，其余落
 *   WORKFLOW_DAG_DEFAULT_PHASE 作 legacy 展示桶（旧渲染层按 phase 归组的无损兜底——
 *   多 phase 节点本就不该落任何单一分区）；phases 分区清单恒不含 default。
 *   判定口径（名字级、不模拟执行）：phaseCalls 按函数边界作用域化（嵌套函数体内的
 *   phase() 是延迟执行，不污染外层词法归属——对齐被退役的 visitPhaseScopedFunction 语义）；
 *   循环「体内含 phase()」与循环体 phase 集合按循环 body 全 span 收集（含嵌套函数子树
 *   ——嵌套函数可能在循环内被调用，保守方向）。具名函数沿调用者链并集各调用点上下文
 *   （R-F 禁注入名 shadow 使名字级 = 作用域级，普通函数同名 shadow 属保守近似——误并集
 *   只会 multi，不产错 single）；匿名函数词法内联穿透（IIFE/map 回调的执行位置 = 声明位置）。
 *   helper 体内派发点不存在（分析器把实现点归 helper 调用点承载），跨函数边自动归位到
 *   调用点节点。
 * - 边（宁缺勿错）：只产 sequence / conditional / dataflow，且仅当两端节点同一函数作用域、
 *   phaseCertainty 恒 'single'、均不在循环携带上下文（inLoopContext）内。循环体内的派发点
 *   只入图不产跨点边（循环携带 phase 无法静态定序）；互斥分支（if/三元两臂）之间不产边；
 *   进入分支的首派发点连 conditional（谓词原文随边）；分支后的汇聚点与臂内末点连 sequence
 *   （汇聚语义）。dataflow 为名字级绑定追踪（await 派发点的变量绑定被同作用域下游实参
 *   引用）。loop-back 边与 loops[] 不再产出（回边首末节点在零跨点边规则下无从产起——
 *   字段为 u2 冻结协议面保留空数组占位）。
 * - parallelGroups：parallel() 直呼实参子树内的派发点节点集合（语法事实，与 phase 无关）。
 * - 分区清单：@pi-meta 的 metaPhases 声明序为骨架，phase() 字面量首现序补尾（meta 缺席
 *   时全量 phaseLiterals）——壳显式声明优先，实际调用补尾，排序沿用 {name, order} 契约。
 * - 零派发点脚本（纯门禁）→ nodes 空数组（渲染层空画布，不报错）。
 * - 三分支错误边界：acorn 语法错 → parse_failed；方言 lint error（analysis.unsupported）
 *   → unsupported（findings 摘要随行，不产半个 DAG）；组装期内部异常 → parse_failed
 *   （原生异常不得逃出结构化错误边界——逃出会被挂接侧归类为可重试通道错误）。
 *
 * 类型跟随锚（core 为定义源——本文件是解析器产物类型；shared 的 WorkflowDag 族为
 * u2 协议冻结部分（跨包消费契约），core 包不 import @taiji/shared 包根 barrel、
 * 类型双侧逐字段等值——同 RunOutcome 值域跟随先例的「core 定义源 + shared 跟随
 * 载体」方向；例外 = 运行时常量走 shared 纯常量 subpath 单源（如缺省分区名
 * WORKFLOW_DAG_DEFAULT_PHASE 经 '@taiji/shared/workflow-dag'，session-store-paths
 * 先例）：packages/shared/src/workflow.ts 的 WorkflowDag 族（u2 冻结）。
 * 扩字段同步链：双侧同 commit 同步。等值锁定实测形态：shared 扩必选字段而 core
 * 未跟 → runtime 赋值点 typecheck 红（workflow-run-events-reader.ts 键集锁）；core 扩
 * 必选字段 → 本文件构造点 typecheck 红（core 加可选字段方向无编译拦截，靠本注释
 * 的同步义务约束）。
 */

import * as acorn from "acorn";
import { analyzeWorkflowScript, type AcornNode, type ConstructionSite, type DispatchSite, type WorkflowScriptAnalysis } from "./script-analysis.ts";
import { WORKFLOW_DAG_DEFAULT_PHASE as WORKFLOW_DAG_DEFAULT_PHASE_SOURCE, WORKFLOW_DAG_VAR_MARKER } from "@taiji/shared/workflow-dag";
import {
  buildScopeTree,
  childNodes,
  collectCallSites,
  inLoopContext,
  isAnyFunction,
  isGlobalCall,
  literalStringOf,
  phaseFacts,
  scopeAt,
  spanContains,
  type DagBranchFrame,
  type DagScope,
  type DagSiteNode,
} from "./workflow-dag-parser-scope.ts";

// ── 解析期常量 ──────────────────────────────────────────────

/** 模板插值开符 `${` 的字符宽度（templateFromNameLiteral 分段扫描跳过开符的步长）。 */
const TEMPLATE_INTERP_OPENER_WIDTH = 2;

/** 链式 ask 构造点形态的实参数（agent("<名>", "<提示>") 恰两字符串实参——与 script-analysis 同判据）。 */
const TWO_STRING_AGENT_CALL_ARITY = 2;

/** DAG 节点类型（跟随 shared WorkflowDagNodeKind）。 */
export type WorkflowDagNodeKind = "agent" | "script-step" | "dispatch-helper" | "chained-ask" | "runtime"; // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）

/** phase 归属确定性（跟随 shared WorkflowDagPhaseCertainty）。 */
export type WorkflowDagPhaseCertainty = "single" | "multi" | "dynamic" | "unphase"; // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）

/** DAG 节点（跟随 shared WorkflowDagNode——权威源在本包，shared u2 冻结跟随）。 */
export interface WorkflowDagNode { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  /** 节点 id（`agent-L<行号>-C<列号>`，图内唯一）。 */
  id: string;
  kind: WorkflowDagNodeKind;
  /** 模板名（字面段原样 + 变量段 `${…}`；非静态表达式整段 `*`）——legacy 记录匹配。 */
  templateName: string;
  /** 实例匹配正则源（锚定 `^…$`；new RegExp(matchPattern) 可编译）——legacy 记录匹配。 */
  matchPattern: string;
  /** legacy 展示桶：single 时 = 唯一可达 phase；其余态落缺省分区名（分区清单不含它）。 */
  phase: string;
  /** 调用点行号（1-based）。 */
  line: number;
  /** 调用点列号（1-based，与 V8 CallSite 同基）。 */
  col?: number;
  /** 显示名（名字表达式源文本形态：字面量去引号、模板保留原文）。 */
  label?: string;
  /** phase 归属确定性。 */
  phaseCertainty?: WorkflowDagPhaseCertainty;
  /** 静态可达 phase 字面量集合（按分区序）。 */
  possiblePhases?: string[];
}

/** DAG 边类型（跟随 shared WorkflowDagEdgeKind）。 */
export type WorkflowDagEdgeKind = "sequence" | "dataflow" | "conditional" | "loop-back"; // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）

/** DAG 边（跟随 shared WorkflowDagEdge；现行解析器不产 loop-back——协议面保留）。 */
export interface WorkflowDagEdge { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  /** 边 id（`edge-<序>`，图内唯一）。 */
  id: string;
  from: string;
  to: string;
  kind: WorkflowDagEdgeKind;
  /** 条件边触发谓词原文（kind='conditional' 时携带）。 */
  predicate?: string;
}

/** phase 分区（跟随 shared WorkflowDagPhase）。 */
export interface WorkflowDagPhase { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  name: string;
  order: number;
}

/** 并行组（跟随 shared WorkflowDagParallelGroup）。 */
export interface WorkflowDagParallelGroup { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  nodeIds: string[];
}

/** 循环标注（跟随 shared WorkflowDagLoop；现行解析器不产——协议面保留）。 */
export interface WorkflowDagLoop { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  /** 循环标注 id（`loop-<序>`，图内唯一）。 */
  id: string;
  /** 循环体节点 id 集合（按执行序）。 */
  nodeIds: string[];
  /** 循环回边 id（kind='loop-back' 的边）。 */
  backEdgeId: string;
  /** 循环条件/标签原文（可缺省）。 */
  label?: string;
}

/** Workflow DAG（跟随 shared WorkflowDag——结构与 shared u2 冻结形态逐字段一致）。 */
export interface WorkflowDag { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源——解析器产物类型；shared 为 u2 协议冻结部分、跨包消费契约，core 包不依赖 shared——仓内 SUBAGENT_RECORD_CUSTOM_TYPE 同款先例；改字段须同 commit 双侧同步，等值锁定 = shared 侧扩必选字段而 core 未跟时 runtime 赋值点 typecheck 红（workflow-run-events-reader）+ core 侧构造点受本地接口约束）
  nodes: WorkflowDagNode[];
  edges: WorkflowDagEdge[];
  phases: WorkflowDagPhase[];
  parallelGroups: WorkflowDagParallelGroup[];
  loops: WorkflowDagLoop[];
}

/** 未确定归属的节点在 legacy phase 字段落入的缺省分区名（单源 = @taiji/shared/workflow-dag
 * u2 协议冻结常量——分区清单恒不含它；legacy 记录匹配与旧渲染层归组仍消费）。
 * 形态 = const 重声明而非 `export { X } from` re-export：dts rollup 会把 re-export
 * 留成对 private 包的外部模块引用（npm 消费方类型不可解析——本包 dual-form 发布，
 * 见文件头类型跟随锚），重声明把字面量类型内联进本包 d.ts、值仍是 shared 单源
 * （运行时 import，tsup bundle 内联，session-store-paths 先例）；公共 API 面不变。 */
export const WORKFLOW_DAG_DEFAULT_PHASE = WORKFLOW_DAG_DEFAULT_PHASE_SOURCE;

/** unsupported 臂的方言 finding 摘要（跟随 shared WorkflowDagFinding——suggestion 不进协议面）。 */
export interface WorkflowDagFindingSummary { // oe-exempt:20261002:framework:workflow-viz 协议类型双侧等值跟随（core 为定义源；shared 为 u2 协议冻结部分，同 WorkflowDagNode 先例）
  ruleId: string;
  severity: "error" | "warning";
  line: number;
  message: string;
}

/** 解析结果（session.getWorkflowDag 错误臂的 parse_failed / unsupported 码源）。 */
export type WorkflowDagParseResult =
  | { ok: true; dag: WorkflowDag }
  | { ok: false; code: "parse_failed"; message: string }
  | { ok: false; code: "unsupported"; message: string; findings: WorkflowDagFindingSummary[] };

// ── 最小 AST 形态（宽松局部接口——避免引入 @types/estree 依赖）──

/** ObjectExpression 中 key 为普通标识符/字符串字面量的属性值节点。 */
function objectPropValue(obj: AcornNode, key: string): AcornNode | undefined {
  for (const prop of obj.properties as AcornNode[]) {
    if (prop.type !== "Property" || (prop.computed as boolean) === true) continue;
    const k = prop.key as AcornNode;
    if (k.type === "Identifier" && k.name === key) return prop.value as AcornNode;
    if (k.type === "Literal" && k.value === key) return prop.value as AcornNode;
  }
  return undefined;
}

/** 正则字面量转义（防实例名含 `+`/`(` 等字符时误匹配）。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 谓词原文切片的截断上限（DAG 边上标注的可读性上界，非语义边界）。 */
const PREDICATE_SNIPPET_MAX_LENGTH = 120;

/** 源码切片（谓词原文），超长截断。 */
function sourceSlice(source: string, node: AcornNode, max = PREDICATE_SNIPPET_MAX_LENGTH): string {
  const text = source.slice(node.start, node.end);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * description 表达式 → 模板形态（templateName + 锚定 matchPattern）。
 * 字面段原样、变量段 `${…}`（正则 `.*`）、非静态表达式整段 `*`（正则 `.*`）。
 */
function extractNameTemplate(source: string, expr: AcornNode | undefined): { template: string; pattern: string } {
  const segments: Array<{ text: string; literal: boolean }> = [];
  const pushLiteral = (text: string): void => {
    segments.push({ text, literal: true });
  };
  const pushWildcard = (): void => {
    const last = segments[segments.length - 1];
    if (last === undefined || last.literal) segments.push({ text: "", literal: false });
  };

  const visit = (node: AcornNode): void => {
    const str = literalStringOf(node);
    if (str !== undefined) {
      pushLiteral(str);
      return;
    }
    if (node.type === "TemplateLiteral") {
      const quasis = node.quasis as AcornNode[];
      const exprs = node.expressions as AcornNode[];
      for (let i = 0; i < quasis.length; i++) {
        const cooked = (quasis[i]?.value as { cooked?: unknown } | undefined)?.cooked;
        if (typeof cooked === "string" && cooked.length > 0) pushLiteral(cooked);
        if (i < exprs.length) pushWildcard();
      }
      return;
    }
    if (node.type === "BinaryExpression" && node.operator === "+") {
      // 二元拼接链按源码序展平（left 先于 right）
      visit(node.left as AcornNode);
      visit(node.right as AcornNode);
      return;
    }
    pushWildcard();
  };

  if (expr == null) {
    // 名字表达式缺省或非静态可提取 → 整段通配；与表达式分支同锚定形态
    return { template: "*", pattern: "^.*$" };
  }
  visit(expr);
  let template = "";
  let pattern = "";
  for (const seg of segments) {
    if (seg.literal) {
      template += seg.text;
      pattern += escapeRegExp(seg.text);
    } else {
      template += WORKFLOW_DAG_VAR_MARKER;
      pattern += ".*";
    }
  }
  if (!segments.some((s) => s.literal)) template = "*";
  return { template, pattern: `^${pattern}$` };
}

/**
 * 构造点名字文本 → 模板形态（链式 ask 绑定形态的 legacy 匹配编译——构造点 AST 不在
 * 分析器产物内，只有源文本 nameLiteral）。纯字面值整段精确；模板源文本（剥首尾反引号）
 * 按 ${…} 分段（花括号深度配对——插值内可有对象字面量），字面段精确 + 插值段通配。
 */
function templateFromNameLiteral(text: string): { templateName: string; matchPattern: string } {
  if (!text.startsWith("`")) {
    return { templateName: text, matchPattern: `^${escapeRegExp(text)}$` };
  }
  const inner = text.slice(1, text.length - 1);
  let template = "";
  let pattern = "";
  let i = 0;
  let hasLiteral = false;
  while (i < inner.length) {
    if (inner[i] === "$" && inner[i + 1] === "{") {
      let depth = 1;
      let j = i + TEMPLATE_INTERP_OPENER_WIDTH;
      while (j < inner.length && depth > 0) {
        if (inner[j] === "{") depth++;
        else if (inner[j] === "}") depth--;
        j++;
      }
      template += WORKFLOW_DAG_VAR_MARKER;
      pattern += ".*";
      i = j;
      continue;
    }
    let j = i;
    while (j < inner.length && !(inner[j] === "$" && inner[j + 1] === "{")) j++;
    const seg = inner.slice(i, j);
    if (seg.length > 0) hasLiteral = true;
    template += seg;
    pattern += escapeRegExp(seg);
    i = j;
  }
  if (!hasLiteral) template = "*";
  return { templateName: template, matchPattern: `^${pattern}$` };
}

// ── 节点与名字解析 ────────────────────────────────────────────

/** 调用点实参子树的 Identifier 引用扫描（排除 non-computed 成员属性与对象 key）。 */
function collectIdentifierRefs(node: AcornNode, out: Set<string>): void {
  for (const child of childNodes(node)) {
    if (child.type === "Identifier") {
      if (typeof child.name === "string") out.add(child.name);
      continue;
    }
    if (
      (child.type === "MemberExpression" && !(child.computed as boolean)) ||
      (child.type === "Property" && !(child.computed as boolean))
    ) {
      for (const grandchild of childNodes(child)) {
        if (grandchild !== child.property && grandchild !== child.key) {
          if (grandchild.type === "Identifier") {
            if (typeof grandchild.name === "string") out.add(grandchild.name);
          } else {
            collectIdentifierRefs(grandchild, out);
          }
        }
      }
      continue;
    }
    collectIdentifierRefs(child, out);
  }
}

/** 名字表达式 → 源文本形态显示名（字面量去引号，模板保留原文；缺省 = `*`）。 */
function nameTextOf(source: string, expr: AcornNode | undefined): string {
  if (expr === undefined) return "*";
  return literalStringOf(expr) ?? source.slice(expr.start, expr.end);
}

/** 两字符串 agent 调用（链式 ask 的构造点形态——与 script-analysis 同判据）。 */
function isTwoStringAgentCall(node: AcornNode): boolean {
  if (!isGlobalCall(node, "agent")) return false;
  const args = node.arguments as AcornNode[];
  const isStringArg = (arg: AcornNode | undefined): boolean =>
    arg != null && ((arg.type === "Literal" && typeof arg.value === "string") || arg.type === "TemplateLiteral");
  return args.length === TWO_STRING_AGENT_CALL_ARITY && isStringArg(args[0]) && isStringArg(args[1]);
}

/** 行首偏移表（1-based line → 该行首字符 offset；构造点 line/column → offset 换算用）。 */
function lineStartOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

/**
 * 同名构造点的作用域消歧（chained-ask 绑定形态的名字回溯）：同名绑定在不同作用域/
 * 分支各自声明时（如 rescue 三分支各持 `const a = agent(...)`），名字级「后者胜」会
 * 跨作用域错配——沿 ask 点的 scope 链向上找「同名构造点归属该层（或其后代层）」的
 * 第一层，层内取 askPos 之前最近者（const 顺序执行语义，问点只能引用已初始化的绑定）。
 * 返回 undefined = 全链无同名构造点（caller 兜底 `*`）。
 */
function resolveConstructionName(
  lineOffsets: number[],
  constructions: ConstructionSite[],
  root: DagScope,
  askScope: DagScope,
  name: string,
  askPos: number,
): string | undefined {
  const all = constructions
    .filter((c) => c.bindingName === name)
    .map((c) => ({ nameLiteral: c.nameLiteral, start: (lineOffsets[c.line - 1] ?? 0) + c.column - 1 }))
    .sort((a, b) => a.start - b.start);
  if (all.length === 0) return undefined;
  const isWithin = (scope: DagScope, ancestor: DagScope): boolean => {
    let s: DagScope | undefined = scope;
    while (s !== undefined) {
      if (s === ancestor) return true;
      s = s.parent;
    }
    return false;
  };
  let scope: DagScope | undefined = askScope;
  while (scope !== undefined) {
    const inScope = all.filter((c) => isWithin(scopeAt(root, c.start), scope as DagScope));
    if (inScope.length > 0) {
      const before = inScope.filter((c) => c.start < askPos);
      const list = before.length > 0 ? before : inScope;
      return (list[list.length - 1] as { nameLiteral: string }).nameLiteral;
    }
    scope = scope.parent;
  }
  return undefined;
}

/**
 * 派发点名字三元组解析（label + legacy 模板）。
 * - direct：opts.description / label 属性表达式（agent("prompt", { label }) 形态取第二实参）；
 * - chained-ask：object 为两字符串 agent 直呼 → 第一实参 AST；object 为绑定标识符 →
 *   构造点按作用域消歧回溯（同名绑定不跨层错配）；
 * - dispatch-helper-call：第一实参（对象形态取 description/label，其余形态直取）。
 */
function resolveSiteName(
  source: string,
  site: DispatchSite,
  lineOffsets: number[],
  constructions: ConstructionSite[],
  root: DagScope,
  askScope: DagScope,
): { label: string; templateName: string; matchPattern: string } {
  const args = site.callNode.arguments as AcornNode[];
  const compileFrom = (expr: AcornNode | undefined, text: string): { label: string; templateName: string; matchPattern: string } => {
    // 缺省名哨兵 `*` 是通配约定不是字面名——直接整段通配（不走 templateFromNameLiteral 的字面编译）
    if (expr === undefined && text === "*") return { label: text, templateName: "*", matchPattern: "^.*$" };
    const compiled = expr !== undefined ? extractNameTemplate(source, expr) : templateFromNameLiteral(text);
    const templateName = "template" in compiled ? compiled.template : compiled.templateName;
    const matchPattern = "pattern" in compiled ? compiled.pattern : compiled.matchPattern;
    return { label: text, templateName, matchPattern };
  };
  if (site.kind === "chained-ask") {
    const object = (site.callNode.callee as AcornNode).object as AcornNode;
    if (isTwoStringAgentCall(object)) {
      const nameExpr = (object.arguments as AcornNode[])[0] as AcornNode | undefined;
      return compileFrom(nameExpr, nameTextOf(source, nameExpr));
    }
    if (object.type === "Identifier" && typeof object.name === "string") {
      const literal = resolveConstructionName(lineOffsets, constructions, root, askScope, object.name, site.callNode.start) ?? "*";
      return compileFrom(undefined, literal);
    }
    return compileFrom(undefined, "*");
  }
  const first = args[0];
  const second = args[1];
  let nameExpr: AcornNode | undefined;
  if (site.kind === "dispatch-helper-call") {
    nameExpr =
      first != null && first.type === "ObjectExpression"
        ? (objectPropValue(first, "description") ?? objectPropValue(first, "label"))
        : first;
  } else {
    if (first != null && first.type === "ObjectExpression") {
      nameExpr = objectPropValue(first, "description") ?? objectPropValue(first, "label");
    } else if (second != null && second.type === "ObjectExpression") {
      nameExpr = objectPropValue(second, "label");
    }
  }
  return compileFrom(nameExpr, nameTextOf(source, nameExpr));
}

/** 派发点 kind 映射（分析器三态 → 协议闭集；'runtime' 解析器不产）。 */
function nodeKindOf(site: DispatchSite): WorkflowDagNodeKind {
  switch (site.kind) {
    case "direct":
      return "agent";
    case "dispatch-helper-call":
      return "dispatch-helper";
    case "chained-ask":
      return "chained-ask";
  }
}

// ── 分支帧与边产出 ───────────────────────────────────────────

interface BranchHit { // oe-exempt:20261002:framework:workflow-viz 解析器帧类型——分支帧命中记录（数据形状，非抽象接口）
  frame: DagBranchFrame;
  arm: "then" | "else";
}

/** 包含 pos 的分支帧链（外 → 内；pos 落在谓词内不命中——谓词内无派发点，R-A）。 */
function branchChainAt(scope: DagScope, pos: number): BranchHit[] {
  const chain: BranchHit[] = [];
  for (const frame of scope.branches) {
    if (!spanContains(frame.start, frame.end, pos)) continue;
    if (spanContains(frame.thenStart, frame.thenEnd, pos)) chain.push({ frame, arm: "then" });
    else if (frame.elseStart !== undefined && frame.elseEnd !== undefined && spanContains(frame.elseStart, frame.elseEnd, pos)) {
      chain.push({ frame, arm: "else" });
    }
  }
  return chain.sort((a, b) => a.frame.end - a.frame.start - (b.frame.end - b.frame.start));
}

interface EdgeCandidate { // oe-exempt:20261002:framework:workflow-viz 解析器帧类型——边候选记录（数据形状，非抽象接口）
  from: string;
  to: string;
  kind: Exclude<WorkflowDagEdgeKind, "loop-back">;
  predicate?: string;
}

/** 候选边去重：同一 (from,to) 优先级 dataflow > conditional > sequence。 */
function dedupeEdges(candidates: EdgeCandidate[]): EdgeCandidate[] {
  const byPair = new Map<string, EdgeCandidate>();
  const priority: Record<EdgeCandidate["kind"], number> = { sequence: 0, conditional: 1, dataflow: 2 };
  for (const candidate of candidates) {
    const key = `${candidate.from}\u0000${candidate.to}`;
    const existing = byPair.get(key);
    if (existing === undefined || priority[candidate.kind] > priority[existing.kind]) byPair.set(key, candidate);
  }
  return [...byPair.values()];
}

/** span 键（同源文本同配置的两次解析节点 span 一致——分析器产物与本地 re-parse AST 的跨树匹配键）。 */
const spanKey = (node: AcornNode): string => `${node.start}:${node.end}`;
/** span 内全部派发点（源码序——并行组成员/绑定成员收集；跨树按 span 键匹配）。 */
function siteCallNodesInSpan(spanNode: AcornNode, siteBySpan: Map<string, DagSiteNode>): DagSiteNode[] {
  const out: DagSiteNode[] = [];
  const visit = (node: AcornNode): void => {
    const hit = siteBySpan.get(spanKey(node));
    if (hit !== undefined) {
      out.push(hit);
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(spanNode);
  return out;
}

/** VariableDeclarator 绑定名集合（Identifier 单名或 ArrayPattern 按序元素）。 */
function declaratorNames(idNode: AcornNode | undefined): { kind: "single"; name: string } | { kind: "array"; names: string[] } | undefined {
  if (idNode == null) return undefined;
  if (idNode.type === "Identifier" && typeof idNode.name === "string") return { kind: "single", name: idNode.name };
  if (idNode.type === "ArrayPattern") {
    const names: string[] = [];
    for (const el of idNode.elements as AcornNode[]) {
      if (el !== null && el.type === "Identifier" && typeof el.name === "string") names.push(el.name);
    }
    return { kind: "array", names };
  }
  return undefined;
}

/** 作用域树全节点收集（先根序——顶层在前）。 */
function allScopes(root: DagScope): DagScope[] {
  const out: DagScope[] = [];
  const visit = (scope: DagScope): void => {
    out.push(scope);
    for (const child of scope.children) visit(child);
  };
  visit(root);
  return out;
}

// ── DAG 组装 ────────────────────────────────────────────────

/**
 * 分区清单：metaPhases 声明序为骨架，phaseLiterals 首现序补尾（meta 缺席 → 全量字面量）。
 * rank 是分区序查询（未登记名字排最后——排序稳定键）。
 */
function buildPhaseIndex(analysis: WorkflowScriptAnalysis): { phases: WorkflowDagPhase[]; rank: (name: string) => number } {
  const phaseOrder = new Map<string, number>();
  for (const name of analysis.metaPhases ?? []) if (!phaseOrder.has(name)) phaseOrder.set(name, phaseOrder.size);
  for (const name of analysis.phaseLiterals) if (!phaseOrder.has(name)) phaseOrder.set(name, phaseOrder.size);
  const phases: WorkflowDagPhase[] = [...phaseOrder.entries()].map(([name, order]) => ({ name, order }));
  return { phases, rank: (name: string): number => phaseOrder.get(name) ?? Number.MAX_SAFE_INTEGER };
}

/** phase 归属确定性四级判定（空集 → unphase；循环携带 → dynamic；单元素 → single；多元素 → multi）。 */
function phaseCertaintyOf(sortedPhases: string[], dynamic: boolean): WorkflowDagPhaseCertainty {
  if (sortedPhases.length === 0) return "unphase";
  if (dynamic) return "dynamic";
  if (sortedPhases.length === 1) return "single";
  return "multi";
}

/** legacy 展示桶：single 携带真名，其余落缺省分区（分区清单不含 default——sound-or-multi）。 */
function legacyPhaseBucket(sortedPhases: string[], certainty: WorkflowDagPhaseCertainty): string {
  return certainty === "single" ? (sortedPhases[0] as string) : WORKFLOW_DAG_DEFAULT_PHASE;
}

/**
 * 派发点登记按 span 键索引（分析器产物与本文件 re-parse AST 是两棵树，节点引用不
 * 共享——同源文本同配置解析节点 span 一致，跨树匹配以 span 为键）。
 * 产出节点清单 + 所在 scope 的 sites 回填 + span 键索引；结尾按源码序排各 scope 的 sites。
 */
function registerDispatchNodes(
  source: string,
  analysis: WorkflowScriptAnalysis,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  lineOffsets: number[],
  phaseRank: (name: string) => number,
): { nodes: WorkflowDagNode[]; siteBySpan: Map<string, DagSiteNode> } {
  const siteBySpan = new Map<string, DagSiteNode>();
  const nodes: WorkflowDagNode[] = [];
  for (const site of analysis.dispatchSites) {
    const scope = scopeAt(root, site.callNode.start);
    const name = resolveSiteName(source, site, lineOffsets, analysis.constructions, root, scope);
    const facts = phaseFacts(root, callSites, scope, site.callNode.start, 0);
    const sortedPhases = [...facts.phases].sort((a, b) => phaseRank(a) - phaseRank(b));
    const certainty = phaseCertaintyOf(sortedPhases, facts.dynamic);
    const node: WorkflowDagNode = {
      id: `agent-L${site.line}-C${site.column}`,
      kind: nodeKindOf(site),
      templateName: name.templateName,
      matchPattern: name.matchPattern,
      phase: legacyPhaseBucket(sortedPhases, certainty),
      line: site.line,
      col: site.column,
      label: name.label,
      phaseCertainty: certainty,
      possiblePhases: sortedPhases,
    };
    nodes.push(node);
    const siteNode: DagSiteNode = { node, callNode: site.callNode, scope, start: site.callNode.start };
    scope.sites.push(siteNode);
    siteBySpan.set(spanKey(site.callNode), siteNode);
  }
  for (const scope of allScopes(root)) scope.sites.sort((a, b) => a.start - b.start);
  return { nodes, siteBySpan };
}

/**
 * 绑定声明 init → 承载的派发点节点 id 集：await 派发点 / await parallel·pipeline 展开 /
 * 直呼派发点；无可追踪绑定 = undefined。
 */
function bindingTargetIds(init: AcornNode, siteBySpan: Map<string, DagSiteNode>): string[] | undefined {
  if (init.type !== "AwaitExpression") {
    const direct = siteBySpan.get(spanKey(init));
    return direct !== undefined ? [direct.node.id] : undefined;
  }
  const arg = init.argument as AcornNode;
  const direct = siteBySpan.get(spanKey(arg));
  if (direct !== undefined) return [direct.node.id];
  if (isGlobalCall(arg, "parallel") || isGlobalCall(arg, "pipeline")) {
    return siteCallNodesInSpan(arg, siteBySpan).map((call) => call.node.id);
  }
  return undefined;
}

/** 绑定名 → 节点 id 集登记（单名整集；数组解构按位一一对应，缺位跳过；空集不登记）。 */
function applyBindingIds(
  scope: DagScope,
  binding: { kind: "single"; name: string } | { kind: "array"; names: string[] },
  ids: string[],
): void {
  const cleaned = ids.filter((id) => id !== "");
  if (cleaned.length === 0) return;
  if (binding.kind === "single") scope.bindings.set(binding.name, cleaned);
  else binding.names.forEach((name, i) => { if (cleaned[i] !== undefined) scope.bindings.set(name, [cleaned[i] as string]); });
}

/**
 * 变量绑定登记（dataflow 边源）：await 派发点 / await parallel·pipeline 的绑定，
 * 登记在绑定声明所在作用域（消费点只对同作用域绑定产 dataflow 边——跨函数保守不产）。
 */
function registerBindingsInScope(scope: DagScope, topLevelBody: AcornNode, siteBySpan: Map<string, DagSiteNode>): void {
  const body = (scope.fn?.body as AcornNode | undefined) ?? topLevelBody;
  const walk = (node: AcornNode): void => {
    if (node !== body && isAnyFunction(node)) return;
    if (node.type === "VariableDeclarator") {
      const init = node.init as AcornNode | undefined;
      const binding = declaratorNames(node.id as AcornNode | undefined);
      if (init != null && binding !== undefined) {
        const ids = bindingTargetIds(init, siteBySpan);
        if (ids !== undefined) applyBindingIds(scope, binding, ids);
      }
    }
    for (const child of childNodes(node)) walk(child);
  };
  walk(body);
}

/**
 * 并行组：parallel() 直呼实参子树内的派发点（语法事实，与 phase 无关）；
 * span 同时用于相邻对过滤——并行成员间无顺序语义，不产 sequence 边。
 */
function collectParallelGroups(program: AcornNode, siteBySpan: Map<string, DagSiteNode>): {
  parallelSpans: Array<{ start: number; end: number }>;
  parallelGroups: WorkflowDagParallelGroup[];
} {
  const parallelSpans: Array<{ start: number; end: number }> = [];
  const parallelGroups: WorkflowDagParallelGroup[] = [];
  const visit = (node: AcornNode): void => {
    if (isGlobalCall(node, "parallel")) {
      parallelSpans.push({ start: node.start, end: node.end });
      const arg = (node.arguments as AcornNode[])[0];
      if (arg != null) {
        const memberIds = siteCallNodesInSpan(arg, siteBySpan).map((call) => call.node.id);
        if (memberIds.length > 0) parallelGroups.push({ nodeIds: memberIds });
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return { parallelSpans, parallelGroups };
}

/** 两派发点同落一个 parallel() span 内（并行成员对互为并发，不产相邻边）。 */
function inSameParallelSpan(parallelSpans: Array<{ start: number; end: number }>, posA: number, posB: number): boolean {
  return parallelSpans.some((s) => spanContains(s.start, s.end, posA) && spanContains(s.start, s.end, posB));
}

/**
 * 互斥臂判定：a 与 b（chainB = b 的分支帧链，外 → 内）共享任一祖先分支帧且在该帧不同臂
 * → 两臂互斥，不产边。
 */
function isMutuallyExclusivePair(scope: DagScope, aPos: number, chainB: BranchHit[]): boolean {
  for (const hit of chainB) {
    if (!spanContains(hit.frame.start, hit.frame.end, aPos)) continue;
    const armA = branchChainAt(scope, aPos).find((h) => h.frame === hit.frame)?.arm;
    if (armA !== undefined && armA !== hit.arm) return true;
  }
  return false;
}

/**
 * 相邻对经 b 的分支帧链裁决。返回 true = 本对已收口（互斥无边 / conditional 已产），
 * false = 落 sequence（含 b 无分支帧上下文的形态）。
 */
function pushBranchScopedEdge(
  source: string,
  scope: DagScope,
  a: DagSiteNode,
  b: DagSiteNode,
  candidates: EdgeCandidate[],
): boolean {
  const chainB = branchChainAt(scope, b.start);
  if (chainB.length === 0) return false;
  if (isMutuallyExclusivePair(scope, a.start, chainB)) return true;
  const innermost = chainB[chainB.length - 1] as BranchHit;
  if (a.start < innermost.frame.start) {
    // a 在 b 的最内分支帧之前 → 进入分支的 conditional 边（谓词随边）
    candidates.push({ from: a.node.id, to: b.node.id, kind: "conditional", predicate: sourceSlice(source, innermost.frame.testNode) });
    return true;
  }
  // a 在同臂内前序 → sequence（落到下方统一产出）
  return false;
}

/** 相邻对 → 边：先经分支帧链裁决（conditional / 互斥收口），缺省产 sequence。 */
function pushAdjacentPairEdge(source: string, scope: DagScope, a: DagSiteNode, b: DagSiteNode, candidates: EdgeCandidate[]): void {
  if (pushBranchScopedEdge(source, scope, a, b, candidates)) return;
  candidates.push({ from: a.node.id, to: b.node.id, kind: "sequence" });
}

/**
 * 相邻对边（sequence / conditional）：可产边节点先过滤（single + 非循环携带）——被过滤点
 * 不挡住前后可见点的相邻配对（如 before → [循环体节点] → after：循环体零跨点边，但
 * before→after 顺序是事实）；并行成员对在配对时判定（同一 parallel() 调用的成员互为并发，
 * 不产相邻边）。
 */
function collectAdjacentPairEdges(
  source: string,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  parallelSpans: Array<{ start: number; end: number }>,
  candidates: EdgeCandidate[],
): void {
  const isVisible = (site: DagSiteNode): boolean =>
    site.node.phaseCertainty === "single" && !inLoopContext(root, callSites, scope, site.start, 0);
  const visible = scope.sites.filter(isVisible);
  for (let i = 1; i < visible.length; i++) {
    const a = visible[i - 1] as DagSiteNode;
    const b = visible[i] as DagSiteNode;
    if (inSameParallelSpan(parallelSpans, a.start, b.start)) continue;
    pushAdjacentPairEdge(source, scope, a, b, candidates);
  }
}

/** dataflow 端点资格：消费点 single 且非循环携带（绑定登记侧已保证另一端 single）。 */
function isDataflowEligibleSite(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  site: DagSiteNode,
): boolean {
  if (site.node.phaseCertainty !== "single") return false;
  return !inLoopContext(root, callSites, scope, site.start, 0);
}

/** 绑定源 id 集 → dataflow 边（自引用不产——绑定自己吃自己的输出无图语义）。 */
function pushBindingEdges(site: DagSiteNode, fromIds: string[], candidates: EdgeCandidate[]): void {
  for (const from of fromIds) {
    if (from !== site.node.id) candidates.push({ from, to: site.node.id, kind: "dataflow" });
  }
}

/** 单个消费点的 dataflow 边产出：实参引用到的本层绑定逐名产边（未登记名跳过）。 */
function pushDataflowEdgesForSite(scope: DagScope, site: DagSiteNode, candidates: EdgeCandidate[]): void {
  const refs = new Set<string>();
  for (const arg of site.callNode.arguments as AcornNode[]) collectIdentifierRefs(arg, refs);
  for (const name of refs) {
    const fromIds = scope.bindings.get(name);
    if (fromIds === undefined) continue;
    pushBindingEdges(site, fromIds, candidates);
  }
}

/** dataflow：本层绑定的消费点（实参引用）→ 边（两端 single 且非循环携带）。 */
function collectDataflowEdges(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  candidates: EdgeCandidate[],
): void {
  for (const site of scope.sites) {
    if (!isDataflowEligibleSite(root, callSites, scope, site)) continue;
    pushDataflowEdgesForSite(scope, site, candidates);
  }
}

/** 边候选：同作用域内源码序相邻对（sequence / conditional）+ dataflow，逐 scope 收集。 */
function collectEdgeCandidates(
  source: string,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  parallelSpans: Array<{ start: number; end: number }>,
): EdgeCandidate[] {
  const candidates: EdgeCandidate[] = [];
  for (const scope of allScopes(root)) {
    collectAdjacentPairEdges(source, root, callSites, scope, parallelSpans, candidates);
    collectDataflowEdges(root, callSites, scope, candidates);
  }
  return candidates;
}

function buildDag(source: string, analysis: WorkflowScriptAnalysis): WorkflowDag {
  // 方言已过 lint（analysis.unsupported 为 false 的前提下才进入本函数），同配置 re-parse
  // 必成功——作用域树需要 program AST（分析器产物不携带，纯函数 re-parse 零 IO 毫秒级）；
  // 失败抛出由 parseWorkflowDag 的组装期错误边界归 parse_failed。
  const ast = acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
  }) as unknown as AcornNode;

  const phaseIndex = buildPhaseIndex(analysis);

  const root = buildScopeTree(ast);
  const callSites = collectCallSites(ast);
  const lineOffsets = lineStartOffsets(source);

  const { nodes, siteBySpan } = registerDispatchNodes(source, analysis, root, callSites, lineOffsets, phaseIndex.rank);

  for (const scope of allScopes(root)) registerBindingsInScope(scope, ast, siteBySpan);

  const { parallelSpans, parallelGroups } = collectParallelGroups(ast, siteBySpan);

  const candidates = collectEdgeCandidates(source, root, callSites, parallelSpans);

  const deduped = dedupeEdges(candidates);
  const edges: WorkflowDagEdge[] = deduped.map((e, i) => ({ ...e, id: `edge-${i}` }));
  return {
    nodes,
    edges,
    phases: phaseIndex.phases,
    parallelGroups,
    loops: [],
  };
}

/**
 * 解析 workflow 脚本为静态 DAG 蓝图（纯函数；三分支错误边界 fail-fast）。
 *
 * - parse_failed：acorn 语法错 / 组装期内部异常（不产半个错误 DAG）；
 * - unsupported：方言 lint error（analysis.unsupported）——findings 摘要随行；
 * - 绿：消费分析事实组装 DAG（sound-or-multi phase 判定，宁缺勿错边）。
 *
 * @param scriptSource 脚本全文（record `run-created` 的 scriptSource / 脚本文件原文）
 */
export function parseWorkflowDag(scriptSource: string): WorkflowDagParseResult {
  const analyzed = analyzeWorkflowScript(scriptSource);
  if (!analyzed.ok) {
    return { ok: false, code: "parse_failed", message: analyzed.message };
  }
  const { analysis } = analyzed;
  if (analysis.unsupported) {
    const errors = analysis.findings.filter((f) => f.severity === "error");
    return {
      ok: false,
      code: "unsupported",
      message:
        `workflow script failed dialect lint (${errors.length} error(s)): ` +
        errors.map((f) => `${f.ruleId}@L${f.line}`).join(", "),
      findings: analysis.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line, message: f.message })),
    };
  }
  try {
    return { ok: true, dag: buildDag(scriptSource, analysis) };
  } catch (err) {
    return {
      ok: false,
      code: "parse_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
