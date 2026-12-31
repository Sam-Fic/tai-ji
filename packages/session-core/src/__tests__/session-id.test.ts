import { describe, expect, it } from 'vitest'

import { sessionIdFromFileName } from '../session-id.js'
import { normalizeZcodeRowId, ZCODE_ROW_ID_WIDTH } from '../zcode-id.js'

describe('sessionIdFromFileName', () => {
  it('不变量：<timestamp>_<sessionId>.jsonl 取最后一个 _ 之后的尾段', () => {
    expect(sessionIdFromFileName('2026-09-20T12-00-00-000Z_abc12345-6789-4def.jsonl')).toBe('abc12345-6789-4def')
  })

  it('多个下划线时取最后一段（sessionId 含下划线的归一化前形态不误切）', () => {
    expect(sessionIdFromFileName('ts_a_b_c.jsonl')).toBe('c')
  })

  it('无下划线：返回剥后缀全串（uuid 直接作文件名的形态）', () => {
    expect(sessionIdFromFileName('abc12345-def6.jsonl')).toBe('abc12345-def6')
  })

  it('提取不出非空段返回 undefined（空文件名 / 仅后缀 / 尾段为空）', () => {
    expect(sessionIdFromFileName('')).toBeUndefined()
    expect(sessionIdFromFileName('.jsonl')).toBeUndefined()
    expect(sessionIdFromFileName('ts_.jsonl')).toBeUndefined()
  })

  it('剥 .jsonl 及其后任意内容（含 query 形态容错，对齐既有 extractSessionIdFromFilename 语义）', () => {
    expect(sessionIdFromFileName('ts_abc.jsonl.bak')).toBe('abc')
  })
})

describe('normalizeZcodeRowId', () => {
  it('非负整数归一化为固定 8 位零填充小写十六进制', () => {
    expect(ZCODE_ROW_ID_WIDTH).toBe(8)
    expect(normalizeZcodeRowId(1)).toBe('00000001')
    // 设计 D1 最小例子：id '0000000a'
    expect(normalizeZcodeRowId(10)).toBe('0000000a')
    expect(normalizeZcodeRowId(0)).toBe('00000000')
    expect(normalizeZcodeRowId(0xdeadbeef)).toBe('deadbeef')
    expect(normalizeZcodeRowId(0xffff)).toBe('0000ffff')
  })

  it('超 8 位的大 id 不截断（自然扩展位数，保持值可逆）', () => {
    // Number.MAX_SAFE_INTEGER = 0x1fffffffffffff
    expect(normalizeZcodeRowId(Number.MAX_SAFE_INTEGER)).toBe('1fffffffffffff')
  })

  it('负数与非安全整数 fail-fast（RangeError），不产出结构坏 id', () => {
    expect(() => normalizeZcodeRowId(-1)).toThrowError(RangeError)
    expect(() => normalizeZcodeRowId(1.5)).toThrowError(RangeError)
    expect(() => normalizeZcodeRowId(Number.NaN)).toThrowError(RangeError)
  })
})
