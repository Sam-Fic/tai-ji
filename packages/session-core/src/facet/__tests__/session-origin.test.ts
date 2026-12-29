/** trellis-case:case-a-origin-01 */
import { describe, expect, it } from 'vitest'
import {
  applyOriginBackfill,
  buildManagedSessionFacet,
  buildSubagentSessionFacet,
  classifySessionOriginEnvelope,
  deriveLegacyOrigin,
  encodeSessionOrigin,
  InvalidSessionOriginMetaError,
  parseSessionOrigin,
  readSessionOrigin,
  type LegacyOriginFacts,
  type SessionOrigin,
} from '../../index.js'

const EMPTY: LegacyOriginFacts = { isSubagentSession: false }

describe('case-a-origin-01: origin codec / fallback 优先级 / SessionFacet', () => {
  it('六类 legacy fixture 与现行来源拼装结论一致', () => {
    expect(deriveLegacyOrigin({ isSubagentSession: true })).toEqual({ kind: 'subagent' })
    expect(deriveLegacyOrigin({ isSubagentSession: false, handedOffFrom: 's-hand' })).toEqual({
      kind: 'handoff',
      sourceSessionId: 's-hand',
    })
    expect(deriveLegacyOrigin({ isSubagentSession: false, parentSession: 's-parent' })).toEqual({
      kind: 'fork',
      sourceSessionId: 's-parent',
    })
    expect(deriveLegacyOrigin({ isSubagentSession: false, spawnSource: 'agent' })).toEqual({ kind: 'agent' })
    expect(deriveLegacyOrigin({ isSubagentSession: false, surface: 'btw' })).toEqual({ kind: 'btw' })
    expect(deriveLegacyOrigin(EMPTY)).toEqual({ kind: 'direct' })
  })

  it('fallback 固定优先级（唯一序）', () => {
    // subagent 最高，压过所有其它线索
    expect(
      deriveLegacyOrigin({
        isSubagentSession: true,
        handedOffFrom: 'h',
        parentSession: 'p',
        spawnSource: 'agent',
        surface: 'btw',
      }),
    ).toEqual({ kind: 'subagent' })
    // handoff > fork > agent > btw
    expect(
      deriveLegacyOrigin({ isSubagentSession: false, handedOffFrom: 'h', parentSession: 'p', spawnSource: 'agent', surface: 'btw' }),
    ).toEqual({ kind: 'handoff', sourceSessionId: 'h' })
    expect(
      deriveLegacyOrigin({ isSubagentSession: false, parentSession: 'p', spawnSource: 'agent', surface: 'btw' }),
    ).toEqual({ kind: 'fork', sourceSessionId: 'p' })
    expect(deriveLegacyOrigin({ isSubagentSession: false, spawnSource: 'agent', surface: 'btw' })).toEqual({ kind: 'agent' })
    expect(deriveLegacyOrigin({ isSubagentSession: false, surface: 'btw' })).toEqual({ kind: 'btw' })
  })

  it('encode / parse 六类往返；非法值 parse 返回 null', () => {
    const origins: SessionOrigin[] = [
      { kind: 'direct' },
      { kind: 'agent' },
      { kind: 'fork' },
      { kind: 'fork', sourceSessionId: 's-1' },
      { kind: 'handoff', sourceSessionId: 's-2' },
      { kind: 'btw' },
      { kind: 'subagent' },
    ]
    for (const origin of origins) {
      const codec = encodeSessionOrigin(origin)
      expect(codec).toEqual({ version: 1, origin })
      expect(parseSessionOrigin(codec)).toEqual(origin)
    }
    expect(parseSessionOrigin(null)).toBeNull()
    expect(parseSessionOrigin({ version: 2, origin: { kind: 'direct' } })).toBeNull()
    expect(parseSessionOrigin({ version: 1, origin: { kind: 'unknown' } })).toBeNull()
    expect(parseSessionOrigin({ version: 1, origin: { kind: 'handoff' } })).toBeNull()
    expect(parseSessionOrigin({ version: 1, origin: { kind: 'handoff', sourceSessionId: '' } })).toBeNull()
    expect(parseSessionOrigin({ version: 1, origin: { kind: 'fork', sourceSessionId: 3 } })).toBeNull()
  })

  it('meta.origin 在场时旧字段变化不改变 origin（旧字段不参与判型）', () => {
    const meta = { origin: encodeSessionOrigin({ kind: 'btw' }) }
    const a = readSessionOrigin(meta, { isSubagentSession: false, parentSession: 'p', spawnSource: 'agent' })
    const b = readSessionOrigin(meta, { isSubagentSession: true, handedOffFrom: 'h', surface: 'sidebar' })
    expect(a.origin).toEqual({ kind: 'btw' })
    expect(b.origin).toEqual({ kind: 'btw' })
    expect(a.source).toBe('meta')
    expect(a.backfill).toBeNull()
  })

  it('meta.origin 非法 → InvalidSessionOriginMetaError（fail-visible，不 fallback）', () => {
    let caught: unknown
    try {
      readSessionOrigin({ origin: { version: 1, origin: { kind: 'bogus' } } }, EMPTY)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(InvalidSessionOriginMetaError)
    expect((caught as InvalidSessionOriginMetaError).code).toBe('session_origin_meta_corrupt')
  })

  it('未知 schema 版本（version 非 1）→ 降级 fallback 且不回填（不覆写未知版本封套）', () => {
    const result = readSessionOrigin(
      { origin: { version: 2, origin: { kind: 'direct' } } },
      { isSubagentSession: false, spawnSource: 'agent' },
    )
    expect(result.origin).toEqual({ kind: 'agent' })
    expect(result.source).toBe('fallback')
    expect(result.backfill).toBeNull()
  })

  it('缺键走 fallback 并生成 backfill 计划；applyOriginBackfill 幂等且不覆盖已有 origin', () => {
    const result = readSessionOrigin({}, { isSubagentSession: false, parentSession: 'p-1' })
    expect(result.source).toBe('fallback')
    expect(result.origin).toEqual({ kind: 'fork', sourceSessionId: 'p-1' })
    expect(result.backfill).toEqual({ version: 1, origin: { kind: 'fork', sourceSessionId: 'p-1' } })

    const meta = { foo: 'bar' }
    const backfilled = applyOriginBackfill(meta, result.backfill!)
    expect(backfilled).toEqual({ foo: 'bar', origin: { version: 1, origin: { kind: 'fork', sourceSessionId: 'p-1' } } })
    // 已有 origin 原样返回（不覆盖）
    const existing = { origin: encodeSessionOrigin({ kind: 'direct' }), keep: 1 }
    expect(applyOriginBackfill(existing, encodeSessionOrigin({ kind: 'btw' }))).toBe(existing)
  })

  it('封套分类器（读写两侧共用判据）：合法 v1 / 未知版本 opaque / 真损坏 corrupt', () => {
    expect(classifySessionOriginEnvelope(encodeSessionOrigin({ kind: 'direct' }))).toBe('v1')
    expect(classifySessionOriginEnvelope({ version: 2, origin: { kind: 'direct' } })).toBe('opaque')
    expect(classifySessionOriginEnvelope({ version: 2 })).toBe('opaque')
    // 真损坏：未携数字版本 / 版本 1 但内部非法 / 非对象
    expect(classifySessionOriginEnvelope({ version: 1, origin: { kind: 'bogus' } })).toBe('corrupt')
    expect(classifySessionOriginEnvelope({ origin: { kind: 'direct' } })).toBe('corrupt')
    expect(classifySessionOriginEnvelope(null)).toBe('corrupt')
    // 读侧与分类器同判：opaque → fallback，corrupt → 抛错
    expect(readSessionOrigin({ origin: { version: 3 } }, EMPTY).source).toBe('fallback')
    expect(() => readSessionOrigin({ origin: { version: 1, origin: { kind: 'bogus' } } }, EMPTY)).toThrow(
      InvalidSessionOriginMetaError,
    )
  })

  it('managed 与 subagent 产出同一 SessionFacet 形状；origin.subagent 无 subagentId；subagentRef 单向映射', () => {
    const managed = buildManagedSessionFacet({
      id: 'sess-m',
      label: '主会话',
      cwd: '/ws',
      createdAt: 100,
      meta: {},
      legacy: { isSubagentSession: false, spawnSource: 'agent' },
      transcript: { kind: 'pi', sessionFile: '/tmp/x.jsonl' },
      activity: { turn: false, compacting: false, bash: false, handingOff: false },
    })
    expect(managed.kind).toBe('managed')
    expect(managed.origin).toEqual({ kind: 'agent' })
    expect(managed.originSource).toBe('fallback')
    expect(managed.id).toBe('sess-m')

    const sub = buildSubagentSessionFacet({
      subagentId: 'sa-1',
      mainSessionId: 'sess-m',
      parentSubagentId: 'sa-0',
      sessionId: 'sess-sub',
      label: '子代理',
      createdAt: 200,
      transcript: { kind: 'pi', sessionFile: '/tmp/sub.jsonl' },
      meta: {},
    })
    expect(sub.kind).toBe('subagent')
    expect(sub.origin).toEqual({ kind: 'subagent' })
    expect(Object.keys(sub.origin)).toEqual(['kind'])
    expect('subagentId' in sub.origin).toBe(false)
    expect(sub.subagentRef).toEqual({ subagentId: 'sa-1', mainSessionId: 'sess-m', parentSubagentId: 'sa-0' })
    // 单向映射：id = Subagent.sessionId，不反写 origin
    expect(sub.id).toBe('sess-sub')
    // 形状同一：managed 与 subagent 的必选字段集合相同
    const shape = (facet: typeof managed | typeof sub) =>
      Object.keys(facet)
        .filter((k) => ['id', 'kind', 'origin', 'originSource', 'transcript'].includes(k))
        .sort()
    expect(shape(sub)).toEqual(shape(managed))
  })

  it('subagent facet 遇非法 meta.origin → fail-visible；合法 meta.origin → source meta', () => {
    const ok = buildSubagentSessionFacet({
      subagentId: 'sa-2',
      mainSessionId: 'sess-m',
      sessionId: 'sess-sub-2',
      meta: { origin: encodeSessionOrigin({ kind: 'subagent' }) },
    })
    expect(ok.originSource).toBe('meta')
    expect(() =>
      buildSubagentSessionFacet({
        subagentId: 'sa-3',
        mainSessionId: 'sess-m',
        sessionId: 'sess-sub-3',
        meta: { origin: { version: 1, origin: { kind: 'nope' } } },
      }),
    ).toThrow(InvalidSessionOriginMetaError)
  })
})
