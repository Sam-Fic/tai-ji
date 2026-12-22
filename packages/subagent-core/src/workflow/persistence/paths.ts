/**
 * workflow 持久化路径推导（唯一入口；消费方禁止手拼路径）。
 *
 * - run log：`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`
 * - 跨进程锁：`<runLogPath>.lock`
 * - spill：同会话 `artifacts/` 目录（直接复用 execution/assembly/session-artifacts-dir.ts 的
 *   单一公式，不复制 `join(..., "artifacts")` 字面量——公式字面一致性由
 *   scripts/check-artifact-dir-formula-sync.mjs 对拍机检看护）。
 *
 * 数据根解析走 resolveSessionStoreBase（session 存储树唯一合法通道）：禁 import
 * `@taiji/shared/paths`（其 env 缺省函数在打包态 pi 进程内触发 C-proc-26 准入检查必抛），
 * 只用纯公式模块 `@taiji/shared/session-store-paths`。mainSessionId 的路径穿越防线由
 * getSessionWorkflowDir 内置的 assertPiSessionId 承担；runId 由 isWorkflowRunId 白名单
 * （`wf-<uuid v4>`）承担——按 id 触达的路径入口必须在此 throw，不把非法 id 交给 join。
 */

import { join } from "node:path";

import { getSessionWorkflowDir, getSessionWorkflowRunsDir } from "@taiji/shared/session-store-paths";

import { resolveSessionStoreBase } from "../../execution/assembly/store-base.ts";
import { isWorkflowRunId } from "../domain/ids.ts";

export { sessionArtifactsDir as workflowRunSpillDir } from "../../execution/assembly/session-artifacts-dir.ts";

/** run log 文件名后缀（`<runId>.jsonl`）。 */
const RUN_LOG_SUFFIX = ".jsonl";

/** run log 目录（`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs`）。 */
export function workflowRunsDir(mainSessionId: string, dataDir?: string): string {
  return getSessionWorkflowRunsDir(mainSessionId, resolveSessionStoreBase(dataDir));
}

/**
 * run log 绝对路径（`<runsDir>/<runId>.jsonl`）。
 *
 * @throws Error 当 runId 不是合法 `wf-<uuid v4>` 形态（防路径穿越）
 */
export function workflowRunLogPath(mainSessionId: string, runId: string, dataDir?: string): string {
  if (!isWorkflowRunId(runId)) {
    throw new Error(
      `invalid workflow runId (path traversal blocked): ${JSON.stringify(runId)}; ` +
        `expected wf-<uuid v4>; Recovery: obtain the runId from a run.created event or generateWorkflowRunId()`,
    );
  }
  return join(workflowRunsDir(mainSessionId, dataDir), `${runId}${RUN_LOG_SUFFIX}`);
}

/** run log 跨进程锁路径（`<runLogPath>.lock`；锁协议本体归 workflow/engine/run-lock.ts）。 */
export function workflowRunLockPath(runLogPath: string): string {
  return `${runLogPath}.lock`;
}
/**
 * 操作结果回执目录（`<sessionDir>/workflow/action-replies/`）。
 *
 * 用途：session.workflowAction 经 /workflows 命令注入 pi 后的执行结果回执（P1-1 接线），
 * 归属 `workflow` 域子目录，随 session 存储树整树回收（ADR-0141）。
 */
export function workflowActionRepliesDir(mainSessionId: string, dataDir?: string): string {
  return join(getSessionWorkflowDir(mainSessionId, resolveSessionStoreBase(dataDir)), "action-replies");
}

/**
 * 单次操作请求的回执文件路径（`<repliesDir>/<requestId>.json`）。
 * requestId 由 runtime 生成（crypto.randomUUID()）；此处做白名单校验防路径穿越。
 */
export function workflowActionReplyPath(mainSessionId: string, requestId: string, dataDir?: string): string {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(requestId)) {
    throw new Error(`invalid workflow action requestId: ${JSON.stringify(requestId)}`);
  }
  return join(workflowActionRepliesDir(mainSessionId, dataDir), `${requestId}.json`);
}
