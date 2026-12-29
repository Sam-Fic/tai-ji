/**
 * SessionTopology 只读派生（收窄版）：只派生 fork 与 workflowCall。
 *
 * 旧 spawn 类关系（agent / subagent 派发边）与 handoff 均不产关系（managed create 归 Session.origin，
 * 委派归 Subagent；handoff 是 origin 形态不构成拓扑边）。
 * 端点缺失时关系保留并标 dangling:true；按 (kind, from.key, to.key) 去重。
 */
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

type TopologySession = TopologyInput['sessions'][number]

function endpointOf(session: TopologySession | undefined, fallbackKey: string): SessionEndpoint {
  const kind = session?.transcript?.kind
  if (kind === 'zcode') return { role: 'engine', harness: 'zcode', key: session!.id }
  return { role: 'managed', harness: 'pi', key: session?.id ?? fallbackKey }
}

/** 关系去重键（(kind, from.key, to.key) 三元组）。 */
function relationKeyOf(relation: SessionRelation): string {
  return `${relation.kind}|${relation.from.key}|${relation.to.key}`
}

/** 关系登记（(kind, from, to) 去重；重复登记仅降级补 dangling 标记，不重复出边）。 */
function pushRelation(out: SessionRelation[], seen: Set<string>, relation: SessionRelation): void {
  const key = relationKeyOf(relation)
  const existing = out.find((r) => relationKeyOf(r) === key)
  if (existing !== undefined) {
    if (relation.dangling === true) existing.dangling = true
    return
  }
  if (seen.has(key)) return
  seen.add(key)
  out.push(relation)
}

/** fork 边派生：origin.kind === 'fork' 且 sourceSessionId 可解析（空 / 非串跳过）。 */
function deriveForkRelations(
  input: TopologyInput,
  byId: Map<string, TopologySession>,
  out: SessionRelation[],
  seen: Set<string>,
): void {
  for (const session of input.sessions) {
    if (session.origin.kind !== 'fork') continue
    const sourceId = session.origin.sourceSessionId
    if (typeof sourceId !== 'string' || sourceId.length === 0) continue
    const source = byId.get(sourceId)
    const dangling = source === undefined || !source.exists || !session.exists
    pushRelation(out, seen, {
      kind: 'fork',
      from: endpointOf(source, sourceId),
      to: endpointOf(session, session.id),
      ...(dangling ? { dangling: true as const } : {}),
    })
  }
}

/** workflowCall 边派生：workflowRuns[].steps[].subagentId 经 subagents 映射到 sessionId。 */
function deriveWorkflowCallRelations(
  input: TopologyInput,
  byId: Map<string, TopologySession>,
  out: SessionRelation[],
  seen: Set<string>,
): void {
  for (const run of input.workflowRuns) {
    const fromSession = byId.get(run.mainSessionId)
    for (const step of run.steps) {
      if (step.subagentId === undefined) continue
      const sub = input.subagents.find((s) => s.subagentId === step.subagentId)
      if (sub === undefined) continue
      const toSession = byId.get(sub.sessionId)
      const dangling =
        fromSession === undefined || !fromSession.exists || toSession === undefined || !toSession.exists
      pushRelation(out, seen, {
        kind: 'workflowCall',
        from: endpointOf(fromSession, run.mainSessionId),
        to: endpointOf(toSession, sub.sessionId),
        ...(dangling ? { dangling: true as const } : {}),
      })
    }
  }
}

export function deriveSessionRelations(input: TopologyInput): SessionRelation[] {
  const byId = new Map(input.sessions.map((s) => [s.id, s]))
  const seen = new Set<string>()
  const out: SessionRelation[] = []
  deriveForkRelations(input, byId, out, seen)
  deriveWorkflowCallRelations(input, byId, out, seen)
  return out
}
