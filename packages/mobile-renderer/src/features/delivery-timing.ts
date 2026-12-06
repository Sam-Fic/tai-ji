/**
 * delivery-timing —— 投递时机意图记忆（G6，spec §10.12/§11.4）。
 *
 * timing 是用户意图（steer/followUp），lane 是 runtime 派生——壳层只存意图、不判定 lane。
 * 单选默认 steer；发送后不清除选择（下次继续沿用，直到用户切换）；切换只改变下一次
 * 发送的 timing，不改在途条目（在途条目 timing 由 runtime session.delivery 帧承载）。
 *
 * per-session 分区走 ADR-0049 工厂（useSessionScopedState），切会话恢复目标会话的意图。
 */
import { computed, type Ref } from 'vue'
import { useSessionScopedState } from '@taiji/core/foundation/use-session-scoped-state'

export type DeliveryTiming = 'steer' | 'followUp'

export function useDeliveryTiming(sessionIdRef: Ref<string>) {
  const scoped = useSessionScopedState(
    // null 归一：无活跃会话时读默认值（工厂 null-sid 契约）
    computed(() => sessionIdRef.value ?? null),
    () => 'steer' as DeliveryTiming,
  )
  /** 当前会话的 timing 意图（只读；切换经 setTiming——工厂写通道 updateFor 单点） */
  const timing = computed<DeliveryTiming>(() => scoped.current.value)
  function setTiming(next: DeliveryTiming): void {
    scoped.update((cur) => {
      return next satisfies DeliveryTiming ?? cur
    })
  }
  return { timing, setTiming }
}
