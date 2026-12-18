import type { ToolCall } from '@taiji/shared'

/** 耗时换算档（<1s 显 ms，≥1s 显秒） */
const MS_PER_SECOND = 1000

/**
 * 工具详情 Sheet 耗时标签的唯一计算点（ToolDetailSheet 与验收探针同读，sheet 内联计算
 * 已抽离——探针经 tsx 直读本文件，不镜像公式）。
 *
 * 双值齐备才产出文本：startTime 或 endTime 任一缺失（旧形态快照、重启后重载等时间事实
 * 丢失路径，ToolCall.startTime 可选化后为合法形态）返回空串，由调用方省略耗时项——
 * 不显示 0、不产 NaN、不判进行中。负差值钳 0（时钟回拨防御，与桌面 formatDuration
 * 调用点同口径）。
 */
export function toolDurationLabel(tool: Pick<ToolCall, 'startTime' | 'endTime'> | null | undefined): string {
  const { startTime, endTime } = tool ?? {}
  if (typeof startTime !== 'number' || typeof endTime !== 'number') return ''
  const ms = Math.max(0, endTime - startTime)
  return ms < MS_PER_SECOND ? `${ms}ms` : `${(ms / MS_PER_SECOND).toFixed(1)}s`
}
