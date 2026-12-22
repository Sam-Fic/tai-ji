/**
 * WorkflowService（应用层薄壳，设计 §5）：入口统一做参数形态校验与错误映射。
 *
 * - 参数校验：runId 必须通过 isWorkflowRunId（否则 invalid_params）；setModel 校验
 *   ModelSelection 形状；interruptRunningRuns reason 仅 shutdown|tree；start 校验基础
 *   字段类型（args 纯 JSON / meta / 静态检查 / 模型可用归引擎预检，失败码保持原细分）。
 * - 错误映射（对外只抛 WorkflowOpError，不泄漏领域内部错误类型）：
 *   IllegalTransitionError → 按 from/on 映射 already_terminal / not_interrupted /
 *     run_already_running / corrupt_run_log；
 *   RunInvariantError → corrupt_run_log；
 *   RunLogStoreError missing → not_found，其余 → corrupt_run_log；
 *   裸文件系统 ENOENT → not_found；跨包实例 WorkflowOpError（code 在闭集内）归一为本模块实例；
 *   WorkflowOpError 原样透传；非法枚举 → invalid_params。其余未识别错误兜底 corrupt_run_log（闭集内）。
 */

import type { WorkflowRunView } from "@taiji/shared/workflow-next";

import {
  IllegalTransitionError,
  WORKFLOW_OP_ERROR_CODES,
  WORKFLOW_OP_ERROR_REASONS,
  WorkflowOpError,
} from "./errors.ts";
import { RunInvariantError } from "../domain/apply.ts";
import { isWorkflowRunId } from "../domain/ids.ts";
import type { ModelSelection } from "../domain/types.ts";
import type { WorkflowEngine, StartRunInput } from "../engine/engine.ts";
import { RunLogStoreError } from "../persistence/run-log-store.ts";

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errCodeOf(err: unknown): string | undefined {
  if (err === null || typeof err !== "object" || !("code" in err)) return undefined;
  const code: unknown = err.code;
  return typeof code === "string" ? code : undefined;
}

function mapIllegalTransition(err: IllegalTransitionError): WorkflowOpError {
  const from = err.from;
  const on = err.on;
  if (from === "completed" || from === "failed" || from === "cancelled") {
    return new WorkflowOpError("already_terminal", `Run is terminal (${from}); event ${on} is not allowed`, {
      reason: "already_settled",
    });
  }
  if (from === "interrupted" && on === "run.interrupted") {
    return new WorkflowOpError("not_interrupted", `Run is already interrupted; ${on} is not allowed`, {
      reason: "wrong_status",
    });
  }
  if (from === "running" && (on === "run.resumed" || on === "run.created")) {
    return new WorkflowOpError("run_already_running", `Run is already running; event ${on} is not allowed`, {
      reason: "owner_alive",
    });
  }
  return new WorkflowOpError(
    "corrupt_run_log",
    `Illegal workflow transition (from=${from}, on=${on}): ${err.message}`,
  );
}

/** 领域 / 存储 / 状态机错误 → 对外 WorkflowOpError（WorkflowOpError 原样透传）。 */
export function mapWorkflowError(err: unknown): WorkflowOpError {
  if (err instanceof WorkflowOpError) return err;
  // 跨 bundle/实例边界（如双形态 dist ESM/CJS 并存）的 WorkflowOpError instanceof 会失手：
  // 只要 code 在闭集内、message 是字符串，就重建为本模块的 WorkflowOpError 实例，保证 tools.ts
  // 的 err instanceof WorkflowOpError 判定成立、能序列化为 { code, message, detail } JSON。
  const rawCode = errCodeOf(err);
  if (isRecord(err) && typeof err.message === "string" && rawCode !== undefined) {
    const code = WORKFLOW_OP_ERROR_CODES.find((item) => item === rawCode);
    if (code !== undefined) {
      const rawReason = isRecord(err.detail) && typeof err.detail.reason === "string"
        ? err.detail.reason
        : undefined;
      const reason = rawReason !== undefined
        ? WORKFLOW_OP_ERROR_REASONS.find((item) => item === rawReason)
        : undefined;
      return new WorkflowOpError(code, err.message, reason !== undefined ? { reason } : undefined);
    }
  }
  if (err instanceof IllegalTransitionError) return mapIllegalTransition(err);
  if (err instanceof RunInvariantError) {
    return new WorkflowOpError("corrupt_run_log", `Run log invariant ${err.invariant} violated: ${err.message}`);
  }
  if (err instanceof RunLogStoreError) {
    if (err.kind === "missing") return new WorkflowOpError("not_found", err.message);
    return new WorkflowOpError("corrupt_run_log", err.message);
  }
  if (errCodeOf(err) === "ENOENT") {
    return new WorkflowOpError("not_found", `Workflow resource not found (ENOENT): ${describeError(err)}`);
  }
  return new WorkflowOpError("corrupt_run_log", `Unexpected workflow error: ${describeError(err)}`);
}

function invalidParams(message: string): WorkflowOpError {
  return new WorkflowOpError("invalid_params", message);
}

function ensureMainSessionId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidParams("mainSessionId must be a non-empty string");
  }
  return value;
}

function ensureRunId(value: unknown): string {
  if (typeof value !== "string" || !isWorkflowRunId(value)) {
    throw invalidParams(`Invalid workflow runId: ${JSON.stringify(value)}; expected wf-<uuid v4>`);
  }
  return value;
}

function ensureModelSelection(value: unknown): ModelSelection {
  if (!isRecord(value)) throw invalidParams("model must be a ModelSelection object { provider, modelId, thinkingLevel? }");
  if (typeof value.provider !== "string" || value.provider.length === 0) {
    throw invalidParams("model.provider must be a non-empty string");
  }
  if (typeof value.modelId !== "string" || value.modelId.length === 0) {
    throw invalidParams("model.modelId must be a non-empty string");
  }
  if (value.thinkingLevel !== undefined && typeof value.thinkingLevel !== "string") {
    throw invalidParams("model.thinkingLevel must be a string when present");
  }
  return {
    provider: value.provider,
    modelId: value.modelId,
    ...(typeof value.thinkingLevel === "string" ? { thinkingLevel: value.thinkingLevel } : {}),
  };
}

function ensureInterruptReason(value: unknown): "shutdown" | "tree" {
  if (value !== "shutdown" && value !== "tree") {
    throw invalidParams(`reason must be "shutdown" or "tree", got ${JSON.stringify(value)}`);
  }
  return value;
}

function validateStartInput(input: unknown): StartRunInput {
  if (!isRecord(input)) throw invalidParams("start input must be an object");
  const mainSessionId = ensureMainSessionId(input.mainSessionId);
  if (typeof input.scriptSource !== "string") throw invalidParams("scriptSource must be a string");
  if (input.workspace !== undefined && typeof input.workspace !== "string") {
    throw invalidParams("workspace must be a string when present");
  }
  const initialModel = input.initialModel !== undefined ? ensureModelSelection(input.initialModel) : undefined;
  return {
    mainSessionId,
    scriptSource: input.scriptSource,
    ...(input.args !== undefined ? { args: input.args as Record<string, unknown> } : {}),
    ...(typeof input.workspace === "string" ? { workspace: input.workspace } : {}),
    ...(initialModel !== undefined ? { initialModel } : {}),
  };
}

export class WorkflowService {
  private readonly engine: WorkflowEngine;

  constructor(engine: WorkflowEngine) {
    this.engine = engine;
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw mapWorkflowError(err);
    }
  }

  async start(input: StartRunInput): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const validated = validateStartInput(input);
      return this.engine.start(validated);
    });
  }

  async status(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      return this.engine.status(session, id);
    });
  }

  async list(mainSessionId: string): Promise<WorkflowRunView[]> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      return this.engine.list(session);
    });
  }

  async stop(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      return this.engine.stop(session, id);
    });
  }

  async discard(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      return this.engine.discard(session, id);
    });
  }

  async resume(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      return this.engine.resume(session, id);
    });
  }

  async setModel(mainSessionId: string, runId: string, model: ModelSelection): Promise<WorkflowRunView> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      const validated = ensureModelSelection(model);
      return this.engine.setModel(session, id, validated);
    });
  }

  async interruptRunningRuns(mainSessionId: string, reason: "shutdown" | "tree"): Promise<string[]> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const validated = ensureInterruptReason(reason);
      return this.engine.interruptRunningRuns(session, validated);
    });
  }

  async redeliverSettlement(mainSessionId: string, runId: string): Promise<boolean> {
    return this.guard(async () => {
      const session = ensureMainSessionId(mainSessionId);
      const id = ensureRunId(runId);
      return this.engine.redeliverSettlement(session, id);
    });
  }

  hasLiveWriter(mainSessionId: string, runId: string): boolean {
    const session = ensureMainSessionId(mainSessionId);
    const id = ensureRunId(runId);
    try {
      return this.engine.hasLiveWriter(session, id);
    } catch (err) {
      throw mapWorkflowError(err);
    }
  }
}
