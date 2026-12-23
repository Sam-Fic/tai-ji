// 内置 workflow 脚本静态检查门禁（workflow-redesign B4 G4-2b）。
//
// review-fix-loop.js 是 pi worker 沙箱脚本（单文件 AsyncFunction 体）：确定性约束
// （禁时钟 / 随机 / 动态 import / process / require；写与执行只能经 effect()）由
// checkScriptStatic 静态把关。本用例把「迁移后的内置产物 0 违规」固化为常驻断言——
// 任何把 Date.now / process.cwd / fs.writeFileSync / require 重新引入脚本的改动即红。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseResourceMeta } from "../../shared/meta-parser.ts";
import { checkScriptStatic } from "../sandbox/static-check.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = join(__dirname, "..", "..", "..", "workflows");

describe("内置 workflow 脚本静态检查", () => {
  it("review-fix-loop.js 通过 checkScriptStatic（空违规列表）", () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    expect(checkScriptStatic(source)).toEqual([]);
  });

  it("review-fix-loop.js @pi-meta 可被 parseResourceMeta 解析为非 null 的 workflow meta", () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    const meta = parseResourceMeta(source, "workflow");
    expect(meta).not.toBeNull();
    expect(meta?.name).toBe("review-fix-loop");
  });

  it("review-fix-loop.js parameters schema：oneOf 互斥、batchN minLength:1、数字/布尔 description 明示 JSON 严格类型", () => {
    const source = readFileSync(join(WORKFLOWS_DIR, "review-fix-loop.js"), "utf8");
    const meta = parseResourceMeta(source, "workflow");
    expect(meta?.kind).toBe("workflow");
    if (meta === null || meta.kind !== "workflow" || meta.parameters === undefined) {
      throw new Error("review-fix-loop 缺少 workflow parameters");
    }
    const p = meta.parameters;
    expect(p.oneOf).toEqual([{ required: ["batch1"] }, { required: ["agents"] }]);
    expect(p.anyOf).toBeUndefined();
    const patternProps = p.patternProperties as Record<string, Record<string, unknown>>;
    expect(patternProps["^batch\\d+$"]?.minLength).toBe(1);
    const props = p.properties as Record<string, Record<string, unknown>>;
    for (const key of ["maxRounds", "stuckThreshold", "maxFixAttempts", "convergeNewIssues", "convergeRounds"]) {
      expect(props[key]?.type).toBe("integer");
      expect(String(props[key]?.description)).toContain("JSON number");
    }
    for (const key of ["autoCommit", "skipCleanAgents", "recheckAfterFix", "fallowScan"]) {
      expect(props[key]?.type).toBe("boolean");
      expect(String(props[key]?.description)).toContain("JSON boolean");
    }
  });
});
