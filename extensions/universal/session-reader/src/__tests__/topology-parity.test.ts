/**
 * trellis-case:case-r5-topo-02
 *
 * SessionTopology 对拍（真实旧生产派生）：
 * - fork：session-reader `buildFamilyIndex`（header.parentSession 反查父 sid）+ `resolveFamily().parents`；
 * - workflowCall：`extractWorkflowRunCallIds`（run log 事件流）+ subagent 记录 `mainSessionId`。
 *
 * 差异规则（显式入断言）：
 * - 旧派生对无法解析的端点**不产边**；新派生对同一事实产 `dangling:true` 边。
 * - 对拍断言 = 新派生中非 dangling 边集合 ≡ 旧生产派生边集合，且 dangling 边 = 旧派生丢弃的端点集。
 *
 * fixture 约束：同一会话同时具备 `parentSession` header 与 `origin.kind === 'fork'`
 * （两源不同源，必须成对一致）；全部 endpoint `exists: true`（旧派生无存在性概念）。
 */
import { describe, expect, it } from 'vitest'
import type { Entry, TopologyInput } from '@zhushanwen/session-core'
import { deriveSessionRelations } from '@zhushanwen/session-core'
import { buildFamilyIndex, resolveFamily } from '../core/family.js'
import { extractWorkflowRunCallIds } from '../discovery/workflows.js'

type SessionFixture = {
  id: string
  parentId?: string
  origin: TopologyInput['sessions'][number]['origin']
}

const SESSIONS: SessionFixture[] = [
  { id: 'sess-main', origin: { kind: 'direct' } },
  { id: 'sess-fork-a', parentId: 'sess-main', origin: { kind: 'fork', sourceSessionId: 'sess-main' } },
  { id: 'sess-fork-deep', parentId: 'sess-fork-a', origin: { kind: 'fork', sourceSessionId: 'sess-fork-a' } },
  // 孤儿 fork：parentSession 指向未扫描到的父 → 旧生产丢弃，新派生 dangling:true
  { id: 'sess-fork-orphan', parentId: 'sess-gone', origin: { kind: 'fork', sourceSessionId: 'sess-gone' } },
  { id: 'sess-sub-1', origin: { kind: 'subagent' } },
  { id: 'sess-sub-2', origin: { kind: 'subagent' } },
]

const HEADERS: Entry[] = SESSIONS.map((s) => ({
  type: 'session',
  id: s.id,
  parentId: null,
  cwd: `/proj/${s.id}`,
  ...(s.parentId !== undefined ? { parentSession: `/sessions/${s.parentId}.jsonl` } : {}),
}))

/** workflow run log 事件流（step.bound / step.settled 混排；坏行存在也要容忍）。 */
const RUN_LOGS: Array<{ runId: string; mainSessionId: string; content: string }> = [
  {
    runId: 'wf-1',
    mainSessionId: 'sess-main',
    content: [
      JSON.stringify({ type: 'step.bound', stepIndex: 0, subagentId: 'sa-1' }),
      JSON.stringify({ type: 'step.bound', stepIndex: 1, subagentId: 'sa-2' }),
      'not json {',
      JSON.stringify({ type: 'step.settled', stepIndex: 1, subagentId: 'sa-2' }),
    ].join('\n'),
  },
  // 第二个 run：含未登记成员 sa-unknown（无可解析 session → 旧派生无 session 可指，新派生不产边）
  {
    runId: 'wf-2',
    mainSessionId: 'sess-main',
    content: [
      JSON.stringify({ type: 'step.bound', stepIndex: 0, subagentId: 'sa-1' }),
      JSON.stringify({ type: 'step.bound', stepIndex: 1, subagentId: 'sa-unknown' }),
    ].join('\n'),
  },
]

const SUBAGENT_TO_SESSION: ReadonlyArray<{ subagentId: string; sessionId: string; mainSessionId: string; parentRunId: string; stepIndex: number }> = [
  { subagentId: 'sa-1', sessionId: 'sess-sub-1', mainSessionId: 'sess-main', parentRunId: 'wf-1', stepIndex: 0 },
  { subagentId: 'sa-2', sessionId: 'sess-sub-2', mainSessionId: 'sess-main', parentRunId: 'wf-1', stepIndex: 1 },
]

function topologyInput(): TopologyInput {
  return {
    sessions: SESSIONS.map((s) => ({
      id: s.id,
      origin: s.origin,
      transcript: { kind: 'pi' as const },
      exists: true,
    })),
    workflowRuns: RUN_LOGS.map((run) => ({
      runId: run.runId,
      mainSessionId: run.mainSessionId,
      steps: extractWorkflowRunCallIds(run.content).map((subagentId, stepIndex) => ({ stepIndex, subagentId })),
    })),
    subagents: SUBAGENT_TO_SESSION.map((s) => ({ ...s })),
  }
}

type PlainEdge = {
  kind: 'fork' | 'workflowCall'
  fromId: string
  toId: string
}

/** 旧生产派生（session-reader 真实实现）：family fork 链 + run log calls。 */
function oldProductionEdges(): PlainEdge[] {
  const index = buildFamilyIndex(HEADERS, [], new Map())
  const edges: PlainEdge[] = []
  for (const [parentSid, children] of index.childrenOf) {
    for (const child of children) {
      // 父链一致性锚：resolveFamily(parents) 的首位即 childrenOf 的 key
      expect(resolveFamily(child.sessionId, index).parents[0]?.sessionId).toBe(parentSid)
      edges.push({ kind: 'fork', fromId: parentSid, toId: child.sessionId })
    }
  }
  for (const run of RUN_LOGS) {
    for (const callId of extractWorkflowRunCallIds(run.content)) {
      const sub = SUBAGENT_TO_SESSION.find((s) => s.subagentId === callId)
      if (sub === undefined) continue
      edges.push({ kind: 'workflowCall', fromId: run.mainSessionId, toId: sub.sessionId })
    }
  }
  const seen = new Set<string>()
  return edges.filter((e) => {
    const key = `${e.kind}|${e.fromId}|${e.toId}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const keyOf = (e: PlainEdge): string => `${e.kind}|${e.fromId}|${e.toId}`

describe('case-r5-topo-02: deriveSessionRelations ≡ 真实旧生产派生（session-reader）', () => {
  it('非 dangling 边集合 ≡ 旧生产派生（fork 父链 + workflowCall run log calls）', () => {
    const next = deriveSessionRelations(topologyInput())
    const resolved = next
      .filter((r) => r.dangling !== true)
      .map((r) => ({ kind: r.kind, fromId: r.from.key, toId: r.to.key }))
    expect(resolved.map(keyOf).sort()).toEqual(oldProductionEdges().map(keyOf).sort())
    // 字面锚定：main → fork-a → fork-deep 两条 fork + 两条 workflowCall（sa-1 → sub-1 / sa-2 → sub-2）
    expect(resolved.map(keyOf).sort()).toEqual(
      [
        'fork|sess-main|sess-fork-a',
        'fork|sess-fork-a|sess-fork-deep',
        'workflowCall|sess-main|sess-sub-1',
        'workflowCall|sess-main|sess-sub-2',
      ].sort(),
    )
  })

  it('旧派生丢弃的不可解析端点 → 新派生 dangling 边（仅此一类）', () => {
    const next = deriveSessionRelations(topologyInput())
    const dangling = next
      .filter((r) => r.dangling === true)
      .map((r) => ({ kind: r.kind, fromId: r.from.key, toId: r.to.key }))
    expect(dangling).toEqual([{ kind: 'fork', fromId: 'sess-gone', toId: 'sess-fork-orphan' }])
    // 旧生产确实丢弃了该端点（childrenOf 无此子边）
    expect(oldProductionEdges().some((e) => e.toId === 'sess-fork-orphan')).toBe(false)
  })

  it('无第三类关系（不产 agentSpawn / subagentSpawn / handoff）', () => {
    const next = deriveSessionRelations(topologyInput())
    expect(next.every((r) => r.kind === 'fork' || r.kind === 'workflowCall')).toBe(true)
  })
})
