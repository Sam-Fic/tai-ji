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

import { Buffer } from "node:buffer";
import { join } from "node:path";

import {
  getSessionWorkflowActionRepliesDir,
  getSessionWorkflowRunsDir,
} from "@taiji/shared/session-store-paths";

import { resolveSessionStoreBase } from "../../execution/assembly/store-base.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { isWorkflowRunId } from "../domain/ids.ts";
import type { ModelSelection } from "../domain/types.ts";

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
 * 公式单源在 shared getSessionWorkflowActionRepliesDir（sessionId 过 isPiSessionId 同域
 * 校验，非法 sid throw = 路径穿越防线），本函数只做 dataDir 根解析转发。
 */
export function workflowActionRepliesDir(mainSessionId: string, dataDir?: string): string {
  return getSessionWorkflowActionRepliesDir(mainSessionId, resolveSessionStoreBase(dataDir));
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

// ── 控制面 --__model 内部参数编解码（与回执路径同属 /workflows 薄命令通道契约）──
//
// 为什么不用 provider/modelId:level 字符串拼接：modelId 本身可含 `/` 或恰好以档位词
// （如 `:high`）结尾，拼串再经 parseModelSelector 剥尾会产生歧义；空白字符还会被
// slash 命令按空格切词截断。base64url(JSON) 是单 token 无空白编码，内部 GUI 通道独占使用。

function assertPlainToken(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || /\s/.test(value)) {
    throw new WorkflowOpError("invalid_params", `invalid model ${field}: expected non-empty string without whitespace`);
  }
}

function assertModelSelectionShape(value: unknown): ModelSelection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkflowOpError("invalid_params", "--__model payload must be a JSON object");
  }
  const rec = value as Record<string, unknown>;
  assertPlainToken(rec.provider, "provider");
  assertPlainToken(rec.modelId, "modelId");
  if (rec.thinkingLevel !== undefined) assertPlainToken(rec.thinkingLevel, "thinkingLevel");
  return {
    provider: rec.provider,
    modelId: rec.modelId,
    ...(rec.thinkingLevel !== undefined ? { thinkingLevel: rec.thinkingLevel } : {}),
  };
}

/** 将已校验的 ModelSelection 编码为无空白 base64url 单 token（供 /workflows model --__model 使用）。 */
export function encodeWorkflowModelArg(model: ModelSelection): string {
  const clean = assertModelSelectionShape(model);
  return Buffer.from(JSON.stringify(clean), "utf8").toString("base64url");
}

/** 解码 --__model token 为 ModelSelection；非法编码/形状一律抛 WorkflowOpError('invalid_params')。 */
export function decodeWorkflowModelArg(token: string): ModelSelection {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new WorkflowOpError("invalid_params", "--__model token is not valid base64url");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new WorkflowOpError("invalid_params", "--__model token payload is not valid JSON");
  }
  return assertModelSelectionShape(parsed);
}
