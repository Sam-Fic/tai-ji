import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'




export function parseSubagentRawStdoutPayload(details: unknown): SubagentRawStdoutPayload | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const raw = details as Record<string, unknown>
  const subagentId = raw['subagentId']
  if (typeof subagentId !== 'string' || subagentId.length === 0) return undefined
  const lines = raw['lines']
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) return undefined
  // degraded 标记帧（lines 恒空）：只认显式 true，其余值（缺省/非布尔）一律视为数据帧。
  const degraded = raw['degraded']
  return degraded === true ? { subagentId, lines: lines as string[], degraded: true } : { subagentId, lines: lines as string[] }
}
