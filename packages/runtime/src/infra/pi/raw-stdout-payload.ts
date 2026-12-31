import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'

/** record id 合法字符集：与 createPiSubagentLog 清洗保留字符一致（清洗恒等，不引入字符剥离碰撞）。 */
export const SUBAGENT_RECORD_ID_PATTERN = /^[A-Za-z0-9_-]+$/

type PlainRecord = Record<string, unknown>

function asPlainRecord(details: unknown): PlainRecord | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  return details as PlainRecord
}

/** 必填 record id：string 且过字符集白名单才合法。 */
function readRecordId(raw: PlainRecord): string | undefined {
  const id = raw['subagentId']
  if (typeof id !== 'string' || !SUBAGENT_RECORD_ID_PATTERN.test(id)) return undefined
  return id
}

function readStringArray(raw: PlainRecord): string[] | undefined {
  const lines = raw['lines']
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) return undefined
  return lines as string[]
}

/** 可选非空字符串字段：缺省 → { ok: true }；在场但非 string 或空串 → { ok: false }。 */
function readOptionalString(raw: PlainRecord, key: string): { ok: true; value?: string } | { ok: false } {
  const v = raw[key]
  if (v === undefined) return { ok: true }
  if (typeof v !== 'string' || v === '') return { ok: false }
  return { ok: true, value: v }
}

export function parseSubagentRawStdoutPayload(details: unknown): SubagentRawStdoutPayload | undefined {
  const raw = asPlainRecord(details)
  if (raw === undefined) return undefined
  const subagentId = readRecordId(raw)
  if (subagentId === undefined) return undefined
  const lines = readStringArray(raw)
  if (lines === undefined) return undefined
  const mainSessionId = readOptionalString(raw, 'mainSessionId')
  if (!mainSessionId.ok) return undefined
  const model = readOptionalString(raw, 'model')
  if (!model.ok) return undefined

  const base: SubagentRawStdoutPayload = { subagentId, lines }
  if (mainSessionId.value !== undefined) base.mainSessionId = mainSessionId.value
  if (model.value !== undefined) base.model = model.value
  // 标记位只认显式 true，其余值（缺省/非布尔）一律视为普通数据帧字段缺省。
  if (raw['degraded'] === true) base.degraded = true
  if (raw['end'] === true) base.end = true
  return base
}
