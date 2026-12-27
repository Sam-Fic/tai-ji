import type { SessionOrigin } from './session-origin.js'
import type { SessionTranscriptRef } from './session.js'

export interface SessionEndpoint { // oe-exempt:20261227:framework:topology read endpoint value contract
  role: 'managed' | 'engine'
  harness: 'pi' | 'zcode'
  key: string
}

export type SessionRelationKind = 'fork' | 'workflowCall'

export interface SessionRelation { // oe-exempt:20261227:framework:topology read relation value contract
  kind: SessionRelationKind
  from: SessionEndpoint
  to: SessionEndpoint
  dangling?: true
}

export interface TopologyInput { // oe-exempt:20261227:framework:topology derive input contract
  sessions: ReadonlyArray<{
    id: string
    origin: SessionOrigin
    transcript?: SessionTranscriptRef
    exists: boolean
  }>
  workflowRuns: ReadonlyArray<{
    runId: string
    mainSessionId: string
    steps: ReadonlyArray<{ stepIndex: number; subagentId?: string }>
  }>
  subagents: ReadonlyArray<{
    subagentId: string
    sessionId: string
    mainSessionId: string
    parentRunId?: string
    stepIndex?: number
  }>
}

export function deriveSessionRelations(_input: TopologyInput): SessionRelation[] {
  throw new Error('not implemented')
}
