// workflow2 物种守卫退役锁（原「scriptPath 锚定 fail-fast」族收窄）。
//
// workflow-redesign F2 起，全部内置模板是 workflow2 自包含单文件物种——零本地
// require、零 workerData.scriptPath 锚（scriptSource 首帧冻结，resume 归 workflow2
// resumeRun，B4/B5），旧守卫契约（core_module_load_failed / workerData 注入义务 /
// WorkerHost 指引）随物种整体退役。本文件改锁退役事实（阴性约束，模板级前哨；
// 全仓静态扫描归 cleanup-legacy 的 B13）：
// ① 六件内置模板源码零守卫字样（workerData.scriptPath / SCRIPT_DIR 锚定 require）；
// ② 求值期依赖文件零请求（workflow2 单文件契约的运行时事实）；
// ③ 参数校验 fail-fast 照常工作（守卫消失不等于校验消失）。
//
// 驱动方式沿用：AsyncFunction 包装 + require/log 注入，进程内求值真实脚本源码
//（worker 模板宿主形态；记录 + 代理加载器，负向断言「无路径形态 require」=
// 依赖文件从未被请求）。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const WORKFLOWS_DIR = join(__dirname, "..", "..", "..", "workflows");

/** 全部内置模板（workflow2 物种；batch.js 于 trunk 起同物种）。 */
const SCRIPT_STEMS = ["review-fix-loop", "chain", "parallel", "map-reduce", "scatter-gather", "fan-out"] as const;

/** 各脚本参数校验 fail-fast 所需的最小非法入参（缺必需参数）。 */
const MIN_VALID_ARGS: Record<string, Record<string, unknown>> = {
  "review-fix-loop": { targetType: "file", target: "probe" },
  chain: { task: "probe" },
  parallel: { target: "probe" },
  "map-reduce": { operation: "probe", items: ["a"] },
  "scatter-gather": { task: "probe" },
  "fan-out": { tasks: [{ task: "probe" }] },
};

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** 一次脚本求值的观测面：抛错 / require 实参序列 / log 输出序列。 */
interface ScriptEvalOutcome {
  error: Error | undefined;
  requireCalls: readonly string[];
  logs: readonly string[];
}

/** 以 worker 模板宿主形态进程内求值一个内置脚本：注入 $ARGS/require（记录 +
 *  代理到 workflows 目录锚定的 createRequire）/ log（记录）。workflow2 物种无
 *  workerData 形参（多余形参无害，保留注入面兼容）。 */
async function evalScriptInWorkerShape(
  stem: string,
  _workerData: unknown,
  args: unknown,
): Promise<ScriptEvalOutcome> {
  const src = readFileSync(join(WORKFLOWS_DIR, `${stem}.js`), "utf8");
  const requireCalls: string[] = [];
  const logs: string[] = [];
  const baseRequire = createRequire(join(WORKFLOWS_DIR, "probe.cjs"));
  const requireProbe = (id: string): unknown => {
    requireCalls.push(id);
    return baseRequire(id);
  };
  const log = (...msgs: unknown[]): void => {
    logs.push(msgs.map((m) => String(m)).join(" "));
  };
  const runner = new AsyncFunction("workerData", "$ARGS", "require", "log", `${src}\n`) as (
    workerData: unknown,
    args: unknown,
    require: (id: string) => unknown,
    log: (...msgs: unknown[]) => void,
  ) => Promise<unknown>;
  let error: Error | undefined;
  try {
    await runner(undefined, args, requireProbe, log);
  } catch (e: unknown) {
    error = e instanceof Error ? e : new Error(String(e));
  }
  return { error, requireCalls, logs };
}

/** 依赖文件 require 判定：路径形态 id（绝对/相对）。Node 内建 id（fs/path 等）
 *  是裸名，不属于依赖文件加载意图。 */
function dependencyRequireCalls(calls: readonly string[]): string[] {
  return calls.filter((id) => id.startsWith("/") || id.startsWith("./") || id.startsWith("../"));
}

describe("workflow2 物种守卫退役（原 scriptPath 锚定 fail-fast 族）", () => {
  it.each(SCRIPT_STEMS.map((stem) => [stem]))(
    "%s：源码零守卫字样（workerData.scriptPath / SCRIPT_DIR 锚定 require 已随物种退役）",
    (stem) => {
      const src = readFileSync(join(WORKFLOWS_DIR, `${stem}.js`), "utf8");
      expect(src).not.toContain("workerData.scriptPath");
      expect(src).not.toContain("core_module_load_failed");
      expect(src).not.toContain('require(SCRIPT_DIR');
    },
  );

  it.each(SCRIPT_STEMS.map((stem) => [stem] as const))(
    "%s：求值期依赖文件零请求（单文件契约的运行时事实；require 全部内建模块）",
    async (stem) => {
      const outcome = await evalScriptInWorkerShape(stem, undefined, MIN_VALID_ARGS[stem]);
      // 到达执行段（phase/agent 调用处抛宿主注入缺失属预期）——require 走过的
      // 全部是内建模块，依赖文件（路径形态 id）零请求
      expect(dependencyRequireCalls(outcome.requireCalls)).toEqual([]);
    },
  );

  it("review-fix-loop：参数校验 fail-fast 照常（未知键拒绝，守卫退役不等于校验退役）", async () => {
    const outcome = await evalScriptInWorkerShape("review-fix-loop", undefined, { definitelyNotAValidKey: true });
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error?.message).toContain("未知参数: definitelyNotAValidKey");
  });

  it("chain：参数校验 fail-fast 照常（缺必需参数 task 拒绝）", async () => {
    const outcome = await evalScriptInWorkerShape("chain", undefined, {});
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error?.message).toContain("chain 缺少必需参数 task");
  });
});
