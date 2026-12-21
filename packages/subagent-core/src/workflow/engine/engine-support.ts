/**
 * WorkflowEngine 纯辅助（start 预检 / 错误工具；B4 G4-1 从 engine 拆出）。
 * 不持状态（args 校验器缓存为模块级编译产物缓存，同 schema 恒同编译结果）。
 */

import Ajv, { type ValidateFunction } from "ajv";

import { canonicalJsonHash } from "../../shared/canonical-json.ts";
import { isPidAlive, readPidStartTimeSec } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";
import type { ModelSelection, RunStatus } from "../domain/types.ts";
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
