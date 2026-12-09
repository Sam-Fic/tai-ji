/**
 * delivery-timing —— 投递时机意图记忆（G6，spec §10.12/§11.4）。
 *
 * timing 是用户意图（steer/followUp），lane 是 runtime 内核派生（B1 wire 透传 after-run）——
 * 壳层只存意图、不判定 lane。单选默认 steer；发送后不清除选择（跨浮层收起/重开沿用）。
 *
 * 存储形态 = 模块级 Map（per-session 键）：消费点跨组件（Composer 收起态 + InputOverlay
 * 浮层态两处 TimingMenu）——ADR-0049 工厂是 per-instance 分区（每调用独立 Map），跨组件
 * 共享场景会分裂状态（浮层改、收起态读不到）；sessionsQuery 模块级 ref「跨挂载存活」
 * 同款先例。会话删除清理尚未挂点（S2-Q12 登记：timing 值随会话生命周期极短，挂点接入时一并处理——当前注释与代码一致的如实声明）。
 */
import { ref, type Ref } from 'vue'
type TimingRef = Ref<DeliveryTiming>

export type DeliveryTiming = 'steer' | 'followUp'

// @data-owner #120 —— 投递时机意图分区（主表 #120；TimingMenu 菜单选择单点写）
const timings = new Map<string, DeliveryTiming>()

/** 响应式读数（per-session ref 缓存——Map 写入时同步 ref，消费方 computed 链响应） */
// 响应式镜像（同 #120 条目——消费方 computed 链响应源）
// @data-owner #120 —— 响应式镜像（同条目第二容器——消费方 computed 链响应源）
const reactiveTimings = new Map<string, TimingRef>()

function timingRefOf(sid: string): TimingRef {
  const r = reactiveTimings.get(sid)
  if (!r) {
    const created = ref<DeliveryTiming>(timings.get(sid) ?? 'steer')
    reactiveTimings.set(sid, created)
    return created
  }
  return r
}

export function useDeliveryTiming(sessionIdRef: Ref<string>) {
  const current = computed<DeliveryTiming>(() => timingRefOf(sessionIdRef.value).value)
  function setTiming(next: DeliveryTiming): void {
    timings.set(sessionIdRef.value, next)
    timingRefOf(sessionIdRef.value).value = next
  }
  return { timing: current, setTiming }
}

import { computed } from 'vue'
