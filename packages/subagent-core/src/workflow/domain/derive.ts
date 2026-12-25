/**
 * 派生字段（设计 §8.2；不落盘，按原始事实现算）。
 *
 * 口径纪律：
 * - `workflowName`：解析 spec.scriptSource 的 @pi-meta（复用 shared/meta-parser），
 *   解析失败回落 runId（不做单行折叠——展示层需要时自行 collapse）。
 * - `usageTotal`：Σ 全部 step.settled.usage（含历史 attempt、含 failed 步；缺失 usage
 *   跳过）；派生源是事件流累计 / 运行期内存累加（addTokenCounters），不是从扁平
 *   steps[] 逐字段求和——steps[] 只保留当前 attempt 的 usage。
 * - `cost`：每 1M token 单价 × 原始计数，不四舍五入；cacheRead / cacheWrite 缺对应
 *   单价时该分项按 0 计（无价即无成本事实，不阻断其余分项）；usage 或 pricing 缺失
 *   → undefined（无成本事实，不产假 0）。
 * - `elapsed`：run.created.ts（createdAtOf）→ run.lastEventTs。
 * - 可选 cache 键约定：只有出现过非 undefined 值才带对应键（累加时缺失一侧按 0 计）；
 *   从未出现则键缺席（不写 cacheRead: 0 假事实）。
 */

import { parseResourceMeta } from "../../shared/meta-parser.ts";
import type { WorkflowRunEvent } from "./events.ts";
import type { RunStatus, Step, TokenCounters, WorkflowRun } from "./types.ts";

/** 模型定价（每 1M token 单价；cacheRead / cacheWrite 缺省 = 无该分项价）。 */
export interface ModelPricing { // oe-exempt:20261221:framework:派生计算入参契约（跨层消费类型，单实现常态）
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** workflow 展示名：@pi-meta 解析出的 name；解析失败回落 runId。 */
export function deriveWorkflowName(scriptSource: string, runId: string): string {
  return parseResourceMeta(scriptSource, "workflow")?.name ?? runId;
}

/** 是否终态（completed / failed / cancelled 吸收态）。 */
export function deriveTerminal(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** run 创建时刻 = 首事件 ts（空事件流没有 createdAt 事实，抛错）。 */
export function createdAtOf(events: readonly WorkflowRunEvent[]): number {
  const first = events.at(0);
  if (first === undefined) {
    throw new Error("createdAtOf requires a non-empty event stream (run.created first)");
  }
  return first.ts;
}

/** run 已运行时长（createdAt → lastEventTs；终态时即 run.settled 的 ts）。 */
export function deriveElapsed(run: WorkflowRun, createdAt: number): number {
  return run.lastEventTs - createdAt;
}

/** 步骤耗时（settledAt − startedAt；未落定无 durationMs 事实 → undefined）。 */
export function deriveStepDurationMs(step: Step): number | undefined {
  if (step.settledAt === undefined) return undefined;
  return step.settledAt - step.startedAt;
}

/** 步骤 token 合计（input + output + cacheRead? + cacheWrite?；无 usage → undefined）。 */
export function deriveStepTotalTokens(usage: TokenCounters | undefined): number | undefined {
  if (usage === undefined) return undefined;
  return usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

/** 定价分母：ModelPricing 单价口径为每 1M token。 */
const TOKENS_PER_MILLION = 1_000_000;

/** 单个分项成本（每 1M token 单价；tokens 或 rate 缺失 → 0）。 */
function lineCost(tokens: number | undefined, rate: number | undefined): number {
  if (tokens === undefined || rate === undefined) return 0;
  return (tokens * rate) / TOKENS_PER_MILLION;
}

/**
 * 步骤成本（原始计数 × 每 1M token 单价，不四舍五入）。
 * cacheRead / cacheWrite 缺对应单价时该分项按 0 计；usage 或 pricing 缺失 → undefined。
 */
export function deriveStepCost(
  usage: TokenCounters | undefined,
  pricing: ModelPricing | undefined,
): number | undefined {
  if (usage === undefined || pricing === undefined) return undefined;
  return (
    lineCost(usage.input, pricing.input)
    + lineCost(usage.output, pricing.output)
    + lineCost(usage.cacheRead, pricing.cacheRead)
    + lineCost(usage.cacheWrite, pricing.cacheWrite)
  );
}

/** 可选计数字段累加：两侧皆 undefined → 缺席；否则缺失一侧按 0 计。 */
function addOptionalCount(total: number | undefined, add: number | undefined): number | undefined {
  if (total === undefined && add === undefined) return undefined;
  return (total ?? 0) + (add ?? 0);
}

/**
 * 计数累加（纯函数，返回新对象）：input / output 必加（缺失按 0）；
 * cacheRead / cacheWrite 只有出现过才带键（缺失一侧按 0 计）。
 */
export function addTokenCounters(total: TokenCounters, add: TokenCounters | undefined): TokenCounters {
  const input = total.input + (add?.input ?? 0);
  const output = total.output + (add?.output ?? 0);
  const cacheRead = addOptionalCount(total.cacheRead, add?.cacheRead);
  const cacheWrite = addOptionalCount(total.cacheWrite, add?.cacheWrite);
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/** run 级用量合计：Σ 全部 step.settled.usage（含历史 attempt、含 failed 步；缺失跳过）。 */
export function sumSettledUsage(events: readonly WorkflowRunEvent[]): TokenCounters {
  let total: TokenCounters = { input: 0, output: 0 };
  for (const event of events) {
    if (event.type !== "step.settled" || event.usage === undefined) continue;
    total = addTokenCounters(total, event.usage);
  }
  return total;
}
