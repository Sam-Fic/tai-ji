import { compare } from 'compare-versions'
import type { AppUpdateIpc } from './use-app-update-ipc'
import type { AppUpdateWsChannel } from './use-app-update-ws'
import type { UpdateStateContainer } from './use-app-update-state'
import { createSnapshotApplier } from './use-app-update-snapshot'
import { createNotesAxis } from './use-app-update-notes'

export interface RestoreAxisDeps {
  state: UpdateStateContainer
  ipc: Pick<AppUpdateIpc, 'getPreloaded' | 'getPendingUpdate'>
  ws?: AppUpdateWsChannel
}

/** 恢复链轴 */
export interface RestoreAxis {
  /**
   * 从 main 侧预下载产物恢复 downloaded 态（功能 2：预下载）。
   * @returns true 表示已恢复（initAutoCheck 据此跳过 restorePendingUpdate）
   */
  restorePreloadedUpdate(): Promise<boolean>
  /** 从持久化标志恢复「可升级」提醒（功能 1：常驻提醒） */
  restorePendingUpdate(): Promise<void>
}

/** 创建恢复链轴（绑定到指定 state 容器与 ipc 缝） */
export function createRestoreAxis(deps: RestoreAxisDeps): RestoreAxis {
  const { state, ipc, ws } = deps
  const { renderReleaseNotes } = createNotesAxis(state)
  const applier = createSnapshotApplier(state)

  async function applyFromStatus(channel: AppUpdateWsChannel): Promise<'downloaded' | 'none' | 'failed'> {
    try {
      const snapshot = await channel.getStatus()
      applier.applyStatusSnapshot(snapshot)
      if (snapshot.latestRelease !== null || snapshot.preloadedVersion !== null) {
        state.flags.pendingRestored = true
      }
      return snapshot.phase === 'downloaded' ? 'downloaded' : 'none'
    } catch (e) {
      console.warn('[useAppUpdate] restore from status failed:', e)
      return 'failed'
    }
  }

  async function restorePreloadedUpdate(): Promise<boolean> {
    if (ws) {
      return (await applyFromStatus(ws)) === 'downloaded'
    }
    try {
      const preloaded = await ipc.getPreloaded()
      if (!preloaded) return false
      // 版本检查：current >= preloaded.version 说明已升级/更旧，产物过期 → return false 回退 pending。
      // 非 semver 版本号 catch+继续恢复（信任 preloaded，对齐后端 readPreloadedUpdateRaw 的 keep 语义）。
      try {
        if (compare(__APP_VERSION__, preloaded.release.version, '>=')) return false
      } catch (e) {
        // best-effort 降级：版本号非 semver 无法比较 → 信任 preloaded 继续恢复
        // （对齐后端 readPreloadedUpdateRaw 的 keep 语义，不阻断用户正常升级流程）
        console.warn('[useAppUpdate] preloaded version compare failed, keeping:', e)
      }
      // 有效预下载产物 → 恢复 downloaded 态
      state.state.latestRelease = preloaded.release
      state.state.state = 'downloaded'
      state.flags.pendingRestored = true
      // 异步渲染 releaseNotes（与 restorePendingUpdate/checkForUpdate 命中分支一致）
      renderReleaseNotes(preloaded.release.releaseNotes)
      console.log(`[useAppUpdate] restored downloaded state for v${preloaded.release.version}`)
      return true
    } catch (e) {
      console.warn('[useAppUpdate] restorePreloadedUpdate failed:', e)
      return false
    }
  }

  async function restorePendingUpdate(): Promise<void> {
    if (ws) {
      await applyFromStatus(ws)
      return
    }
    try {
      const pending = await ipc.getPendingUpdate()
      if (!pending) return
      // 版本比较已在 main 侧 readPendingUpdate 完成（currentVersion >= pending.version → 清除返回 null），
      // 此处拿到的 pending 必然是仍有效的「有待升级版本」。
      state.state.latestRelease = pending
      state.state.state = 'available'
      state.flags.pendingRestored = true
      // 异步渲染 releaseNotes（与 checkForUpdate 命中分支一致）
      renderReleaseNotes(pending.releaseNotes)
      console.log(`[useAppUpdate] restored pending update reminder for v${pending.version}`)
    } catch (e) {
      // best-effort：恢复失败不影响后续联网检测，仅 warn
      console.warn('[useAppUpdate] restorePendingUpdate failed:', e)
    }
  }

  return { restorePreloadedUpdate, restorePendingUpdate }
}
