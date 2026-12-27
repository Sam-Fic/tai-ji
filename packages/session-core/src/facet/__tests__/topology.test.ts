/** trellis-case:case-a-topo-01 */
import { describe, expect, it } from 'vitest'
import { deriveSessionRelations, type TopologyInput } from '../../index.js'

const baseInput: TopologyInput = {
  sessions: [
    { id: 'main', origin: { kind: 'direct' }, transcript: { kind: 'pi', sessionFile: '/m.jsonl' }, exists: true },
    { id: 'fork-1', origin: { kind: 'fork', sourceSessionId: 'main' }, transcript: { kind: 'pi' }, exists: true },
    { id: 'sub-1', origin: { kind: 'subagent' }, transcript: { kind: 'pi' }, exists: true },
    { id: 'agent-1', origin: { kind: 'agent' }, transcript: { kind: 'pi' }, exists: true },
    { id: 'handoff-1', origin: { kind: 'handoff', sourceSessionId: 'main' }, transcript: { kind: 'pi' }, exists: true },
  ],
  workflowRuns: [
    { runId: 'wf-1', mainSessionId: 'main', steps: [{ stepIndex: 0, subagentId: 'sa-1' }, { stepIndex: 1 }] },
  ],
  subagents: [
    { subagentId: 'sa-1', sessionId: 'sub-1', mainSessionId: 'main', parentRunId: 'wf-1', stepIndex: 0 },
    { subagentId: 'sa-2', sessionId: 'agent-1', mainSessionId: 'main' },
  ],
}

describe('case-a-topo-01: deriveSessionRelations 只派生 fork / workflowCall', () => {
  it('字面期望表：fork / workflowCall 边逐值（真实旧生产对拍 = session-reader topology-parity.test.ts）', () => {
    expect(deriveSessionRelations(baseInput)).toEqual([
      {
        kind: 'fork',
        from: { role: 'managed', harness: 'pi', key: 'main' },
        to: { role: 'managed', harness: 'pi', key: 'fork-1' },
      },
      {
        kind: 'workflowCall',
        from: { role: 'managed', harness: 'pi', key: 'main' },
        to: { role: 'managed', harness: 'pi', key: 'sub-1' },
      },
    ])
  })

  it('不产 agentSpawn / subagentSpawn；handoff 不产关系', () => {
    const rel = deriveSessionRelations(baseInput)
    expect(rel.every((r) => r.kind === 'fork' || r.kind === 'workflowCall')).toBe(true)
    expect(rel.some((r) => r.to.key === 'agent-1')).toBe(false)
    expect(rel.some((r) => r.kind === 'handoff' as unknown)).toBe(false)
    expect(rel.some((r) => r.to.key === 'handoff-1')).toBe(false)
  })

  it('fork / workflowCall 内容正确', () => {
    const rel = deriveSessionRelations(baseInput)
    expect(rel).toContainEqual({
      kind: 'fork',
      from: { role: 'managed', harness: 'pi', key: 'main' },
      to: { role: 'managed', harness: 'pi', key: 'fork-1' },
    })
    expect(rel).toContainEqual({
      kind: 'workflowCall',
      from: { role: 'managed', harness: 'pi', key: 'main' },
      to: { role: 'managed', harness: 'pi', key: 'sub-1' },
    })
  })

  it('端点缺失 → dangling:true（fork 源缺失 / workflow 目标缺失）', () => {
    const input: TopologyInput = {
      sessions: [
        { id: 'fork-x', origin: { kind: 'fork', sourceSessionId: 'gone' }, transcript: { kind: 'pi' }, exists: true },
        { id: 'sub-x', origin: { kind: 'subagent' }, transcript: { kind: 'pi' }, exists: false },
      ],
      workflowRuns: [{ runId: 'wf-x', mainSessionId: 'main-missing', steps: [{ stepIndex: 0, subagentId: 'sa-x' }] }],
      subagents: [{ subagentId: 'sa-x', sessionId: 'sub-x', mainSessionId: 'main-missing' }],
    }
    const rel = deriveSessionRelations(input)
    const fork = rel.find((r) => r.kind === 'fork')
    expect(fork?.dangling).toBe(true)
    const call = rel.find((r) => r.kind === 'workflowCall')
    expect(call?.dangling).toBe(true)
  })

  it('重复关系去重（同 kind/from/to 只留一条）', () => {
    const input: TopologyInput = {
      sessions: baseInput.sessions,
      workflowRuns: [
        { runId: 'wf-1', mainSessionId: 'main', steps: [{ stepIndex: 0, subagentId: 'sa-1' }, { stepIndex: 1, subagentId: 'sa-1' }] },
        { runId: 'wf-2', mainSessionId: 'main', steps: [{ stepIndex: 0, subagentId: 'sa-1' }] },
      ],
      subagents: baseInput.subagents,
    }
    const rel = deriveSessionRelations(input)
    const calls = rel.filter((r) => r.kind === 'workflowCall')
    expect(calls).toHaveLength(1)
  })

  it('zcode harness 端点可表达', () => {
    const input: TopologyInput = {
      sessions: [
        { id: 'z-main', origin: { kind: 'direct' }, transcript: { kind: 'zcode', engineSessionRef: 'z-1' }, exists: true },
        { id: 'z-fork', origin: { kind: 'fork', sourceSessionId: 'z-main' }, transcript: { kind: 'zcode', engineSessionRef: 'z-2' }, exists: true },
      ],
      workflowRuns: [],
      subagents: [],
    }
    const rel = deriveSessionRelations(input)
    expect(rel).toEqual([
      {
        kind: 'fork',
        from: { role: 'engine', harness: 'zcode', key: 'z-main' },
        to: { role: 'engine', harness: 'zcode', key: 'z-fork' },
      },
    ])
  })
})
