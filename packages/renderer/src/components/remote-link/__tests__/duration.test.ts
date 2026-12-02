/**
 * fmtDuration 纯函数分段断言（remote-link 状态条双时长行的时长格式化）。
 * 运行：cd packages/renderer && npx vitest run src/components/remote-link/__tests__/duration.test.ts
 */
import { describe, expect, it } from 'vitest'
import { fmtDuration } from '../duration.js'

describe('fmtDuration（秒 → 中文时长串）', () => {
  it('秒段（<60）：纯秒', () => {
    expect(fmtDuration(0)).toBe('0 秒')
    expect(fmtDuration(5)).toBe('5 秒')
    expect(fmtDuration(59)).toBe('59 秒')
  })

  it('分秒段（60–3599）：m 分 s 秒', () => {
    expect(fmtDuration(60)).toBe('1 分 0 秒')
    expect(fmtDuration(75)).toBe('1 分 15 秒')
    expect(fmtDuration(3599)).toBe('59 分 59 秒')
  })

  it('小时段（≥3600）：h 小时 m 分（秒截断）', () => {
    expect(fmtDuration(3600)).toBe('1 小时 0 分')
    expect(fmtDuration(3661)).toBe('1 小时 1 分')
    expect(fmtDuration(7320)).toBe('2 小时 2 分')
  })

  it('负数与小数归一到非负整数秒', () => {
    expect(fmtDuration(-3)).toBe('0 秒')
    expect(fmtDuration(90.7)).toBe('1 分 30 秒')
  })
})
