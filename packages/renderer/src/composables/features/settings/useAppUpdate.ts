import { onScopeDispose } from 'vue'
import { UPDATE_STALE_RELEASE } from '@taiji/shared'
import type { UpdateCheckResult, UpdateErrorPayload, UpdateInstallResult } from '@taiji/shared'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import { createRealAppUpdateIpc } from './use-app-update-ipc'
import type { AppUpdateIpc } from './use-app-update-ipc'
import { createCoreApiWsChannel, readRemoteRouteState } from './use-app-update-ws'
import type { AppUpdateWsChannel, UpdateRouteSource } from './use-app-update-ws'
import { createSnapshotApplier } from './use-app-update-snapshot'
import { createUpdateState } from './use-app-update-state'
import type { UpdateStateContainer } from './use-app-update-state'
import { UNSUPPORTED_ERROR_CODE, resolveErrorSuggestion, resolveErrorMessage } from './use-app-update-errors'
import { createCheckAxis } from './use-app-update-check'
import type { CheckSource } from './use-app-update-check'
import { createActionsAxis } from './use-app-update-actions'
import { createStatusSyncAxis } from './use-app-update-status-sync'
import { createRestoreAxis } from './use-app-update-restore'
import { createLaunchAxis } from './use-app-update-launch'

// 模块级 t：subscribeProgress 的 toast 在 main 推送回调里触发，非 setup
// 同步上下文用不了 useI18n()，照抄同目录 useProviderImport.ts 的 global.t 模式（B2 review）
const t = i18n.global.t

const DOWNLOAD_COMPLETE_PERCENT = 100

/** 可实例化的更新控制器：state + 全部操作方法（组件/测试统一消费方） */
export interface AppUpdateController {
  readonly state: UpdateStateContainer['state']
  checkForUpdate(force?: boolean, source?: CheckSource): Promise<void>
  performDownload(): Promise<void>
  performInstall(): Promise<void>
  openFallbackUrl(): Promise<void>
  initAutoCheck(): void
  restorePendingUpdate(): Promise<void>
  /** 运行时由 initAutoCheck 触发；进接口同上 */
  restorePreloadedUpdate(): Promise<boolean>
  checkClientForUpdate(force?: boolean): Promise<UpdateCheckResult>
  performClientDownload(version: string): Promise<{ downloaded: boolean }>
  performClientInstall(): Promise<UpdateInstallResult>
}

/** 控制器完整形态：AppUpdateController + 订阅注册（useAppUpdate 单例与测试 setup 消费） */
export interface AppUpdateControllerInternal extends AppUpdateController {
  /**
   * 订阅 main 进度/错误推送（引用计数管理生命周期）。
   * 必须在活跃 effect scope 内调用（onScopeDispose 依赖活跃 scope），
   * 通常在组件 setup 顶层同步调用。
   */
  subscribeProgress(): void
}

/** createAppUpdateController 选项 */
export interface CreateAppUpdateControllerOptions {
  /** ipc 依赖缝；缺省用真实 adapter（转发 @/api/domains/settings） */
  ipc?: AppUpdateIpc
  ws?: AppUpdateWsChannel
  route?: UpdateRouteSource
}

/**
 * 创建独立的更新控制器实例：state 容器 + 全轴装配 + 引用计数订阅生命周期。
 * 生产侧 useAppUpdate() 单例持一份；测试每用例建新实例即隔离。
 */
export function createAppUpdateController(
  opts?: CreateAppUpdateControllerOptions,
): AppUpdateControllerInternal {
  const ipc = opts?.ipc ?? createRealAppUpdateIpc()
  const ws = opts?.ws
  const route = opts?.route ?? readRemoteRouteState
  const st = createUpdateState()
  const { checkForUpdate, checkClientForUpdate } = createCheckAxis({ state: st, ipc, ws, route })
  const {
    performDownload,
    performInstall,
    openFallbackUrl,
    performClientDownload,
    performClientInstall,
  } = createActionsAxis({ state: st, ipc, ws, route })
  const { restorePreloadedUpdate, restorePendingUpdate } = createRestoreAxis({ state: st, ipc, ws })
  const { checkLaunchResult } = createLaunchAxis(ipc)
  const { initAutoCheck } = createStatusSyncAxis({
    ws,
    snapshot: createSnapshotApplier(st),
    restorePreloadedUpdate,
    restorePendingUpdate,
    checkLaunchResult,
  })

  function applyErrorPayload(e: UpdateErrorPayload): void {
    // onUpdateError 为 SSOT：优先处理错误信息
    if (e.errorCode === UNSUPPORTED_ERROR_CODE) {
      st.state.state = 'unsupported'
    } else if (e.errorCode === UPDATE_STALE_RELEASE) {
      // 设计 §3.5.1②：请求版本已过期（main 权威 latest 更新）→ 自动重查拿新 latest，
      // 不进 error 态（用户无责，信息性提示 + 自动恢复）。重查命中后 state 转 available，
      // 用户再次点击下载即拿到新版本（T3 验收路径）。
      // 必须在重查前显式置稳定态：performDownload 已置 downloading 且其 catch 会被
      // errorHandled 去重跳过，不置态则下方 checkForUpdate 捕获的 prevState='downloading'，
      // 重查恰逢 rateLimited 时假 downloading 被固化（UpdateCheckCard 无按钮 + 周期检查
      // 检查跳过 → UI 永久卡死）。置 available（latestRelease 仍在，重查成功即刷新；
      // 极端情况下用户再点下载会再次 STALE → 再次自动重查，有出路非死锁）。
      st.state.state = 'available'
      console.info('[useAppUpdate] stale release detected, auto re-checking:', e.message)
      const { info: toastInfo } = useToast()
      toastInfo(t('sidebar.update.staleRelease'))
      // STALE 自动重查是后台恢复动作（非用户点击）→ source='auto'，失败保持静默（RD-4#5）
      void checkForUpdate(true, 'auto')
    } else {
      st.state.state = 'error'
      // errorCode 命中 renderer 映射（渡口拒绝）时以 i18n 文案替代 main 下发 message（双语承诺）
      st.state.errorMessage = resolveErrorMessage(e)
      // D9：网络/代理类错误在 main suggestion 末尾追加手动下载逃生通道指引
      st.state.errorSuggestion = resolveErrorSuggestion(e)
      // D4：失败 toast 触发点在 onUpdateError 回调
      // toast 只弹摘要（message），suggestion 太长不进 toast，留在 hover 浮层/设置页
      const { error: toastError } = useToast()
      toastError(st.state.errorMessage)
    }
    st.flags.errorHandled = true
  }

  /**
   * 订阅引用计数：每个消费者调 subscribeProgress 时 ++，最后一个 dispose 时才退订。
   * 解决多消费者竞争：Sidebar 与 UpdateButton 各自的 onScopeDispose 独立守护，
   * 任何一个先卸载只减计数，不影响仍存活的消费者继续接收进度/错误事件。
   */
  let refCount = 0

  /**
   * 订阅退订句柄（闭包级，unsubscribe/subScope 形态）。
   * 仅首个消费者（refCount===1）创建；但触发最终退订（refCount 归 0）的可能是任意一个
   * 消费者的 onScopeDispose，故句柄必须闭包级共享——若做成 subscribeProgress 局部
   * const，第 2/3 消费者早退分支下的闭包永不赋值，末位 dispose 时取到的是 TDZ/undefined。
   */
  let offProgress: (() => void) | null = null
  let offError: (() => void) | null = null
  let offReceipt: (() => void) | null = null

  /**
   * 订阅 main 进程的进度 + 错误推送（引用计数管理生命周期）。
   * 首个消费者订阅，后续消费者只增计数；最后一个消费者 dispose 时退订。
   * onScopeDispose 注册在每个调用方的组件作用域上，随该作用域卸载而清理。
   */
  function subscribeProgress(): void {
    refCount++
    // 先无条件注册 onScopeDispose（含第 2/3 消费者）：每个消费者卸载都要减计数。
    // 旧写法在 `refCount !== 1` 时早退 return，导致第 2/3 消费者（UpdateButton/Sidebar/UpdateCheckCard）
    // 永不注册 onScopeDispose → refCount 只减不到 0，offProgress/offError 永不执行（订阅泄漏，
    // main 推送回调悬空）。修正顺序 = 先挂 dispose，再按 refCount===1 决定是否注册监听。
    onScopeDispose(() => {
      refCount--
      if (refCount === 0) {
        offProgress?.()
        offError?.()
        offReceipt?.()
        offProgress = null
        offError = null
        offReceipt = null
      }
    })
    // 已有订阅（第 2/3 消费者）→ 只增计数，不重复注册 listener
    if (refCount !== 1) return
    // 首次订阅：注册进度 + 错误推送，句柄提至闭包级供末位 dispose 退订
    if (ws) {
      offProgress = ws.onProgress((frame) => {
        if (frame.phase === 'downloading') {
          st.state.state = 'downloading'
          st.state.percent = frame.progress.percent
          if (frame.progress.percent >= DOWNLOAD_COMPLETE_PERCENT) {
            st.state.state = 'downloaded'
          }
        } else {
          st.state.state = frame.phase
          st.state.percent = frame.progress.percent
        }
      })
      offError = ws.onError((snapshot) => {
        applyErrorPayload({ stage: 'error', ...snapshot.error })
      })
      // install 收终回执（runtime 广播，受理即回 accepted 后的补达信号）：piOnly=true =
      // 只换 pi 不重启（runtime 已回 idle）→ 复位 idle 并清「可升级」提示；否则收敛
      // restarting（全量安装，main 即将退出重启）。
      offReceipt = ws.onReceipt((receipt) => {
        if (receipt.piOnly === true) {
          st.state.state = 'idle'
          st.state.latestRelease = null
          return
        }
        st.state.state = 'restarting'
      })
    } else {
      offProgress = ipc.onUpdateProgress((p) => {
        // stage 映射 state：downloading/replacing（restarting 由 performInstall resolve 后置）
        if (p.stage === 'downloading' || p.stage === 'replacing') {
          st.state.state = p.stage
        }
        st.state.percent = p.percent
      })
      offError = ipc.onUpdateError((e) => {
        applyErrorPayload(e)
      })
    }
  }

  return {
    state: st.state,
    checkForUpdate,
    performDownload,
    performInstall,
    openFallbackUrl,
    initAutoCheck,
    restorePendingUpdate,
    restorePreloadedUpdate,
    checkClientForUpdate,
    performClientDownload,
    performClientInstall,
    subscribeProgress,
  }
}

/** useAppUpdate 单例（模块级惰性创建，绑定真实 ipc adapter） */
let singleton: AppUpdateControllerInternal | null = null

/**
 * useAppUpdate：返回单例 state + 操作方法。
 * 必须在活跃 effect scope 内调用（subscribeProgress/initAutoCheck 依赖 onScopeDispose），
 * 通常在组件 setup 顶层同步调用。
 */
export function useAppUpdate() {
  if (!singleton) {
    singleton = createAppUpdateController({ ws: createCoreApiWsChannel() })
  }
  singleton.subscribeProgress()
  return {
    state: singleton.state,
    checkForUpdate: singleton.checkForUpdate,
    performDownload: singleton.performDownload,
    performInstall: singleton.performInstall,
    openFallbackUrl: singleton.openFallbackUrl,
    initAutoCheck: singleton.initAutoCheck,
    checkClientForUpdate: singleton.checkClientForUpdate,
    performClientDownload: singleton.performClientDownload,
    performClientInstall: singleton.performClientInstall,
  }
}
