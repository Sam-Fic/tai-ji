import { onScopeDispose, ref, watch } from 'vue'
import { getState, update } from '@taiji/core'
import type { UpdatePhase, UpdateStatusSnapshot } from '@taiji/shared'
import { armUpgradeInFlight, disarmUpgradeInFlight } from '../shell/upgrade-reconnect'

export type SettingsUpdateView =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'available'
  | 'preloaded'
  | 'downloading'
  | 'downloaded'
  | 'replacing'
  | 'restarting'
  | 'error'

export const DOWNLOAD_COMPLETE_PERCENT = 100

const PRELOADED_ELEVATED_PHASES: readonly UpdatePhase[] = ['idle']

export function createSettingsUpdate() {
  const view = ref<SettingsUpdateView>('idle')
  const currentVersion = ref('')
  const latestVersion = ref<string | null>(null)
  const preloadedVersion = ref<string | null>(null)
  const percent = ref(0)
  const errorMessage = ref('')
  const busy = ref(false)
  const pendingConfirm = ref<'download' | 'install' | null>(null)
  const upgradeArmed = ref(false)

  function applySnapshot(snapshot: UpdateStatusSnapshot): void {
    currentVersion.value = snapshot.currentVersion
    latestVersion.value = snapshot.latestRelease?.version ?? null
    preloadedVersion.value = snapshot.preloadedVersion
    errorMessage.value = ''
    if (snapshot.phase === 'downloading') {
      if (snapshot.progress.percent >= DOWNLOAD_COMPLETE_PERCENT) {
        view.value = 'downloaded'
        percent.value = DOWNLOAD_COMPLETE_PERCENT
      } else {
        view.value = 'downloading'
        percent.value = snapshot.progress.percent
      }
      return
    }
    percent.value = 0
    if (snapshot.phase === 'error') {
      view.value = 'error'
      errorMessage.value = snapshot.error.message
      return
    }
    if (
      PRELOADED_ELEVATED_PHASES.includes(snapshot.phase) &&
      snapshot.preloadedVersion !== null &&
      snapshot.preloadedVersion !== snapshot.currentVersion
    ) {
      view.value = 'preloaded'
      return
    }
    view.value = snapshot.phase
  }

  async function refreshStatus(): Promise<void> {
    try {
      applySnapshot(await update.getStatus())
    } catch {
      if (currentVersion.value === '') view.value = 'unsupported'
    }
  }

  async function check(): Promise<void> {
    if (busy.value) return
    busy.value = true
    view.value = 'checking'
    try {
      applySnapshot(await update.check())
    } catch (e) {
      view.value = 'error'
      errorMessage.value = e instanceof Error ? e.message : String(e)
    } finally {
      busy.value = false
    }
  }

  async function download(): Promise<void> {
    if (busy.value) return
    pendingConfirm.value = null
    busy.value = true
    try {
      await update.download()
      view.value = 'downloading'
      percent.value = 0
      errorMessage.value = ''
    } catch (e) {
      view.value = 'error'
      errorMessage.value = e instanceof Error ? e.message : String(e)
    } finally {
      busy.value = false
    }
  }

  async function install(): Promise<void> {
    if (busy.value) return
    pendingConfirm.value = null
    busy.value = true
    try {
      await update.install()
      upgradeArmed.value = true
      armUpgradeInFlight()
    } catch (e) {
      view.value = 'error'
      errorMessage.value = e instanceof Error ? e.message : String(e)
    } finally {
      busy.value = false
    }
  }

  function requestConfirm(action: 'download' | 'install'): void {
    pendingConfirm.value = action
  }

  function cancelConfirm(): void {
    pendingConfirm.value = null
  }

  const offProgress = update.onProgress((frame) => {
    if (frame.phase === 'downloading') {
      if (frame.progress.percent >= DOWNLOAD_COMPLETE_PERCENT) {
        view.value = 'downloaded'
      } else {
        view.value = 'downloading'
      }
      percent.value = frame.progress.percent
      errorMessage.value = ''
      return
    }
    view.value = frame.phase
    percent.value = frame.progress.percent
  })

  // install 收终回执（runtime 广播）：pi-only 支只换 pi 不重启（无 WS 断连），拉状态
  // 收敛 idle；全量安装走断连重连链（armUpgradeInFlight），回执丢失不进本分支。
  const offReceipt = update.onReceipt((receipt) => {
    if (receipt.piOnly === true) void refreshStatus()
  })

  const offError = update.onError((snapshot) => {
    applySnapshot(snapshot)
  })

  const stopConnectedWatch = watch(getState(), (s) => {
    if (s === 'connected' && upgradeArmed.value) {
      upgradeArmed.value = false
      void refreshStatus()
    }
  })

  onScopeDispose(() => {
    offProgress()
    offError()
    offReceipt()
    stopConnectedWatch()
    disarmUpgradeInFlight()
  })

  return {
    view,
    currentVersion,
    latestVersion,
    preloadedVersion,
    percent,
    errorMessage,
    busy,
    pendingConfirm,
    refreshStatus,
    check,
    download,
    install,
    requestConfirm,
    cancelConfirm,
  }
}

export type SettingsUpdate = ReturnType<typeof createSettingsUpdate>
