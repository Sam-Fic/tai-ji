import { describe, expect, it } from 'vitest'
import { parseBgNotifyDetails, parseManagedSessionNotify, parseWorkflowResultNotify } from '../message'

const bg = { id: 'a', status: 'closed', agent: 'x', startedAt: 1, closedReason: 'gc' }

describe('schema-driven notification consumers', () => {
  it('keeps legacy enums, optional-field leniency and deterministic property order', () => {
    const parsed = parseBgNotifyDetails({ notifyId: 'n', round: 1, outcome: 'completed', closedReason: 'gc', endedAt: 2, agent: 'x', status: 'done', id: 'a', startedAt: 1, unknown: true })
    expect(parsed).toEqual({ id: 'a', status: 'done', agent: 'x', startedAt: 1, endedAt: 2, closedReason: 'gc', outcome: 'completed', round: 1, notifyId: 'n' })
    expect(Object.keys(parsed!)).toEqual(['id', 'status', 'agent', 'startedAt', 'endedAt', 'closedReason', 'outcome', 'round', 'notifyId'])
    expect(parseBgNotifyDetails({ ...bg, endedAt: 'bad' })).toEqual(bg)
    const current = parseBgNotifyDetails({ ...bg, sessionFile: '/tmp/session.jsonl', epoch: 2, totalRounds: 3, lastRoundStopReason: 'stop' })
    expect(current).toMatchObject({ sessionFile: '/tmp/session.jsonl', epoch: 2, totalRounds: 3, lastRoundStopReason: 'stop' })
    expect(parseBgNotifyDetails({ ...bg, status: 'paused' })).toBeNull()
    expect(parseBgNotifyDetails({ ...bg, id: '' })).toBeNull()
  })

  it('filters invalid batch members without rejecting valid members', () => {
    expect(parseBgNotifyDetails({ batch: true, items: [bg, { ...bg, id: '' }, { ...bg, id: 'b' }] })).toEqual({ batch: true, items: [bg, { ...bg, id: 'b' }] })
  })

  it('keeps workflow legacy reason fallback and managed status fallback', () => {
    expect(parseWorkflowResultNotify({ runId: 'r', reason: 'future', __gui__: {} })).toEqual({ runId: 'r', outcome: 'neutral' })
    expect(parseManagedSessionNotify({ notifyId: 'n', status: 'completed' })).toEqual({ notifyId: 'n', outcome: 'success' })
    expect(parseManagedSessionNotify({ notifyId: '', status: 'completed' })).toBeNull()
  })
})
