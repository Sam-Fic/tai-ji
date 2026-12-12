// scripts/__tests__/check-workflow-scripts.test.mjs
//
// workflow 方言 lint 门禁（.githooks/check-workflow-scripts.mjs，gate D-L pre-commit
// 位）的 fixture 单测：脚本原位运行（真实位置，TS 源与 acorn/tsx 从真实仓库
// node_modules 解析），--root 注入 tmp fixture 树（mkdtemp 自建自删，同
// scripts/__tests__ 既有惯例）。锁定行为：
//   R1 真仓当前产物恒绿（13 个脚本 exit 0——红灯基线回归保护）
//   R2 R-A 违规产物 → exit 1 + 输出含 ruleId 与行号
//   R3 _shared/*.cjs 内核无派发点不红（方言段口径：只查方言 error 不查构造点）
//   R4 parse 失败产物 → exit 1 + parse-failed
//   R5 全规则与方言段的扫描计数分开输出（口径漂移可见）
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const RA_BAD = 'const fn = agent;\nawait agent({ prompt: "x", description: "d" });\n';
const RA_BAD_WITH_META = `/* @pi-meta
name: ra-bad
description: dialect violation sample
phases: [a]
*/
${RA_BAD}`;
const KERNEL_CJS = "module.exports = { collectMembers(tasks, label) { return []; } };\n";
const GOOD = 'await agent({ prompt: "x", description: "d" });\n';
const PARSE_BROKEN = 'await agent({ prompt: "x" });\nconst = broken;\n';

describe("check-workflow-scripts", () => {
  it("R1 真仓当前产物恒绿（13 个脚本 exit 0）", () => {
    const r = run(REPO_ROOT);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK");
    // 口径计数：11 全规则（7 core 产物 + 4 .agents 产物）+ 2 方言段内核
    expect(r.stdout).toMatch(/全规则 11 \+ 方言段 2/);
  });

  it("R2 R-A 违规产物 → exit 1，输出含 ruleId 与行号", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/bad.js": RA_BAD_WITH_META });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("R-A");
      expect(r.stderr).toMatch(/L\d+/);
      expect(r.stderr).toContain("bad.js");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R3 _shared/*.cjs 内核无派发点不红（方言段口径）", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/_shared/kernel.cjs": KERNEL_CJS,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/方言段 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R4 parse 失败产物 → exit 1 + parse-failed", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/broken.js": PARSE_BROKEN });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("parse-failed");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R5 合法产物 + 内核混合树 → exit 0（两口径同树共存）", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/good.js": GOOD,
      "packages/subagent-core/workflows/_shared/kernel.cjs": KERNEL_CJS,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/全规则 1 \+ 方言段 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});
