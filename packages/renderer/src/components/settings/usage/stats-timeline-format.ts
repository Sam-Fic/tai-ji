/**
 * 单模型特征趋势卡的数值格式化（按特征单位选择口径，单位单源 = core MODEL_TIMELINE_FEATURE_UNITS）。
 */
import {
  MODEL_TIMELINE_FEATURE_UNITS,
  fmtBehaviorPct,
  fmtBehaviorRatio,
  fmtChars,
  fmtDuration,
  fmtInt,
  fmtIntCompact,
  fmtTokens,
  type ModelTimelineFeature,
} from '@taiji/core'

const COST_DECIMALS = 2
const AXIS_DECIMALS = 2
const COMPACT_THRESHOLD = 1000

/** 特征值 → 原始单位展示串；null（不可知）显示 —。 */
export function fmtTimelineValue(feature: ModelTimelineFeature, value: number | null): string {
  if (value === null) return '—'
  switch (MODEL_TIMELINE_FEATURE_UNITS[feature]) {
    case 'count': return fmtInt(value)
    case 'duration': return fmtDuration(value)
    case 'tokens': return fmtTokens(value)
    case 'chars': return fmtChars(value)
    case 'percent': return fmtBehaviorPct(value, 1)
    case 'ratio': return fmtBehaviorRatio(value)
    case 'cost': return `$${value.toFixed(COST_DECIMALS)}`
  }
}

/** y 轴刻度：归一化模式显示百分比，原始模式紧凑数值（小于 1000 保留最多 2 位小数）。 */
export function fmtTimelineAxis(value: number, normalized: boolean): string {
  if (normalized) return `${Math.round(value)}%`
  if (!Number.isFinite(value) || value === 0) return '0'
  if (Math.abs(value) >= COMPACT_THRESHOLD) return fmtIntCompact(value)
  return String(Number(value.toFixed(AXIS_DECIMALS)))
}
