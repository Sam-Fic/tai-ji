/**
 * useTraceRows —— store 分区 → core TraceRow[] 的共享派生（TraceView / TraceInspector 共用）。
 *
 * 派生链：partition（header/entries/malformed/sessionEnd/leafId）→ mergeTraceLines 归并 →
 * core mapSessionTraceRows（12 kind + context 边界 + 影子化）。分区 mutate 触发重算
 * （增量 append / 全量刷新共享同一派生——「对话与 Trace 视图共享数据」design §3.1 样例 4）。
 *
 * [W4/F18] 增量派生（frontend-incremental-impl Stage 3）：派生器实例由本 composable 闭包
 * 持有（每实例独占，非模块级可变量）——分区增量 append（活跃会话流式期间的高频路径）走
 * 尾部快路径，复用前缀 TraceRow 引用只转换新增行；快路径判据不满足（leafId 跳跃 / 前缀
 * 变化 / 快照整表替换）自动回退全量重算，输出与 mapSessionTraceRows 逐字段等价（等价性
 * 由 core trace-rows 增量单测对拍锁定）。
 */
import { computed } from 'vue'
import type { ComputedRef } from 'vue'
import { createTraceRowsDerivation } from '@taiji/core/domain/session-trace'
import type { TraceRow } from '@taiji/core/domain/session-trace'
import { mergeTraceLines } from './trace-lines'
import { useSessionTrace } from './useSessionTrace'

/** 当前分区（focusedSessionId）的登记清单行派生。未 ready 返回空数组。 */
export function useTraceRows(): ComputedRef<TraceRow[]> {
  const { partition } = useSessionTrace()
  // [W4/F18] 每 composable 实例独占派生器（闭包持上次输入/产物 + 摘要 WeakMap）
  const derivation = createTraceRowsDerivation()
  return computed<TraceRow[]>(() => {
    const p = partition.value
    if (p.status !== 'ready') return []
    return derivation.derive({
      lines: mergeTraceLines(p.header, p.entries, p.malformed),
      sessionEnd: p.sessionEnd,
      leafId: p.leafId ?? undefined,
    })
  })
}
