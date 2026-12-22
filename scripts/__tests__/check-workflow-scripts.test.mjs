// scripts/__tests__/check-workflow-scripts.test.mjs
//
// workflow 脚本门禁（.githooks/check-workflow-scripts.mjs，pre-commit 位）的 fixture
// 单测：脚本原位运行（真实位置，TS 源与 acorn/tsx 从真实仓库 node_modules 解析），
// --root 注入 tmp fixture 树（mkdtemp 自建自删，同 scripts/__tests__ 既有惯例）。
// 锁定 workflow2 静态契约（[cleanup-legacy] 旧方言 lintScript / R-A..R-G / 方言段
// 已随旧引擎退役）：
//   R1 真仓当前产物恒绿（扫描数 = 磁盘 .js 产物数，exit 0——红灯基线回归保护）
//   R2 本地相对 require 产物 → exit 1 + ruleId local-require + 行号
//   R3 _shared/*.cjs 内核不进扫描（方言段口径已退役，仅扫 .js）
//   R4 parse 失败产物不红（零否决权契约：parsed:false + 具名 parseError 即合法）
//   R5 合法产物 + 内核混合树 → exit 0（.js 扫描、.cjs 忽略）
// skeleton-threw / skeleton-unnamed-failure 是解析器内部错误防御分支，fixture 内容
// 无法触发（parse 失败恒以 parsed:false + parseError 表达），runner 级不覆盖。
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, ".githooks", "check-workflow-scripts.mjs");

function makeTree(files) {
  const dir = mkdtempSync(join(tmpdir(), "wf-scripts-guard-"));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function run(rootArg) {
  return spawnSync(process.execPath, [SCRIPT, "--root", rootArg], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

/** 真仓 workflow2 .js 产物数（同门禁扫描口径：仅 .js、排除 .bak）。 */
function countRealScripts() {
  let count = 0;
  for (const dir of [
    join(REPO_ROOT, "packages/subagent-core/workflows"),
    join(REPO_ROOT, ".agents/workflows"),
  ]) {
    try {
      count += readdirSync(dir).filter((n) => n.endsWith(".js") && !n.includes(".bak")).length;
    } catch {
      // .agents/workflows 未还原（worktree 未拉 skills snapshot）→ 同门禁 SKIPPED 口径
    }
  }
  return count;
}

const LOCAL_REQUIRE_BAD = 'const utils = require("./review-fix-loop-utils.cjs");\nawait agent({ prompt: "x", description: "d" });\n';
const KERNEL_CJS = "module.exports = { collectMembers(tasks, label) { return []; } };\n";
const GOOD = 'await agent({ prompt: "x", description: "d" });\n';
const PARSE_BROKEN = 'await agent({ prompt: "x" });\nconst = broken;\n';

describe("check-workflow-scripts", () => {
  it("R1 真仓当前产物恒绿（扫描数 = 磁盘产物数，exit 0）", () => {
    const r = run(REPO_ROOT);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK：零违规");
    // 扫描数与磁盘 .js 产物数一致（全部产物进扫描，无静默漏扫）
    expect(r.stdout).toMatch(new RegExp(`扫描 ${countRealScripts()} 个脚本`));
  });

  it("R2 本地相对 require 产物 → exit 1 + ruleId 与行号", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/bad.js": LOCAL_REQUIRE_BAD });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("local-require");
      expect(r.stderr).toMatch(/L\d+/);
      expect(r.stderr).toContain("bad.js");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R3 _shared/*.cjs 内核不进扫描（方言段口径已退役，仅扫 .js）", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/_shared/kernel.cjs": KERNEL_CJS,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("扫描 0 个脚本");
      expect(r.stdout).toContain("OK：零违规");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R4 parse 失败产物不红（零否决权：parsed:false + parseError 即合法）", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/broken.js": PARSE_BROKEN });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("扫描 1 个脚本");
      expect(r.stdout).toContain("OK：零违规");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R5 合法产物 + 内核混合树 → exit 0（.js 扫描、.cjs 忽略）", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/good.js": GOOD,
      "packages/subagent-core/workflows/_shared/kernel.cjs": KERNEL_CJS,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("扫描 1 个脚本");
      expect(r.stdout).toContain("OK：零违规");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});
