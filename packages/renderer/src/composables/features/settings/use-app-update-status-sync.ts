import { onScopeDispose } from 'vue'
import type { AppUpdateWsChannel } from './use-app-update-ws'
import type { SnapshotApplier } from './use-app-update-snapshot'

export interface StatusSyncAxisDeps { // oe-exempt:20261228:framework:注入依赖契约——可测性单实现常态
  ws?: AppUpdateWsChannel
  snapshot: SnapshotApplier
  restorePreloadedUpdate(): Promise<boolean>
  restorePendingUpdate(): Promise<void>
  checkLaunchResult(): Promise<void>
}

export interface StatusSyncAxis { // oe-exempt:20261228:framework:调度轴出口契约——装配层消费，接口先立
  initAutoCheck(): void
  syncFromStatus(): Promise<boolean>
}

export function createStatusSyncAxis(deps: StatusSyncAxisDeps): StatusSyncAxis {
  const { ws, snapshot, restorePreloadedUpdate, restorePendingUpdate, checkLaunchResult } = deps
  let listenersAttached = false

  async function syncFromStatus(): Promise<boolean> {
    if (!ws) return false
    try {
      snapshot.applyStatusSnapshot(await ws.getStatus())
      return true
    } catch (e) {
      console.warn('[useAppUpdate] status sync failed:', e)
      return false
    }
  }

  function onVisibilityChange(): void {
    if (document.visibilityState !== 'visible') return
    void syncFromStatus()
  }

  function onPageShow(): void {
    void syncFromStatus()
  }

  function attachListeners(): void {
    if (listenersAttached) return
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pageshow', onPageShow)
    listenersAttached = true
  }

  function detachListeners(): void {
    if (!listenersAttached) return
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pageshow', onPageShow)
    listenersAttached = false
  }

  function initAutoCheck(): void {
    if (ws) {
      void syncFromStatus()
    } else {
      void restorePreloadedUpdate().then((restored) => {
        if (!restored) {
          void restorePendingUpdate()
        }
      })
    }
    void checkLaunchResult()
    if (ws) attachListeners()
    onScopeDispose(() => {
      detachListeners()
    })
  }

  return { initAutoCheck, syncFromStatus }
}
