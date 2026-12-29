import { toErrorMessage } from '@taiji/core'
import type { UpdateInstallResult } from '@taiji/shared'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import type { AppUpdateIpc } from './use-app-update-ipc'
import type { AppUpdateWsChannel, UpdateRouteSource } from './use-app-update-ws'
import { assertConnectedTargetReady } from './use-app-update-ws'
import type { UpdateStateContainer } from './use-app-update-state'

// 模块级 t：openFallbackUrl 的失败 toast 在事件回调里触发，非 setup 同步上下文
// 用不了 useI18n()，照抄同目录 use-app-update-check.ts 的 global.t 模式。
const t = i18n.global.t

export interface ActionsAxisDeps {
  state: UpdateStateContainer
  ipc: Pick<AppUpdateIpc, 'updateDownload' | 'updateInstall' | 'openExternal'>
  ws?: AppUpdateWsChannel
  route: UpdateRouteSource
}

/** 两阶段升级动作轴 */
export interface ActionsAxis {
  /** 执行下载阶段（止于 downloaded 态，不触发替换/重启） */
  performDownload(): Promise<void>
  /** 执行安装阶段（替换 + 重启）。依赖已下载产物 */
  performInstall(): Promise<void>
  /** 不支持当前平台时，打开备用下载页（release 页面） */
  openFallbackUrl(): Promise<void>
  performClientDownload(version: string): Promise<{ downloaded: boolean }>
  performClientInstall(): Promise<UpdateInstallResult>
}

/** 创建升级动作轴（绑定到指定 state 容器与 ipc 缝） */
export function createActionsAxis(deps: ActionsAxisDeps): ActionsAxis {
  const { state, ipc, ws, route } = deps

  async function performDownload(): Promise<void> {
    const release = state.state.latestRelease
    if (!release) return
    state.state.state = 'downloading'
    state.state.percent = 0
    state.state.errorMessage = ''
    state.flags.errorHandled = false
    try {
      if (ws) {
        assertConnectedTargetReady(route)
        await ws.download()
      } else {
        // [批次 3 RC1] 只传意图：version 字符串经 IPC，release 数据由 main 权威解析
        // （resolveByVersion 缓存/force check）。旧契约传完整 release 对象（含 toRaw 解包
        // proxy 的历史问题）随版本号化一并消失——字符串天然可 structured clone。
        const result = await ipc.updateDownload(release.version)
        if (result.downloaded) {
          state.state.state = 'downloaded'
        }
      }
    } catch (e) {
      // 去重：onUpdateError 已置 errorHandled=true 则不覆盖（SSOT 优先）
      if (!state.flags.errorHandled) {
        state.state.state = 'error'
        state.state.errorMessage = toErrorMessage(e)
        // 兜底错误不携带 suggestion，清掉上一次错误遗留的陈旧恢复指引
        state.state.errorSuggestion = ''
      }
    }
  }

  /**
   * 执行安装阶段（替换 + 重启）。依赖已下载产物（performDownload 成功后调用）。
   * 乐观置 replacing（漏洞6修复）：IPC 往返延迟内 state 立即变 replacing，堵二次点击竞态。
   * triggerRestart=true → state='restarting'（main 即将退出重启），且按响应 version
   * （实装权威）对齐 latestRelease 版本显示（D2 交错缓解，见函数内注释）。
   * catch：!errorHandled 时兜底置 error（onUpdateError 已处理则不覆盖）。
   */
  async function performInstall(): Promise<void> {
    // 乐观置 replacing（漏洞6修复）：IPC 往返延迟内 state 立即变 replacing，堵二次点击竞态
    state.state.state = 'replacing'
    state.flags.errorHandled = false
    try {
      if (ws) {
        assertConnectedTargetReady(route)
        const receipt = await ws.install()
        if (
          receipt.version &&
          state.state.latestRelease &&
          receipt.version !== state.state.latestRelease.version
        ) {
          state.state.latestRelease = { ...state.state.latestRelease, version: receipt.version }
        }
        state.state.state = 'restarting'
      } else {
        const result = await ipc.updateInstall()
        if (result.triggerRestart) {
          // D2 交错缓解：手动认领与后台预下载并发写 preloaded（最后写者胜）时，实装版本
          // 可能新于 UI 确认版本（认领 0.9.11 → 预下载 0.9.12 覆写）。以 install 响应的
          // version（实装权威）对齐 latestRelease 版本显示；其他字段保持（app 即将重启，
          // 旧 release 的 notes/url 残留生命周期以秒计，整体替换无收益反而放大覆盖范围）。
          if (
            result.version &&
            state.state.latestRelease &&
            result.version !== state.state.latestRelease.version
          ) {
            console.log(
              `[useAppUpdate] installed version ${result.version} differs from displayed ${state.state.latestRelease.version}, aligning display`,
            )
            state.state.latestRelease = { ...state.state.latestRelease, version: result.version }
          }
          state.state.state = 'restarting'
        } else if (result.piOnly) {
          // pi 独立升级支（B-PD9）：只换 pi，taiji 本体不重启。复位到 idle 且清掉
          // 「可升级」提示——本次 release 的 pi 部分已装好；taiji 本体版本不变。
          state.state.state = 'idle'
          state.state.latestRelease = null
        } else if (!state.flags.errorHandled) {
          // 未触发重启且无错误 → 复位（极少见，install 无 triggerRestart 通常伴随 error 事件）
          state.state.state = 'idle'
        }
      }
    } catch (e) {
      if (!state.flags.errorHandled) {
        state.state.state = 'error'
        state.state.errorMessage = toErrorMessage(e)
        // 兜底错误不携带 suggestion，清掉上一次错误遗留的陈旧恢复指引
        state.state.errorSuggestion = ''
      }
    }
  }

  async function performClientDownload(version: string): Promise<{ downloaded: boolean }> {
    return ipc.updateDownload(version)
  }

  async function performClientInstall(): Promise<UpdateInstallResult> {
    return ipc.updateInstall()
  }

  /** 不支持当前平台时，打开备用下载页（release 页面） */
  async function openFallbackUrl(): Promise<void> {
    const release = state.state.latestRelease
    if (!release) return
    try {
      await ipc.openExternal(release.htmlUrl)
    } catch (e) {
      // RD-4#9：更新失败时唯一的「手动下载」出口自身不能裸崩。调用点 void openFallbackUrl()
      // 不 await，IPC reject 会变 unhandledRejection 静默失灵。此处兜住：toast 报错并把
      // release.htmlUrl 直接可复制地给出（用户手动访问下载页）。
      console.warn('[useAppUpdate] openFallbackUrl failed:', e)
      const { error: toastError } = useToast()
      toastError(t('settings.system.openFallbackFailed', { url: release.htmlUrl }))
    }
  }

  return { performDownload, performInstall, openFallbackUrl, performClientDownload, performClientInstall }
}
