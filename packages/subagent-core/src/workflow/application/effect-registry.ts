/**
 * effect 宿主注册表机制（host 中立纯机制：零 fs / 零进程 / 零 extension 依赖）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §2.3（Step 两种 kind）、
 * §6.4（副作用与确定性：外部写/执行副作用只能经 effect()，与 agent() 共用 step 检查点）、
 * §9（不设硬截断）、ADR-0122 / ADR-0190（无超时 / 无等待判死 / 无自动重试）。
 *
 * 为什么机制与内置 handler 分家：注册表只做「名字 → handler」的调度与信封规范化
 * （StepOutcomeEnvelope 是 step.settled 的唯一失败信息承载位）；内置 handler（fs/git/env）
 * 属宿主侧能力，住 extension（`src/workflow/effect-registry.ts`）并经 createEffectPort
 * 接进 WorkflowPorts——core 保持跨宿主共享层的纯净性（零 node 内置 import）。
 *
 * 失败语义（全部收敛成信封，registry.run 永不 reject）：
 * - 未知 name：引擎侧已用 hasEffect 前置拒绝（step.started 之前），注册表防御性返回
 *   `unknown_effect` 信封，不抛；
 * - handler throw / reject：EffectHandlerError 或带非空 string `code` 的错误对象 →
 *   `{ code, message }`；其余（含 AbortError）一律 `effect_failed` + err.message
 *   （非 Error 用 String(err)）。不特化 AbortError：中止由引擎侧的 signal 与迟到帧
 *   忽略承担，handler 抛什么就是什么，避免注册表猜测中止归属；
 * - message 原样透传（不 slice、不设上限，D10/I9）；
 * - 不设 timeout / 重试 / 等待（ADR-0190）。
 */

import type { StepOutcomeEnvelope } from "../domain/types.ts";

/** effect 调用上下文（稳定幂等键 + 归属与中止信号；handler 只读）。 */
export interface EffectContext { // oe-exempt:20261221:framework:effect 注册表契约（内置 handler 与测试 handler 多实现共享类型）
  /** `${runId}:${stepIndex}`（同 stepIndex 重试 / 多 attempt 不变，可据此做幂等去重）。 */
  idempotencyKey: string;
  runId: string;
  stepIndex: number;
  attempt: number;
  /** 相对路径解析基准（run 冻结的 workspace）。 */
  workspace: string;
  signal: AbortSignal;
}

/** 单个 effect 的宿主 handler：input 不预解析（各 handler 自校验），返回 JSON 值或 Promise。 */
export type EffectHandler = (input: unknown, ctx: EffectContext) => unknown | Promise<unknown>;

/**
 * handler 显式失败（可携带稳定错误码）；注册表把它原样映射进失败信封的 error.code。
 * 非本类错误走 `effect_failed`（带 string 非空 `code` 的对象同理由注册表采信）。
 */
export class EffectHandlerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EffectHandlerError";
    this.code = code;
  }
}

/** effect 宿主注册表（名字唯一；内置注册表与测试注册表共享同一机制）。 */
export interface WorkflowEffectRegistry { // oe-exempt:20261221:framework:注册表契约（内置注册表 + 测试替身多实现共享类型）
  /** 注册 handler；非法名 / 重名 / 非函数 handler 抛错（可操作 message，调用方是装配期代码）。 */
  register(name: string, handler: EffectHandler): void;
  /** 名字是否已注册（未知 effect 前置拒绝在引擎侧，经 WorkflowPorts.hasEffect 消费）。 */
  has(name: string): boolean;
  /** 执行 effect 并规范化成 StepOutcomeEnvelope；任何失败都落信封，不 reject。 */
  run(name: string, input: unknown, ctx: EffectContext): Promise<StepOutcomeEnvelope>;
}

/** effect 名合法字符集：字母数字 + `_ . -`（内置名形如 `fs.writeFile` / `git.exec` / `env.get`）。 */
const EFFECT_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

function assertValidEffectName(name: string): void {
  if (typeof name !== "string" || name.length === 0) {
    const got = typeof name === "string" ? JSON.stringify(name) : typeof name;
    throw new TypeError(`effect 名必须是非空字符串，实际收到 ${got}`);
  }
  if (!EFFECT_NAME_PATTERN.test(name)) {
    throw new TypeError(
      `effect 名 ${JSON.stringify(name)} 含非法字符：只允许 [A-Za-z0-9_.-]（禁空白 / 斜杠 / 控制字符）`,
    );
  }
}

/** 失败信封的 message 提取：Error → err.message；非 Error → String(err)（不截断）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasStringErrorCode(error: unknown): error is { code: string; message?: unknown } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  );
}

function classifyHandlerFailure(error: unknown): { code: string; message: string } {
  if (error instanceof EffectHandlerError) {
    return { code: error.code, message: error.message };
  }
  if (hasStringErrorCode(error)) {
    const message = typeof error.message === "string" ? error.message : String(error);
    return { code: error.code, message };
  }
  return { code: "effect_failed", message: messageOf(error) };
}

/**
 * 把 handler 返回值规范化为成功信封；非 JSON 值（循环引用 / BigInt / 函数 / Symbol /
 * toJSON 抛错）返回 `value_not_serializable` 失败信封，不抛。
 * `undefined` 规范为 `null`（裁决⑤：undefined 不是 JSON 值，落盘后读回是 null）。
 * 字符串值的 rawText 就是字符串本身（不经 JSON 引号包裹）；其余值 rawText = JSON.stringify。
 */
export function effectEnvelopeOfResult(value: unknown): StepOutcomeEnvelope {
  const normalized = value === undefined ? null : value;
  let rawText: string | undefined;
  try {
    rawText = JSON.stringify(normalized);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "value_not_serializable",
        message: `effect 返回值无法 JSON 序列化（循环引用 / BigInt 等非 JSON 值）：${messageOf(error)}`,
      },
    };
  }
  if (typeof rawText !== "string") {
    return {
      ok: false,
      error: {
        code: "value_not_serializable",
        message: "effect 返回值无法 JSON 序列化：JSON.stringify 产出 undefined（函数 / Symbol 等非 JSON 值）",
      },
    };
  }
  try {
    JSON.parse(rawText);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "value_not_serializable",
        message: `effect 返回值无法 JSON round-trip：${messageOf(error)}`,
      },
    };
  }
  return {
    ok: true,
    value: normalized,
    rawText: typeof normalized === "string" ? normalized : rawText,
  };
}

/** 创建空 effect 注册表（内置 effect 由宿主 extension 侧注册）。 */
export function createEffectRegistry(): WorkflowEffectRegistry {
  const handlers = new Map<string, EffectHandler>();

  return {
    register(name: string, handler: EffectHandler): void {
      assertValidEffectName(name);
      if (typeof handler !== "function") {
        throw new TypeError(`effect ${JSON.stringify(name)} 的 handler 必须是函数，实际收到 ${typeof handler}`);
      }
      if (handlers.has(name)) {
        throw new Error(`effect ${JSON.stringify(name)} 已注册：每个名字只允许一个 handler（注册表按名唯一）`);
      }
      handlers.set(name, handler);
    },

    has(name: string): boolean {
      return typeof name === "string" && handlers.has(name);
    },

    async run(name: string, input: unknown, ctx: EffectContext): Promise<StepOutcomeEnvelope> {
      const handler = handlers.get(name);
      if (handler === undefined) {
        return {
          ok: false,
          error: {
            code: "unknown_effect",
            message: `effect ${JSON.stringify(name)} 未注册：未知 effect 应在 step.started 之前由引擎经 hasEffect 拒绝，此处为注册表防御性返回`,
          },
        };
      }
      try {
        const value = await handler(input, ctx);
        return effectEnvelopeOfResult(value);
      } catch (error) {
        const { code, message } = classifyHandlerFailure(error);
        return { ok: false, error: { code, message } };
      }
    },
  };
}
