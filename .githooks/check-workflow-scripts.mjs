#!/usr/bin/env node
// Workflow 脚本门禁（[cleanup-legacy] 改写：旧方言 lintScript / analyzeWorkflowScript /
// parseWorkflowDag 与 `_shared/*.cjs` 方言段随旧引擎退役——本检查改为 workflow2 单源
// 静态契约：parseCallSiteSkeleton 骨架解析 + 零本地 require 闭包红线。
//
// 扫描范围：packages/subagent-core/workflows/*.js（workflow2 物种两内置模板：
// batch.js / review-fix-loop.js）+ .agents/workflows/*.js（仓外共享产物，同样以
// workflow2 物种交付）。
//
// 检查项：
//   1. 骨架解析不抛（parseCallSiteSkeleton 零否决权——parsed:false 允许，但必须
//      携带具名 parseError；抛异常即解析器内部错误，红）。
//   2. 零本地 require（workflow2 闭包沙箱契约：模板自包含单文件，`require("./…")`
//      / `require("../…")` 相对路径加载一律红——绝对路径与 node: 内建由沙箱
//      require 白名单运行时拦截，静态面只查相对加载）。
//
// 运行形态：node .githooks/check-workflow-scripts.mjs [--root <dir>]（缺省 cwd）。
// .agents/ 实体不入 git（ADR-0086）：目录不存在时跳过该源并计入 SKIPPED 输出。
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
// 独立注入——检查本体与 acorn/tsx 依赖永远从真实仓库 node_modules 解析，fixture
// 树（tmp mirror / --root 注入）只提供被扫脚本，不复制 TS 源与依赖。
const REPO_ROOT = resolve(import.meta.dirname, "..");

const { parseCallSiteSkeleton } = await tsImport(
  pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src/workflow2/domain/skeleton.ts")).href,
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

const targets = [
  ...(listScripts(join(root, "packages/subagent-core/workflows"), [".js"]) ?? []),
  ...(listScripts(join(root, ".agents/workflows"), [".js"]) ?? []),
];
const skippedSources = [];
if (listScripts(join(root, ".agents/workflows"), [".js"]) === null) {
  skippedSources.push(".agents/workflows（目录不存在——worktree 未物化或 CI 未拉 skills snapshot）");
}

const errors = [];
const checked = [];

function checkFile(target) {
  const source = readFileSync(target.path, "utf8");
  // 1) 零本地 require（闭包红线；相对路径加载 = 构建期自包含契约被破坏）
  const localRequire = source.match(/require\(\s*["']\.{1,2}\//);
  if (localRequire) {
    errors.push({
      label: target.label,
      ruleId: "local-require",
      line: source.slice(0, localRequire.index).split("\n").length,
      message: "模板含本地相对 require——workflow2 模板是构建期自包含单文件（零本地 require）",
      suggestion: "内联被引代码或改为构建期拼接（.agents/workflows/src 构建器），禁止运行时本地加载",
    });
  }
  // 2) 骨架解析不抛（零否决权契约：parsed:false 合法但须具名原因；抛 = 解析器内部错误）
  try {
    const skeleton = parseCallSiteSkeleton(source);
    if (!skeleton.parsed && !(skeleton.parseError ?? "").trim()) {
      errors.push({
        label: target.label,
        ruleId: "skeleton-unnamed-failure",
        line: 0,
        message: "骨架解析 parsed:false 但缺具名 parseError（零否决权契约要求可诊断原因）",
        suggestion: "排查 parseCallSiteSkeleton 的失败分支是否漏填 parseError",
      });
    }
  } catch (err) {
    errors.push({
      label: target.label,
      ruleId: "skeleton-threw",
      line: 0,
      message: `parseCallSiteSkeleton 抛异常（解析器内部错误契约被破坏）：${err instanceof Error ? err.message : String(err)}`,
      suggestion: "排查 parseCallSiteSkeleton——失败必须以 parsed:false + parseError 表达，不允许抛",
    });
  }
  checked.push(target.label);
}

for (const target of targets) checkFile(target);

console.log(`[check-workflow-scripts] 扫描 ${checked.length} 个脚本（workflow2 骨架 + 闭包契约）`);
for (const note of skippedSources) console.log(`[check-workflow-scripts] SKIPPED ${note}`);

if (errors.length > 0) {
  console.error(`[check-workflow-scripts] FAIL：${errors.length} 条违规`);
  for (const f of errors) {
    console.error(`  ✗ ${f.label}`);
    console.error(`    [${f.ruleId}] L${f.line}: ${f.message}`);
    console.error(`    Suggestion: ${f.suggestion}`);
  }
  console.error("[FIX] 按上方 ruleId + 行号修复脚本后重试；规则误报登记到报告不得绕过本检查。");
  process.exit(1);
}
console.log("[check-workflow-scripts] OK：零违规");
