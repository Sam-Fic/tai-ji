// src/runtime/services/session/events-projection-last-turn.ts
//
// [subagent-observability u3 F4 §3.3.6 wire 透传] 轮终回执帧 → Subagent.lastTurn
// 的运行时产出单点（shared 契约字段——renderer 失败红点判据与 SubagentTab lastTurn
// 展示的数据源）。
//
// 独立模块的原因：events-projection.ts 体量已被行数上限护栏顶满（max-lines 520），
// 本函数内联即破线；独立成模块不挤占投影主文件行数预算。只映射事实字段：
// stopReason 只透传引擎原值三态（TURN_TERMINAL_STOP_REASONS：stop/error/aborted）——
// 旧引擎回落写入帧的 completed/failed 派生展示词在此过滤（诚实缺省，不把推断词
// 混进事实字段；渲染侧 legacy 回落判据由 record.stopReason 通道承载）；
// swept 附注不进 wire（失联标注经 record.stopReason 宿主中断族值呈现，§3.3.3⑥）。
// undefined = 无轮终回执帧（从未收尾 / 存量旧流）。

import type { Subagent } from '@taiji/shared'
import { TURN_TERMINAL_STOP_REASONS, type SubagentEventFoldState } from '@zhushanwen/subagent-core'

type TurnTerminalStopReason = NonNullable<NonNullable<Subagent['lastTurn']>['stopReason']>

function isTurnTerminalStopReason(v: string | undefined): v is TurnTerminalStopReason {
  return v !== undefined && TURN_TERMINAL_STOP_REASONS.some((reason) => reason === v)
}

export function resolveSubagentLastTurn(
  turnReceipt: SubagentEventFoldState['turnReceipt'],
): Subagent['lastTurn'] {
  if (turnReceipt === undefined) return undefined
  const { stopReason, failure, promptDisposition, resultSummary, turns, usage, retryAttempts, observations } = turnReceipt
  return {
    ...(isTurnTerminalStopReason(stopReason) ? { stopReason } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(promptDisposition !== undefined ? { promptDisposition } : {}),
    ...(resultSummary !== undefined ? { result: resultSummary } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(retryAttempts !== undefined ? { retryAttempts } : {}),
    ...(observations !== undefined ? { observations } : {}),
  }
}
