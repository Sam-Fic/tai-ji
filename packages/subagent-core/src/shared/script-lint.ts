/**
 * Agent meta 静态 lint（SSOT 注入段质量守门）。
 *
 * [cleanup-legacy] 旧 workflow 方言 lintScript（R-A–R-G 方言映射 + legacy-* AST
 * 遍历）已随方言硬闸退役——本文件只保留 agent meta 的 W1-W4 检查
 * （lintAgentMeta，消费方 = execution/assembly/agent-registry 的 AgentConfig
 * 派生视图挂载路径）。纯函数，零副作用，零 IO。
 */

import type { AgentMeta } from "./resource-meta.ts";

export interface LintFinding {
 /** error = 会导致运行时崩溃; warning = 可能的错误 */
  severity: "error" | "warning";
  line: number;
  message: string;
  suggestion: string;
  /**
   * 规则 id：W1-W4 = meta 质量检查（本文件词表）；parse-failed = 语法错。
   * （R-* 方言规则 id 域已随 script-analysis 方言硬闸拆除 E28 退役——本类型字段
   * 保留为 LintResult 契约形态，lintAgentMeta 只产 W 前缀与 parse-failed。）
   */
  ruleId?: string;
}

/** Lint 检查结果。 */
export interface LintResult {
  valid: boolean;
  findings: LintFinding[];
}

/** meta.description 长度上限（§5.1 注入段预算约束）。 */
const DESC_MAX_LENGTH = 200;
/** agent examples 条数下限（正反各一）。 */
const EXAMPLES_MIN_COUNT = 2;
/** agent examples 条数上限（注入段是每 turn 常驻成本）。 */
const EXAMPLES_MAX_COUNT = 4;

// ── meta 质量检查（W1-W5）────────────────────────

/**
 * W2/W3 helper：meta 描述字段长度上限 + 单句判定（S-5 对称规则的 agent 侧消费点
 * ——避免 agent 长 description 常驻膨胀）。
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
