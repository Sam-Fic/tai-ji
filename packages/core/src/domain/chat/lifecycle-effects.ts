/**
 * lifecycle-effects factory（remote-use 双壳统一化 D5）——session.exited / session.restored /
 * session.restoreFailed 的 core 最小语义单一归属。
 *
 * 背景（设计文档 §3.3 D5 / S6）：桌面 useMessageEffects 内嵌完整生命周期编排、移动壳
 * `effects: {}` 全弃（会话崩溃不 markDead、流式无人终结、无恢复提示无重订阅）。本 factory
 * 把「列表正确性 + 流式终结 + 恢复窗口」这些不属于面板族的最小语义抽成纯 core 依赖的
 * 原语集合，双壳各自叠装：桌面 useMessageEffects 在其上叠加壳专属扩展（extensionUIStore
 * 清理 / toast / 强杀分流 / respawn 过渡态回收），移动壳 bootstrap 直接注入 factory 产出。
 *
 * 语义清单（设计 §3.3 D5 采用段）：
 * - markSessionDead：markSessionError（流式终结或追加 error 消息，chat store 单一入口）
 *   + markDead（列表置灰）+ clearExecutingBash（执行中 !command 瞬时执行态——pi 已死，
 *   bashResult 永不再达，不清理则「命令 + 转圈」行残留）+ invalidateStreamSubscription
 *   （本地订阅簿记失效——服务端订阅已随 bus.clearSession 清除，不失效则 respawn 后
 *   ensureStreamSubscription 被幂等检查短路）。
 *   保序依据：错误消息 / dead 态等 UI 反馈先落地（useMessageEffects 既有契约）。
 * - openRestoreWindow：恢复窗口订阅——invalidate 之后立即重发 subscribeSession（幂等，
 *   fire-and-forget，失败 console.warn 由 WS 重连 resubscribeAll 兜底自愈）。这是 restored /
 *   restoreFailed live 送达的唯一通路：pi 死亡时 runtime 清掉订阅，恢复路径 publish 时
 *   无订阅者则 live 不达。归 factory 单一归属（壳不得绕行直调 subscribeSession）；
 *   是否进入恢复窗口（如桌面强杀分流）由壳决定调不调本原语。
 * - onSessionRestored：revive（dead → idle 复位）+ 重订阅（既恢复 live 订阅，也让后续
 *   重开/切换拿到完整回放）。恢复横幅（restored 形态）由 runtime notice 记录承载
 *   （chat-log T-b2），本原语不再直插。
 * - onSessionRestoreFailed：willRetry=true 中间失败仅 log（重试由 runtime 自动续排，过渡态
 *   保持，不渲染提示条防闪烁）；willRetry=false 熔断写恢复提示条（restoreFailed 形态——
 *   「恢复失败可重新打开」重开出口由壳的 dead 分流承接；该形态无 runtime notice 生产点，
 *   A#4，暂留壳侧直插）。
 *
 * restored 横幅的文案与重试按钮在 ui locale（RespawnNoticeBar 按 details.variant 分支），
 * core 不持 i18n；restoreFailed 横幅文案经 notices 参数注入。
 *
 * 依赖方向：纯 core（chat store 动作侧 + session store 动作侧 + 订阅编排），零壳面
 * （无 toast / subagent / extensionUI）。deps 为结构类型，renderer 的 Pinia 包装 store
 * 与移动壳 store 实例均满足（方法闭包持原始 ref，pinia unwrap 不影响方法调用）。
 */
import type { ChatStoreInstance } from './store'
import { invalidateStreamSubscription } from './useChat'
import { clearExecutingBash } from './bash-effects'
import { subscribeSession } from '../../coordination/subscription-state'

/** session store 生命周期动作侧（markDead 置灰 / revive 复位；createSessionStore 产物子集）。 */
export interface LifecycleSessionActions { // oe-exempt:20261003:framework:D5 设计裁决的 core factory 契约范围——factory 即唯一实现点是设计形态，非待扩展口
  markDead(sessionId: string): void
  revive(sessionId: string): void
}

export interface LifecycleEffectsDeps { // oe-exempt:20261003:framework:D5 设计裁决的 core factory 契约范围——factory 即唯一实现点是设计形态，非待扩展口
  /** chat store 动作侧：markSessionError（session 级错误统一入口，含流式终结）+ appendRespawnNotice（restoreFailed 横幅写入点；restored 横幅已改 runtime notice 记录，T-b2）。 */
  chat: Pick<ChatStoreInstance, 'markSessionError' | 'appendRespawnNotice'>
  session: LifecycleSessionActions
  /**
   * 流订阅全套重建原语（ensureStreamSubscription 的壳侧绑定，可选）：openRestoreWindow
   * 恢复窗口订阅消费。[A5 缺陷修复] 原实现只重发 bus 层 subscribeSession——session.delivery
   * 等帧的 renderer 分发走 events 层 handler（streamSubscribe 回调），该 handler 已随
   * markSessionDead 的 invalidateStreamSubscription 退订，无人重挂则恢复后帧全部落空
   * （session.delivery 无 ROUTE_TABLE 兜底条目，dispatchSession 无订阅者静默丢弃）。
   * 注入 = 重挂 events handler + bus 订阅一步完成（ensureStreamSubscription 内含
   * subscribeSession）；未注入（存量装配零变化）回落 bus 层 resubscribe。
   */
  ensureStream?: (sessionId: string) => void
}

/** 恢复提示条两形态文案（壳注入——core 不持有 i18n）。 */
export interface LifecycleNoticeTexts { // oe-exempt:20261003:framework:D5 设计裁决的 core factory 契约范围——factory 即唯一实现点是设计形态，非待扩展口
  restored: string
  restoreFailed: string
}

export interface LifecycleEffects { // oe-exempt:20261003:framework:D5 设计裁决的 core factory 契约范围——factory 即唯一实现点是设计形态，非待扩展口
  /**
   * session.exited 的 core 序列：markSessionError（含流式终结 / error 消息追加）+ markDead
   * （列表置灰）+ executingBash 瞬时执行态清理（pi 已死、bashResult 永不再达）+ 订阅簿记失效。
   * 壳扩展（弹窗分区清理 / toast / 强杀分流 / 过渡态）由调用方在本原语之后叠加。
   */
  markSessionDead(sessionId: string, reason: string): void
  /**
   * 恢复窗口订阅：立即重发 subscribeSession（幂等；fire-and-forget，失败 warn 链路自愈）。
   * 是否调用由壳裁决（桌面强杀分流不调）——调用即成为恢复后新 bus entry 的订阅者，
   * restored / restoreFailed / 恢复后首帧 live 可达。
   */
  openRestoreWindow(sessionId: string): void
  /** session.restored：revive + 恢复提示条（restored 形态）+ 重订阅。 */
  onSessionRestored(sessionId: string, payload: { attempts: number }): void
  /** session.restoreFailed：willRetry=true 中间失败仅 log；false 熔断写恢复失败提示条。 */
  onSessionRestoreFailed(
    sessionId: string,
    payload: { attempts: number; willRetry: boolean; reason: string },
  ): void
}

/** 恢复窗口 / 重订阅失败的统一 warn 前缀（core 域日志风格，对齐 [core/subscription-state]）。 */
const LOG_PREFIX = '[core/chat/lifecycle-effects]'

function resubscribe(sessionId: string, why: string): void {
  void subscribeSession(sessionId).catch((e: unknown) => {
    console.warn(`${LOG_PREFIX} ${why} failed for session ${sessionId}:`, e)
  })
}

export function createLifecycleEffects(deps: LifecycleEffectsDeps, notices: LifecycleNoticeTexts): LifecycleEffects {
  return {
    markSessionDead(sessionId, reason) {
      // 保序：错误消息 / dead 态 UI 反馈先落地，订阅簿记失效收尾（useMessageEffects 既有契约）
      deps.chat.markSessionError(sessionId, reason)
      deps.session.markDead(sessionId)
      // [fix-chat-flow-stuck C-1] 执行中 !command 的瞬时执行态清理：session.exited = pi 进程
      // 已死，bashResult 帧永不再达，不清理则「命令 + 转圈」行永久残留。挂接点对齐
      // bash-effects 模块级分区 Map 的 cleanup 编排架构目标（store.disposeSession 同款调用）。
      clearExecutingBash(sessionId)
      invalidateStreamSubscription(sessionId)
    },

    openRestoreWindow(sessionId) {
      // 全套重建优先（deps.ensureStream）：events handler 重挂 + bus 订阅一步完成——只发
      // bus 层 subscribe 时恢复帧到不了已退订的 events handler（deps.ensureStream 注释）。
      if (deps.ensureStream) {
        deps.ensureStream(sessionId)
        return
      }
      resubscribe(sessionId, 'restore-window subscribe')
    },

    // [chat-log T-b2] 恢复提示条的 liveOnly 直插已删除：runtime 在恢复成功出口（pi-respawn
    // onRestoreSuccess）同时发布 session.restored 帧与 message.notice{kind:'pi-respawn',
    // variant:'restored'} 记录帧，投影归 effects/notice-record.ts——随 records 回放可达，
    // 切回 / 重连后仍在（原 liveOnly 行重开即消失）。双发期内两帧同发，本处不再直插
    // （防同一横幅两行）。
    onSessionRestored(sessionId, _payload) {
      deps.session.revive(sessionId)
      resubscribe(sessionId, 're-subscribe after restore')
    },

    // restoreFailed 形态无 runtime 生产点（A#4：session.restoreFailed 帧不产 notice 记录），
    // 其提示条暂由壳侧 liveOnly 直插承担（notices.restoreFailed）；待 runtime 补该生产点后
    // 同迁记录化。willRetry=true 中间失败仅 log（不渲染，防闪烁）。
    onSessionRestoreFailed(sessionId, payload) {
      if (payload.willRetry) {
        console.warn(`${LOG_PREFIX} auto restore failed (will retry) for session ${sessionId}:`, payload.reason)
        return
      }
      deps.chat.appendRespawnNotice(sessionId, 'restoreFailed', notices.restoreFailed)
    },
  }
}
