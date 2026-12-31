import { computed, type ComputedRef } from 'vue'
import { getActivePinia } from 'pinia'
import type {
  UpdateActionReceipt,
  UpdateErrorSnapshot,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
} from '@taiji/shared'
import {
  getStatus as wsGetStatus,
  check as wsCheck,
  download as wsDownload,
  install as wsInstall,
  onProgress as wsOnProgress,
  onError as wsOnError,
  onReceipt as wsOnReceipt,
} from '@taiji/core/transport/api/domains/update'
import { useRemoteLinkStore } from '@/stores/remote-link'

export interface AppUpdateWsChannel { // oe-exempt:20261228:framework:WS update 域端口契约——core api 对接面与测试假件双消费的缝接口
  getStatus(): Promise<UpdateStatusSnapshot>
  check(force?: boolean): Promise<UpdateStatusSnapshot>
  download(): Promise<UpdateActionReceipt>
  install(): Promise<UpdateActionReceipt>
  onProgress(cb: (frame: UpdateProgressFrame) => void): () => void
  onError(cb: (snapshot: UpdateErrorSnapshot) => void): () => void
  onReceipt(cb: (receipt: UpdateActionReceipt) => void): () => void
}

export interface UpdateRouteState { // oe-exempt:20261228:framework:路由信号载体形状——跨模块契约形状，接口先立、单实现常态
  remoteActive: boolean
  upstreamReady: boolean
}

export type UpdateRouteSource = () => UpdateRouteState

export const REMOTE_NOT_READY_ERROR =
  '远程连接未就绪（重连中），无法执行所连端升级；不回落本机，可先断开后重连'

const REMOTE_ACTIVE_PHASES = [
  'resolving',
  'connecting',
  'authenticating',
  'loading',
  'connected',
  'reconnecting',
] as const

export function isRemoteActivePhase(phase: string): boolean {
  return (REMOTE_ACTIVE_PHASES as readonly string[]).includes(phase)
}

export function readRemoteRouteState(): UpdateRouteState {
  const pinia = getActivePinia()
  if (pinia === undefined) return { remoteActive: false, upstreamReady: true }
  const { status } = useRemoteLinkStore(pinia)
  const phase = status.phase
  return {
    remoteActive: isRemoteActivePhase(phase),
    upstreamReady: phase === 'connected',
  }
}

export function useRemoteActive(): ComputedRef<boolean> {
  const pinia = getActivePinia()
  if (pinia === undefined) return computed(() => readRemoteRouteState().remoteActive)
  const store = useRemoteLinkStore(pinia)
  return computed(() => isRemoteActivePhase(store.status.phase))
}

export function assertConnectedTargetReady(route: UpdateRouteSource): void {
  const state = route()
  if (!state.remoteActive) return
  if (!state.upstreamReady) throw new Error(REMOTE_NOT_READY_ERROR)
}

export function createCoreApiWsChannel(): AppUpdateWsChannel {
  return {
    getStatus: () => wsGetStatus(),
    check: (force) => wsCheck(force),
    download: () => wsDownload(),
    install: () => wsInstall(),
    onProgress: (cb) => wsOnProgress(cb),
    onError: (cb) => wsOnError(cb),
    onReceipt: (cb) => wsOnReceipt(cb),
  }
}
