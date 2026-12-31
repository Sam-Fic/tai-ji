/**
 * 统一 SessionFacet 读视图（managed 与 subagent 产出同一形状）。
 *
 * 读侧规格自加字段（用户已裁决 PR-1 um-3「允许」，不落盘）：
 * - kind：读侧来源区分（managed 列表 vs subagent 记录）；
 * - originSource：读侧溯源（是否走存量 fallback）；
 * - subagentRef：Subagent.sessionId 单向映射的读侧投影（不反写 origin）。
 */
import { readSessionOrigin, type LegacyOriginFacts, type SessionOrigin } from './session-origin.js'

export type SessionTranscriptRef =
  | { kind: 'pi'; sessionFile?: string }
  | { kind: 'zcode'; engineSessionRef: string }
  | null

export interface SessionOccupancy { // oe-exempt:20261227:framework:session activity read projection contract
  turn: boolean
  compacting: boolean
  bash: boolean
  handingOff: boolean
}

export interface SessionFacet { // oe-exempt:20261227:framework:unified read facet view contract (future slices consume)
  id: string
  kind: 'managed' | 'subagent'
  origin: SessionOrigin
  originSource: 'meta' | 'fallback'
  label?: string
  cwd?: string
  createdAt?: number
  transcript?: SessionTranscriptRef
  subagentRef?: { subagentId: string; mainSessionId: string; parentSubagentId?: string }
  activity?: SessionOccupancy
}

export interface ManagedSessionFacetInput { // oe-exempt:20261227:framework:managed facet builder input contract
  id: string
  label?: string
  cwd?: string
  createdAt?: number
  meta: unknown
  legacy: LegacyOriginFacts
  transcript?: SessionTranscriptRef
  activity?: SessionOccupancy
}

export interface SubagentSessionFacetInput { // oe-exempt:20261227:framework:subagent facet builder input contract
  subagentId: string
  mainSessionId: string
  parentSubagentId?: string
  sessionId: string
  label?: string
  createdAt?: number
  transcript?: SessionTranscriptRef
  meta?: unknown
}

export function buildManagedSessionFacet(input: ManagedSessionFacetInput): SessionFacet {
  const read = readSessionOrigin(input.meta, input.legacy)
  return {
    id: input.id,
    kind: 'managed',
    origin: read.origin,
    originSource: read.source,
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    ...(input.transcript !== undefined ? { transcript: input.transcript } : {}),
    ...(input.activity !== undefined ? { activity: input.activity } : {}),
  }
}

export function buildSubagentSessionFacet(input: SubagentSessionFacetInput): SessionFacet {
  // 子代理会话的 origin 恒为 subagent（不变量）；meta 在场且含非法 origin 时 fail-visible
  const read = readSessionOrigin(input.meta ?? {}, { isSubagentSession: true })
  const origin: SessionOrigin = { kind: 'subagent' }
  return {
    id: input.sessionId,
    kind: 'subagent',
    origin,
    originSource: read.source,
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    ...(input.transcript !== undefined ? { transcript: input.transcript } : {}),
    subagentRef: {
      subagentId: input.subagentId,
      mainSessionId: input.mainSessionId,
      ...(input.parentSubagentId !== undefined ? { parentSubagentId: input.parentSubagentId } : {}),
    },
  }
}

/**
 * 侧栏归属唯一谓词：managed 且 origin 非 btw。子代理（sa-）不进主侧栏；
 * active / 磁盘扫描两条路径共用本谓词（由 origin 单源派生 surface）。
 */
export function sessionBelongsToSidebar(facet: Pick<SessionFacet, 'kind' | 'origin'>): boolean {
  return facet.kind === 'managed' && facet.origin.kind !== 'btw'
}
