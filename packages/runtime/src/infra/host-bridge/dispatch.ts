/**
 * Host Bridge 反向调用端口（runtime → 主 pi）的进程级装配槽。
 *
 * 写点 = runtime 组合根（index.ts 启动装配后注入）；读点 = process-manager（向主 pi
 * 反向控制调用）。旧「callPiOrLegacy 单点 fallback」已于 S-1-6 删除：零生产调用方，
 * 且已发帧后的失败不得回退双发（纪律仍适用于新调用方）。
 */
import type { HostBridgeRuntime } from './wiring'

let activeRuntime: HostBridgeRuntime | undefined

export function setHostBridgeRuntime(runtime: HostBridgeRuntime | undefined): void {
  activeRuntime = runtime
}

export function getHostBridgeRuntime(): HostBridgeRuntime | undefined {
  return activeRuntime
}
