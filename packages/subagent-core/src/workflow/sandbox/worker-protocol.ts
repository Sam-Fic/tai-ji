/**
 * workflow worker 沙箱协议（B3 G3-3：Worker ↔ Host 消息词表）。
 *
 * 单一事实源：worker-script-builder.ts 生成源码按本词表出站 / 入站，worker-host.ts
 * 按本词表校验与转发，B4 引擎只消费这两个类型。字段面纪律（设计 §1 D10 / §6.4）：
 * - log.message 与 error.message 一律原样传输，不截断、不设条数 / 字符上限、不做 JSON
 *   有损归一；不可结构化克隆的返回值由 worker 发 error 帧 code="value_not_clonable"
 *   （不是把值改写后送出）。
 * - call 帧的 phase 是该调用发起时脚本侧最后一次 phase(name) 的标签（无 phase.entered
 *   事件 / 无实体，设计 D13）；脚本从未调用 phase 时该键缺席。
 */

import type { StepOutcomeEnvelope, WorkflowDispatchFrame } from "../domain/types.ts";

/** $CTX 精确字段（脚本冻结上下文；时间与身份事实都由首帧固定，替代时钟通道）。 */
export type WorkerScriptContext = {
  runId: string;
  createdAt: number;
  workspace: string;
};

/**
 * Worker → Host 出站帧。
 *
 * call-aborted 是 host 合成的帧（worker 不发送）：host.abort() 时对每个已收到 call 帧
 * 但尚未被 postCallResult 结算的 callId 各发一帧，信封 { ok:false, error:{
 * code:"aborted", message } }；abort 后迟到的 call 帧同样立即以此帧结算，下游不必
 * 等待 worker 回执或挂死的派发（见 worker-host.ts abort 契约）。
 */
export type WorkerOutbound =
  | { type: "call"; callId: number; kind: "agent"; opts: unknown; phase?: string; causedByCallIds?: number[]; dispatchChain?: WorkflowDispatchFrame[] }
  | { type: "call"; callId: number; kind: "effect"; name: string; input: unknown; phase?: string; causedByCallIds?: number[]; dispatchChain?: WorkflowDispatchFrame[] }
  | { type: "phase"; name: string }
  | { type: "log"; level: "log" | "warn" | "error"; message: string }
  | { type: "return"; value: unknown }
  | { type: "error"; code: string; message: string }
  | { type: "call-aborted"; callId: number; envelope: StepOutcomeEnvelope };

/** Host → Worker 入站帧（postCallResult / abort 两条通道）。 */
export type WorkerInbound = // oe-exempt:20261221:framework:B3 协议契约类型（B4 引擎入站接线消费面，契约先行）
  | { type: "call-result"; callId: number; envelope: StepOutcomeEnvelope }
  | { type: "abort"; reason: string };
