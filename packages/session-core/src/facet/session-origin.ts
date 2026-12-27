export type SessionOrigin =
  | { kind: 'direct' }
  | { kind: 'agent' }
  | { kind: 'fork'; sourceSessionId?: string }
  | { kind: 'handoff'; sourceSessionId: string }
  | { kind: 'btw' }
  | { kind: 'subagent' }

export interface SessionOriginCodec { // oe-exempt:20261227:framework:persisted origin codec contract (single representation)
  version: 1
  origin: SessionOrigin
}

export interface LegacyOriginFacts { // oe-exempt:20261227:framework:legacy origin input facts contract
  isSubagentSession: boolean
  spawnSource?: 'user' | 'agent'
  parentSession?: string
  handedOffFrom?: string
  surface?: 'sidebar' | 'btw'
}

export interface SessionOriginReadResult { // oe-exempt:20261227:framework:facet read result contract (future slices consume)
  origin: SessionOrigin
  source: 'meta' | 'fallback'
  backfill: SessionOriginCodec | null
}

export class InvalidSessionOriginMetaError extends Error {
  readonly code = 'session_origin_meta_corrupt' as const
  constructor(message = 'session meta.json origin is invalid') {
    super(message)
    this.name = 'InvalidSessionOriginMetaError'
  }
}

export function parseSessionOrigin(_value: unknown): SessionOrigin | null {
  throw new Error('not implemented')
}

export function encodeSessionOrigin(_origin: SessionOrigin): SessionOriginCodec {
  throw new Error('not implemented')
}

export function deriveLegacyOrigin(_facts: LegacyOriginFacts): SessionOrigin {
  throw new Error('not implemented')
}

export function readSessionOrigin(_meta: unknown, _legacy: LegacyOriginFacts): SessionOriginReadResult {
  throw new Error('not implemented')
}

export function applyOriginBackfill(
  _meta: Record<string, unknown>,
  _codec: SessionOriginCodec,
): Record<string, unknown> {
  throw new Error('not implemented')
}
