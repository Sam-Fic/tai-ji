import type { LegacyOriginFacts, SessionOrigin } from './session-origin.js'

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

export function buildManagedSessionFacet(_input: ManagedSessionFacetInput): SessionFacet {
  throw new Error('not implemented')
}

export function buildSubagentSessionFacet(_input: SubagentSessionFacetInput): SessionFacet {
  throw new Error('not implemented')
}
