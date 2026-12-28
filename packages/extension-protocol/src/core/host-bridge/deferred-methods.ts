/**
 * Host Bridge 延迟方法登记（pi 侧跨扩展装配缝）。
 *
 * 背景：session 级方法注册在 host-bridge 扩展的 session_start/bootstrap 完成；其他
 * 扩展（subagent-workflow 等）mount 更早且无法感知 bootstrap 到达时机——直接
 * ch.registerMethod 在通道未装配时会丢。本模块提供进程级 pending 注册表：
 * 业务扩展 mount 时 registerDeferredMethod（纯内存，幂等覆盖），host-bridge 在
 * 通道 READY 后 installDeferredMethods 统一 flush（同 owner 同方法覆盖语义与
 * channel.registerMethod 一致；重复 flush 无害）。
 *
 * 纪律：handler 与旧路径调同一业务 service（不形成两份业务状态）；注册表纯内存
 * 不持久，进程退出即消失。
 */
import type { HostBridgeChannel } from './channel'

export type DeferredMethodHandler = (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown

export type DeferredMethodEntry = {
  owner: string
  method: string
  handler: DeferredMethodHandler
}

type DeferredRegistry = {
  version: number
  entries: Map<string, DeferredMethodEntry>
}

const REGISTRY_VERSION = 1

/** 进程级注册表槽（与 PiBridgeClient 单例槽同范式：Symbol.for 跨 bundle 共享）。 */
function registrySlot(): symbol {
  return Symbol.for('taiji.pi-bridge.deferred-methods')
}

function readRegistry(): DeferredRegistry | undefined {
  const slot: unknown = Reflect.get(globalThis as Record<symbol, unknown>, registrySlot())
  if (typeof slot !== 'object' || slot === null) return undefined
  const rec = slot as Partial<DeferredRegistry>
  if (rec.version !== REGISTRY_VERSION || !(rec.entries instanceof Map)) return undefined
  return rec as DeferredRegistry
}

function ensureRegistry(): DeferredRegistry {
  const existing = readRegistry()
  if (existing !== undefined) return existing
  const fresh: DeferredRegistry = { version: REGISTRY_VERSION, entries: new Map() }
  ;(globalThis as Record<symbol, unknown>)[registrySlot()] = fresh
  return fresh
}

/** 业务扩展 mount 时登记（同 owner+method 幂等覆盖——后写胜出，对齐 reload 世代语义）。 */
export function registerDeferredMethod(owner: string, method: string, handler: DeferredMethodHandler): void {
  ensureRegistry().entries.set(`${owner}\u0000${method}`, { owner, method, handler })
}

/** host-bridge 装配点消费：flush 到通道（返回本次安装数量；未装配返回 0 不丢失登记）。 */
export function installDeferredMethods(
  ch: Pick<HostBridgeChannel, 'registerMethod'>,
): number {
  const registry = readRegistry()
  if (registry === undefined || registry.entries.size === 0) return 0
  let installed = 0
  for (const entry of registry.entries.values()) {
    ch.registerMethod(entry.owner, entry.method, entry.handler)
    installed += 1
  }
  return installed
}
