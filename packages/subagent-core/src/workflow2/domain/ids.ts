/**
 * Workflow run id 词表与生成（workflow-redesign trunk）。
 *
 * 新格式 runId 携带 `wf2-` 前缀，与旧实现 runId 天然隔离（并存过渡期互不认领）。
 * isWorkflowRunId 是全部「按 id 触达」入口的路径穿越防线（api.md workflow_control
 * runId 校验），判定单点在本文件。
 */

import { randomBytes } from "node:crypto";

/** runId 形态：wf2-<毫秒时戳>-<12 hex>。 */
const RUN_ID_PATTERN = /^wf2-[0-9]{13}-[0-9a-f]{12}$/;
/** 毫秒时戳补零到的位数。 */
const RUN_ID_TIMESTAMP_DIGITS = 13;
/** 随机段字节数（6 字节 → 12 hex）。 */
const RUN_ID_RANDOM_BYTES = 6;

/** 生成新格式 runId（唯一来源；持久化文件名 = `<runId>.jsonl`）。 */
export function generateWorkflowRunId(now: () => number = Date.now): string {
  const ts = String(now()).padStart(RUN_ID_TIMESTAMP_DIGITS, "0");
  const rand = randomBytes(RUN_ID_RANDOM_BYTES).toString("hex");
  return `wf2-${ts}-${rand}`;
}

/** runId 形态白名单（LLM 工具参数面 / 磁盘文件名拼装双防线的判定单点）。 */
export function isWorkflowRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId);
}
