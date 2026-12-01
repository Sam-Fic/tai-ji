const SEGMENT_FIELDS = ['statMs', 'identityMs', 'readMs', 'parseMs']

/**
 * ms 与四个分段都保留 3 位小数；5 个舍入点各最多 ±0.5µs，
 * 理论最大差 0.0025ms，容差取 0.003ms。
 */
export const TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS = 0.003

export function tailReadSampleSegmentsConsistent(sample) {
  if (!SEGMENT_FIELDS.every((field) => Number.isFinite(sample[field]))) return false
  const segmentedMs = SEGMENT_FIELDS.reduce((sum, field) => sum + sample[field], 0)
  return Math.abs(sample.ms - segmentedMs) <= TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS
}
