/**
 * Host Bridge 调用前 fallback 单点（runtime → 主 pi 反向方法）。
 *
 * 纪律（重构顺序分析 §4.3）：只在尚未发送任何 direct 帧时允许回退旧路径（通道未
 * READY / 未登记 handlers）；已发后失败（method_unavailable 等）是明确失败，绝不
 * 自动回退重发（禁止双发）。旧路径与 bridge handler 调同一业务 service。
 */
import type { HostBridgeRuntime } from './wiring'

let activeRuntime: HostBridgeRuntime | undefined

export function setHostBridgeRuntime(runtime: HostBridgeRuntime | undefined): void {
  activeRuntime = runtime
}

export function getHostBridgeRuntime(): HostBridgeRuntime | undefined {
  return activeRuntime
}

export type BridgeCallOptions = {
  signal?: AbortSignal
}

/**
 * runtime → 主 pi 反向方法调用，未就绪时走 legacy fallback（仅未发帧前）。
 * 已发帧后的任何失败原样抛出（ChannelRpcError），不重试、不回退。
 */
export async function callPiOrLegacy(
  sessionId: string,
  method: string,
  params: unknown,
  legacy: () => Promise<unknown>,
  options?: BridgeCallOptions,
): Promise<unknown> {
  const runtime = activeRuntime
  if (runtime === undefined || !runtime.isMainReady(sessionId)) {
    return legacy()
  }
  return runtime.callPiForSession(sessionId, method, params, {
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    waitReady: false,
  })
}
