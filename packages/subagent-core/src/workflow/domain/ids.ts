/**
 * workflow run id 生成与形态校验（设计 D13：runId 不透明，不从中拆时间）。
 *
 * 形态 = `wf-<uuid v4>`（node:crypto randomUUID）。isWorkflowRunId 是「按 id 触达」
 * 入口（工具参数 / 磁盘路径拼装 `<runId>.jsonl`）的路径穿越防线单点：严格校验
 * 前缀 + 规范小写 UUID v4 形态，任何路径分隔符 / 穿越段 / 旧 `wf2-` 形态都不放行。
 */

import { randomUUID } from "node:crypto";

const WORKFLOW_RUN_ID_PREFIX = "wf-";
const UUID_LENGTH = 36;
const WORKFLOW_RUN_ID_LENGTH = WORKFLOW_RUN_ID_PREFIX.length + UUID_LENGTH;
/** 规范小写 UUID v4：版本半字节 4 + variant 半字节 8/9/a/b。 */
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 生成新 runId（唯一来源；持久化文件名 = `<runId>.jsonl`）。 */
export function generateWorkflowRunId(): string {
  return `${WORKFLOW_RUN_ID_PREFIX}${randomUUID()}`;
}

/** runId 形态白名单（按 id 触达入口的路径穿越防线单点）。 */
export function isWorkflowRunId(runId: string): boolean {
  if (typeof runId !== "string") return false;
  if (runId.length !== WORKFLOW_RUN_ID_LENGTH) return false;
  if (!runId.startsWith(WORKFLOW_RUN_ID_PREFIX)) return false;
  return UUID_V4_PATTERN.test(runId.slice(WORKFLOW_RUN_ID_PREFIX.length));
}
