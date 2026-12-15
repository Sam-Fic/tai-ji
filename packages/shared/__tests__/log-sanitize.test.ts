/**
 * sanitizeLogValue 本体单测（prune-attacks card04 P4-2 / wave3 P5-6 单源）。
 *
 * 不变量：换行 / C0 控制字符（含 U+2028/U+2029 行分隔符）→ 空格，一条日志恒占一行。
 * 单源实体在 packages/shared/src/log-sanitize.ts，runtime / renderer 同口径消费。
 *
 * 运行：cd packages/shared && npx vitest run __tests__/log-sanitize.test.ts
 */
import { describe, it, expect } from 'vitest'
import { sanitizeLogValue } from '../src/log-sanitize'

describe('sanitizeLogValue：换行 / 控制字符压平', () => {
  it('\\r \\n \\u2028 \\u2029 与 C0 控制字符 → 空格；普通字符保留', () => {
    expect(sanitizeLogValue('a\nb\rc\u2028d\u2029e\u0000f')).toBe('a b c d e f')
    expect(sanitizeLogValue('/repo/path with space/a.ts')).toBe('/repo/path with space/a.ts')
  })
})
