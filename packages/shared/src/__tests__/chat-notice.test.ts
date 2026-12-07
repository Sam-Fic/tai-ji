/**
 * chat-notice 契约测试（chat-log T-b2）：notice 帧构造单点 + key 分配两条路径。
 *
 * 覆盖口径：nextNoticeKey 的 secure-context 路径（crypto.randomUUID）与非 secure context
 * 兜底（getRandomValues 手拼 RFC 4122 v4），buildNoticeFrame 的默认 key / 显式 key 与
 * 可选字段取舍（undefined 不入帧）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildNoticeFrame, nextNoticeKey } from '../chat-notice'

afterEach(() => {
  vi.unstubAllGlobals()
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('nextNoticeKey', () => {
  it('secure context：crypto.randomUUID 路径产出 n-<uuid v4>', () => {
    const key = nextNoticeKey()
    expect(key.startsWith('n-')).toBe(true)
    expect(key.slice(2)).toMatch(UUID_RE)
  })

  it('非 secure context：randomUUID 缺失时 getRandomValues 手拼 v4（version/variant 位正确）', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xff)
        return bytes
      },
    })
    // 全 0xff 输入换算出确定形态：第 7 字节低半字节被置 4，第 9 字节高 2 位置 10。
    expect(nextNoticeKey()).toBe('n-ffffffff-ffff-4fff-bfff-ffffffffffff')
  })
})

describe('buildNoticeFrame', () => {
  it('缺省 key：自动分配且可选字段 undefined 不入帧', () => {
    const frame = buildNoticeFrame('sid-1', { kind: 'turn-stopped' })
    expect(frame.type).toBe('message.notice')
    if (frame.type !== 'message.notice') throw new Error('narrowing failed')
    expect(frame.payload.sessionId).toBe('sid-1')
    expect(frame.payload.key).toMatch(/^n-/)
    expect(frame.payload.kind).toBe('turn-stopped')
    expect('text' in frame.payload).toBe(false)
    expect('variant' in frame.payload).toBe(false)
    expect('details' in frame.payload).toBe(false)
    expect('afterOrdinal' in frame.payload).toBe(false)
  })

  it('显式 key + 全部可选字段：text / variant / details / afterOrdinal 原样入帧', () => {
    const frame = buildNoticeFrame(
      'sid-2',
      {
        kind: 'skill',
        text: 'skill loaded',
        variant: 'restored',
        details: { reason: 'reconnect', skills: ['a'] },
        afterOrdinal: 17,
      },
      'n-fixed-key',
    )
    if (frame.type !== 'message.notice') throw new Error('narrowing failed')
    expect(frame.payload).toEqual({
      sessionId: 'sid-2',
      key: 'n-fixed-key',
      kind: 'skill',
      text: 'skill loaded',
      variant: 'restored',
      details: { reason: 'reconnect', skills: ['a'] },
      afterOrdinal: 17,
    })
  })
})
