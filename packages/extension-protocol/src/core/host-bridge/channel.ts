/**
 * Host Bridge 客户端窄端口（extension-protocol 侧，纯类型 + 槽访问器）。
 *
 * 有状态 PiBridgeClient 在 pi-host-bridge 包；其它扩展不静态 import 该包，只经本
 * 模块的槽访问器拿通道对象（globalThis[Symbol.for] + version 校验保证进程内唯一）。
 *
 * 调用前 fallback 纪律（设计 §14.2）：只在尚未发送任何 direct 帧时允许回退旧通道
 * （Host Bridge 未配置 / 对端明确声明不支持 / standalone 非 taiji host）。已发后
 * method_not_found 是明确失败，不自动 fallback、禁止双发。
 */
import { HOST_BRIDGE_CLIENT_SLOT_KEY, HOST_BRIDGE_CLIENT_SLOT_VERSION } from './constants'
import type { HostBridgeFeature } from './constants'

export type HostBridgeCallOptions = {
  signal?: AbortSignal
  idempotencyKey?: string
}

/** 通道状态（UNCONFIGURED / CONFIGURED / CONNECTING / READY / DEGRADED 的连接级子集）。 */
export type HostBridgeState = 'unconfigured' | 'connecting' | 'ready' | 'degraded'

export type HostBridgeChannel = {
  readonly state: HostBridgeState
  /** 协商后的特性闭集（hello_ok.features；READY 前为空数组）。 */
  features(): readonly HostBridgeFeature[]
  /** pi → runtime 调用；失败抛 ChannelRpcError（带 outcome）。 */
  call(method: string, params?: unknown, options?: HostBridgeCallOptions): Promise<unknown>
  /** 订阅 runtime → pi 事件（返回取消订阅）。 */
  on(stream: string, listener: (payload: unknown) => void): () => void
  /** 注册 pi 侧方法（runtime → pi 反向调用）。同 owner 幂等，不同 owner 抢名抛错。 */
  registerMethod(
    owner: string,
    method: string,
    handler: (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown,
  ): () => void
}

/** 进程级槽形状（含 version 校验字段——跨 bundle 共享防版本错配）。 */
export type HostBridgeSlot = {
  version: number
  channel: HostBridgeChannel
}

/** 读进程级 Host Bridge 通道；未装配（standalone / 非 taiji host）返回 undefined。 */
export function getHostBridgeChannel(): HostBridgeChannel | undefined {
  const slot = (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
  if (typeof slot !== 'object' || slot === null) return undefined
  const rec = slot as Partial<HostBridgeSlot>
  if (rec.version !== HOST_BRIDGE_CLIENT_SLOT_VERSION) return undefined
  return rec.channel
}

/** 写入进程级槽（仅 pi-host-bridge 的 PiBridgeClient 装配点调用）。 */
export function setHostBridgeChannel(slot: HostBridgeSlot): void {
  ;(globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)] = slot
}

/** 通道是否 READY（可直发）。 */
export function isHostBridgeReady(): boolean {
  return getHostBridgeChannel()?.state === 'ready'
}

/**
 * 通道可用且声明了该能力特性（调用前判定，未发送任何 direct 帧）。
 * 未 READY / feature 缺席 → false（调用方走 fallback）。
 */
export function canCallHostBridge(feature: HostBridgeFeature): boolean {
  const ch = getHostBridgeChannel()
  if (ch === undefined || ch.state !== 'ready') return false
  return ch.features().includes(feature)
}

/**
 * 调用前 fallback 单点：通道可用（READY 且 feature 在）→ 直发；否则走旧通道。
 * 已发送后的失败（method_not_found 等）直接抛出，绝不回退重发。
 */
export async function callHostBridgeOrFallback(
  feature: HostBridgeFeature,
  method: string,
  params: unknown,
  fallback: () => Promise<unknown>,
  options?: HostBridgeCallOptions,
): Promise<unknown> {
  const ch = getHostBridgeChannel()
  if (ch !== undefined && ch.state === 'ready' && ch.features().includes(feature)) {
    return ch.call(method, params, options)
  }
  return fallback()
}
