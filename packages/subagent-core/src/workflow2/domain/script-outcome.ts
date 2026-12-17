/**
 * 终局判定与通知披露（workflow-redesign trunk，纯函数）。
 *
 - computeRunOutcome：批量任务终局词判定（全成功 done / 部分成功 partially_succeeded /
   全失败 failed；脚本显式 failed 结果 → failed）。
 - extractScriptOutcomeTag：脚本非正常业务终局的显式披露标签（解决 #01a2686c 通知首行
   以裸 done 掩盖 aggregator-failure 的误导）。api.md「通知契约对齐」节：
   - `terminated` 非空且不在正常白名单 → 标签 `terminated=<值>`
   - `status` 命中非正常词 → 标签 `status=<值>`
   - `ok === false` → 标签 `ok=false`
   - 无明确 terminated 且 `clean === false` → 标签 `clean=false`
 - outcomeToContractReason：领域终局 → WorkflowResultProducerSchema.reason 词映射
   （done → completed、partially_succeeded → partially_succeeded、failed → failed、
   cancelled → aborted）。outcome 字段本身同词直传（time_limited 永不产——零墙钟）。
 */

import type { WorkflowSettlementOutcome } from "./types.ts";

/** 正常业务终局白名单（terminated 字段的清洁值；api.md 原词）。 */
const CLEAN_TERMINATED_VALUES = new Set(["clean", "completed", "converged", "skipped"]);

/** 非正常 status 词表（api.md 原词）。 */
const NON_CLEAN_STATUS_VALUES = new Set([
  "failed",
  "needs-human",
  "needs-squash-approval",
  "unconfirmed",
  "error",
]);

/** 脚本终局标签结构。 */
export type ScriptOutcomeTag = {
	kind: "non_clean";
	label: string;
}

/**
 * 判定脚本返回值是否携带非正常业务终局信号（纯函数；scriptResult 非对象 → 无标签）。
 */
export function extractScriptOutcomeTag(scriptResult: unknown): ScriptOutcomeTag | undefined {
  if (typeof scriptResult !== "object" || scriptResult === null) return undefined;
  const record = scriptResult as Record<string, unknown>;

  const terminated = record.terminated;
  if (typeof terminated === "string" && terminated.length > 0 && !CLEAN_TERMINATED_VALUES.has(terminated)) {
    return { kind: "non_clean", label: `terminated=${terminated}` };
  }

  const status = record.status;
  if (typeof status === "string" && NON_CLEAN_STATUS_VALUES.has(status)) {
    return { kind: "non_clean", label: `status=${status}` };
  }

  if (record.ok === false) {
    return { kind: "non_clean", label: "ok=false" };
  }

  const clean = record.clean;
  if (terminated === undefined && clean === false) {
    return { kind: "non_clean", label: "clean=false" };
  }

  return undefined;
}

/**
 * 通知 content 首行（api.md）：命中标签 → `Workflow '<name>' finished: <outcome> [script: <label>]`；
 * 正常完成 → `Workflow '<name>' finished: <outcome>`。
 */
export function buildNotifyFirstLine(
  workflowName: string,
  outcome: WorkflowSettlementOutcome,
  scriptResult: unknown,
): string {
  const base = `Workflow '${workflowName}' finished: ${outcome}`;
  const tag = extractScriptOutcomeTag(scriptResult);
  return tag === undefined ? base : `${base} [script: ${tag.label}]`;
}

/** 防偷懒收尾提醒（命中非正常标签时附加在通知 content 尾部）。 */
export const NON_CLEAN_REMINDER =
	"Note: the script reported a non-clean business outcome above — do NOT report this run as a plain success; inspect the tag and act on it.";

/** 领域终局 → WorkflowResultProducerSchema.reason 词映射（唯一映射点）。 */
export function outcomeToContractReason(outcome: WorkflowSettlementOutcome): "completed" | "partially_succeeded" | "failed" | "aborted" {
  switch (outcome) {
    case "done":
      return "completed";
    case "partially_succeeded":
      return "partially_succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "aborted";
  }
}

/** 步骤落定统计（批量终局判定输入）。 */
export type StepTally = {
	done: number;
	failed: number;
	cancelled: number;
}

/** 按 I9/UC-31 判定批量终局：脚本显式 failed > 全失败 failed > 部分成功 > 全成功 done。 */
export function computeRunOutcome(
  tally: StepTally,
  scriptResult: unknown,
): WorkflowSettlementOutcome {
  if (typeof scriptResult === "object" && scriptResult !== null) {
    const status = (scriptResult as Record<string, unknown>).status;
    if (status === "failed") return "failed";
  }
  if (tally.done === 0 && tally.failed > 0) return "failed";
  if (tally.failed > 0) return "partially_succeeded";
  return "done";
}
