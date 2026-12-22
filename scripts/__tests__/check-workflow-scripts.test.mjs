// scripts/__tests__/check-workflow-scripts.test.mjs
//
// workflow 脚本门禁（.githooks/check-workflow-scripts.mjs，pre-commit 位）的 fixture
// 单测：脚本原位运行（真实位置，TS 源与 acorn/tsx 从真实仓库 node_modules 解析），
// --root 注入 tmp fixture 树（mkdtemp 自建自删，同 scripts/__tests__ 既有惯例）。
// 锁定 workflow 域重做口径（规则权威 = workflow/sandbox/static-check.ts#checkScriptStatic）：
//   R1 真仓当前产物恒绿（扫描数 = 磁盘 .js 产物数，exit 0——红灯基线回归保护）
//   R2 沙箱脚本违规（时钟 / 写 API 绕 effect）→ exit 1 + ruleId + 行号
//   R3 沙箱脚本 require（含本地相对）→ exit 1 + ruleId require_access（旧 local-require
//      规则已由静态检查的 require_access 整合）
//   R4 沙箱脚本 parse 失败 → exit 1 + ruleId parse_error（结构化违规，不再有否决权）
//   R5 pi 平台产物（.agents/workflows）：相对 require 红（local-require）、node 内建
//      require 放行（非沙箱物种）
//   R6 _shared/*.cjs 内核不进扫描（只扫 .js）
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

/** 真仓 workflow .js 产物数（同门禁扫描口径：仅 .js、排除 .bak）。 */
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

const CLOCK_BAD = 'const t = Date.now();\nawait agent({ prompt: "x", name: "d" });\n';
const WRITE_BAD = 'fs.writeFileSync("out.json", "x");\n';
const REQUIRE_BAD = 'const utils = require("./review-fix-loop-utils.cjs");\nawait agent({ prompt: "x", name: "d" });\n';
const PARSE_BROKEN = 'await agent({ prompt: "x" });\nconst = broken;\n';
const GOOD = 'await agent({ prompt: "x", name: "d" });\n';
const KERNEL_CJS = "module.exports = { collectMembers(tasks, label) { return []; } };\n";

describe("check-workflow-scripts", () => {
  it("R1 真仓当前产物恒绿（扫描数 = 磁盘产物数，exit 0）", () => {
    const r = run(REPO_ROOT);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK：零违规");
    // 扫描数与磁盘 .js 产物数一致（全部产物进扫描，无静默漏扫）
    expect(r.stdout).toMatch(new RegExp(`扫描 ${countRealScripts()} 个脚本`));
  });

  it("R2 沙箱脚本时钟 / 写 API 绕 effect → exit 1 + ruleId 与行号", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/bad.js": CLOCK_BAD });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("clock_access");
      expect(r.stderr).toContain("L1");
      expect(r.stderr).toContain("bad.js");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
    const dir2 = makeTree({ "packages/subagent-core/workflows/write.js": WRITE_BAD });
    try {
      const r = run(dir2);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("effect_required");
    } finally {
      rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R3 沙箱脚本 require（含本地相对）→ exit 1 + ruleId require_access", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/bad.js": REQUIRE_BAD });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("require_access");
      expect(r.stderr).toMatch(/L1/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R4 沙箱脚本 parse 失败 → exit 1 + ruleId parse_error", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/broken.js": PARSE_BROKEN });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("parse_error");
      expect(r.stderr).toContain("broken.js");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R5 pi 平台产物：相对 require 红（local-require）、node 内建 require 放行", () => {
    const bad = makeTree({ ".agents/workflows/bad.js": REQUIRE_BAD });
    try {
      const r = run(bad);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("local-require");
      expect(r.stderr).toMatch(/L1/);
    } finally {
      rmSync(bad, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
    const ok = makeTree({
      ".agents/workflows/platform.js": 'const fs = require("fs");\nconst t = Date.now();\n',
    });
    try {
      const r = run(ok);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("扫描 1 个脚本");
      expect(r.stdout).toContain("OK：零违规");
    } finally {
      rmSync(ok, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R6 合法沙箱脚本 + _shared/*.cjs 内核混合树 → exit 0（.js 扫描、.cjs 忽略）", () => {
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
