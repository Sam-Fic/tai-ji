/**
 * RunDriver 纯辅助（call 帧解析 / 信封规范化 / spill 引用收集；B4 G4-1 从 run-driver 拆出）。
 * 零 IO、无状态；仅被 run-driver 消费。
 */

import { parseModelSelector } from "../../shared/model-ref.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import type {
  ModelSelection,
  SpillRef,
  StepOutcomeEnvelope,
} from "../domain/types.ts";
import type { AgentStepOpts } from "./ports.ts";

/** call 帧解析后的准备结果（agent opts 清理或 effect 参数 + inputHash）。 */
export type CallPreparation =
  | { kind: "agent"; opts: AgentStepOpts; declared?: ModelSelection; hash: string; name: string }
  | { kind: "effect"; name: string; input: unknown; hash: string };

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function errorCodeOf(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err && typeof err.code === "string") return err.code;
  return undefined;
}

export function failureEnvelope(code: string, message: string): StepOutcomeEnvelope {
  return { ok: false, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function tryJsonSerialize(value: unknown): { ok: true; text: string | undefined } | { ok: false; message: string } {
  try {
    return { ok: true, text: JSON.stringify(value) };
  } catch (err) {
    return { ok: false, message: describeError(err) };
  }
}

export function safeRawText(value: unknown): string {
  const serialized = tryJsonSerialize(value);
  if (serialized.ok && serialized.text !== undefined) return serialized.text;
  return String(value);
}

/** 步骤信封规范化：value undefined → null；不可 JSON 序列化 → value_not_serializable 失败信封。 */
export function normalizeStepEnvelope(raw: StepOutcomeEnvelope): StepOutcomeEnvelope {
  if (raw.ok) {
    const value = raw.value === undefined ? null : raw.value;
    const rawText = typeof raw.rawText === "string" ? raw.rawText : safeRawText(value);
    const candidate: StepOutcomeEnvelope = { ok: true, value, rawText };
    const serialized = tryJsonSerialize(candidate);
    if (!serialized.ok) {
      return failureEnvelope(
        "value_not_serializable",
        `step result value is not JSON-serializable: ${serialized.message}`,
      );
    }
    return candidate;
  }
  const rawError: Record<string, unknown> = isRecord(raw.error) ? raw.error : {};
  const code = typeof rawError.code === "string" ? rawError.code : "step_failed";
  const message = typeof rawError.message === "string" ? rawError.message : "step failed";
  const candidate: StepOutcomeEnvelope = { ok: false, error: { code, message } };
  const serialized = tryJsonSerialize(candidate);
  if (!serialized.ok) {
    return failureEnvelope("value_not_serializable", `failure envelope is not JSON-serializable: ${serialized.message}`);
  }
  return candidate;
}

/** 从事件流收集全部 spill 引用（step.settled.spill + run.settled.resultSpill）。 */
export function collectSpillRefs(events: readonly WorkflowRunEvent[]): SpillRef[] {
  const refs: SpillRef[] = [];
  for (const event of events) {
    if (event.type === "step.settled" && event.spill !== undefined) refs.push(event.spill);
    if (event.type === "run.settled" && event.resultSpill !== undefined) refs.push(event.resultSpill);
  }
  return refs;
}

type DeclaredModelResult = { ok: true; declared?: ModelSelection } | { ok: false; message: string };

/** model 声明为 `provider/modelId[:thinkingLevel]` 字符串形态。 */
function parseDeclaredModelString(rawModel: string, rawThinkingLevel: string | undefined): DeclaredModelResult {
  // 复用 model-ref 的 parseModelSelector 拆 provider / modelId / :thinkingLevel（白名单档位后缀才剥离）。
  // thinkingLevel 优先级：显式 opts.thinkingLevel 字段 > model 串内 :level 后缀（与下方对象分支
  // rawThinkingLevel > model.thinkingLevel 同序），不跨层回落其它字段。
  const parsed = parseModelSelector(rawModel);
  if (parsed.provider.length === 0 || parsed.id.length === 0 || /\s/.test(rawModel)) {
    return {
      ok: false,
      message:
        `model string must be "provider/modelId" (optionally "provider/modelId:thinkingLevel"), got ${JSON.stringify(rawModel)}; ` +
        "recovery: pass an exact registry provider/modelId ref or omit model to inherit the run model",
    };
  }
  const thinkingLevel = rawThinkingLevel !== undefined ? rawThinkingLevel : parsed.thinkingLevel;
  return {
    ok: true,
    declared: {
      provider: parsed.provider,
      modelId: parsed.id,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    },
  };
}

/** model 声明为 ModelSelection 对象形态（provider / modelId 必填非空字符串）。 */
function parseDeclaredModelObject(rawModel: Record<string, unknown>, rawThinkingLevel: string | undefined): DeclaredModelResult {
  if (typeof rawModel.provider !== "string" || rawModel.provider.length === 0) {
    return { ok: false, message: "model.provider must be a non-empty string" };
  }
  if (typeof rawModel.modelId !== "string" || rawModel.modelId.length === 0) {
    return { ok: false, message: "model.modelId must be a non-empty string" };
  }
  if (rawModel.thinkingLevel !== undefined && typeof rawModel.thinkingLevel !== "string") {
    return { ok: false, message: "model.thinkingLevel must be a string when present" };
  }
  const thinkingLevel = rawThinkingLevel !== undefined ? rawThinkingLevel : rawModel.thinkingLevel;
  return {
    ok: true,
    declared: {
      provider: rawModel.provider,
      modelId: rawModel.modelId,
      ...(typeof thinkingLevel === "string" ? { thinkingLevel } : {}),
    },
  };
}

function parseDeclaredModel(rawModel: unknown, rawThinkingLevel: unknown): DeclaredModelResult {
  if (rawThinkingLevel !== undefined && typeof rawThinkingLevel !== "string") {
    return { ok: false, message: "thinkingLevel must be a string when present" };
  }
  if (rawModel === undefined) {
    if (rawThinkingLevel !== undefined) {
      return { ok: false, message: "thinkingLevel requires an explicit model (model is missing)" };
    }
    return { ok: true };
  }
  if (typeof rawModel === "string") return parseDeclaredModelString(rawModel, rawThinkingLevel);
  if (!isRecord(rawModel)) {
    return { ok: false, message: "model must be a ModelSelection object or provider/modelId string" };
  }
  return parseDeclaredModelObject(rawModel, rawThinkingLevel);
}

/** 校验并清理 agent opts（prompt/name 非空非纯空白字符串；model 可对象或 provider/modelId[:level] 字符串）。 */
export function parseAgentOpts(
  rawOpts: unknown,
): { ok: true; opts: AgentStepOpts; declared?: ModelSelection } | { ok: false; message: string } {
  if (!isRecord(rawOpts)) return { ok: false, message: "agent opts must be an object" };
  if (typeof rawOpts.prompt !== "string" || rawOpts.prompt.trim().length === 0) {
    return { ok: false, message: "agent opts.prompt must be a non-empty, non-whitespace string" };
  }
  if (typeof rawOpts.name !== "string" || rawOpts.name.trim().length === 0) {
    return { ok: false, message: "agent opts.name must be a non-empty, non-whitespace string" };
  }
  if (rawOpts.agent !== undefined && typeof rawOpts.agent !== "string") {
    return { ok: false, message: "agent opts.agent must be a string when present" };
  }
  const model = parseDeclaredModel(rawOpts.model, rawOpts.thinkingLevel);
  if (!model.ok) return { ok: false, message: model.message };
  const opts: AgentStepOpts = {
    prompt: rawOpts.prompt,
    name: rawOpts.name,
    ...(rawOpts.agent !== undefined ? { agent: rawOpts.agent } : {}),
    ...(rawOpts.schema !== undefined ? { schema: rawOpts.schema } : {}),
    ...(model.declared !== undefined ? { model: model.declared } : {}),
    ...(model.declared?.thinkingLevel !== undefined ? { thinkingLevel: model.declared.thinkingLevel } : {}),
  };
  return { ok: true, opts, ...(model.declared !== undefined ? { declared: model.declared } : {}) };
}
