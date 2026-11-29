/**
 * message.complete 终态段的共享写点 + streaming 气泡收尾实现（registry.ts 拆出——
 * max-lines 红线与按职责聚合的平衡点：本文件持有 complete 终态相关的消息流写点，
 * registry.ts 只留 handler 分发编排）。
 *
 * 内容五组：
 *  1. 自然终态标记（complete{stop|error} 置位 / message_start / message_end 复位 /
 *     dispose 清理 / 测试复位）——complete{aborted} 提示行竞态守卫的判定源；
 *  2. appendFallbackErrorBubble / appendTurnNoticeLine——秒败兜底与提示行的单点写入口；
 *  3. finalizeCompleteStreamingBubbles——message.complete 的 streaming 气泡终态段
 *     （收尾全部 streaming 气泡 + 秒败兜底 + 停止/截断提示行）；
 *  4. [chat-log T-a2] deriveTerminalFrameParams / finalizeAttemptAssistant /
 *     finalizeTurnEffect / turnCompleteEffect——回合终态段单点（legacy message.complete
 *     帧与 turn_complete 记录共用同一终态链，registry 只留接线）；
 *  5. markLastAssistantInterrupted / turnHasAssistantBubble——isInterrupted 记录派生与
 *     「本回合已有 assistant 气泡」实体判定（规则 2 退役后 changed 判据的替代事实源）。
 *
 * 生命周期（自然终态标记）：complete{stop|error} 处理时置位；message_start /
 * message_end 新回合帧到达时复位；store.disposeSession 同点清理（与 executingBash
 * 同编排清理范式）。重连/重订阅回放经同一 handler 链按序重放，标记状态随帧序重建
 * （无陈旧复用）。
 */
import type { Message } from '@taiji/shared'
import type { MessageEffectContext, MessageEffectHandler } from '../effect-types'
import type { FinalizeReason } from '../store-types'
import { findLastAssistantIndex } from '../chunk-processor'
import { readBool, readString } from '../readers'
import { commitMessages, REASON_FALLBACK_ERROR_TEXT, terminalMessagePatch } from '../mutations'
import { chatNoticeText, TRUNCATED_STOP_REASONS, type ChatNoticeKey } from './notice-text'
import { randomUuid } from '../../../utils/random-uuid'

/**
 * [chat-flow-consistency 缺陷 1 方案 B] attempt 级收尾（消息级局部定格）。
 *
 * willRetry=true 的 message.complete 是「attempt 级终态」而非「回合级终态」——当前
 * streaming assistant 消息级定格为中性中断态（非红条、非错误呈现），但**不经
 * finalizeSession**（不清 pendingSend、不清 retryStates、不动 timer——回合仍在重试，
 * 回合保持「进行中」呈现，RetryIndicator 横幅是中间失败唯一提示点）。
 *
 * 定格语义（复用 finalizeMessages 非 error 收尾口径）：content 保留、endedAt 补写、
 * running toolCall → 'end_not_received'（attempt 已死不会再有内容；不保留 streaming 态
 * ——「最后一条 streaming assistant」定位会被旧气泡抢占）。status 落 'complete'（中性，
 * 错误文案只住 retryStates 横幅，不双显）。
 */
export function finalizeAttemptAssistant(messages: MessageEffectContext['messages'], sid: string): boolean {
  const prev = messages.value.get(sid)?.value ?? []
  const lastIdx = findLastAssistantIndex(prev)
  if (lastIdx < 0 || prev[lastIdx].status !== 'streaming') return false
  const now = Date.now()
  const next = prev.map((m) => {
    if (m.role !== 'assistant' || m.status !== 'streaming') return m
    return {
      ...m,
      status: 'complete' as const,
      toolCalls: m.toolCalls?.map((tc) =>
        tc.status !== 'running' ? tc : { ...tc, status: 'end_not_received' as const, endTime: now },
      ),
      // 产出结束时刻补写（与 finalizeStreamingMessage 的非 error 分支对齐；已写过则幂等不动）
      ...(m.endedAt === undefined ? { endedAt: now } : {}),
    }
  })
  commitMessages(messages, sid, next)
  return true
}

// ── 自然终态标记（回合级「已见非 abort 终态」事实） ──────────────────────────

// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构）：回合终态竞态标记（纯 effect
// 内部判定簿记，非任何数据源的缓存派生视图——事实来源是 complete/message_start 帧本身）
const naturalTurnEndSeenSessions = new Set<string>()

/** complete{stop|error} 处理时置位（见文件头生命周期注释）。 */
export function markNaturalTurnEnd(sid: string): void {
  naturalTurnEndSeenSessions.add(sid)
}

/** message_start / message_end 新回合帧到达时复位。 */
export function resetNaturalTurnEnd(sid: string): void {
  naturalTurnEndSeenSessions.delete(sid)
}

/** 本回合已见非 abort 回合终态（complete{aborted} 提示行分支的竞态守卫读口）。 */
export function hasNaturalTurnEnd(sid: string): boolean {
  return naturalTurnEndSeenSessions.has(sid)
}

/** session 级清除（store.disposeSession cleanup 编排同点调用，与 clearExecutingBash 同范式）。 */
export function clearNaturalTurnEndSeen(sessionId: string): void {
  naturalTurnEndSeenSessions.delete(sessionId)
}

/** 测试复位（vitest 隔离；生产路径不调，notice-text resetChatNoticeTextForTest 同款先例）。 */
export function resetNaturalTurnEndSeenForTest(): void {
  naturalTurnEndSeenSessions.clear()
}

// ── 秒败兜底气泡与提示行写点 ────────────────────────────────────────────────

/**
 * 无前置 streaming entity 的 error 兜底气泡（complete 秒败分支 / error /
 * stream_error 共用——开始/结束时刻取同一读数，秒级展示口径下一致）。原 3 处同款
 * 对象字面量收敛于此。store.ts markSessionError 第 4 处同款字面量不在本收敛批
 * （store.ts 非本批领地，登记）。
 */
export function appendFallbackErrorBubble(
  messages: MessageEffectContext['messages'],
  sid: string,
  prev: Message[],
  errorText: string,
): void {
  const errNow = Date.now()
  commitMessages(messages, sid, [
    ...prev,
    { id: `a-${randomUuid()}`, role: 'assistant', content: '', error: errorText, status: 'error', timestamp: errNow, endedAt: errNow },
  ])
}

/**
 * liveOnly 提示行（停止/截断，id `s-<uuid>`，分组归 turn 内 notice 不切断回合——W3
 * 消费；pi 无对应 entry、重开即消失——live ≠ reload 差异与 stream_warn 同型，W2 已
 * 裁决豁免等价性断言）。幂等：末位消息已是 liveOnly 行且携带同一文案时跳过——
 * complete{aborted} 双通道到达（缺陷 9：runtime 必达广播 + pi 自发翻译帧，消费方
 * 幂等契约）防重复追加两行。
 */
export function appendTurnNoticeLine(
  messages: MessageEffectContext['messages'],
  sid: string,
  key: ChatNoticeKey,
): void {
  const prev = messages.value.get(sid)?.value ?? []
  const last = prev[prev.length - 1]
  if (last?.role === 'system' && last.liveOnly === true && last.content === chatNoticeText(key)) return
  commitMessages(messages, sid, [
    ...prev,
    { id: `s-${randomUuid()}`, role: 'system', content: chatNoticeText(key), status: 'complete', timestamp: Date.now(), liveOnly: true },
  ])
}

/**
 * [chat-log T-a2] 本回合是否已产出 assistant 气泡（从尾部扫：跳过 system 提示行，首个
 * assistant 命中 → true；首个 user 锚命中 → false——回合边界以 user 气泡为锚）。
 * 规则 2 退役（[chat-log T-a2]，design.md 改源表第 9 行）后 mid-turn 气泡在 message_end
 * 即落终态，旧「有无 streaming 气泡被收尾」判据（changed）不再能区分「本回合无实体」与
 * 「实体已定稿」两形态；本扫描承接秒败兑底与「已停止：回复尚未开始」提示行的实体判定。
 */
function turnHasAssistantBubble(prev: Message[]): boolean {
  for (let i = prev.length - 1; i >= 0; i--) {
    const m = prev[i]!
    if (m.role === 'assistant') return true
    if (m.role === 'user') return false
  }
  return false
}

/**
 * [chat-log T-a2] turn_complete{reason:'aborted'} 的中断事实标记（design.md 改源表第 9 行）：
 * isInterrupted 是用户主动中止的事实标记（deriveStatus 'stopped' 判定源），由回合级终态
 * 记录派生——落在本回合末位 assistant（其后无 user 锚 = 该 assistant 属本回合；
 * dispatching 窗口中止——本回合无 assistant 气泡——不误标上一回合）。幂等（重复标记同值）。
 */
export function markLastAssistantInterrupted(
  messages: MessageEffectContext['messages'],
  sid: string,
): void {
  const prev = messages.value.get(sid)?.value ?? []
  const idx = findLastAssistantIndex(prev)
  if (idx < 0) return
  for (let i = prev.length - 1; i > idx; i--) {
    if (prev[i]!.role === 'user') return
  }
  const next = [...prev]
  next[idx] = { ...next[idx]!, isInterrupted: true }
  commitMessages(messages, sid, next)
}

/**
 * [b05 候选1 收敛] 终态错误帧「帧语义 → (FinalizeReason, errorText)」唯一映射（纯函数）。
 *
 * 原先 handler 内与 dispatchMessageEvent 安全网各自持有一套映射（complete 的
 * stopReason→reason、error/stream_error 的错误字段来源），收敛为本函数；两处消费侧差异
 * 保留为显式语义，不在映射内吞掉：
 * - handler 对 error/stream_error 的 errorText 补字面量兜底（错误不得静默）；安全网透传
 *   undefined（兜底文案由 finalizeSession 出口的 REASON_FALLBACK_ERROR_TEXT 统一承担）。
 * - 安全网对 complete 把 'normal' 保守映射为 'error'（handler 中途抛错的正常完成帧
 *   不按干净完成收尾）。
 */
export function deriveTerminalFrameParams(
  type: string,
  payload: Record<string, unknown>,
): { reason: FinalizeReason; errorText: string | undefined } {
  if (type === 'message.complete') {
    const stopReason = readString(payload, 'stopReason')
    return {
      reason: stopReason === 'aborted' ? 'aborted' : stopReason === 'error' ? 'error' : 'normal',
      errorText: readString(payload, 'errorMessage'),
    }
  }
  if (type === 'message.stream_error') {
    return { reason: 'stream_error', errorText: readString(payload, 'content') }
  }
  return { reason: 'error', errorText: readString(payload, 'message') }
}

/**
 * [chat-log T-a2] 回合终态段单点（原 message.complete handler 本体提取）：message.complete
 * （legacy 帧）与 message.turn_complete（记录帧）共用同一终态链——stopReason 语义映射、
 * attempt 级 willRetry 分流、streaming 气泡收尾、秒败兜底、停止/截断提示行、finalizeSession
 * 收尾（turnInFlight 复位单点）。registry 注册表内两帧各一行注册，不再各自持有映射。
 */
export const finalizeTurnEffect: MessageEffectHandler = (ctx, sid, payload) => {
  const { messages, finalizeSession } = ctx
  const prev = messages.value.get(sid)?.value ?? []
  // [b05 候选1 收敛] stopReason→reason 与 errorMessage 提取走 deriveTerminalFrameParams
  // 单映射（与 dispatch 安全网共用；原先 handler 内独立推导一套）。
  const { reason, errorText: errorMessage } = deriveTerminalFrameParams('message.complete', payload)
  const isErrorStop = reason === 'error'
  // [chat-flow-consistency 缺陷 1 方案 B] willRetry=true = pi 自动重试的中间失败、回合并
  // 未结束（attempt 级终态）：走「attempt 收尾」路径——消息级定格、**不调** finalizeSession、
  // 不追加 error 气泡、不把 streaming 气泡 error 化（错误文案只住 RetryIndicator 横幅，
  // 单点分工不双显）。截断提示（缺陷 7）同样不触发——中间失败无终态呈现。
  if (isErrorStop && readBool(payload, 'willRetry')) {
    finalizeAttemptAssistant(messages, sid)
    return
  }
  // [fix-chat-flow-stuck C-3] 非 abort 回合终态置位「已见自然终态」标记（normal/error 均
  // 是回合终态——error 后迟到的 aborted 同样不该追加「回复尚未开始」提示；attempt 级
  // willRetry 早退在上面，不置位）。
  if (reason !== 'aborted') markNaturalTurnEnd(sid)
  // streaming 气泡终态 patch + 秒败兜底 + 提示行（见 finalizeCompleteStreamingBubbles）
  finalizeCompleteStreamingBubbles(ctx, sid, payload, prev, {
    reason,
    isErrorStop,
    errorMessage,
    finalContent: readString(payload, 'content'),
  })
  // 统一收尾（finalizeSession 幂等：entity 已改则 no-op，只清 pendingSend + timer）
  // 此处 message status 已改终态 → finalizeSession 内走「只补 toolCall 收尾」分支。
  // [steer-bubble u2 / D4 → u3b/D10 修订] abort 只清 inflight（在 finalizeSession 之外显式
  // 做——finalizeSession 是通用收尾，normal/error 不清）。D10：abort 不取消未送达消息——
  // 内核 queued/in-flight 条目按原 lane 规则继续投递（对账器/回执驱动），本清零只是确认
  // 基线复位：已显示未确认条目的 message_end 仍会到达，送达回执（① 标记匹配）按派生视图
  // 命中消费，② 纯计数兜底见 0 钳制 no-op，不会吞掉后续投递的确认。
  if (reason === 'aborted') {
    ctx.clearInflight(sid)
  }
  finalizeSession(sid, reason)
}

/**
 * [chat-log T-a2] message.turn_complete 回合级终态记录消费（registry.ts 拆出——回合终态段
 * 同职责聚合，registry 只留接线；design.md 改源表第 9 行 / api.md 协议帧表）：取代
 * core 的 hasNaturalTurnEnd 本地态与「回合级收尾靠旧 message.complete 帧」的过渡形态。
 *
 * reason 映射 message.complete 的 stopReason 语义后复用同一终态链（finalizeTurnEffect——
 * finalizeSession 出口统一复位 turnInFlight，单一写点防双写漂移）；willRetry=true =
 * attempt 级终态：只做消息级定格，回合仍在途（turnInFlight 保持 true，不收尾不出提示行）。
 * isInterrupted 派生先于收尾段（用户主动中止的事实标记落本回合末位 assistant）。
 */
export const turnCompleteEffect: MessageEffectHandler = (ctx, sid, payload) => {
  const reason = readString(payload, 'reason') ?? 'stop'
  const stopReason = reason === 'stop' ? (readString(payload, 'stopReason') ?? 'stop') : reason
  if (stopReason === 'error' && readBool(payload, 'willRetry')) {
    finalizeAttemptAssistant(ctx.messages, sid)
    return
  }
  if (reason === 'aborted') markLastAssistantInterrupted(ctx.messages, sid)
  finalizeTurnEffect(ctx, sid, { ...payload, stopReason })
}

// ── streaming 气泡终态段（message.complete 拆出） ───────────────────────────

/**
 * message.complete 的 streaming 气泡终态段（复杂度拆出——handler 只留编排）：
 * 收尾所有 status==='streaming' 的 assistant 气泡（一个 turn 可产生多个 assistant
 * 气泡——工具调用气泡 + 文字总结气泡：只转最后一条会让前面的 toolCall 气泡永远
 * streaming，状态机不一致）+ 秒败兜底 + 停止/截断提示行。
 */
export function finalizeCompleteStreamingBubbles(
  ctx: MessageEffectContext,
  sid: string,
  payload: Record<string, unknown>,
  prev: Message[],
  opts: {
    reason: string
    isErrorStop: boolean
    errorMessage: string | undefined
    finalContent: string | undefined
  },
): void {
  const { messages } = ctx
  const { reason, isErrorStop, errorMessage, finalContent } = opts
  const lastAssistantIdx = findLastAssistantIndex(prev)
  let changed = false
  const next = prev.map((m, i) => {
    if (m.role !== 'assistant' || m.status !== 'streaming') return m
    changed = true
    // 终态字段 patch 单源（S4-A6）：status/error/content 只作用于末位 assistant。
    // [chat-flow-consistency D3 规则 5] usage/endedAt 不再经本 patch 回填——定稿重建
    //（message_end assistant 分支）按逐条载荷唯一承担，回合级覆写会使 turn 聚合双计。
    return terminalMessagePatch(m, i, { lastAssistantIdx, isErrorStop, errorMessage, finalContent })
  })
  if (changed) commitMessages(messages, sid, next)
  // 秒败 turn（message_start 丢失/未广播）无 streaming 气泡可收尾：错误信息必须以纯 error
  // 气泡落进聊天流，否则 complete 事件被消费后错误只剩 stopReason 标志，用户不可见。
  // errorMessage 缺失（pi extras.errorMessage 可 undefined）走 error reason 兜底文案——
  // 条件只看 isErrorStop，文案用 errorMessage || 兜底，错误不得静默。
  if (isErrorStop && !changed && !turnHasAssistantBubble(prev)) {
    // [chat-log T-a2] 实体判定换源：规则 2 退役后「本回合实体已由 message_end 权威体定稿
    // （含 stopReason:'error' 的失败气泡）」不再触发 changed，扫描承接实体判定防误判秒败双显错误。
    // [M2 形态统一] 错误文本只住 error 字段，content 空（无崩溃前正文）
    appendFallbackErrorBubble(messages, sid, prev, errorMessage || REASON_FALLBACK_ERROR_TEXT.error)
  }
  // [chat-flow-consistency 缺陷 3] dispatching 窗口点停止：complete{aborted} 无实体可收尾
  // （changed=false，用户消息可能已入 pi transcript 但无任何 streaming 实体）→ 追加 liveOnly
  // 停止提示行（「已停止：回复尚未开始」），消除「乐观气泡孤挂、无回复无说明」的静默形态。
  // 幂等防双通道重复（缺陷 9：runtime 必达广播 + pi 自发翻译帧，末位已是本提示则跳过）。
  // [fix-chat-flow-stuck C-3] 竞态守卫：本回合已见非 abort 终态（complete{stop/error} 先到，
  // 回复已完整生成/已错误收尾）→ 迟到的 aborted 帧不追加提示行（提示与事实相反）。
  if (reason === 'aborted' && !changed && !hasNaturalTurnEnd(sid) && !turnHasAssistantBubble(prev)) {
    appendTurnNoticeLine(messages, sid, 'stoppedBeforeStart')
  }
  // [chat-flow-consistency 缺陷 7] 终态截断提示：max_tokens（输出半截）/content_filter
  // （内容被安全过滤拒绝）按正常完成收尾但实为异常截断——追加 liveOnly 截断提示行
  // （白名单不含 end_turn/tool_use，零行为变化）。apply-entry 重放链不消费 stopReason
  // 字段，entry 化升级随跨单元裁决另行处理（本期维持 liveOnly 最简档）。
  const finalStopReason = readString(payload, 'stopReason')
  if (finalStopReason !== undefined && TRUNCATED_STOP_REASONS.has(finalStopReason)) {
    appendTurnNoticeLine(messages, sid, finalStopReason === 'max_tokens' ? 'truncatedMaxTokens' : 'truncatedContentFilter')
  }
}
