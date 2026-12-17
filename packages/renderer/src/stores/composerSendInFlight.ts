/**
 * composerSendInFlight store —— Composer 发送在途态 per-identity 分区（R2-1）。
 *
 * 为什么按会话身份分区：SubagentTab 等宿主不 keyed 重挂复用同一 Composer 实例（只切
 * props.sessionId）——实例级 isSending 布尔会把 A 的发送在途态泄漏给 B（B 输入区
 * disabled / 发送位 spinner / sendBusy 拦截），A 的回执落定若写当前会话又会误清 B。
 * 状态挂 Pinia store（组件实例之外、createPinia 测试隔离天然复位），键 = sessionId
 * （null = landing 无会话身份）；组件重挂 / 切二级 tab 期间在途态保持（与草稿分区同族）。
 * 写入口必须带发起时捕获的身份（core dispatch 在发送启动时捕获 sessionId，回执落定
 * finally 复位同一身份）；当前会话读经 ComposerSendingPort.current。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { ComposerSendingPort } from '@taiji/core/domain/composer'

export const useComposerSendInFlightStore = defineStore('composerSendInFlight', () => {
  /** 在途身份集合（不可变替换 —— 读方 computed 依赖替换即响应） */
  const inFlight = ref<ReadonlySet<string | null>>(new Set())

  function isSending(sessionId: string | null): boolean {
    return inFlight.value.has(sessionId)
  }

  function setSending(sessionId: string | null, sending: boolean): void {
    const next = new Set(inFlight.value)
    if (sending) next.add(sessionId)
    else next.delete(sessionId)
    inFlight.value = next
  }

  return { isSending, setSending }
})

/** 组装 Composer 发送在途端口（当前会话读 + 按身份写）。 */
export function createComposerSendingPort(currentSessionId: () => string | null): ComposerSendingPort {
  const store = useComposerSendInFlightStore()
  return {
    current: computed(() => store.isSending(currentSessionId())),
    set: (sessionId, sending) => store.setSending(sessionId, sending),
  }
}
