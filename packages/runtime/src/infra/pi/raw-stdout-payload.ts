import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'

/** record id 合法字符集：与 createPiSubagentLog 清洗保留字符一致（清洗恒等，不引入字符剥离碰撞）。 */
export const SUBAGENT_RECORD_ID_PATTERN = /^[A-Za-z0-9_-]+$/

export function parseSubagentRawStdoutPayload(details: unknown): SubagentRawStdoutPayload | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const raw = details as Record<string, unknown>
  const subagentId = raw['subagentId']
  if (typeof subagentId !== 'string' || !SUBAGENT_RECORD_ID_PATTERN.test(subagentId)) return undefined
  const lines = raw['lines']
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) return undefined

  const mainSessionId = raw['mainSessionId']
  if (mainSessionId !== undefined && (typeof mainSessionId !== 'string' || mainSessionId === '')) return undefined
  const model = raw['model']
  if (model !== undefined && (typeof model !== 'string' || model === '')) return undefined

  const base: SubagentRawStdoutPayload = { subagentId, lines: lines as string[] }
  if (typeof mainSessionId === 'string') base.mainSessionId = mainSessionId
  if (typeof model === 'string') base.model = model
  // 标记位只认显式 true，其余值（缺省/非布尔）一律视为普通数据帧字段缺省。
  if (raw['degraded'] === true) base.degraded = true
  if (raw['end'] === true) base.end = true
  return base
}
