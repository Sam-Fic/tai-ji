/**
 * useMessageEffects —— useConnection 的入站副作用回调实现（架构审计 §11.4）。
 *
 * core use-connection 是 headless（零 store / 零 DOM），入站消息的副作用回调
 * （session.exited / message.complete / session.subagents / session.subagentEntriesAppended /
 * workflowNext:event / 全局 error）与 runtime 崩溃清理
 * （finalizeAllStreaming / clearAllPending）统一归位到本层。
 *
 * 本文件是 renderer 层（可 import store），供 useConnection 装配点经
 * setConnectionPorts 注入 core（ConnectionPorts.effects / onRuntimeUnavailable）。
 *
 * [remote-use D5] exited/restored/restoreFailed 的 core 最小语义（markSessionError / markDead /
 * 流式终结 / 订阅簿记失效 / 恢复窗口订阅 / revive / 重订阅 / 恢复提示条两形态）归 core
 * createLifecycleEffects factory 单一归属（packages/core/src/domain/chat/lifecycle-effects.ts，
 * 移动壳直接接线复用）；本文件在 factory 之上叠加壳专属扩展，四项：① extensionUIStore
 * 清挂起弹窗分区（M8 防御）② toast ③ 强杀分流 ④ respawn 过渡态标记（无超时兜底——
 * restored/restoreFailed 帧与用户操作收尾，时间机制删除裁决）。壳不直接调
 * subscribeSession——恢复窗口订阅执行归 factory。
 *
 * 依赖方向：useMessageEffects → lifecycle factory + stores + useCompletionNotify + i18n + useToast。
 */
import i18n from '@/i18n'
import { useChatStore } from '@/stores/chat'
import { useSessionStore } from '@/stores/session'
import { usePanelStore } from '@/stores/panel'
import { useExtensionUIStore } from '@/stores/extension-ui'
import { usePlanStore } from '@/stores/plan-store'
import { useSubagentStore } from '@/stores/subagent'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { useToast } from '@/composables/useToast'
import { handleCompletion } from '@/composables/effects/useCompletionNotify'
import { consumeForcedExit } from '@/composables/effects/forced-exit-marks'
import { configureChatNoticeText, createLifecycleEffects } from '@taiji/core'
import type { LifecycleEffects, InboundEffects } from '@taiji/core'
import { getViewedVids } from '@taiji/core/domain/drawer'
import { subagentVirtualId } from '@taiji/shared'
import { isUiResponseRejectedCode } from '@taiji/ui/extension-host'
import type { PiEntry, PiToolCallEntryForm, ServerMessageMap, Subagent } from '@taiji/shared'
import { ensureStreamSubscription } from '@/composables/features/chat/useChat'
import * as monitor from '@/composables/features/model/quota-call-monitor'

const t = i18n.global.t

// [chat-flow-consistency 缺陷 3/7] liveOnly 提示行文案注入（core 键出口 → 本模块 i18n 翻译；
// 模块加载期注入，恒先于任何 WS 消息到达；词条 = panel.message.chatNotice.*）
configureChatNoticeText((key) => t('panel.message.chatNotice.' + key))

// ── [T4 回流修复 / remote-use D5 接线] 恢复窗口编排 ──
//
// core 语义（恢复窗口订阅 / revive / 重订阅 / 恢复提示条）归 lifecycle factory；本文件
// 保留 respawnPending 过渡态（panel 派生 isSessionRespawning 抑制 dead 终态页的输入，
// chat store 分区）。
//
// 恢复窗口背景（Gate B 实测缺陷 0/3 提示条）：pi 死亡 → runtime removeSessionEntry →
// bus.clearSession 清掉 renderer 订阅；自动恢复成功 publish session.restored 时 bus entry
// 内零订阅者（live 不达）。修法 = exited（非强制）时经 factory.openRestoreWindow 立即重发
// subscribe 建立恢复窗口订阅——恢复路径（自动/手动）restored publish 前无清场，renderer
// 是恢复后新 bus entry 的订阅者 → restored live 送达，本回调链自收尾。runtime 重启后
// 编排器状态全内存即清、无 restored 帧——该场景由 revive-on-RPC-reply（useSidebar
// .restoreSession / useSessionRespawnRetry，D3 保留件）与用户操作（恢复窗口发消息经
// core useChat 的 message_start gate）收尾，无超时兜底。

/**
 * 构建 lifecycle factory 实例（事件回调时 lazy 构建——本文件随 useConnection 模块加载，
 * 装配时 pinia 未激活，不能在模块顶层 / createInboundEffects 内取 store；事件到达时
 * pinia 已就绪。每次回调重建：文案按当前 locale 求值，与改造前逐次 t() 求值行为一致）。
 */
function buildLifecycleEffects(): LifecycleEffects {
  return createLifecycleEffects(
    {
      chat: useChatStore(),
      session: useSessionStore(),
      // 恢复窗口全套重建（A5 缺陷修复，与移动壳 bootstrap 同款注入）：events handler
      // 重挂 + bus 订阅一步完成——只发 bus 层 subscribe 时恢复后的帧到不了已退订的
      // events handler（core deps.ensureStream 注释）。绑定形态 = useSidebar sessionEntry
      // 同款（renderer 薄包装 3 参收窄为 1 参）。
      ensureStream: (sid) => ensureStreamSubscription(sid, useChatStore(), useSessionStore()),
    },
    {
      restored: t('panel.message.respawnRestored'),
      restoreFailed: t('panel.message.respawnFailed'),
    },
  )
}

/**
 * 处理 session.exited 事件（pi 进程异常退出）。
 *
 * 不能只依赖 session 通道的惰性订阅（ensureStreamSubscription 在首次 send 时建立）：
 * 进程可能在用户首次发消息前就死（如 extension 加载失败 exit(1)），此时无订阅者，
 * dispatchSession 会静默丢弃。因此 routeInbound 对 session.exited 做兜底处理，保证
 * factory 序列（markSessionError + markDead + invalidateStreamSubscription）与壳扩展
 * 一定执行。
 *
 * [T4] 退出语义分流（wire 帧对意外/强制退出不可区分，靠 renderer 本地意图标记）：
 * - 用户强制退出（consumeForcedExit 命中）：runtime 构造性不 respawn → 维持既有终态行为，
 *   不进恢复窗口（不调 factory.openRestoreWindow——订阅执行归 factory，进不进窗口归壳裁决）。
 * - 意外退出：进 respawnPending 过渡态（panel 派生 isSessionRespawning 抑制 dead 终态页，
 *   对话流 + composer 保持可用，恢复窗口发消息经 runtime ensureActive join 送达），并
 *   经 factory.openRestoreWindow 建立恢复窗口订阅。会话 status 仍置 dead（侧栏置灰准确），
 *   恢复成功经 factory.onSessionRestored 的 revive 复位。
 */
function handleSessionExited(sessionId: string, payload: { code: number | null; reason: string }): void {
  // core 序列：markSessionError（含流式终结）+ markDead + 订阅簿记失效（服务端订阅已随
  // bus.clearSession 清除，本地幂等标记不失效则 respawn 后 ensureStreamSubscription 被
  // 短路 → 新 turn 的 message.* 丢失，UI 卡「进行中…」）
  const lifecycle = buildLifecycleEffects()
  lifecycle.markSessionDead(sessionId, payload.reason)
  // 壳扩展①（D6b / M8 幽灵弹窗防御）：pi 死后清掉该 session 挂起的 ask-user / dialog 分区
  //（对齐 deleteSession 路径 core use-session cleanup hooks 的 extensionUIStore.clearSession 写法）。
  // 不清则切走再切回（restore 起新 pi）后旧请求重弹，作答发给新进程被静默丢弃。
  useExtensionUIStore().clearSession(sessionId)
  // 壳扩展②：reason 可能含多行 stderr，toast 只取首行（完整内容在聊天流 error 消息里）
  const shortReason = payload.reason.split('\n')[0]
  useToast().error(t('connection.runtimeExited', { reason: shortReason }))

  const chatStore = useChatStore()
  // 壳扩展③：强杀分流——用户强制退出无自动恢复（runtime 不 respawn），终态 dead 页原样
  //（清掉可能残留的过渡态——防御路径，正常时序强制退出前不会有 pending）；不进恢复窗口
  if (consumeForcedExit(sessionId)) {
    chatStore.clearRespawnPending(sessionId)
    return
  }
  // 壳扩展④：过渡态 + 恢复窗口。mark 幂等（连续 exited 不重复入列）。无超时兜底——
  // restored/restoreFailed 帧与用户操作（发消息 / 重试 / 删除会话）收尾过渡态。
  chatStore.markRespawnPending(sessionId)
  // core：恢复窗口订阅（fire-and-forget）——立即成为恢复后新 bus entry 的订阅者，restored /
  // restoreFailed / 恢复后首帧 live 可达。subscribeSession 失败内部 console.warn 且登记
  // subscribed=false 意图条目，WS 重连 resubscribeAll 兜底重发（链路自愈）。
  lifecycle.openRestoreWindow(sessionId)
}

/**
 * [u8] 处理 session.restored（pi 崩溃自动恢复成功，D7 / T4）。
 *
 * 壳扩展④回收：收尾过渡态（respawnPending 清除 → panel 派生回
 * conversation，T4 提示条在对话流内呈现）。core 序列（revive + 恢复提示条 restored 形态
 * + 重订阅）归 factory.onSessionRestored：帧经恢复窗口订阅 live 到达（WS 重连场景由
 * resubscribeAll 的 ring 回放兜底，同一本回调）；重订阅幂等（subscribed=true 短路），
 * 既恢复 live 订阅（后续 message.* 不丢），也让后续重开/切换拿到完整回放，失败 warn 不
 * 标记（下次可重试）。
 */
function handleSessionRestored(sessionId: string, payload: { attempts: number }): void {
  console.debug(`[useMessageEffects] session ${sessionId} auto-restored after ${payload.attempts} attempt(s)`)
  useChatStore().clearRespawnPending(sessionId)
  buildLifecycleEffects().onSessionRestored(sessionId, payload)
}

/**
 * [u8] 处理 session.restoreFailed（自动恢复失败）。willRetry=true（中间失败）→ core 序列
 * 仅 log（重试由 runtime 自动续排），壳同步不回收过渡态（避免提示条闪烁）；willRetry=false
 * （连续 2 次熔断）→ factory 写恢复失败提示条（「引擎恢复失败，点此重试或新建会话」+
 * 重试按钮，RespawnNoticeBar——重开/重试后可见）+ 壳回收过渡态回终态 dead 页（保留
 * 「重新打开」出口）。分流判据 = wire payload 字段（core factory 内部同判据做提示条分流，
 * 壳读同字段裁决过渡态回收时机）。
 */
function handleSessionRestoreFailed(
  sessionId: string,
  payload: { attempts: number; willRetry: boolean; reason: string },
): void {
  const lifecycle = buildLifecycleEffects()
  if (payload.willRetry) {
    lifecycle.onSessionRestoreFailed(sessionId, payload)
    return
  }
  lifecycle.onSessionRestoreFailed(sessionId, payload)
  useChatStore().clearRespawnPending(sessionId)
}

/**
 * 处理带 sessionId、未命中 pending 的 error envelope（D6b）。
 *
 * 典型场景：pi 死后残留弹窗的作答经 sendExtensionUIResponse 发出，runtime 侧「client
 * 不存在」回 error envelope（fire-and-forget 无 msg.id，不走 pending reject）——此前落
 * session 通道被静默丢弃，用户作答石沉大海。现复用 markSessionError（session 级错误
 * 统一入口：追加 error assistant 消息 + finalize）进消息流展示，并 toast 保证切走的
 * session 也可见。
 */
function handleSessionError(sessionId: string, payload: { code?: string; message?: string }): void {
  // 应答未被 runtime 受理（请求已终结 / 未送达 pi）：respond 的返回值只代表帧已出站，
  // 旧路径已在 onRespondDelivered 乐观置起 planReview 「已应答待帧」标记——按事实回滚，
  // 避免客户端同时呈现「已应答」抑制态与报错。
  if (isUiResponseRejectedCode(payload.code)) {
    usePlanStore().clearPlanReviewAnswered(sessionId)
  }
  const text = t('connection.sessionRequestFailed', { message: payload.message ?? 'Unknown error' })
  useChatStore().markSessionError(sessionId, text)
  useToast().error(text)
}

/**
 * 处理 message.complete 事件（session 生成完成）。
 * 算 focusedSid（当前面板聚焦的 session）→ 交给 handleCompletion 链
 * （aborted 过滤 → [retry-sound] willRetry 中间失败静音 → background work 检查 → 后台判定 →
 * 未读标记 → 提示音）。
 */
function handleMessageComplete(
  sessionId: string,
  payload: { sessionId?: string; stopReason?: string; willRetry?: boolean },
): void {
  const panelStore = usePanelStore()
  const focusedSid =
    panelStore.panels.find((p) => p.id === panelStore.activePanelId)?.sessionId ?? null
  // W4b 收编后 handleCompletion 异步（btw 线成员判别含按需补拉）——fire-and-forget：
  // 完成事件处理链自身无调用方等待其返回（onMessageComplete 契约为 void）。
  void handleCompletion(sessionId, payload.stopReason ?? 'stop', focusedSid, payload.willRetry)
}

/** 处理 session.subagents 事件（subagent 终态推送兜底，非活跃 session 也生效）。 */
function handleSubagents(sessionId: string, subagents: Subagent[]): void {
  useSubagentStore().applyRecords(sessionId, subagents)
}

/**
 * 处理 session.subagentEntriesAppended 事件（E-4，SubagentTee 产出的 entry 帧兜底）。
 *
 * 帧先于 drawer 打开到达时也写分区（分区惰性创建，§6.1）——消费不依赖 drawer 生命周期，
 * virtualId 经 shared 工厂构造（INVAR-1.1），写入 chatStore 虚拟分区（store 不互 import：
 * 本层是既有跨 store 协调层，同 handleSessionExited 先例）。
 *
 * [frontend-incremental F9/缺陷 B 懒建虚拟分区门] 仅「drawer 正在查看该子代理」
 * （getViewedVids 成员，panel 枚举豁免源）或「分区已存在」（查看中关闭后再到达的帧继续
 * 灌流）才调 applySubagentEntries 灌消息体；后台未开 drawer 不建分区不灌消息体——
 * 旧形态后台子代理的 entry 帧把全部分区（12-10 实测 p=159）无界灌驻内存。
 * 驱逐/上限封顶归 chat LRU（core evictIfNeeded），本门只保证「不必要不建」。
 *
 * [quota-call-refresh §G2] 并行调 monitor 引擎路径计数入口：归属 = 帧 `model`（孙进程
 * 自报生效模型，禁归因到主 agent 当前模型——裁决③），计数与阈值判定全在 monitor 内部；
 * 恒调用不受懒建门影响（quota 计数与消息分区无关）。
 */
function handleSubagentEntries(
  sessionId: string,
  subagentId: string,
  entries: Array<PiEntry | PiToolCallEntryForm>,
  model?: string,
): void {
  // [btw-question D9③ / M1-a 键中段位约定] 虚拟键中段 = owner 会话的 piSessionId。
  // W4a 键统一：帧 sessionId（bus 路由键）对 btw 线就是 pi 真实会话 id——旧「vid 先
  // extract 再入键」翻译层删除，直接传参（设计 §3.3.6 迁移表；工厂对冒号中段 fail-fast，
  // pi id 恒过）。
  const chat = useChatStore()
  const vid = subagentVirtualId(sessionId, subagentId)
  // 懒建门（F9/缺陷 B）：查看中或分区已存在才灌；quota 计数恒调
  if (getViewedVids().has(vid) || chat.messages.has(vid)) {
    chat.applySubagentEntries(vid, entries)
  }
  monitor.recordEngineCall(sessionId, subagentId, model, entries)
}

/**
 * 处理 assistant message_end 事件（quota-call-refresh §G1 主路径计数信号兜底）。
 *
 * 一条 assistant message_end = 一次 provider 调用（含 aborted/error 轮）。归属 provider
 * 与阈值判定全在 monitor 内部（live state modelId → provider 段 → quota.enabled 过滤 →
 * 计数 → 阈值），本层只做转发；payload 类型锚 protocol SSOT（MF-4）。
 */
function handleAssistantMessageEnd(sessionId: string, payload: ServerMessageMap['message.message_end']): void {
  monitor.recordProviderCall(sessionId, payload.messageId)
}

/**
 * 处理 workflowNext:event 增量帧（workflow 域重做 next，B6 G6-2b 接线）。
 * 帧只失效不直写 store（C-data-04）：取窄型 `{sessionId, runId, seq}` 调 store 的
 * onWorkflowNextFrame 触发该 session 分区重取；event payload 不进 store。
 * 帧形状锚 protocol SSOT（ServerMessageMap['workflowNext:event']）。
 */
function handleWorkflowNextFrame(sessionId: string, payload: ServerMessageMap['workflowNext:event']): void {
  useWorkflowNextStore().onWorkflowNextFrame({
    sessionId: payload.sessionId || sessionId,
    runId: payload.runId,
    seq: payload.seq,
  })
}

/** 全局 error 兜底（无 sessionId 无 id 的 server-push error → toast 提示）。 */
function handleGlobalError(message: string): void {
  useToast().error(message)
}

/**
 * runtime 崩溃 / 重启用尽清理（T5）。
 *
 * runtime 崩溃 = pi 子进程没了 = 流不可能继续。重置 chat 活跃态 + 清理 extension UI
 * pending，避免 UI 卡「思考中」+ in-flight Promise 永挂（runtime 重启后是全新实例，
 * ask-user 的 Promise 永远不会被 resolve）。
 *
 * @param reason 'restart'（崩溃重启中）/ 'disconnect'（重启用尽，FinalizeReason）
 */
export function handleRuntimeUnavailable(reason: 'restart' | 'disconnect'): void {
  useChatStore().finalizeAllStreaming(reason)
  useExtensionUIStore().clearAllPending()
}

/**
 * 工厂：构建 InboundEffects 回调集（供 useConnection 装配点注入 core）。
 * 函数引用稳定（模块级定义），重复调用返回同一组行为。
 */
export function createInboundEffects(): InboundEffects {
  return {
    onSessionExited: handleSessionExited,
    onSessionRestored: handleSessionRestored,
    onSessionRestoreFailed: handleSessionRestoreFailed,
    onMessageComplete: handleMessageComplete,
    onSubagents: handleSubagents,
    onSubagentEntries: handleSubagentEntries,
    onAssistantMessageEnd: handleAssistantMessageEnd,
    onWorkflowNextFrame: handleWorkflowNextFrame,
    onGlobalError: handleGlobalError,
    onSessionError: handleSessionError,
  }
}
