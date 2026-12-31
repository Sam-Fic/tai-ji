import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({
  tamperReviewFixLoopOut: false,
  writeCalls: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const content = actual.readFileSync(...(args as Parameters<typeof actual.readFileSync>));
      const target = String(args[0]);
      if (fsMock.tamperReviewFixLoopOut && target.endsWith("workflows/review-fix-loop.js") && typeof content === "string") {
        return `${content}\n// simulated source tamper without writing files\n`;
      }
      return content;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      fsMock.writeCalls.push(String(args[0]));
      return actual.writeFileSync(...args);
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      throw new Error(`check mode must not mkdir: ${String(args[0])}`);
    },
  };
});

import { runBuildOrCheck } from "../../scripts/build-workflows.mjs";

const PKG_ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");

beforeEach(() => {
  fsMock.tamperReviewFixLoopOut = false;
  fsMock.writeCalls.length = 0;
});

describe("review-fix-loop 产物一致性（单源拼装管线）", () => {
  it("源形态约束：pi 壳模板含恰好 1 个 @@STITCH@@ 标记行，shared 段无字面 agent( 调用", () => {
    const countMarker = (p: string) =>
      readFileSync(join(PKG_ROOT, p), "utf8").split("\n").filter((l) => /^\s*@@STITCH@@\s*$/.test(l)).length;
    expect(countMarker("workflows/src/review-fix-loop.pi.tpl.js")).toBe(1);
    
    const shared = readFileSync(join(PKG_ROOT, "workflows/src/review-fix-loop.shared.ts"), "utf8");
    expect(/(?<![\w.$])agent\(/.test(shared.replace(/^\/\/.*$/gm, ""))).toBe(false);
  });
});

describe("review-fix-loop 产物一致性真比对（默认档必跑，内存比对零写入）", () => {
  it("产物与源一致（shared/壳模板改动后须重跑 pnpm build:workflows）且 check 模式零写盘调用", () => {
    const { dirty } = runBuildOrCheck({ check: true });
    expect(
      dirty,
      "产物过期（恢复动作：cd packages/subagent-core && pnpm build:workflows）",
    ).toBe(0);
    expect(fsMock.writeCalls).toEqual([]);
  });

  it("内存模拟产物字节偏离（不写真文件）：runBuildOrCheck({ check: true }) 能识别 dirty 且不写盘", () => {
    fsMock.tamperReviewFixLoopOut = true;
    const { dirty } = runBuildOrCheck({ check: true });
    expect(dirty).toBeGreaterThan(0);
    expect(fsMock.writeCalls).toEqual([]);
  });
});
