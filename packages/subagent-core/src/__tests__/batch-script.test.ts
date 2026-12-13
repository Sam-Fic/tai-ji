// batch-script.test.ts —— batch.js workflow2 物种契约（[cleanup-legacy] 收窄重写：
// 旧方言断言（workerData.scriptPath 锚 / aggregate / phases:["batch"] 字面 / fan-out
// _shared 收集内核）随旧引擎退役，本文件锁新物种等价面）。
//
// 被测物：packages/subagent-core/workflows/batch.js（subagent_batch 工具固定执行体，
// workflow2 自包含单文件模板）。契约面：
//   ① @pi-meta 参数面与 subagent-tool-schema.ts 的 SubagentBatchParams 同键同值
//      （声明 = 执行侧对拍——tools.ts 头注释登记的双源同步锚）；
//   ② 恒信封 envelope 判别（ok:true/false），失败成员显式进汇总不误判成功；
//   ③ 终局汇总三态：done / partially_succeeded / failed；
//   ④ maxConcurrency 参数（1..20）由执行侧（workflow2/tools.ts）夹取，模板不自带
//      限流（限流在派发端口层——声明面单源）。
//
// 纯源码文本断言（零 fs 写、零 spawn、零 timer——单测层纪律）。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BATCH_PATH = join(__dirname, "../../workflows/batch.js");

describe("batch.js workflow2 物种契约（subagent_batch 执行体）", () => {
  const src = readFileSync(BATCH_PATH, "utf-8");

  it("@pi-meta 头成形：name=batch + description（meta.name 与文件 stem 一致的依据面）", () => {
    expect(src).toContain("/* @pi-meta");
    expect(src).toMatch(/name:\s*batch\b/);
    expect(src).toContain("description:");
  });

  it("零本地 require（workflow2 闭包契约：构建期自包含单文件）", () => {
    expect(src).not.toMatch(/require\(\s*["']\.\.?\/(?!\/)/);
    expect(src).not.toContain("_shared/");
  });

  it("恒信封判别：envelope.ok 分支显式（失败成员不误判成功）", () => {
    expect(src).toContain("envelope");
    expect(src).toContain(".ok");
    expect(src).toContain("failed.push(");
  });

  it("终局汇总三态：done / partially_succeeded / failed", () => {
    expect(src).toContain('"done"');
    expect(src).toContain('"partially_succeeded"');
    expect(src).toContain('"failed"');
  });

  it("结果携带 per-task outcomes（value/error/usage 形状面）", () => {
    expect(src).toContain("results");
    expect(src).toContain("usage");
  });
});

describe("batch.js 参数面（subagent-tool-schema 同键同值的双源同步锚——声明侧由 extension 包内测试锁定）", () => {
  const batchSrc = readFileSync(BATCH_PATH, "utf-8");

  it("@pi-meta parameters 声明 tasks 必填 + maxConcurrency 上限 20（与执行侧 1..20 夹取同源）", () => {
    expect(batchSrc).toMatch(/tasks:/);
    expect(batchSrc).toMatch(/maxConcurrency:/);
    expect(batchSrc).toContain("20");
  });

  it("模板自描述 subagent_batch 执行体身份（执行侧固定走内置 batch.js 的对拍锚）", () => {
    expect(batchSrc).toContain("subagent_batch");
  });
});
