/** trellis-case:case-r2-03 */
import { describe, expect, it } from 'vitest'
import {
  deriveCreateOrigin,
  encodeSessionOrigin,
  parseSessionOrigin,
  sessionBelongsToSidebar,
  type SessionOrigin,
} from '../../index.js'

describe('case-r2-03: deriveCreateOrigin / sessionBelongsToSidebar / codec 往返', () => {
  it('五类创建路径矩阵 + 优先级 btw > handoff > fork > agent > direct', () => {
    expect(deriveCreateOrigin({})).toEqual({ kind: 'direct' })
    expect(deriveCreateOrigin({ spawnSource: 'user' })).toEqual({ kind: 'direct' })
    expect(deriveCreateOrigin({ spawnSource: 'agent' })).toEqual({ kind: 'agent' })
    expect(deriveCreateOrigin({ forkSourceSessionId: 's-src' })).toEqual({ kind: 'fork', sourceSessionId: 's-src' })
    expect(deriveCreateOrigin({ handoffSourceSessionId: 's-hand' })).toEqual({ kind: 'handoff', sourceSessionId: 's-hand' })
    expect(deriveCreateOrigin({ btw: true })).toEqual({ kind: 'btw' })
    // 同时给出多个事实时唯一序：btw 压过 handoff/fork/agent
    expect(
      deriveCreateOrigin({ btw: true, handoffSourceSessionId: 'h', forkSourceSessionId: 'f', spawnSource: 'agent' }),
    ).toEqual({ kind: 'btw' })
    expect(
      deriveCreateOrigin({ handoffSourceSessionId: 'h', forkSourceSessionId: 'f', spawnSource: 'agent' }),
    ).toEqual({ kind: 'handoff', sourceSessionId: 'h' })
    expect(deriveCreateOrigin({ forkSourceSessionId: 'f', spawnSource: 'agent' })).toEqual({
      kind: 'fork',
      sourceSessionId: 'f',
    })
  })

  it('handoff 入参空串 → 显式抛错（不得静默降级成 direct）', () => {
    expect(() => deriveCreateOrigin({ handoffSourceSessionId: '' })).toThrow()
  })

  it('sessionBelongsToSidebar：managed 非 btw 为 true；managed btw 与 subagent 为 false', () => {
    for (const origin of [
      { kind: 'direct' },
      { kind: 'agent' },
      { kind: 'fork' },
      { kind: 'handoff', sourceSessionId: 's' },
    ] as SessionOrigin[]) {
      expect(sessionBelongsToSidebar({ kind: 'managed', origin })).toBe(true)
    }
    expect(sessionBelongsToSidebar({ kind: 'managed', origin: { kind: 'btw' } })).toBe(false)
    expect(sessionBelongsToSidebar({ kind: 'subagent', origin: { kind: 'subagent' } })).toBe(false)
  })

  it('编码往返：五类 origin 经 encode/parse 相等', () => {
    const origins: SessionOrigin[] = [
      { kind: 'direct' },
      { kind: 'agent' },
      { kind: 'fork', sourceSessionId: 's-fork' },
      { kind: 'handoff', sourceSessionId: 's-hand' },
      { kind: 'btw' },
    ]
    for (const o of origins) {
      expect(parseSessionOrigin(encodeSessionOrigin(o))).toEqual(o)
    }
  })
})
