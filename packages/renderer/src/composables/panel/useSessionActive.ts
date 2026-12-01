/**
 * useSessionActive —— session 级「对话进行中」信号（CW wave session-active-ssot T4）。
 *
 * 从 derivedStatus 派生：session 处于 streaming/waiting/working/pending/compacting/retrying
 * 任一态时视为「进行中」。驱动侧栏角标 / 发送位 / 完成提示等「会话活跃」相关 UI。
 *
 * [chat-turn-fold 2026-12-01 裁决] 本全量集合不再供对话流折叠门消费：回合落成即折叠，
 * 后台工作等会话级活跃与「展示哪些块」无关。折叠门改用下方 useTurnInFlight（回合在飞
 * 相位子集），两个信号并存分工。
 *
 * ask-user 关键修复（M3）：message.complete 让 isStreaming false，但 session 仍 waiting
 * （ask-user pending 接入 waiting，T3）→ isSessionActive 保持 true → 对话流不收起。
 * subagent 后台跑（working 态）同理（TC8）。
 *
 * subagent 虚拟 session 特殊处理：虚拟 session 无真实 derivedStatus（JSONL 镜像，无 chat.isActive
 * 等信号，derivedStatus 退化返回 done）。回退到 forceWorking（虚拟 session running 时 true → 进行中）。
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import { isTurnInFlightStatus } from '@taiji/core/domain/chat'
import { useSessionDerivations } from '@/composables/features/chat/useSessionDerivations'
import { isSubagentVirtualId } from '@/stores/subagent'
import type { DerivedStatus } from '@/types'

/** 「对话进行中」的派生态集合（done/stopped/error 为终态，不在此列） */
const SESSION_ACTIVE_STATUSES: ReadonlySet<DerivedStatus> = new Set([
  'streaming',
  'waiting',
  'working',
  'pending',
  'compacting',
  'retrying',
])

/**
 * @param sessionId 当前 panel 绑定的 session id（响应式）
 * @param forceWorking subagent 虚拟 session 的 forceWorking（虚拟 session 回退用）
 */
export function useSessionActive(
  sessionId: Ref<string | null>,
  forceWorking: ComputedRef<boolean>,
): ComputedRef<boolean> {
  const { derivedStatus } = useSessionDerivations()
  return computed(() => {
    const sid = sessionId.value
    if (!sid) return false
    if (isSubagentVirtualId(sid)) return forceWorking.value
    return SESSION_ACTIVE_STATUSES.has(derivedStatus(sid).value)
  })
}

/**
 * useTurnInFlight —— 回合在飞信号（chat-turn-fold 2026-12-01 裁决：对话流折叠门的唯一
 * 会话级输入）。
 *
 * 取值 = derivedStatus ∈ TURN_IN_FLIGHT_STATUSES（streaming/waiting/retrying，core 单点
 * 谓词），即「末位回合尚未完成」的相位子集：后台 subagent/workflow（working）、下一条
 * 已提交空窗（pending）、压缩（compacting）都不再算回合在飞——回合落成即折叠，只剩末位
 * 正文。ask-user / 工具执行等待（waiting）仍算在飞（用户裁决：ask-user 等待不算 turn
 * 完成），自动重试（retrying）同理（答案未交付，避免落成→重试→再展开的闪折）。
 *
 * 消费方式：MessageStream 取值后传 Turn 的 turnInFlight prop，Turn 侧与 turn.isStreaming /
 * isLastTurn 合成 isWorkingTurn（回合级合成，见 Turn.vue 注释）。
 */
export function useTurnInFlight(
  sessionId: Ref<string | null>,
  forceWorking: ComputedRef<boolean>,
): ComputedRef<boolean> {
  const { derivedStatus } = useSessionDerivations()
  return computed(() => {
    const sid = sessionId.value
    if (!sid) return false
    if (isSubagentVirtualId(sid)) return forceWorking.value
    return isTurnInFlightStatus(derivedStatus(sid).value)
  })
}
