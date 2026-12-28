/**
 * Host Bridge 方法路由 + MethodPolicy 二次拦截（runtime 侧）。
 *
 * 策略执行点（设计 §6.3）：孙进程未加载某扩展不是唯一防线——`allow:'main'` 方法
 * 被孙主体调用时在 runtime 返回 not_authorized；未登记方法 method_not_found
 * （调用方不自动 fallback）；业务域原始错误码原样透传（不压成 invalid_params）。
 *
 * 幂等：`idempotency:'required'` 方法缺 key 即 invalid_params；同主体同方法同 key
 * 的重复请求返回同一在途/已结算结果（跨 action 的领域查重仍由业务服务负责）。
 */
import {
  ChannelRpcError,
  HOST_BRIDGE_METHOD_POLICIES,
  policyForMethod,
  type BridgeCallContext,
  type BridgeErrorPayload,
  type HostBridgeFeature,
  type MethodPolicy,
} from '@zhushanwen/extension-protocol/host-bridge'

export type MethodHandler = (params: unknown, ctx: BridgeCallContext) => Promise<unknown> | unknown

export type MethodRegistration = {
  policy?: Partial<MethodPolicy>
  handle: MethodHandler
}

export type DispatchOutcome = { ok: true; value: unknown } | { ok: false; error: BridgeErrorPayload }

function defaultPolicy(method: string): MethodPolicy {
  return (
    (HOST_BRIDGE_METHOD_POLICIES as Record<string, MethodPolicy | undefined>)[method] ?? {
      direction: 'pi-to-runtime',
      allow: 'any',
      idempotency: 'none',
    }
  )
}

export class MethodRouter {
  private methods = new Map<string, { policy: MethodPolicy; handle: MethodHandler }>()
  private idempotency = new Map<string, Promise<DispatchOutcome>>()

  register(method: string, registration: MethodRegistration): () => void {
    // MF-9：方向维度二次拦截——runtime-to-pi 反向方法的消费方在 pi 侧（registerMethod），
    // runtime 只发起调用；误在 runtime 注册会在路由器上留一个永不被合法调用的幽灵入口，
    // 且其 MethodPolicy 会被错误解释成入站规则。词表内声明 runtime-to-pi 的方法直接拒绝。
    const declared = policyForMethod(method)
    if (declared?.direction === 'runtime-to-pi') {
      throw new Error(`method "${method}" is runtime-to-pi; register it on the pi side (registerMethod), not the runtime router`)
    }
    const policy: MethodPolicy = { ...defaultPolicy(method), ...registration.policy }
    this.methods.set(method, { policy, handle: registration.handle })
    return () => {
      this.methods.delete(method)
    }
  }

  has(method: string): boolean {
    return this.methods.has(method)
  }

  /** 已注册方法名清单（宪法对拍/诊断用；只读快照）。 */
  registeredMethods(): string[] {
    return [...this.methods.keys()]
  }

  policyOf(method: string): MethodPolicy | undefined {
    return this.methods.get(method)?.policy
  }

  async dispatch(method: string, params: unknown, ctx: BridgeCallContext): Promise<DispatchOutcome> {
    const entry = this.methods.get(method)
    if (entry === undefined) {
      return { ok: false, error: { code: 'method_not_found', message: `unknown method: ${method}` } }
    }
    const { policy, handle } = entry
    if (policy.allow === 'main' && ctx.principal.kind !== 'main') {
      return { ok: false, error: { code: 'not_authorized', message: `method "${method}" is main-only` } }
    }
    // MF-9：feature 策略强制校验——协商集由握手注入（BridgeCallContext.features），
    // 声明了 feature 但协商集不含 → method_unavailable（此前 feature 字段完全不检查，
    // 策略形同虚设）。
    if (policy.feature !== undefined && !ctx.features.includes(policy.feature)) {
      return {
        ok: false,
        error: { code: 'method_unavailable', message: `method "${method}" requires feature "${policy.feature}" not negotiated on this connection` },
      }
    }
    const idem = policy.idempotency ?? 'none'
    if (idem === 'required' && (ctx.idempotencyKey === undefined || ctx.idempotencyKey === '')) {
      return { ok: false, error: { code: 'invalid_params', message: `method "${method}" requires idempotencyKey` } }
    }
    if (idem !== 'none' && ctx.idempotencyKey !== undefined && ctx.idempotencyKey !== '') {
      const key = `${ctx.processInstanceId}\u0000${method}\u0000${ctx.idempotencyKey}`
      const cached = this.idempotency.get(key)
      if (cached !== undefined) return cached
      const promise = this.runHandler(method, handle, params, ctx)
      this.idempotency.set(key, promise)
      return promise
    }
    return this.runHandler(method, handle, params, ctx)
  }

  private async runHandler(
    method: string,
    handle: MethodHandler,
    params: unknown,
    ctx: BridgeCallContext,
  ): Promise<DispatchOutcome> {
    try {
      const value = await handle(params, ctx)
      return { ok: true, value: value ?? null }
    } catch (error) {
      if (error instanceof ChannelRpcError) {
        return { ok: false, error: error.toPayload() }
      }
      const rec = error as { code?: unknown; message?: unknown; hint?: unknown; data?: unknown } | null
      if (rec !== null && typeof rec === 'object' && typeof rec.code === 'string' && rec.code.length > 0) {
        return {
          ok: false,
          error: {
            code: rec.code,
            message: typeof rec.message === 'string' && rec.message.length > 0 ? rec.message : rec.code,
            ...(typeof rec.hint === 'string' ? { hint: rec.hint } : {}),
            ...(rec.data !== undefined ? { data: rec.data } : {}),
          },
        }
      }
      return {
        ok: false,
        error: { code: 'invalid_params', message: `${method} failed: ${error instanceof Error ? error.message : String(error)}` },
      }
    }
  }
}
