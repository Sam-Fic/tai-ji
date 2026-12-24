// scripts/__tests__/check-workflow-scripts.test.mjs
//
// workflow 脚本门禁（.githooks/check-workflow-scripts.mjs）黑盒自测：真实脚本原位运行，
// --root 指向 tmp fixture 树（mkdtemp 自建自删；不触发任何引擎、不连网络）。
// 口径：只扫 <root>/packages/subagent-core/workflows 与 <root>/scripts/workflows 顶层 .js，
// 校验 workflow meta + checkScriptStatic + AsyncFunction(...WORKFLOW_FACADE_NAMES) 构造。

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

function countRealScripts() {
  let total = 0;
  for (const rel of ["packages/subagent-core/workflows", "scripts/workflows"]) {
    try {
      total += readdirSync(join(REPO_ROOT, rel))
        .filter((n) => n.endsWith(".js") && !n.includes(".bak")).length;
    } catch {
      // 目录不存在按 0 计（与 checker listScripts 同口径）
    }
  }
  return total;
}

const withMeta = (body) => `/* @pi-meta
name: fixture
description: hook fixture workflow
phases: ['p']
*/
${body}`;

const CLOCK_BAD = withMeta('const t = Date.now();\nawait agent({ prompt: "x", name: "d" });\n');
const WRITE_BAD = withMeta('fs.writeFileSync("out.json", "x");\n');
const REQUIRE_BAD = withMeta('const utils = require("./utils.cjs");\nawait agent({ prompt: "x", name: "d" });\n');
const PARSE_BROKEN = withMeta('await agent({ prompt: "x" });\nconst = broken;\n');
const NO_META = 'await agent({ prompt: "x", name: "d" });\n';
const SHADOW_FS = withMeta('const fs = { local: true };\n');
const GOOD = withMeta('await agent({ prompt: "x", name: "d" });\n');
const KERNEL_CJS = "module.exports = { collectMembers(tasks, label) { return []; } };\n";

function runIn(files) {
  const dir = makeTree(files);
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

describe("check-workflow-scripts", () => {
  it("R1 真仓受管产物恒绿（扫描数 = 两个受管目录顶层 .js 总数，exit 0）", () => {
    const r = run(REPO_ROOT);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("OK：零违规");
    expect(r.stdout).toMatch(new RegExp(`扫描 ${countRealScripts()} 个脚本`));
  });

  it("R2 沙箱脚本时钟 / 写 API 绕 effect → exit 1 + ruleId 与行号", () => {
    const rClock = runIn({ "packages/subagent-core/workflows/bad.js": CLOCK_BAD });
    expect(rClock.status).toBe(1);
    expect(rClock.stderr).toContain("clock_access");
    expect(rClock.stderr).toContain("L6");
    expect(rClock.stderr).toContain("bad.js");

    const rWrite = runIn({ "packages/subagent-core/workflows/write.js": WRITE_BAD });
    expect(rWrite.status).toBe(1);
    expect(rWrite.stderr).toContain("effect_required");
  });

  it("R3 沙箱脚本 require（含本地相对）→ exit 1 + ruleId require_access", () => {
    const r = runIn({ "packages/subagent-core/workflows/bad.js": REQUIRE_BAD });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("require_access");
    expect(r.stderr).toContain("L6");
  });

  it("R4 沙箱脚本 parse 失败 → exit 1 + ruleId parse_error", () => {
    const r = runIn({ "packages/subagent-core/workflows/broken.js": PARSE_BROKEN });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("parse_error");
    expect(r.stderr).toContain("broken.js");
  });

  it("R5 只扫 packages/subagent-core/workflows 与 scripts/workflows：其它目录完全不进扫描，scripts/workflows 违规必拦", () => {
    const ignoredOnly = runIn({
      ".agents/workflows/bad.js": 'const fs = require("fs");\nconst t = Date.now();\nrequire("./local.js");\n',
      "scripts/other-subdir/bad.js": 'const t = Date.now();\n',
    });
    expect(ignoredOnly.status, ignoredOnly.stderr).toBe(0);
    expect(ignoredOnly.stdout).toContain("扫描 0 个脚本");

    const mixed = runIn({
      ".agents/workflows/bad.js": 'const fs = require("fs");\nconst t = Date.now();\n',
      "packages/subagent-core/workflows/good.js": GOOD,
      "scripts/workflows/good.js": GOOD,
    });
    expect(mixed.status, mixed.stderr).toBe(0);
    expect(mixed.stdout).toContain("扫描 2 个脚本");

    const repoBad = runIn({ "scripts/workflows/bad.js": CLOCK_BAD });
    expect(repoBad.status, repoBad.stderr).toBe(1);
    expect(repoBad.stderr).toContain("clock_access");
    expect(repoBad.stderr).toContain("scripts/workflows");
  });

  it("R6 合法内置脚本 + _shared/*.cjs 与 project-src 子目录 .js 忽略 → exit 0", () => {
    const r = runIn({
      "packages/subagent-core/workflows/good.js": GOOD,
      "packages/subagent-core/workflows/_shared/kernel.cjs": KERNEL_CJS,
      "packages/subagent-core/workflows/project-src/not-builtin.js": "require('./x'); Date.now();\n",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("扫描 1 个脚本");
    expect(r.stdout).toContain("OK：零违规");
  });

  it("R7 缺 @pi-meta 或 meta 非法 → exit 1 + meta_invalid", () => {
    const r = runIn({ "packages/subagent-core/workflows/no-meta.js": NO_META });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("meta_invalid");
    expect(r.stderr).toContain("no-meta.js");
  });

  it("R8 顶层声明撞 facade 形参导致 AsyncFunction SyntaxError → exit 1 + facade_shadow", () => {
    const r = runIn({ "packages/subagent-core/workflows/shadow.js": SHADOW_FS });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("facade_shadow");
    expect(r.stderr).toContain("Identifier 'fs' has already been declared");
  });
});
