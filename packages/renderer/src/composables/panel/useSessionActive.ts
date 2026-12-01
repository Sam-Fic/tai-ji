/**
 * useSessionActive —— session 级「对话进行中」信号（CW wave session-active-ssot T4）。
 *
 * 从 derivedStatus 派生：session 处于非终态（streaming/waiting/working/pending/compacting/
 * retrying，core SESSION_ACTIVE_STATUSES 单点谓词）任一态时视为「进行中」。
 * 实际消费方 = TurnRail 占位（MessageStream 传 TurnRail 的 session-active prop）；其余
 * 「会话活跃」面不经本集合：侧栏角标直读 derivedStatus（SessionList statusOf）、发送位读
 * chatStore.isActive（composer-shell）、完成提示挂 routeInbound message.complete 事件 +
 * useBackgroundWork。
 *
 * [chat-turn-fold 2026-12-01 裁决] 本全量集合不再供对话流折叠门消费：回合落成即折叠，
 * 后台工作等会话级活跃与「展示哪些块」无关。折叠门改用下方 useTurnInFlight（回合在飞
 * 相位子集），两个信号并存分工。
 *
 * [历史] ask-user 关键修复（M3，2026-09）：message.complete 让 isStreaming false，但 session
 * 仍 waiting（ask-user pending 接入 waiting，T3）→ 当时的折叠门靠本信号保持展开。
 * [chat-turn-fold 2026-12-01] 折叠门已改吃 useTurnInFlight——ask-user 保持展开由其
 * waiting 相位承载（语义不变）；「working → 不收起（TC8）」行为已被裁决覆盖退役，
 * working 现仅语义 = 有后台 subagent/workflow，供侧栏角标等会话面消费。
 *
 * subagent 虚拟 session 特殊处理：虚拟 session 无真实 derivedStatus（JSONL 镜像，无 chat.isActive
 * 等信号，derivedStatus 退化返回 done）。回退到 forceWorking（虚拟 session running 时 true → 进行中）。
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import { isSessionActiveStatus, isTurnInFlightStatus } from '@taiji/core/domain/chat'
import { useChatStore } from '@/stores/chat'
import { useSessionDerivations } from '@/composables/features/chat/useSessionDerivations'
import { isSubagentVirtualId } from '@/stores/subagent'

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
    return isSessionActiveStatus(derivedStatus(sid).value)
  })
}

/**
 * useTurnInFlight —— 回合在飞信号（chat-turn-fold 2026-12-01 裁决：对话流折叠门的唯一
 * 会话级输入）。
 *
 * 基线取值 = derivedStatus ∈ TURN_IN_FLIGHT_STATUSES（streaming/waiting/retrying，core 单点
 * 谓词），即「末位回合尚未完成」的相位子集：后台 subagent/workflow（working）、下一条
 * 已提交空窗（pending）、落成后压缩（compacting ∧ turn 空闲/收尾）都不再算回合在飞——回合
 * 落成即折叠，只剩末位正文。ask-user / 工具执行等待（waiting）仍算在飞（用户裁决：
 * ask-user 等待不算 turn 完成），自动重试（retrying）同理（答案未交付，避免落成→重试→
 * 再展开的闪折）。
 *
 * turn 内压缩分支：derivedStatus=compacting 但回合仍在生成档（occupancy turn ∈
 * {dispatching, generating}——threshold 压缩挤在回合生成中途，压缩窗内末位回合尚未落成）
 * → 返回 true 保持展开；压缩窗关闭回合落成（turn=idle）或落成后压缩（手动 /compact 的
 * idle、settling+overflow 的 settling——settling 非生成档，与 composer-shell
 * sendButtonStopTarget 的压缩语义同口径）→ 维持 false 折叠。occupancy 单一读口 = chat
 * store sessionPhase（session.occupancy 帧驱动的权威投影，无本地乐观源——折叠是显示态，
 * 不吃乐观升级）。
 *
 * 消费方式：MessageStream 取值后传 Turn 的 turnInFlight prop，Turn 侧与 turn.isStreaming /
 * isLastTurn 合成 isWorkingTurn（回合级合成，见 Turn.vue 注释）。
 */
export function useTurnInFlight(
  sessionId: Ref<string | null>,
  forceWorking: ComputedRef<boolean>,
): ComputedRef<boolean> {
  const { derivedStatus } = useSessionDerivations()
  const chatStore = useChatStore()
  return computed(() => {
    const sid = sessionId.value
    if (!sid) return false
    if (isSubagentVirtualId(sid)) return forceWorking.value
    const status = derivedStatus(sid).value
    if (isTurnInFlightStatus(status)) return true
    if (status === 'compacting') {
      // turn 内压缩：回合仍在生成档 = 回合未落成，保持展开（否则折叠）
      const turn = chatStore.sessionPhase(sid).turn
      return turn === 'dispatching' || turn === 'generating'
    }
    return false
  })
}
