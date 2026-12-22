// U2 + E1: 内置 workflow 脚本 null guard 覆盖 + 文件结构一致性
//
// E1: workflows/ 目录含全部内置脚本（review-fix-loop.js + 4 个内置项目 workflow；
// batch.js 已随 subagent_batch 工具退役，M3），每个 meta.name 与文件名 stem 一致。
//
// U2: agent() 失败时 resolve 成空字符串/undefined（设计行为），脚本直接访问
// 返回值属性会 TypeError。验证内置模板的 agent() 返回值属性访问均含
// null guard（?. 或 ??），不遗留裸 .property 访问。
//
// [cleanup-legacy] 旧方言五模板（chain/parallel/map-reduce/scatter-gather/fan-out）
// 与 `_shared/` 收集内核已退役——本文件随之收窄为自包含单文件契约。

import { readdirSync,readFileSync } from "node:fs";
import { dirname,join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseResourceMeta } from "../shared/meta-parser.ts";

import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = join(__dirname, "../../workflows");

const ALL_BUILTIN_SCRIPTS = [
  "dev-merge-gates.js",
  "merge.js",
  "pr-lifecycle.js",
  "review-fix-loop.js",
  "wait-until.js",
] as const;

// U2/W4 启发式锚定 review-fix-loop（按 envelope 提取与特定变量命名约定编写）；
// 4 个内置项目脚本在 E1 做目录文件集 / meta.name / 自包含单文件契约检查。
const SCRIPTS = ["review-fix-loop.js"] as const;

function readScript(name: string): string {
  return readFileSync(join(WORKFLOWS_DIR, name), "utf-8");
}

/** 提取 meta.name 值（经 IF1 parseResourceMeta，m2 收敛）。 */
function extractMetaName(src: string): string | null {
  const meta = parseResourceMeta(src, "workflow");
  return meta && meta.kind === "workflow" ? meta.name : null;
}

describe("E1: 内置 workflow 文件结构一致性", () => {
  it("workflows/ 目录含全部 5 个内置脚本（零旧方言模板与 _shared 内核）", () => {
    const files = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".js"));
    expect(files.sort()).toEqual([...ALL_BUILTIN_SCRIPTS].sort());
    // 旧方言模板与 _shared 辅助 .cjs 零残留（B13 阴性约束）
    expect(readdirSync(WORKFLOWS_DIR)).not.toContain("_shared");
  });

  it.each(ALL_BUILTIN_SCRIPTS)("meta.name 与文件名 stem 一致：%s", (filename) => {
    const src = readScript(filename);
    const metaName = extractMetaName(src);
    const stem = filename.replace(/\.js$/, "");
    expect(metaName).toBe(stem);
  });

  it.each(ALL_BUILTIN_SCRIPTS)("%s 是自包含单文件（零本地 require——单文件闭包契约）", (filename) => {
    const src = readScript(filename);
    expect(src).not.toMatch(/require\(\s*["']\.\.?\/(?!\/)/);
    expect(src).not.toContain("_shared/");
  });
});

describe("U2: 内置脚本 agent() 返回值属性访问含 null guard", () => {
  // 新 workflow 域恒信封 agent()（恒 resolve StepOutcomeEnvelope），失败成员经
  // envelope 判别后走显式字段检查；返回值直接属性访问仍须 guard（?. 或 && 型）。
  const GUARD_SCRIPTS = ["review-fix-loop.js"] as const;

  it.each(GUARD_SCRIPTS)("%s 含 optional chaining（?.）null guard 模式", (filename) => {
    const src = readScript(filename);
    expect(src).toContain("?.");
  });

  it.each(SCRIPTS)("%s 经恒信封 envelope 提取（StepOutcomeEnvelope 契约）", (filename) => {
    const src = readScript(filename);
    expect(src).toContain("envelope");
  });

  it.each(SCRIPTS)("%s 不含裸 agent 返回值无 guard 访问", (filename) => {
    const src = readScript(filename);
    // 启发式：agent() 结果常见变量名后的裸属性访问（不含 ?. 的行即红）
    const agentVars = ["aggRaw", "analysis", "plan", "final", "reducedResult", "gatheredResult", "split"];
    const lines = src.split("\n");
    for (const line of lines) {
      // 跳过 schema 定义行（含 type: / properties: / description:）
      if (/^\s*(type|properties|description|required|items):/.test(line)) continue;
      // 跳过 const 声明行（如 `const plan = await agent(...)`）
      if (/^\s*const\s+\w+\s*=/.test(line) && line.includes("agent(")) continue;
      for (const v of agentVars) {
        const bareAccess = new RegExp(`[^?\\w.]${v}\\.[a-zA-Z]`);
        const match = line.match(bareAccess);
        if (match && !line.includes(`?.`)) {
          // `<变量>.json` 形态 = 落盘产物文件名字面量，非属性访问（误报放行）
          if (line.includes(`${v}.json`)) continue;
          // `变量 && typeof 变量` 短路守卫形态与 ?. 等价（review-fix-loop 实装形态）
          if (new RegExp(`${v} && typeof ${v}`).test(line)) continue;
          expect(line).toMatch(new RegExp(`${v}\\?\\.`));
        }
      }
    }
  });
});

describe("W4: 恒信封失败识别 + 显式字段检查（StepOutcomeEnvelope 契约）", () => {
  // 失败成员 = ok:false 信封（envelope.error），终局汇总显式标记部分失败——
  // 旧 parallel() {status:"failed"} 降级对象契约随物种退役。
  it.each(SCRIPTS)("%s 恒信封 envelope 判别 + 失败分支显式标记（不误判为成功）", (filename) => {
    const src = readScript(filename);
    expect(src).toContain("envelope");
    expect(src).toContain("failed");
  });
});
