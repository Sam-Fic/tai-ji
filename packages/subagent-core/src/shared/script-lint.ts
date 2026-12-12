/**
 * Workflow Extension — 静态 lint
 *
 * 在执行前捕获常见的 workflow 脚本 API 误用。纯函数，零副作用，零 IO。
 *
 * 设计：
 * - lint 是编排层关注（非技术资源），归属 Engine 层。
 * - **方言规则单源**：R-A/R-B/R-C/R-D/R-F/R-G 的 finding 由 analyzeWorkflowScript
 *   产出，lint 只做映射——lint 与 workflow-dag-parser 是同一棵 AST 的两个消费者，
 *   规则判据各自实现必然漂移。
 * - **方言外旧规则（legacy-*）**：判据从正则/逐行括号配对迁移为 acorn AST 独立小
 *   遍历。analysis 契约只暴露产物清单（不含 program），故本文件经
 *   parseWorkflowScriptSource（解析参数单源，analyzeWorkflowScript 同一函数）再
 *   parse 一次作遍历根——同源同参数必然同树，坐标可对拍；方言判据不在此重复实现。
 * - LintFinding/LintResult 类型规范的 canonical 源在本文件。
 *
 * 检查项（ruleId：R-* = 方言规则映射；legacy-* = 本文件 AST 遍历）：
 * 1. 必须含派发点（direct / dispatch-helper-call / chained-ask 之一）；无派发点且
 *    无 NO_AGENT 显式登记 → error（legacy-entry-point；纯 phase 调用同样 error）
 * 2. agent 选项中 outputSchema 当 key 用 → 应为 schema（legacy-outputSchema）
 * 3. result.output / result.parsedOutput / result.content → agent 返回未包装值
 *    （legacy-result-output）
 * 4. readFileSync 读状态文件 → 脆弱（warning，legacy-sync-fs）
 * 5. unlinkSync 清理状态 → 与 subprocess 文件读竞态（warning，legacy-unlink-sync）
 * 6. 未 await 的 async IIFE + 内部调 agent/parallel/pipeline → 子进程被提前 kill
 *    （legacy-bare-iife）
 * 7. agent() 缺 description/label → TUI /workflows 显示 '(unnamed)'（warning，
 *    legacy-agent-description）
 * 8. meta.phases 非字符串数组（对象数组等）→ 引擎忽略（warning，legacy-meta-phases）
 * 9. meta.phases 声明与 phase() 调用不一致 → 运行时分组与声明脱节（warning，
 *    legacy-phase-consistency）
 * 10. 语法错脚本 → 单条 parse-failed error（parse_failed 即 lint 失败）
 11. lint 内部两次解析不一致（防御分支，理论不可达）→ warning（internal-parse-drift）
 *
 * 历史修正的语义保留（AST 判据下天然满足）：
 * - I-10（schema 块内嵌 description 不算 agent 选项 description）：只看第一实参
 *   对象字面量的直接属性 key，schema 子树里的 description key 天然不可见。
 * - MF-4（字符串/注释里的 "agent(s)" 不误触发）：AST 只登记真实 CallExpression，
 *   字面量文本无节点。
 *
 * 层归属：Engine。
 */

import type { AgentMeta } from "./resource-meta.ts";
import { parseResourceMeta } from "./meta-parser.ts";
import type { AcornNode, WorkflowScriptAnalysis } from "./script-analysis.ts";
import { analyzeWorkflowScript, parseWorkflowScriptSource } from "./script-analysis.ts";

/** m4 W2：meta 描述字段长度上限（§5.1 注入段预算约束）。 */
const DESC_MAX_LENGTH = 200;
/** m4 W4：agent examples 最少条数（正反各一需 ≥2）。 */
const EXAMPLES_MIN_COUNT = 2;
/** m5：examples 上限（注入是每 turn 常驻成本——防数据无界膨胀）。 */
const EXAMPLES_MAX_COUNT = 4;

/** Lint 检查发现项。 */
export interface LintFinding {
 /** error = 会导致运行时崩溃; warning = 可能的错误 */
  severity: "error" | "warning";
  line: number;
  message: string;
  suggestion: string;
  /**
   * 规则 id：R-* = 方言规则（script-analysis 规则表闭集，与 parser 共享）；
   * legacy-* = 方言外旧规则（本文件 AST 遍历）；parse-failed = 语法错；
   * internal-parse-drift = lint 内部两次解析不一致（防御分支，理论不可达）。
   */
  ruleId?: string;
}

/** Lint 检查结果。 */
export interface LintResult {
  valid: boolean;
  findings: LintFinding[];
}

// ── 本地 AST 遍历辅助（legacy-* 规则的独立小遍历）────────────────
//
// 解析参数与 script-analysis.analyzeWorkflowScript 逐字一致——同一源码两次解析
// 产生相同的树，lint 与 analysis 的坐标因此可对拍。lintScript 只在 analysis ok
// 之后才使用本解析（失败分支不可达，防御性跳过相关检查）。

const isAstNode = (v: unknown): v is AcornNode =>
  typeof v === "object" && v !== null && typeof (v as AcornNode).type === "string";

/** 先序遍历 AST 子树（Object.values 展开，无父引用无环）。 */
function walkAst(node: AcornNode, visit: (n: AcornNode) => void): void {
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isAstNode(item)) walkAst(item, visit);
    } else if (isAstNode(value)) {
      walkAst(value, visit);
    }
  }
}

/** Identifier → 父节点表（bare async IIFE 的接住判定需要 parent；首父即唯一父）。 */
function buildParentMap(program: AcornNode): Map<AcornNode, AcornNode> {
  const map = new Map<AcornNode, AcornNode>();
  const visit = (node: AcornNode): void => {
    for (const value of Object.values(node)) {
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (isAstNode(child) && !map.has(child)) {
          map.set(child, node);
          visit(child);
        }
      }
    }
  };
  visit(program);
  return map;
}

/** 对象属性 key 的静态名（Identifier / 字符串字面量；computed key 静态不可见不认）。 */
function propKeyName(prop: AcornNode): string | undefined {
  if ((prop.computed as boolean) === true) return undefined;
  const key = prop.key as AcornNode;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

/** 调用点的第一实参，且为对象字面量（其余形态选项在运行时构造，调用点静态不可见）。 */
function firstObjectArg(callNode: AcornNode): AcornNode | undefined {
  const first = (callNode.arguments as AcornNode[])[0];
  return first != null && first.type === "ObjectExpression" ? first : undefined;
}

// ── 入口检查 ──────────────────────────────────────────────────

/**
 * 入口检查：脚本必须含至少一个派发点（agent 直呼 / 派发 helper 调用 / .ask 链）。
 * 纯 phase 调用（分区但零派发）同样 error——不派发的脚本等于空跑。
 * 豁免：构建器对「无 agent 调用点」的脚本经源内 NO_AGENT 注释显式登记
 * （wait-until 形态）。
 */
function checkEntryPoint(source: string, analysis: WorkflowScriptAnalysis): LintFinding[] {
  if (analysis.dispatchSites.length > 0 || source.includes("NO_AGENT")) return [];
  return [
    {
      severity: "error",
      line: 0,
      ruleId: "legacy-entry-point",
      message: "Workflow script must call agent(), parallel(), or pipeline() at least once.",
      suggestion: "Add at least one agent(), parallel(), or pipeline() invocation.",
    },
  ];
}

// ── agent 调用选项检查（outputSchema 当 key）─────────────────────

/**
 * 检查派发点 opts 的错误选项 key：outputSchema 作为 KEY 使用 → error。
 * 只标记作为 KEY（属性名 / 简写 / `{ ...outputSchema }` 展开——schema 对象整体误展
 * 进 opts，与旧判据同报），作为 VALUE 合法（{ schema: outputSchema }）——直接属性
 * key 判定天然成立。覆盖全部 direct 派发点（parallel 数组 / .map 成员 / pipeline
 * 成员里的 agent 直呼同属 direct 派发点）。
 */
function checkAgentCallOptions(analysis: WorkflowScriptAnalysis): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const site of analysis.dispatchSites) {
    const obj = firstObjectArg(site.callNode);
    if (obj == null) continue;
    for (const prop of obj.properties as AcornNode[]) {
      let hit = false;
      if (prop.type === "Property") {
        hit = propKeyName(prop) === "outputSchema";
      } else if (prop.type === "SpreadElement") {
        const arg = prop.argument as AcornNode;
        hit = arg.type === "Identifier" && arg.name === "outputSchema";
      }
      if (hit) {
        findings.push({
          severity: "error",
          line: prop.loc?.start.line ?? site.line,
          ruleId: "legacy-outputSchema",
          message: "`outputSchema` is not a valid agent() option.",
          suggestion: "Use `schema` instead of `outputSchema`.",
        });
      }
    }
  }
  return findings;
}

// ── result 字段访问检查 ───────────────────────────────────────

/** agent 返回未包装值——result.output/parsedOutput/content 三个字段不存在。 */
const RESULT_FIELDS = new Set(["output", "parsedOutput", "content"]);

/**
 * `result.<field>` 点号成员访问 → error。
 * computed（result["output"]）与 optional chaining（result?.output）形态与旧行级
 * 正则一致不匹配（旧判据只认 `result.output` 点号形态）。
 */
function checkResultFieldAccess(program: AcornNode): LintFinding[] {
  const findings: LintFinding[] = [];
  walkAst(program, (node) => {
    if (node.type !== "MemberExpression") return;
    if ((node.computed as boolean) === true || (node.optional as boolean) === true) return;
    const prop = node.property as AcornNode;
    if (!(prop.type === "Identifier" && typeof prop.name === "string" && RESULT_FIELDS.has(prop.name))) return;
    const obj = node.object as AcornNode;
    if (!(obj.type === "Identifier" && obj.name === "result")) return;
    findings.push({
      severity: "error",
      line: node.loc?.start.line ?? 0,
      ruleId: "legacy-result-output",
      message: `\`result.${prop.name}\` does not exist. agent() returns the unwrapped value directly.`,
      suggestion: "Use `const value = await agent(...)` and access `value` directly.",
    });
  });
  return findings;
}

// ── 文件传状态检查 ────────────────────────────────────────────

/**
 * 文件传状态 / unlinkSync 清理（warning）。
 *
 * 判据与旧行级正则逐字一致（含「不检查 require("fs") 来源」——脚本多为注入全局
 * 或裸调用形态），只是命中范围从「整行文本」收窄到「AST 定位的调用片段」：
 * 注释/字符串里的形态不再误报（MF-4 同族）；跨行调用反而可检出（旧逐行正则的
 * `.` 不跨行，多行实参漏报）。
 */
function checkStateFileCalls(source: string, program: AcornNode): LintFinding[] {
  const findings: LintFinding[] = [];
  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as AcornNode;
    let name: string | undefined;
    if (callee.type === "Identifier") {
      name = callee.name as string;
    } else if (callee.type === "MemberExpression" && (callee.computed as boolean) !== true) {
      const prop = callee.property as AcornNode;
      if (prop.type === "Identifier") name = prop.name as string;
    }
    if (name !== "readFileSync" && name !== "unlinkSync") return;
    const snippet = source.slice(node.start, node.end);
    if (name === "readFileSync") {
      if (!/readFileSync\(.*STATE.*\)|readFileSync\(.*state.*\.json/i.test(snippet)) return;
      findings.push({
        severity: "warning",
        line: node.loc?.start.line ?? 0,
        ruleId: "legacy-sync-fs",
        message: "Reading a state file between agent calls is fragile (subprocess file access).",
        suggestion:
          "Use agent() with `schema` to get structured output directly, avoiding file I/O for state passing.",
      });
    } else {
      if (!/unlinkSync.*state/i.test(snippet)) return;
      findings.push({
        severity: "warning",
        line: node.loc?.start.line ?? 0,
        ruleId: "legacy-unlink-sync",
        message: "unlinkSync in finally may race with agent subprocess file reads.",
        suggestion: "Avoid file-based state passing; use agent() `schema` for structured output.",
      });
    }
  });
  return findings;
}

// ── 未 await 的 async IIFE 检测 ───────────────────────────────

/** IIFE 体内判定用的编排入口名（phase 是分区不是派发，与旧入口词表一致不含）。 */
const IIFE_ENTRY_NAMES = new Set(["agent", "parallel", "pipeline"]);

/**
 * 未 await 的 async IIFE，且其内部调用了 agent/parallel/pipeline。
 *
 * [HISTORICAL] 教训来源：daily-news-impact.js 用 (async function main(){...})();
 * 包裹整个脚本，worker 外层 IIFE 不等内层 IIFE 就 postMessage("return")，主线程
 * transition done → release runtime → controller.abort() → spawn 后 2ms SIGKILL
 * 子进程。诊断耗时 4 回合：先后误判为 model 故障 / 工具缺失 / turn-signal abort /
 * 并发门闩 gate 异常，最终靠 worker-host → handleReturn → release → abort 的
 * 调用栈定位。
 *
 * severity 分派（旧 isIIFEAwaited 的文本扫描逐条对齐为 parent 节点判定）：
 * - **error**：IIFE 调用是孤立语句表达式（parent = ExpressionStatement，
 *   fire-and-forget）——旧「`;{}）` 前缀 / 行首」孤立判定。
 * - **不报**：parent = AwaitExpression——旧 lookbehind `(?<!await\s)` 排除的
 *   await 前缀。
 * - **warning**：其余一切父位（= / return / 实参 / .then() 链 / 数组成员 /
 *   条件表达式……）——旧「接住」判定把「赋值后稍后 await」「return 给外层
 *   await」都视为可能合法，提醒作者确认 Promise 真的被 await，不阻断运行。
 *
 * 与旧实现的差异（方向均为检出增强，不产生新误报）：IIFE 体内「含编排调用」由
 * 子树遍历判定（旧为文本正则，字符串里的 "agent(" 会误判）；gate 用
 * dispatchSites 判空（旧为全文 agent( 文本命中——注释/字符串命中即放行）。
 */
function checkBareAsyncIIFE(program: AcornNode, analysis: WorkflowScriptAnalysis): LintFinding[] {
  if (analysis.dispatchSites.length === 0) return [];
  const parents = buildParentMap(program);
  const findings: LintFinding[] = [];
  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as AcornNode;
    if (!(callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression")) return;
    if ((callee.async as boolean) !== true) return;

    let hasDispatchInside = false;
    walkAst(callee.body as AcornNode, (n) => {
      if (n.type !== "CallExpression") return;
      const c = n.callee as AcornNode;
      if (c.type === "Identifier" && IIFE_ENTRY_NAMES.has(c.name as string)) hasDispatchInside = true;
    });
    if (!hasDispatchInside) return;

    const parent = parents.get(node);
    if (parent?.type === "AwaitExpression") return;
    const line = callee.loc?.start.line ?? 0;
    if (parent?.type === "ExpressionStatement") {
      findings.push({
        severity: "error",
        line,
        ruleId: "legacy-bare-iife",
        message:
          "Top-level async IIFE is a fire-and-forget statement. The worker's outer IIFE will post `return` before agent() resolves, killing the subprocess via runtime abort.",
        suggestion:
          "Remove the IIFE wrapper and use top-level await directly (the worker already wraps your script in an async IIFE). Or `await` the IIFE: `await (async function main() { ... })();`.",
      });
      return;
    }
    findings.push({
      severity: "warning",
      line,
      ruleId: "legacy-bare-iife",
      message:
        "Async IIFE wrapping agent() is assigned/returned but must be awaited. If the surrounding context does not await this Promise, the worker will post `return` early and kill in-flight agent() subprocesses.",
      suggestion:
        "Verify the surrounding code awaits this IIFE's Promise. When unsure, prefer top-level await directly (the worker already wraps your script in an async IIFE).",
    });
  });
  return findings;
}

// ── 显示性检查（description / phases）─────────────────────────

/**
 * agent() 缺 description/label（warning）——worker-script-builder 取
 * `firstArg.label || firstArg.description` 作 TUI 显示名，两者都缺 → node.agent
 * 为空 → /workflows 视图显示 '(unnamed)'。
 *
 * 只检查 direct 派发点：helper 调用点 / .ask 点的显示名分别由第一实参与模板名
 * 承载。I-10 语义：只看第一实参对象字面量的**直接**属性 key——schema 子树内嵌
 * 的 `description:`（JSON Schema 字段说明）不可见，不误判为已提供。非对象字面量
 * 实参（agent(call) / agent(expr())）与展开形态（{ ...call, ... }）：选项在运行时
 * 构造，调用点静态不可见——无法验证即不报（MF-4 三连误报修正）。
 */
function checkAgentDescription(analysis: WorkflowScriptAnalysis): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const site of analysis.dispatchSites) {
    if (site.kind !== "direct") continue;
    const obj = firstObjectArg(site.callNode);
    if (obj == null) continue;
    let hasSpread = false;
    let hasName = false;
    for (const prop of obj.properties as AcornNode[]) {
      if (prop.type === "SpreadElement") { hasSpread = true; break; }
      const key = propKeyName(prop);
      if (key === "description" || key === "label") { hasName = true; break; }
    }
    if (hasSpread || hasName) continue;
    findings.push({
      severity: "warning",
      line: site.line,
      ruleId: "legacy-agent-description",
      message: "agent() call without `description` (or `label`) will show as '(unnamed)' in TUI.",
      suggestion:
        "Add `description: 'kebab-case-name'` to agent() opts for readable /workflows display.",
    });
  }
  return findings;
}

/** 数组字面量元素是否全部为字符串字面量（零表达式模板与旧判据一致不算）。 */
const isStringLiteralNode = (node: AcornNode): boolean =>
  node.type === "Literal" && typeof node.value === "string";

/**
 * meta.phases 类型检查（warning）：字符串数组之外的形态（对象数组等）被引擎忽略。
 * 两条来源互斥：const meta 形态走 AST 腿（@pi-meta 是块注释，AST 不可见）；
 * @pi-meta 形态走 parseResourceMeta 产物腿（AST 腿零命中）。空数组不报（与旧
 * 正则 `\[s*\{` 对空数组不命中一致）。
 */
function checkMetaPhases(program: AcornNode, meta: unknown): LintFinding[] {
  const findings: LintFinding[] = [];
  const report = (line: number): void => {
    findings.push({
      severity: "warning",
      line,
      ruleId: "legacy-meta-phases",
      message:
        "`meta.phases` should be a string array like ['phase1','phase2']. Object arrays are ignored by the engine.",
      suggestion:
        "Use `phases: ['analyze','fix']`. Engine groups nodes by runtime `phase()` calls, not by `meta.phases` declarations.",
    });
  };
  walkAst(program, (node) => {
    if (node.type !== "ObjectExpression") return;
    for (const prop of node.properties as AcornNode[]) {
      if (prop.type !== "Property" || propKeyName(prop) !== "phases") continue;
      const value = prop.value as AcornNode;
      if (value.type !== "ArrayExpression") continue;
      const elements = (value.elements as AcornNode[]).filter((el): el is AcornNode => el != null);
      if (elements.length > 0 && !elements.every(isStringLiteralNode)) {
        report(prop.loc?.start.line ?? 0);
      }
    }
  });
  // @pi-meta 腿：phases 经 typecheckPhases 规范为 (string | {title})[]——存在对象
  // 元素即非字符串数组。行号不可得（声明在块注释内），报 line 0。
  const metaPhasesRaw = (meta as { phases?: unknown } | null | undefined)?.phases;
  if (Array.isArray(metaPhasesRaw) && metaPhasesRaw.length > 0 &&
      metaPhasesRaw.some((p) => typeof p !== "string")) {
    report(0);
  }
  return findings;
}

/**
 * phases 声明收集（consistency 的 declared 侧）：const meta 形态 AST 腿（全字符串
 * 数组的元素，行号 = 数组起点行）∪ analysis.metaPhases（@pi-meta 声明序——注释内
 * 形态 AST 不可见，行号 0）。对象数组跳过提取（类型问题归 checkMetaPhases，与旧
 * 判据一致：不从对象字段误抽字符串作声明）。
 */
function collectDeclaredPhases(program: AcornNode, analysis: WorkflowScriptAnalysis): Map<string, number> {
  const declared = new Map<string, number>();
  walkAst(program, (node) => {
    if (node.type !== "ObjectExpression") return;
    for (const prop of node.properties as AcornNode[]) {
      if (prop.type !== "Property" || propKeyName(prop) !== "phases") continue;
      const value = prop.value as AcornNode;
      if (value.type !== "ArrayExpression") continue;
      const elements = (value.elements as AcornNode[]).filter((el): el is AcornNode => el != null);
      if (!elements.every(isStringLiteralNode)) continue;
      const line = value.loc?.start.line ?? 0;
      for (const el of elements) {
        const name = el.value as string;
        if (!declared.has(name)) declared.set(name, line);
      }
    }
  });
  if (analysis.metaPhases !== undefined) {
    for (const name of analysis.metaPhases) {
      if (!declared.has(name)) declared.set(name, 0);
    }
  }
  return declared;
}

/**
 * meta.phases 声明与 phase() 调用的一致性（warning）。
 *
 * - 声明了但从未 phase() 调用 → warning（运行时分组用不上，声明形同虚设）
 * - phase() 调用了但未声明 → warning（声明遗漏，meta.phases 失去文档价值）
 *
 * called 消费 analysis.phaseLiterals（R-B 保证全部是字符串字面量直呼——不 sound
 * 的名字不登记），行号由同一判据的 AST 遍历补齐。两者都为空时跳过（脚本不使用
 * phase 机制，不报）。
 */
function checkPhaseConsistency(program: AcornNode, analysis: WorkflowScriptAnalysis): LintFinding[] {
  const declared = collectDeclaredPhases(program, analysis);

  const callLines = new Map<string, number>();
  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as AcornNode;
    if (!(callee.type === "Identifier" && callee.name === "phase")) return;
    const arg = (node.arguments as AcornNode[])[0];
    if (!isStringLiteralNode(arg)) return;
    if (!callLines.has(arg.value as string)) {
      callLines.set(arg.value as string, node.loc?.start.line ?? 0);
    }
  });
  const called = new Map<string, number>();
  for (const name of analysis.phaseLiterals) {
    if (!called.has(name)) called.set(name, callLines.get(name) ?? 0);
  }

  if (declared.size === 0 && called.size === 0) return [];
  const findings: LintFinding[] = [];

  for (const [name, line] of declared) {
    if (!called.has(name)) {
      findings.push({
        severity: "warning",
        line,
        ruleId: "legacy-phase-consistency",
        message: `declared phase '${name}' never set via phase().`,
        suggestion: `Add phase('${name}') before the agent() calls belonging to this phase, or remove it from meta.phases.`,
      });
    }
  }

  for (const [name, line] of called) {
    if (!declared.has(name)) {
      findings.push({
        severity: "warning",
        line,
        ruleId: "legacy-phase-consistency",
        message: `phase('${name}') called but not in meta.phases.`,
        suggestion: `Add '${name}' to meta.phases array, e.g. phases: [..., '${name}'].`,
      });
    }
  }

  return findings;
}

/** 方言 findings → LintFinding（ruleId 原样保留——lint 与 parser 共享规则表产出）。 */
function dialectFindings(analysis: WorkflowScriptAnalysis): LintFinding[] {
  return analysis.findings.map((f) => ({
    severity: f.severity,
    line: f.line,
    ruleId: f.ruleId,
    message: f.message,
    suggestion: f.suggestion,
  }));
}

// ── meta 质量检查（W1-W5，与 AST 无关）────────────────────────

/**
 * W2/W3 共享 helper：meta 描述字段长度上限 + 单句判定（workflow lintScript 与
 * agent lintAgentMeta 共用同一规则——S-5 对称，避免 agent 长 description 常驻膨胀）。
 *
 * W2：>200 字符 → error。
 * W3：括号内容剥离（（…）/（…）与 (...)）后含换行/。；/'. ' 分句 → error。
 * 输出格式与 severity 约定与 checkMetaQuality 一致（error / line 1 / meta.<field> 前缀）。
 */
function checkMetaFieldQuality(field: string, value: string): LintFinding[] {
  const findings: LintFinding[] = [];
  // W2
  if (value.length > DESC_MAX_LENGTH) {
    findings.push({
      severity: "error",
      line: 1,
      message: `meta.${field} 长度 ${value.length} 超过 ${DESC_MAX_LENGTH} 字符（§5.1 注入段预算约束）`,
      suggestion: "精简为单句路由描述，细节移入 usage",
    });
  }
  // W3：括号剥离后分句判定
  const stripped = value
    .replace(/（[^）]*）/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\b(?:e\.g|i\.e)\.\s/g, ""); // 缩写剔除（exec-review F8：括号外 e.g. 不误报）
  if (/[\n。；]|\.\s/.test(stripped)) {
    findings.push({
      severity: "error",
      line: 1,
      message: `meta.${field} 非单句（含换行/分句标点）——§5.1 注入段要求一句话路由描述`,
      suggestion: "精简为单句，细节移入 when/notFor/usage",
    });
  }
  return findings;
}

/** 对象的 keys 全部收集进集合（非对象安全退化：不加任何 key）。 */
function collectObjectKeys(src: unknown, out: Set<string>): void {
  if (src === null || typeof src !== "object") return;
  for (const k of Object.keys(src as Record<string, unknown>)) out.add(k);
}

/** patternProperties 的 `^word\\d+$` 形态提取 word 前缀作参数名（其余形态不加）。 */
function collectPatternPropertyNames(pp: unknown, out: Set<string>): void {
  if (pp === null || typeof pp !== "object") return;
  for (const p of Object.keys(pp as Record<string, unknown>)) {
    const m = p.match(/^\^([a-zA-Z]+)\\d\+\$$/);
    if (m) out.add(m[1] as string);
  }
}

/** W1 参数名集合 = parameters.properties keys + patternProperties 的 word 前缀。 */
function collectDeclaredParamNames(parameters: unknown): Set<string> {
  const paramNames = new Set<string>();
  if (parameters === null || typeof parameters !== "object") return paramNames;
  const params = parameters as Record<string, unknown>;
  collectObjectKeys(params.properties, paramNames);
  collectPatternPropertyNames(params.patternProperties, paramNames);
  return paramNames;
}

/** W1：单字段内已声明参数名的 ':'/'=' 形态检查（文案见 finding）。 */
function findParamNameFindings(
  field: string,
  value: string,
  paramNames: ReadonlySet<string>,
): LintFinding[] {
  const findings: LintFinding[] = [];
  // W1：已声明参数名的 ':'/'=' 形态（参数名转义防 RegExp 注入崩溃——exec-review F2；
  // ':' 形态加 \\b 前缀防子串误报（subtask: 不命中 task——exec-review F6））
  for (const name of paramNames) {
    const nameEsc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${nameEsc}:\\s`).test(value) || new RegExp(`\\b${nameEsc}=\\S`).test(value)) {
      findings.push({
        severity: "error",
        line: 1,
        message: `meta.${field} 包含已声明参数名 '${name}'（'${name}:' / '${name}=' 形态）——参数契约请 read 脚本文件的 @pi-meta parameters 查询，description/when/notFor 只放路由信息`,
        suggestion: `从 meta.${field} 移除 '${name}: ...' / '${name}=...'，改在 parameters/usage 中声明`,
      });
    }
  }
  return findings;
}

/**
 * W1-W3：SSOT lint（m4）——保 §5.1 注入段 description 短单句、不含已声明参数名。
 * 仅对 parseResourceMeta 解析成功的 meta 执行（旧 const meta 格式不检查）。
 *
 * W1 参数名匹配（非形态匹配）：'note:'/'Example:'/'a=b' 等 prose 不误报（design-review
 * 探针实测形态匹配误报风险）；参数名集合 = meta.parameters.properties keys + patternProperties
 * 的 word 前缀（^word\\d+$ 转义形态）。检查侧 = description + when + notFor 三字段
 * （同进 §5.1 注入段）。W2/W3 抽到 checkMetaFieldQuality（lintAgentMeta 共用）。
 */
function checkMetaQuality(meta: { description?: string; when?: string; notFor?: string; parameters?: Record<string, unknown> }): LintFinding[] {
  const findings: LintFinding[] = [];
  const paramNames = collectDeclaredParamNames(meta.parameters);

  const fields: Array<[string, string]> = [
    ["description", meta.description ?? ""],
    ["when", meta.when ?? ""],
    ["notFor", meta.notFor ?? ""],
  ];
  for (const [field, value] of fields) {
    if (value.length === 0) continue;
    findings.push(...findParamNameFindings(field, value, paramNames));
    findings.push(...checkMetaFieldQuality(field, value));
  }
  return findings;
}

/**
 * W2/W3 + W4（m4/m5 挂 agent 加载路径）：description/when/notFor 长度与单句检查
 * （与 workflow 同规则，S-5 对称）+ examples 正反各一。
 * RoutingExample.positive 判别（action 是 string 非 null）；examples 缺失 → 无 finding
 * （未迁移 agent 不报错——m5 挂载安全根基）。
 */
export function lintAgentMeta(meta: AgentMeta): LintFinding[] {
  // W2/W3（S-5 对称）：agent 的 description/when/notFor 与 workflow 同规则
  // （长度上限 + 单句判定）——formatAgentList 原样注入 systemPrompt，长描述是每 turn 常驻成本。
  const findings: LintFinding[] = [];
  const fields: Array<[string, string]> = [
    ["description", meta.description],
    ["when", meta.when ?? ""],
    ["notFor", meta.notFor ?? ""],
  ];
  for (const [field, value] of fields) {
    if (value.length === 0) continue;
    findings.push(...checkMetaFieldQuality(field, value));
  }

  const examples = meta.examples;
  if (examples === undefined) return findings; // 未迁移 agent（无 examples 字段）不报错
  if (examples.length === 0) {
    findings.push({
      severity: "error",
      line: 1,
      message: `agent '${meta.name}' 声明了 examples 但为空——需 ≥2 条且正反各一`,
      suggestion: "补正向样本（何时调用）+ 反向样本（何时不调用）",
    });
    return findings;
  }
  const hasPositive = examples.some((e) => e.positive === true);
  const hasNegative = examples.some((e) => e.positive === false);
  if (examples.length < EXAMPLES_MIN_COUNT || !hasPositive || !hasNegative) {
    findings.push({
      severity: "error",
      line: 1,
      message: `agent '${meta.name}' 的 examples 需 ≥2 条且正反各一（positive:true 触发路由 + positive:false 反例）`,
      suggestion: "补正向样本（何时调用）+ 反向样本（何时不调用）",
    });
    return findings;
  }
  if (examples.length > EXAMPLES_MAX_COUNT) {
    findings.push({
      severity: "error",
      line: 1,
      message: `agent '${meta.name}' 的 examples ${examples.length} 条超过上限 ${EXAMPLES_MAX_COUNT}（注入段是每 turn 常驻成本）`,
      suggestion: "精简到 2-4 条：正反各一 + 最多 2 条冗余",
    });
  }
  return findings;
}

export function lintScript(source: string): LintResult {
  const r = analyzeWorkflowScript(source);
  if (!r.ok) {
    // 语法错脚本 lint 失败：单条 error（valid=false），不对残缺源跑后续检查
    return {
      valid: false,
      findings: [
        {
          severity: "error",
          line: 0,
          ruleId: "parse-failed",
          message: `Workflow script failed to parse: ${r.message}`,
          suggestion: "Fix the syntax error before re-running lint.",
        },
      ],
    };
  }
  const analysis = r.analysis;
  const findings: LintFinding[] = [];

  // 独立 AST（经 parseWorkflowScriptSource 单源解析，与 analyzeWorkflowScript 同树）：
  // legacy-* 规则的小遍历根。analysis 契约只暴露产物清单（不含 program），
  // 方言规则仍单源消费 analysis.findings，不在此重复实现。
  let program: AcornNode | undefined;
  try {
    program = parseWorkflowScriptSource(source);
  } catch (err) {
    // analyzeWorkflowScript 已 ok → 此分支不可达；防御性跳过独立遍历检查。
    // 跳过即 legacy-* 检查失明，不能静默——记 warning（不改 valid：脚本本身解析成功）
    findings.push({
      severity: "warning", line: 0, ruleId: "internal-parse-drift",
      message: `lint 内部两次解析不一致（analyzeWorkflowScript 已 ok 但独立解析失败）：${err instanceof Error ? err.message : String(err)}——legacy-* 检查已跳过`,
      suggestion: "检查 parseWorkflowScriptSource 的解析参数是否与 analyzeWorkflowScript 逐字一致（同源同参数必然同树）",
    });
  }

  // 方言规则（R-A/R-B/R-C/R-D/R-F/R-G）——单源映射，不重复实现
  findings.push(...dialectFindings(analysis));

  // 入口检查（必须有派发点；NO_AGENT 显式登记豁免）
  findings.push(...checkEntryPoint(source, analysis));

  // meta 单次解析：checkMetaPhases 的 @pi-meta 腿与 checkMetaQuality 共用。
  const meta = parseResourceMeta(source, "workflow");

  if (program != null) {
    // result.output / 文件传状态 / bare async IIFE / phases 声明（legacy-* AST 遍历）
    findings.push(...checkResultFieldAccess(program));
    findings.push(...checkStateFileCalls(source, program));
    findings.push(...checkBareAsyncIIFE(program, analysis));
    findings.push(...checkMetaPhases(program, meta));
    findings.push(...checkPhaseConsistency(program, analysis));
  }

  // agent 调用上下文检查（outputSchema 作为 key）+ 显示性 description
  findings.push(...checkAgentCallOptions(analysis));
  findings.push(...checkAgentDescription(analysis));

  // m4 W1-W3：meta 质量（description/when/notFor 短单句 + 不含已声明参数名）。
  // 仅对 IF1 解析成功的 @pi-meta 执行——旧 const meta 格式（D1 无 adapter）不检查。
  if (meta && meta.kind === "workflow") {
    findings.push(...checkMetaQuality(meta));
  }

  // 按行号排序，稳定输出
  findings.sort((a, b) => a.line - b.line);

  return {
    valid: !findings.some((f) => f.severity === "error"),
    findings,
  };
}
