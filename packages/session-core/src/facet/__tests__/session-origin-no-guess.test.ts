/** trellis-case:case-r2-05 */
import { describe, expect, it } from 'vitest'
import {
  buildManagedSessionFacet,
  buildSubagentSessionFacet,
  deriveLegacyOrigin,
  encodeSessionOrigin,
  readSessionOrigin,
  type SessionOrigin,
} from '../../index.js'

describe('case-r2-05: 存量兼容与「不猜」契约', () => {
  it('无 handedOffFrom / 无 surface 事实时 deriveLegacyOrigin 永不产出 handoff/btw', () => {
    const factsMatrix = [
      { isSubagentSession: false },
      { isSubagentSession: false, spawnSource: 'user' as const },
      { isSubagentSession: false, spawnSource: 'agent' as const },
      { isSubagentSession: false, parentSession: 's-parent' },
      { isSubagentSession: false, parentSession: 's-parent', spawnSource: 'agent' as const },
    ]
    for (const facts of factsMatrix) {
      const origin = deriveLegacyOrigin(facts)
      expect(origin.kind).not.toBe('handoff')
      expect(origin.kind).not.toBe('btw')
    }
  })

  it('有事实时正常产出 handoff / btw', () => {
    expect(deriveLegacyOrigin({ isSubagentSession: false, handedOffFrom: 's-src' })).toEqual({
      kind: 'handoff',
      sourceSessionId: 's-src',
    })
    expect(deriveLegacyOrigin({ isSubagentSession: false, surface: 'btw' })).toEqual({ kind: 'btw' })
  })

  it('readSessionOrigin：meta.origin 在场时改旧事实字段不改变 origin/source', () => {
    const meta = { origin: encodeSessionOrigin({ kind: 'handoff', sourceSessionId: 's-meta' }) }
    const base = readSessionOrigin(meta, { isSubagentSession: false })
    expect(base.origin).toEqual({ kind: 'handoff', sourceSessionId: 's-meta' })
    expect(base.source).toBe('meta')
    const altered = readSessionOrigin(meta, {
      isSubagentSession: true,
      handedOffFrom: 'other',
      parentSession: 'p',
      spawnSource: 'agent',
      surface: 'btw',
    })
    expect(altered.origin).toEqual(base.origin)
    expect(altered.source).toBe('meta')
  })

  it('buildManagedSessionFacet 与 buildSubagentSessionFacet 同形；subagent origin 无 subagentId 且单向', () => {
    const managed = buildManagedSessionFacet({
      id: 's-main',
      meta: { origin: encodeSessionOrigin({ kind: 'direct' }) },
      legacy: { isSubagentSession: false },
    })
    const sub1 = buildSubagentSessionFacet({
      subagentId: 'sa-1',
      mainSessionId: 's-main',
      sessionId: 's-sub-1',
      meta: {},
    })
    const sub2 = buildSubagentSessionFacet({
      subagentId: 'sa-1',
      mainSessionId: 's-main',
      sessionId: 's-sub-2',
      meta: {},
    })
    // 同形：subagent 除 subagentRef 外与 managed 字段集合一致
    expect(Object.keys(managed).sort()).toEqual(['id', 'kind', 'origin', 'originSource'])
    expect(Object.keys(sub1).filter((k) => k !== 'subagentRef').sort()).toEqual(['id', 'kind', 'origin', 'originSource'])
    expect(sub1.kind).toBe('subagent')
    expect(sub1.id).toBe('s-sub-1')
    expect(sub1.origin).toEqual({ kind: 'subagent' })
    expect(Object.prototype.hasOwnProperty.call(sub1.origin, 'subagentId')).toBe(false)
    expect(sub1.subagentRef?.subagentId).toBe('sa-1')
    // 改 sessionId 不改 origin（单向：Subagent.sessionId → Session.id）
    const originA: SessionOrigin = sub1.origin
    expect(sub2.origin).toEqual(originA)
    expect(sub2.origin).toEqual({ kind: 'subagent' })
  })
})
