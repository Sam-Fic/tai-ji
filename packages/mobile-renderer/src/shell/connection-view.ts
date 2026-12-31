// connection-view —— 移动壳连接视图状态机（W6：连接 UI 态从 bootstrap 抽取收尾点的独立模块）。
//
// 拥有面（bootstrap 只装配不拥有）：
//   - shellConnectionState：连接视图四态（connecting/connected/token-input/failed）
//   - hasConnectedOnce：布局粘滞锚点（connected 置位后进程生命周期内不复位）——与四态
//     正交的变化原因（四态随时迁移，锚点只进不退），故不并入五态 enum：瞬时断连
//     （connected → connecting）保持 connected 布局挂载（composer 草稿不丢，BM5）
//   - tokenSubmit：token 提交反馈态（submitting / error）
//   - retryConnection：重试编排骨架（failed 页 shell-failed-retry 与 token 提交共用）
//   - retryInFlight：重试编排进行中标志（防连点）
//   - submitRemoteToken：token 重试入口（TokenInputView 提交路径）
//   - failedHintI18nKey：failed 页提示行文案分流（按 failed 迁移沿快照的 WS 关闭码）
//
// 三输入信号的转移优先级（显式收尾于此，一处可读）：
//   ① core getState（watch）：connected 覆盖一切（退出 token-input / failed，置
//      hasConnectedOnce，收尾 submitting）；token-input 粘滞——除 connected 外的
//      中间态（connecting/reconnecting/failed）均不覆盖 token-input（重试连接期间
//      保持输入视图，auth 结果落地时才切换）；failed → failed（终态），但升级改位
//      （upgradeInFlight，upgrade-reconnect 断线退避重连循环拥有）在场时 failed →
//      connecting（断线恢复中，重连循环接管，不落 failed 终态）；其他 → connecting
//   ② onAuthRejected（ws-client，经 notifyAuthRejected）：仅「提交中」的拒绝才写
//      tokenSubmit.error='invalid'（用户刚提交的 token 被拒；非提交路径的拒绝如
//      storage 失效凭据，不误报错误）
//   ③ onTokenInputRequired（profile 凭据处置尾部，经 notifyTokenInputRequired）：
//      无条件落 token-input（凭据缺失与其他验身失败同视图同出口）
//   ④ onGoingAway（ws-client onclose 读 close 1001，D8）：置 runtimeRestarting 提示态
//      （断线条文案分流 restarting），不参与 shellConnectionState 转移；复位 = connected
//
// 依赖方向：bootstrap → connection-view（本模块不反向 import bootstrap；profile
// controller 由 bootstrap 创建后经 setupConnectionView 注入——闭包倒转，submitRemoteToken
// 与 auth 成功处置的操作面）。

import { computed, ref, watch } from 'vue'
import {
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_POLICY_VIOLATION,
  disconnect,
  getLastCloseCode,
  getState,
  initConnection,
  onGoingAway,
  resetAuthRejectionSuppression,
} from '@taiji/core'
import type { ConnectionCredentialController } from '../platform/connection-profile'
import { upgradeInFlight } from './upgrade-reconnect'

/**
 * 移动壳连接装配 UI 态（模块级响应式；App.vue 多视图消费）：
 * - 'connecting'：未连接（编排已提交 / 握手 auth 中 / 断线恢复中）初值
 * - 'connected'：auth 通过（凭据有效）
 * - 'token-input'：凭据缺失或验身失败（D8 信号 / D4 皆无分支）——落 token 输入视图
 * - 'failed'：连接异常关闭 / 验身失败终态（ws onclose → failed）——UI 必须给可行动恢复
 *   指引而非无限期「连接中」（兜底长期接管 = 正常路径断裂）
 */
export type MobileShellConnectionState = 'connecting' | 'connected' | 'token-input' | 'failed'

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：移动壳连接装配四态（App.vue 多视图切换消费）
export const shellConnectionState = ref<MobileShellConnectionState>('connecting')

// 连接成功过至少一次（进程生命周期内不复位）：瞬时断连（connected → connecting）的
// 视图分支锚点——App.vue 据此保持 connected 布局挂载（composer 草稿不丢）仅插顶部
// 断线条，而非全屏换视图；首连（false）仍走全屏「连接中」。
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：连接成功过锚点布尔（§4 ⑧ 2026-10-04 批登记）
export const hasConnectedOnce = ref(false)

/**
 * token 提交结果态（TokenInputView 消费）：提交编排进行中 / 验身失败的可见反馈。
 * 验身结果异步于提交编排（initConnection resolve = 编排已提交，auth 结果后续到），
 * submitting 的收尾点 = auth 结果落地（watch connected / notifyAuthRejected）。
 *
 * taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：token 提交反馈态（§4 ⑧ 2026-10-04 批登记）
 */
export const tokenSubmit = ref<{ submitting: boolean; error: 'invalid' | 'failed' | null }>({
  submitting: false,
  error: null,
})

/**
 * 信号入口④（D8 重启感知）：服务端计划内关停窗口（ws-client onclose 读 close 1001 →
 * onGoingAway，P6 探针证实可读）置位；复位点 = 重连成功（watch connected 分支统一收尾——
 * 服务回来了）。本态只影响断线条文案
 * 分流（connectionBannerI18nKey），不改变 shellConnectionState 转移（不升级 failed 全屏）。
 */
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：重启窗口提示态（断线条文案分流依据）
export const runtimeRestarting = ref(false)

/**
 * 断线条文案 key 派生视图（App.vue banner 消费 `t(connectionBannerI18nKey)`）：重启窗口显示
 * restarting 文案，其余断线维持现状 reconnecting 文案（D8 文案区分，不改重连机制）。
 * key 的权威源 = src/locales/ 双侧文件（mobile.restarting / mobile.reconnecting），
 * 双侧对齐由 __tests__/mobile-locale.test.ts 检查。
 */
export const connectionBannerI18nKey = computed(() =>
  runtimeRestarting.value ? 'mobile.restarting' : 'mobile.reconnecting',
)

/**
 * failed 迁移沿快照的 WS 关闭码（ws-client lastCloseCode 只读面）：进入 failed 那一刻的
 * 关闭事实，不受后续状态迁移 / 重连清零影响。1001/1008 之外的形态（1006 网络断、mock
 * 桩无事件）走通用文案分支。
 *
 * taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：failed 页 close code 快照（文案分流依据）
 */
const failedCloseCode = ref<number | null>(null)

/**
 * failed 页提示行文案 key 派生视图（ConnectScreen failed 分支消费）：按快照关闭码分流——
 * 1001 = runtime 计划内关停（桌面端正在重启，稍候重试；与断线条 restarting 同语义，
 * 但 failed 态无自动重连，文案须指向手动重试而非「即将恢复」）；1008 = runtime 拒绝
 * 连接的策略性关闭（主机已关闭远程访问 / 凭据失效）；其余维持通用指引。
 * key 的权威源 = src/locales/ 双侧文件，双侧对齐由 __tests__/mobile-locale.test.ts 检查。
 */
export const failedHintI18nKey = computed(() => {
  if (failedCloseCode.value === WS_CLOSE_GOING_AWAY) return 'mobile.failedRestarting'
  if (failedCloseCode.value === WS_CLOSE_POLICY_VIOLATION) return 'mobile.failedHostClosed'
  return 'mobile.connectionFailedHint'
})

/** setup 注入的凭据控制器（submitRemoteToken / auth 成功处置的操作面） */
let profileController: ConnectionCredentialController | null = null

/**
 * 连接视图装配入口（bootstrap 在 profile 创建后调用）：注入凭据控制器 + 建立 core
 * 连接态 → 视图态的转移 watch。bootstrap 只跑一次的装配前提下 watch 单份（重复调用
 * 会叠加 watch，不设防）。
 */
export function setupConnectionView(controller: ConnectionCredentialController): void {
  profileController = controller

  // 信号入口④接线（D8）：服务端计划内关停（close 1001）→ 置「重启中」提示态；
  // 此处只落文案分流状态（不碰 shellConnectionState）。
  onGoingAway(() => {
    runtimeRestarting.value = true
  })

  // auth 结果 → UI 态（D4 处置接线）：connected = 验身成功（落 storage / 抹地址栏的时机，
  // 同时收尾 token 提交 submitting + 复位重启提示态——服务回来了）；token-input 由
  // notifyAuthRejected / notifyTokenInputRequired 侧写入，不被中间连接态覆盖（重试连接
  // 期间保持输入视图，auth 结果落地时切换）；failed = 连接异常关闭终态（UI 落可行动
  // 指引：重试按钮 + 按关闭码分流的提示行），token-input 优先级高于 failed。
  watch(getState(), (s) => {
    if (s === 'connected') {
      hasConnectedOnce.value = true
      shellConnectionState.value = 'connected'
      tokenSubmit.value.submitting = false
      runtimeRestarting.value = false
      failedCloseCode.value = null
      void controller.handleAuthSuccess()
      return
    }
    if (shellConnectionState.value === 'token-input') return
    // failed 迁移沿快照关闭事实（ws-client onclose 先记 lastCloseCode 再置态，watch
    // 读到的必是本次关闭的码；连接发起时 ws-client 已清零，无陈旧码泄漏）
    if (s === 'failed') failedCloseCode.value = getLastCloseCode()
    if (s === 'failed' && upgradeInFlight.value) {
      shellConnectionState.value = 'connecting'
      return
    }
    shellConnectionState.value = s === 'failed' ? 'failed' : 'connecting'
  })
}

/**
 * 信号入口③：凭据缺失 / 验身失败处置尾部通知（profile handleAuthFailure 尾部经 deps
 * 接线调用）——无条件落 token 输入视图（覆盖 connected / failed，凭据没了视图必须给
 * 恢复入口）。
 */
export function notifyTokenInputRequired(): void {
  shellConnectionState.value = 'token-input'
}

/**
 * 信号入口②：auth 被拒（ws-client onAuthRejected 经 ports 接线转发）。仅「提交中」的
 * 拒绝置可见错误（用户刚提交的 token 被拒 → invalid）；非提交路径的拒绝（如 storage
 * 失效凭据）不误报错误。凭据处置（来源分支清 storage / 保留 query）由 bootstrap 接线
 * 处的 profile.handleAuthFailure 承接，其尾部回调信号入口③落 token 输入视图。
 */
export function notifyAuthRejected(): void {
  if (tokenSubmit.value.submitting) {
    tokenSubmit.value = { submitting: false, error: 'invalid' }
  }
}

/**
 * failed 页重试编排进行中标志（shell-failed-retry 防连点）：置位窗口 = 编排提交
 * （disconnect + initConnection）期间——initConnection 内部 connect 前有 profile.resolve
 * 异步段，期间 core 态仍 failed、failed 视图仍在场，无标志则连点会并发多轮拆连重连。
 *
 * taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：failed 页重试编排进行中标志
 */
export const retryInFlight = ref(false)

/**
 * 重试编排骨架（failed 页 shell-failed-retry 与 token 提交共用）：显式解除 ws-client
 * 重连抑制位（拒绝后的重试 = 交还重连责任）→ 清理当前连接残态（auth 拒绝路径的 socket
 * 已 close；disconnect 兜底清理「连接中 / 握手超时窗口内提交」的残态——connect 幂等
 * 检查会被 OPEN/CONNECTING 拦截，先断开保证重试必达）→ 重走连接编排（再次经 profile
 * 解析取得连接目标与凭据）。失败向调用方传播（token 提交路径转错误反馈；重试按钮路径
 * 由点击侧 catch 落日志，failed 视图保持可再点）。
 */
export async function retryConnection(): Promise<void> {
  if (!profileController) {
    console.warn('[connection-view] retryConnection before setup — ignored (run bootstrap() first)')
    return
  }
  if (retryInFlight.value) return
  retryInFlight.value = true
  try {
    resetAuthRejectionSuppression()
    disconnect()
    await initConnection()
  } finally {
    retryInFlight.value = false
  }
}

/**
 * token 重试路径（TokenInputView 提交 → 本入口，D8 reset 入口的壳侧形态）：
 * 采纳手输凭据（语义同 query 来源——验身成功才落 storage，失败不动既有 storage）→
 * 复用重试编排骨架 retryConnection（reset 抑制位 → disconnect → 重走连接编排，手输
 * 凭据在再次 profile 解析时被优先采纳）。submitting/error 反馈态由本函数维护。
 */
export async function submitRemoteToken(token: string): Promise<void> {
  if (!profileController) {
    console.warn('[connection-view] submitRemoteToken before setup — ignored (run bootstrap() first)')
    return
  }
  tokenSubmit.value = { submitting: true, error: null }
  try {
    profileController.adoptManualToken(token)
    await retryConnection()
    // 编排提交成功；submitting 不在此清——auth 结果（connected / 拒绝）异步落地时收尾，
    // 避免「提交中」与「验身中」两个阶段闪烁
  } catch (e) {
    console.error('[connection-view] submitRemoteToken failed:', e)
    tokenSubmit.value = { submitting: false, error: 'failed' }
  }
}
