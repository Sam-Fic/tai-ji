/**
 * custom details 防御收窄原语（message.ts / notice-custom-types.ts 共用单一源）。
 * 非 Record 形态（null / 原始类型 / 数组）→ null（防御性解析，不信任运行时形状）。
 */
export function asDetailsRecord(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  // as 安全性：上方 typeof + Array.isArray 检查已排除全部非 Record 形态。
  return details as Record<string, unknown>
}
