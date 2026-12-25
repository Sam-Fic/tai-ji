/**
 * WorkflowEngine 纯辅助（start 预检 / 错误工具；B4 G4-1 从 engine 拆出）。
 * 不持状态（args 校验器缓存为模块级编译产物缓存，同 schema 恒同编译结果）。
 */

import Ajv, { type ValidateFunction } from "ajv";

import { canonicalJsonHash } from "../../shared/canonical-json.ts";
import { isPidAlive, readPidStartTimeSec } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";
import type { ModelSelection, RunStatus, WorkflowRun } from "../domain/types.ts";
import type { OwnerProbes } from "./ownership.ts";
import type { WorkflowPorts } from "./ports.ts";

const argsAjv = new Ajv({ allErrors: true });
const argsValidatorCache = new Map<string, ValidateFunction>();

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isTerminalStatus(status: RunStatus): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function defaultOwnerProbes(): OwnerProbes {
  return {
    isPidAlive: (pid) => isPidAlive(pid),
    readStartTimeSec: (pid) => readPidStartTimeSec(pid),
  };
}

function isPureJsonValue(value: unknown, seen: Set<object>): boolean {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let ok: boolean;
  if (Array.isArray(value)) {
    ok = value.every((item) => isPureJsonValue(item, seen));
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    ok = (proto === Object.prototype || proto === null)
      && Object.values(value).every((item) => isPureJsonValue(item, seen));
  }
  seen.delete(value);
  return ok;
}

/** args 必须是纯 JSON 可序列化 plain object（undefined / NaN / 函数 / 类实例一律拒绝）。 */
export function isPlainArgsObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return isPureJsonValue(value, new Set());
}

/** @pi-meta parameters 校验（失败 throw WorkflowOpError；编译失败按 meta_invalid）。 */
export function assertArgsAgainstSchema(parameters: Record<string, unknown>, args: Record<string, unknown>): void {
  const cacheKey = canonicalJsonHash(parameters);
  let validate = argsValidatorCache.get(cacheKey);
  if (validate === undefined) {
    try {
      validate = argsAjv.compile(parameters);
    } catch (err) {
      throw new WorkflowOpError(
        "invalid_script",
        `workflow @pi-meta parameters is not a valid JSON Schema: ${describeError(err)}`,
        { reason: "meta_invalid" },
      );
    }
    argsValidatorCache.set(cacheKey, validate);
  }
  if (!validate(args)) {
    const text = validate.errors
      ?.map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`)
      .join("; ") ?? "args failed schema validation";
    throw new WorkflowOpError("invalid_params", `workflow args failed @pi-meta parameters schema: ${text}`, {
      reason: "args_invalid",
    });
  }
}

/** 经端口解析模型；不可用统一映射 WorkflowOpError("model_unavailable")（已映射错误原样透传）。 */
export function resolveModelOrThrow(ports: WorkflowPorts, selection: ModelSelection | undefined): ModelSelection {
  try {
    return ports.resolveModel({ selection });
  } catch (err) {
    if (err instanceof WorkflowOpError) throw err;
    throw new WorkflowOpError("model_unavailable", `Model unavailable: ${describeError(err)}`);
  }
}

/**
 * 步骤模型候选选择（唯一候选优先级公式：run.modelOverride > step 显式声明 > spec.initialModel > 宿主缺省）。
 * 整条取用、不跨层合并 thinkingLevel（见 domain/model-resolve.ts 纪律）；undefined = 无候选走宿主缺省。
 */
export function selectStepModelCandidate(
  run: Pick<WorkflowRun, "modelOverride" | "spec">,
  declared: ModelSelection | undefined,
): ModelSelection | undefined {
  return run.modelOverride ?? declared ?? run.spec.initialModel;
}

/**
 * 步骤生效模型解析（step.started 写入前与 resume 模型预检共用同一入口，保证预检与执行同公式）：
 * - 有候选（override / declared / initialModel）时只把候选交 ports.resolveModel 规范化（目录/凭据/别名/档位），
 *   不预先解析宿主缺省——避免宿主缺省不可用误伤显式指定了可用模型的步骤；
 * - 无候选才经 resolveModelOrThrow(ports, undefined) 解析宿主缺省；
 * - 返回规范化后的完整 ModelSelection（含 thinkingLevel），直接作为 step.started.model；
 * - 不可用抛 WorkflowOpError("model_unavailable")，由调用方按场景转可恢复中断或预检拒绝。
 */
export function resolveStepModelWithPorts(
  ports: WorkflowPorts,
  run: Pick<WorkflowRun, "modelOverride" | "spec">,
  declared: ModelSelection | undefined,
): ModelSelection {
  return resolveModelOrThrow(ports, selectStepModelCandidate(run, declared));
}
