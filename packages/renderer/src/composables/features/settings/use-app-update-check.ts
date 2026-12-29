import type { LatestReleaseInfo, UpdateCheckResult, UpdateState } from '@taiji/shared'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import type { AppUpdateIpc } from './use-app-update-ipc'
import type { UpdateStateContainer } from './use-app-update-state'
import type { AppUpdateWsChannel, UpdateRouteSource } from './use-app-update-ws'
import { assertConnectedTargetReady } from './use-app-update-ws'
import { createSnapshotApplier } from './use-app-update-snapshot'
import { createNotesAxis } from './use-app-update-notes'

// 模块级 t：限额退避 toast 在 async 流程里触发，非 setup 同步上下文用不了 useI18n()，
// 照抄同目录 useProviderImport.ts 的 global.t 模式（B2 review）。
const t = i18n.global.t

export type CheckSource = 'manual' | 'auto'

const IPC_CHECK_TIMEOUT_MS = 60_000

/**
 * 给 ipc check promise 加墙钟超时：超时 reject（由 checkForUpdate 的 catch 按
 * source 收尾），保证 checkForUpdate 恒在有限时间内落定。原 promise 迟到的
 * resolve/reject 无人消费、自然丢弃——迟到结果视为不可信，等下一次检查取新值。
 * timer 随 settle 清理防泄漏。
 */
function withIpcTimeout(p: Promise<UpdateCheckResult>, ms: number): Promise<UpdateCheckResult> {
  return new Promise<UpdateCheckResult>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`update:check timed out after ${ms}ms`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

export interface CheckAxisDeps {
  state: UpdateStateContainer
  ipc: Pick<AppUpdateIpc, 'checkForUpdate'>
  ws?: AppUpdateWsChannel
  route: UpdateRouteSource
}

/** 联网检测轴 */
export interface CheckAxis {
  /**
   * 检测最新版本。命中新版 → state='available' + latestRelease 填充 + 异步渲染 releaseNotes；
   * 无新版/失败 → state='idle'。
   *
   * @param force true 强制刷新缓存（默认走 1h 缓存）
   * @param source 触发源（RD-4#5）：'manual' 失败置 error 态显形；'auto'（默认）失败静默回退。
   */
  checkForUpdate(force?: boolean, source?: CheckSource): Promise<void>
  checkClientForUpdate(force?: boolean): Promise<UpdateCheckResult>
}

/** 创建联网检测轴（renderToken / rateLimitHintShown 收进闭包，实例间互不干扰） */
export function createCheckAxis(deps: CheckAxisDeps): CheckAxis {
  const { state, ipc, ws, route } = deps
  const { renderReleaseNotes } = createNotesAxis(state)
  const applier = createSnapshotApplier(state)

  /**
   * 限额提示去重标记（RM2.3）：一次退避窗口内只弹一次非侵入提示，
   * 窗口结束后（某次 check 返回 rateLimited=false）复位，下个窗口可再提示。
   */
  let rateLimitHintShown = false

  /**
   * 请求令牌（renderToken）：用户快速连续点击检测时，旧请求的 ipc 返回/releaseNotes 渲染可能
   * 在状态已变后才 resolve，会覆盖更新（正确）的状态。用递增令牌丢弃陈旧解析：每次进入本次调用
   * 递增 renderToken，await 后若令牌已变（说明期间又发了新 checkForUpdate）则丢弃本次结果。
   */
  let renderToken = 0

  function beginCheckTransition(): UpdateState {
    const prevState = state.state.state === 'checking' ? 'idle' : state.state.state
    if (!state.flags.pendingRestored) {
      state.state.state = 'checking'
    }
    return prevState
  }

  function handleRateLimited(prevState: UpdateState): void {
    state.state.state = prevState
    if (!rateLimitHintShown) {
      rateLimitHintShown = true
      const { info: toastInfo } = useToast()
      toastInfo(t('sidebar.update.rateLimited'))
    }
  }

  /**
   * 检测命中新版：应用 release 信息 + 置 available + 异步渲染 releaseNotes。
   * myToken 用于渲染完成后的防陈旧检查（令牌语义见 checkForUpdate）。
   */
  function applyCheckResult(info: LatestReleaseInfo, myToken: number): void {
    // 状态检查 ES4：downloaded/replacing/restarting 不被覆盖（除非检测到更新版本=ES5）
    const currentVersion = state.state.latestRelease?.version
    const isUpgrading = info.version !== currentVersion // 检测到不同（更新）版本
    if (
      state.state.state === 'downloaded' ||
      state.state.state === 'replacing' ||
      state.state.state === 'restarting'
    ) {
      if (state.state.state === 'downloaded' && isUpgrading) {
        // ES5：downloaded 态检测到更新版本 → 退回 available（追新版，旧 preloaded 由 main 侧下次 download 时自动清）
        console.log(
          `[useAppUpdate] newer version ${info.version} detected during downloaded, rolling back to available`,
        )
        // 继续走下面的 available 设置（不 return）
      } else {
        // ES4：正在替换/重启 或 downloaded 同版本 → 不覆盖当前态
        // 但更新 state.latestRelease（刷新 release info，如 releaseNotes 可能有变化）
        state.state.latestRelease = info
        return
      }
    }
    state.state.latestRelease = info
    state.state.state = 'available'
    // releaseNotes 异步渲染（markdown-it + shiki WASM 首次加载），不阻塞 UI；
    // 防陈旧：渲染期间若又发了新 checkForUpdate，丢弃本次 html（避免覆盖更新版本的信息）
    renderReleaseNotes(info.releaseNotes, () => myToken === renderToken)
  }

  /**
   * 无新版回退 idle。防覆盖检查：若已从 pending 恢复（pendingRestored=true），保持 available——
   * pending 标志证明曾检测到更新，联网检测此刻未发现可能是缓存/网络问题，不应丢失提醒。
   * 检测失败路径（handleCheckFailure）复用同一检查，语义一致。
   */
  function resetToIdleAfterMiss(): void {
    if (!state.flags.pendingRestored) {
      state.state.state = 'idle'
    }
  }

  function handleCheckFailure(e: unknown, myToken: number, source: CheckSource): void {
    // 防陈旧：丢弃陈旧的失败结果
    if (myToken !== renderToken) return
    console.warn('[useAppUpdate] checkForUpdate failed:', e)
    if (source === 'manual') {
      // 手动检查失败显形：errorMessage 指向恢复动作（检查连接 / 前往下载页）。
      // errorSuggestion 留空——UpdateCheckCard 内已有常驻手动升级通道引导，不重复堆叠。
      state.state.state = 'error'
      state.state.errorMessage = t('settings.system.checkUpdateFailed')
      state.state.errorSuggestion = ''
    } else {
      // 自动检查保持静默：防覆盖检查 pendingRestored 时不回退 idle（见 resetToIdleAfterMiss 理由）
      resetToIdleAfterMiss()
    }
  }

  async function checkForUpdate(force = false, source: CheckSource = 'auto'): Promise<void> {
    const myToken = ++renderToken
    const prevState = beginCheckTransition()
    try {
      if (ws) {
        assertConnectedTargetReady(route)
        const snapshot = await ws.check()
        if (myToken !== renderToken) return
        if (snapshot.rateLimited) {
          handleRateLimited(prevState)
          return
        }
        rateLimitHintShown = false
        applier.applyStatusSnapshot(snapshot)
      } else {
        const { info, rateLimited } = await withIpcTimeout(
          ipc.checkForUpdate({ force }),
          IPC_CHECK_TIMEOUT_MS,
        )
        // 防陈旧：若期间又发了新 checkForUpdate，丢弃本次结果
        if (myToken !== renderToken) return
        if (rateLimited) {
          handleRateLimited(prevState)
          return
        }
        // 拿到确定答案（有/无新版）→ 退避窗口已结束，复位提示去重标记
        rateLimitHintShown = false
        if (info) {
          applyCheckResult(info, myToken)
        } else {
          resetToIdleAfterMiss()
        }
      }
    } catch (e) {
      handleCheckFailure(e, myToken, source)
    }
  }

  async function checkClientForUpdate(force = false): Promise<UpdateCheckResult> {
    return ipc.checkForUpdate({ force })
  }

  return { checkForUpdate, checkClientForUpdate }
}
