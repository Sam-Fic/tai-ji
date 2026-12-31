/**
 * Host Bridge 通道错误模型。
 *
 * outcome 与领域状态分层（议题 2）：`ChannelRpcError.outcome`（not_sent/unknown/
 * answered）只描述本次 RPC 帧到达情况，用于抛异常与日志——绝不写入
 * `UserMessage.delivery` / `DeliveryRecord.status` 等领域状态字段。
 */
import type { ChannelOutcome } from './constants'

/** result{ok:false} 帧的线上错误形状。业务域原始错误码原样放进 code（不压成 invalid_params）。 */
export type BridgeErrorPayload = {
  code: string
  message: string
  hint?: string
  data?: unknown
}

export type ChannelRpcErrorInit = {
  code: string
  message: string
  hint?: string
  data?: unknown
  method: string
  requestId: string
  outcome: ChannelOutcome
}

export class ChannelRpcError extends Error {
  readonly code: string
  readonly hint?: string
  readonly data?: unknown
  readonly method: string
  readonly requestId: string
  readonly outcome: ChannelOutcome

  constructor(init: ChannelRpcErrorInit) {
    super(init.message)
    this.name = 'ChannelRpcError'
    this.code = init.code
    this.hint = init.hint
    this.data = init.data
    this.method = init.method
    this.requestId = init.requestId
    this.outcome = init.outcome
  }

  /** 结构化失败回执（线上 result 帧 error 字段；不含 outcome——outcome 是本端事实）。 */
  toPayload(): BridgeErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.data !== undefined ? { data: this.data } : {}),
    }
  }
}

/** 线上错误 payload 形状检查（result{ok:false} 帧 guard 用）。 */
export function isBridgeErrorPayload(v: unknown): v is BridgeErrorPayload {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const rec = v as Record<string, unknown>
  return typeof rec.code === 'string' && typeof rec.message === 'string'
}
