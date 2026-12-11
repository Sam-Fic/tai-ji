#!/usr/bin/env node
// Workflow 脚本方言 lint 门禁（workflow-dag-packages-re design.md §2.6 gate D-L，
// pre-commit 位 + CI invariants 同一命令）。
//
// 扫描范围（模板不跑：.agents/workflows/src/*.pi.tpl.js 含 @@STITCH@@/TS 形态不可
// 解析，产物已覆盖同族内容）：
//   全规则目标：packages/subagent-core/workflows/*.js + .agents/workflows/*.js
//     —— lintScript 全量规则（方言 R-* + legacy-*），error 级 findings 非空即红。
//   方言段目标：packages/subagent-core/workflows/_shared/*.cjs
//     —— 内核库纯数据无派发点，legacy-entry-point 等构造点规则不适用；只查
//     analyzeWorkflowScript 的方言 R-* error 与 parse 失败。
// parseWorkflowDag 对拍：两类目标逐文件断言不产 parse_failed（lint 的 parse-failed
// finding 同源自 analyzeWorkflowScript，此为独立通道显式对拍；unsupported 弱结果
// 不拦——阶段 2 解析器重构前查语义会假红）。
//
// 运行形态：node .githooks/check-workflow-scripts.mjs [--root <dir>]（缺省 cwd）。
// lint 本体是 packages/subagent-core/src/shared/script-lint.ts（TS 源），经
// tsx/esm api 从本脚本位置解析（仓库根 node_modules hoisted），与
// scripts/compat/probe/contracts-index-sync.mjs 同款加载方式。
// .agents/ 实体不入 git（ADR-0086，worktree symlink / CI skills snapshot 物化）：
// 目录不存在时跳过该源并计入 SKIPPED 输出，不算红——packages 源照扫。
//
// 无独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

function parseRootArg(argv) {
  const flagIndex = argv.indexOf("--root");
  if (flagIndex === -1) return process.cwd();
  const value = argv[flagIndex + 1];
  if (!value) {
    console.error("[check-workflow-scripts] --root 需要目录参数");
    process.exit(2);
  }
  return resolve(value);
}

const root = parseRootArg(process.argv);

// TS 源锚定本脚本自身位置（import.meta.dirname/../ = 仓库根），扫描根（--root）
// 独立注入——lint 本体与 acorn/tsx 依赖永远从真实仓库 node_modules 解析，fixture
// 树（tmp mirror / --root 注入）只提供被扫脚本，不复制 TS 源与依赖。
const REPO_ROOT = resolve(import.meta.dirname, "..");

const { lintScript } = await tsImport(
  pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src/shared/script-lint.ts")).href,
  import.meta.url,
);
const { analyzeWorkflowScript } = await tsImport(
  pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src/shared/script-analysis.ts")).href,
  import.meta.url,
);
const { parseWorkflowDag } = await tsImport(
  pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src/shared/workflow-dag-parser.ts")).href,
  import.meta.url,
);

function listScripts(dir, exts) {
  try {
    return readdirSync(dir)
      .filter((name) => exts.some((ext) => name.endsWith(ext)) && !name.includes(".bak"))
      .sort()
      .map((name) => ({ label: `${dir.replace(/\\/g, "/")}/${name}`, path: join(dir, name) }));
  } catch {
    return null; // 目录不存在（.agents 未物化）→ 调用方计 SKIPPED
  }
}

const fullRulesTargets = [
  ...(listScripts(join(root, "packages/subagent-core/workflows"), [".js"]) ?? []),
  ...(listScripts(join(root, ".agents/workflows"), [".js"]) ?? []),
];
const dialectOnlyTargets =
  listScripts(join(root, "packages/subagent-core/workflows/_shared"), [".cjs"]) ?? [];
const skippedSources = [];
if (listScripts(join(root, ".agents/workflows"), [".js"]) === null) {
  skippedSources.push(".agents/workflows（目录不存在——worktree 未物化或 CI 未拉 skills snapshot）");
}

const errors = [];
const checked = [];

function lintFull(source, label) {
  return lintScript(source)
    .findings.filter((f) => f.severity === "error")
    .map((f) => ({ label, ruleId: f.ruleId ?? "lint", line: f.line, message: f.message, suggestion: f.suggestion }));
}

function lintDialectOnly(source, label) {
  const r = analyzeWorkflowScript(source);
  if (!r.ok) {
    return [{ label, ruleId: "parse-failed", line: 0, message: r.message, suggestion: "Fix the syntax error." }];
  }
  return r.analysis.findings
    .filter((f) => f.severity === "error")
    .map((f) => ({ label, ruleId: f.ruleId, line: f.line, message: f.message, suggestion: f.suggestion }));
}

function checkFile(target, mode) {
  const source = readFileSync(target.path, "utf8");
  const findings = mode === "full" ? lintFull(source, target.label) : lintDialectOnly(source, target.label);
  // parseWorkflowDag 独立通道对拍：同源 analysis，两通道必须一致地可解析
  const dag = parseWorkflowDag(source);
  if (!dag.ok && dag.code === "parse_failed" && !findings.some((f) => f.ruleId === "parse-failed")) {
    findings.push({
      label: target.label,
      ruleId: "parse-failed",
      line: 0,
      message: `parseWorkflowDag 对拍不一致：lint 通道未报 parse-failed 但 dag parser 报 parse_failed（${dag.message ?? ""}）`,
      suggestion: "排查 script-lint 与 workflow-dag-parser 的解析通道漂移",
    });
  }
  checked.push(target.label);
  errors.push(...findings);
}

for (const target of fullRulesTargets) checkFile(target, "full");
for (const target of dialectOnlyTargets) checkFile(target, "dialect");

console.log(`[check-workflow-scripts] 扫描 ${checked.length} 个脚本（全规则 ${fullRulesTargets.length} + 方言段 ${dialectOnlyTargets.length}）`);
for (const note of skippedSources) console.log(`[check-workflow-scripts] SKIPPED ${note}`);

if (errors.length > 0) {
  console.error(`[check-workflow-scripts] FAIL：${errors.length} 条 error 级 finding`);
  for (const f of errors) {
    console.error(`  ✗ ${f.label}`);
    console.error(`    [${f.ruleId}] L${f.line}: ${f.message}`);
    console.error(`    Suggestion: ${f.suggestion}`);
  }
  console.error("[FIX] 按上方 ruleId + 行号修复脚本后重试；规则误报登记到报告不得绕过本检查。");
  process.exit(1);
}
console.log("[check-workflow-scripts] OK：零 error 级 finding");
