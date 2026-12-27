// src/__tests__/parsing.test.ts
//
// schedule 解析/推算纯函数测试（duration/interval + cron 双路径 + property 不变量）。
//
// cron.test.ts 与 property.test.ts 已并入本文件（test-growth cpuSeconds 棘轮，
// 2026-12-14）：三者同源 import '../parsing.js'、零 mock，隔离环境按文件建立，
// 逐文件装载成本 ≈ 0.2s CPU，同源用例零改动合并即回收该成本。
// 用例名（describe/it）保持原样，便于按名字回溯来源文件。
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  computeNextCronRunAt,
  computeNextCronRuns,
  computeNextRunAt,
  computeNextRuns,
  formatDuration,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  normalizeCronExpression,
  parseDuration,
  parseSchedule,
} from '../parsing.js'

describe('parseDuration', () => {
  it('parses seconds', () => {
    expect(parseDuration('5s')).toBe(5000)
    expect(parseDuration('30sec')).toBe(30_000)
    expect(parseDuration('1second')).toBe(1000)
    expect(parseDuration('2seconds')).toBe(2000)
  })

  it('parses minutes', () => {
    expect(parseDuration('5m')).toBe(300_000)
    expect(parseDuration('30min')).toBe(1_800_000)
    expect(parseDuration('1minute')).toBe(60_000)
    expect(parseDuration('2minutes')).toBe(120_000)
  })

  it('parses hours', () => {
    expect(parseDuration('2h')).toBe(7_200_000)
    expect(parseDuration('1hr')).toBe(3_600_000)
    expect(parseDuration('1hour')).toBe(3_600_000)
    expect(parseDuration('3hours')).toBe(10_800_000)
  })

  it('parses days', () => {
    expect(parseDuration('1d')).toBe(86_400_000)
    expect(parseDuration('7days')).toBe(604_800_000)
  })

  it('returns undefined for invalid input', () => {
    expect(parseDuration('invalid')).toBeUndefined()
    expect(parseDuration('')).toBeUndefined()
    expect(parseDuration('5x')).toBeUndefined()
    expect(parseDuration('abc5m')).toBeUndefined()
  })

  it('accepts zero value', () => {
    expect(parseDuration('0s')).toBe(0)
  })

  it('returns undefined for bare number without unit', () => {
    expect(parseDuration('5')).toBeUndefined()
  })

  it('trims leading/trailing whitespace', () => {
    expect(parseDuration('  5m  ')).toBe(300_000)
  })

  it('accepts uppercase units (case-insensitive)', () => {
    expect(parseDuration('5M')).toBe(300_000)
    expect(parseDuration('5H')).toBe(18_000_000)
  })
})

describe('formatDuration', () => {
  it('formats milliseconds to readable string', () => {
    expect(formatDuration(300_000)).toBe('5m')
    expect(formatDuration(7_200_000)).toBe('2h')
    expect(formatDuration(86_400_000)).toBe('1d')
  })

  it('uses largest unit possible', () => {
    expect(formatDuration(3_600_000)).toBe('1h')
    expect(formatDuration(60_000)).toBe('1m')
    expect(formatDuration(1000)).toBe('1s')
  })

  it('handles edge cases', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(-1000)).toBe('0s')
  })
})

describe('normalizeCronExpression', () => {
  it('prepends seconds field for 5-field cron', () => {
    expect(normalizeCronExpression('*/10 * * * *')).toBe('0 */10 * * * *')
  })

  it('keeps 6-field cron as-is', () => {
    expect(normalizeCronExpression('0 */10 * * * *')).toBe('0 */10 * * * *')
  })

  it('returns undefined for invalid field count', () => {
    expect(normalizeCronExpression('* * *')).toBeUndefined()
    expect(normalizeCronExpression('')).toBeUndefined()
  })
})

describe('parseSchedule', () => {
  it('parses duration to interval mode', async () => {
    const result = await parseSchedule('5m')
    expect(result).toEqual({ mode: 'interval', intervalMs: 300_000 })
  })

  it('returns undefined for invalid duration', async () => {
    const result = await parseSchedule('invalid')
    expect(result).toBeUndefined()
  })

  it('returns undefined for empty input', async () => {
    const result = await parseSchedule('')
    expect(result).toBeUndefined()
  })

  // cron 分支：含空格的输入走 cron 解析（computeNextCronRunAt 验证有效性）
  it('parses valid cron expression to cron mode', async () => {
    const result = await parseSchedule('0 9 * * 1-5')
    expect(result).toBeDefined()
    expect(result!.mode).toBe('cron')
  })

  it('returns undefined for invalid cron with spaces', async () => {
    const result = await parseSchedule('not a valid cron')
    expect(result).toBeUndefined()
  })
})

describe('computeNextRunAt', () => {
  it('interval 模式 → from + intervalMs（精确相等）', async () => {
    const from = Date.now()
    const next = await computeNextRunAt({ mode: 'interval', intervalMs: 60_000 }, from)
    expect(next).toBe(from + 60_000)
  })

  it('interval 模式 from 缺省用当前时间', async () => {
    const before = Date.now()
    const next = await computeNextRunAt({ mode: 'interval', intervalMs: 60_000 })
    expect(next!).toBeGreaterThanOrEqual(before + 60_000)
  })

  it('cron 有效 → 返回未来时间戳（> from）', async () => {
    const from = Date.now()
    const next = await computeNextRunAt({ mode: 'cron', cronExpression: '*/10 * * * *' }, from)
    expect(next).not.toBeUndefined()
    expect(next!).toBeGreaterThan(from)
  })

  it('cron 无效 → undefined', async () => {
    const next = await computeNextRunAt({ mode: 'cron', cronExpression: 'invalid * *' }, Date.now())
    expect(next).toBeUndefined()
  })

  // ── croner startAt 语义回归（2026-09 探针钉住，croner 9.1.0 实测）──
  // 探针证据：nextRun() 无参调用时 startAt 参与推算（croner _next 内「基准早于
  // startAt 则抬到 startAt 再找命中」）。若未来 croner 升级改变该语义（startAt 沦为
  // 纯调度约束、不参与 nextRun 推算），本用例红灯 = 登记风险「from 传了但没用」成真
  it('from 在未来且命中落在 (now, from) 区间 → 返回严格 > from（startAt 参与推算）', () => {
    const now = Date.now()
    const from = now + MS_PER_HOUR
    // 命中构造在 now+30min（今天该墙钟时刻 ∈ (now, from)）：startAt 生效 → 下次命中
    // 在明天同刻（> from）；startAt 失效 → 返回今天的该命中（< from），断言即红
    const hit = new Date(now + 30 * MS_PER_MINUTE)
    const expr = `${hit.getMinutes()} ${hit.getHours()} * * *`
    const next = computeNextCronRunAt(expr, from)
    expect(next).toBeDefined()
    expect(next!).toBeGreaterThan(from)
  })

  // 现状语义锚点：once-cron（无年份）目标已过 → croner 顺延到下一次同 (分时日月)。
  // 「已过输入」的拦截责任在表单层（TUI timeValid / GUI onceTimeValid，持完整含
  // 年份时刻可精确判定）——解析层不拦：无年份表达式上「已过目标顺延」与「用户
  // 故意选明年日期」同分布，本层无法区分
  it('once-cron 目标已过 → 返回下一次同 (分时日月)（不返回已过时刻）', () => {
    const now = new Date()
    const past = new Date(now.getTime() - MS_PER_HOUR) // 1 小时前：目标已过
    const expr = `${past.getMinutes()} ${past.getHours()} ${past.getDate()} ${past.getMonth() + 1} *`
    const next = computeNextCronRunAt(expr, now.getTime())
    expect(next).toBeDefined()
    const nextDate = new Date(next!)
    // 严格未来 + 同 (分时日月)：一般 = 明年同刻；目标在跨年边界（如 12/31 且 now
    // 在 1 月）= 今年年底——两者都是合法的「下一次同刻」，年份不作硬断言
    expect(nextDate.getTime()).toBeGreaterThan(now.getTime())
    expect(nextDate.getMonth()).toBe(past.getMonth())
    expect(nextDate.getDate()).toBe(past.getDate())
    expect(nextDate.getHours()).toBe(past.getHours())
    expect(nextDate.getMinutes()).toBe(past.getMinutes())
  })
})

describe('computeNextRuns', () => {
  it('computes interval runs', async () => {
    const from = Date.now()
    const spec = { mode: 'interval' as const, intervalMs: 60_000 }
    const runs = await computeNextRuns(spec, from, 3)

    expect(runs).toHaveLength(3)
    expect(runs[0]).toBe(from + 60_000)
    expect(runs[1]).toBe(from + 120_000)
    expect(runs[2]).toBe(from + 180_000)
  })

  it('defaults to 5 runs', async () => {
    const spec = { mode: 'interval' as const, intervalMs: 60_000 }
    const runs = await computeNextRuns(spec)
    expect(runs).toHaveLength(5)
  })

  // cron 分支：computeNextRuns 委托 computeNextCronRuns
  it('computes cron runs (delegates to croner)', async () => {
    const from = Date.now()
    const spec = { mode: 'cron' as const, cronExpression: '*/10 * * * *' }
    const runs = await computeNextRuns(spec, from, 3)
    expect(runs).toHaveLength(3)
    // cron runs 严格递增且都晚于 from
    expect(runs[0]).toBeGreaterThan(from)
    expect(runs[0]).toBeLessThan(runs[1]!)
    expect(runs[1]).toBeLessThan(runs[2]!)
  })
})

// ═══════════════════════════════════════════════════════
// 并入自 cron.test.ts（test-growth cpuSeconds 棘轮，2026-12-14）
// cron 相关导出：computeNextCronRunAt / computeNextCronRuns / parseSchedule(cron) /
// computeNextRuns(cron)。croner 是 dependencies + 静态 import（ext-simplify-08 D2），
// 解析链同步化，cron 路径真实执行（无需 mock）。
// ═══════════════════════════════════════════════════════

describe('computeNextCronRunAt', () => {
  it('返回有效时间戳（> Date.now()）', async () => {
    const now = Date.now()
    const next = await computeNextCronRunAt('*/10 * * * *')
    expect(next).not.toBeUndefined()
    expect(next!).toBeGreaterThan(now)
  })

  it('非法表达式返回 undefined', async () => {
    const next = await computeNextCronRunAt('invalid expr')
    expect(next).toBeUndefined()
  })
})

describe('computeNextCronRuns', () => {
  it('返回 count 个递增时间戳', async () => {
    const from = Date.now()
    const runs = await computeNextCronRuns('*/10 * * * *', from, 3)
    expect(runs).toHaveLength(3)
    // 严格递增
    expect(runs[0]).toBeLessThan(runs[1]!)
    expect(runs[1]).toBeLessThan(runs[2]!)
    // 第一个应晚于 from
    expect(runs[0]).toBeGreaterThan(from)
  })

  it('每两次执行间隔约 10 分钟（600000ms ± 容差）', async () => {
    const from = Date.now()
    const runs = await computeNextCronRuns('*/10 * * * *', from, 3)
    const gap1 = runs[1]! - runs[0]!
    const gap2 = runs[2]! - runs[1]!
    // 10 分钟 = 600000ms，允许 ±2s 容差（cron 表达式按分钟边界对齐，间隔精确 10min）
    expect(gap1).toBeGreaterThanOrEqual(600000 - 2000)
    expect(gap1).toBeLessThanOrEqual(600000 + 2000)
    expect(gap2).toBeGreaterThanOrEqual(600000 - 2000)
    expect(gap2).toBeLessThanOrEqual(600000 + 2000)
  })
})

describe('parseSchedule (cron 分支)', () => {
  it('5 字段 cron 表达式补秒字段', async () => {
    const result = await parseSchedule('*/10 * * * *')
    expect(result).toEqual({ mode: 'cron', cronExpression: '0 */10 * * * *' })
  })

  it('工作日 9 点 cron 表达式返回 cron mode', async () => {
    const result = await parseSchedule('0 9 * * 1-5')
    expect(result).toBeDefined()
    expect(result!.mode).toBe('cron')
    expect(result!).toEqual({ mode: 'cron', cronExpression: '0 0 9 * * 1-5' })
  })

  it('含空格但非法的表达式返回 undefined', async () => {
    const result = await parseSchedule('invalid cron expr here')
    expect(result).toBeUndefined()
  })

  it('非法分钟值（99）返回 undefined（croner 拒绝）', async () => {
    const result = await parseSchedule('99 * * * *')
    expect(result).toBeUndefined()
  })
})

describe('normalizeCronExpression', () => {
  it('6 字段 cron 原样返回', () => {
    expect(normalizeCronExpression('0 9 * * 1-5 0')).toBe('0 9 * * 1-5 0')
  })

  it('2 字段返回 undefined', () => {
    expect(normalizeCronExpression('0 9')).toBeUndefined()
  })
})

describe('computeNextRuns (cron mode)', () => {
  it('返回 count 个递增时间戳', async () => {
    const from = Date.now()
    const spec = { mode: 'cron' as const, cronExpression: '*/10 * * * *' }
    const runs = await computeNextRuns(spec, from, 2)
    expect(runs).toHaveLength(2)
    expect(runs[0]).toBeLessThan(runs[1]!)
    expect(runs[0]).toBeGreaterThan(from)
  })
})

// ═══════════════════════════════════════════════════════
// 并入自 property.test.ts（test-growth cpuSeconds 棘轮，2026-12-14）
// ═══════════════════════════════════════════════════════

/**
 * property-based 测试（fast-check）：纯函数不变量回归保护。
 *
 * 生成器范围契约（与 m3-design C1 一致）：
 * - intervalMs ∈ [1, 86_400_000]（1ms..1d，贴近 parseDuration 现实域）
 * - from ∈ [0, 2^48]（from + intervalMs*count ≈ 2.8e14 << 2^53，无 Number 溢出）
 * - count ∈ [1, 10]
 *
 * 不变量边界（C3）：
 * - formatDuration↔parseDuration round-trip 恒等仅对「精确域」成立
 *   （ms % 1000 === 0 且 ms >= 1000，s 分支整除保证）；
 * - 全域只断言输出可解析且 >= 0（Math.round 兜底会破坏非整除域恒等，禁止断言恒等）。
 */

describe('property: computeNextRunAt interval 精确不变量', () => {
  it('恒等于 from + intervalMs 且 > from', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 86_400_000 }),
        fc.integer({ min: 0, max: 2 ** 48 }),
        async (intervalMs, from) => {
          const r = await computeNextRunAt({ mode: 'interval', intervalMs }, from)
          expect(r).toBe(from + intervalMs)
          expect(r!).toBeGreaterThan(from)
        },
      ),
    )
  })
})

describe('property: computeNextRuns interval 等间隔递增', () => {
  it('长度 === count、严格递增、等间隔、runs[0] 与 computeNextRunAt 一致', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 86_400_000 }),
        fc.integer({ min: 0, max: 2 ** 48 }),
        fc.integer({ min: 1, max: 10 }),
        async (intervalMs, from, count) => {
          const runs = await computeNextRuns({ mode: 'interval', intervalMs }, from, count)
          expect(runs).toHaveLength(count)
          for (let i = 0; i < count; i++) {
            expect(runs[i]).toBe(from + intervalMs * (i + 1))
            if (i > 0) expect(runs[i]!).toBeGreaterThan(runs[i - 1]!)
          }
          // 两入口同源不变量：runs[0] 必须与单次计算入口一致
          const single = await computeNextRunAt({ mode: 'interval', intervalMs }, from)
          expect(runs[0]).toBe(single)
        },
      ),
    )
  })
})

// ── TC4 grammar 生成：duration 单位表（与 parsing.ts DURATION_MULTIPLIERS 语义一致） ──

const UNITS = ['s', 'sec', 'second', 'seconds', 'm', 'min', 'minute', 'minutes', 'h', 'hr', 'hour', 'hours', 'd', 'day', 'days']
const UNIT_VARIANTS = [...UNITS, ...UNITS.map(u => u.toUpperCase()), 'Sec', 'MIN', 'Hours', 'Day']

const MULTIPLIERS: Record<string, number> = {
  s: 1000, sec: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
}

describe('property: parseDuration/parseSchedule round-trip', () => {
  it('合法 duration（value×unit grammar 生成）恒精确解析且 parseSchedule 恒 interval mode', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          value: fc.integer({ min: 0, max: 1_000_000 }),
          unit: fc.constantFrom(...UNIT_VARIANTS),
        }),
        async ({ value, unit }) => {
          const text = `${value}${unit}`
          const expectedMs = value * MULTIPLIERS[unit.toLowerCase()]!
          expect(parseDuration(text)).toBe(expectedMs)

          // 无空格字符串 → 恒走 duration 分支 → interval mode + 同一 intervalMs
          const parsed = await parseSchedule(text)
          expect(parsed).toBeDefined()
          expect(parsed!).toEqual({ mode: 'interval', intervalMs: expectedMs })
        },
      ),
    )
  })

  it('非法输入（裸数字/未知单位/空串/负值/小数）恒 undefined', async () => {
    const invalid = ['123', '5x', '', '-5m', 'm', '1.5m', '5m 5s']
    for (const input of invalid) {
      expect(parseDuration(input)).toBeUndefined()
      expect(await parseSchedule(input)).toBeUndefined()
    }
  })
})

describe('property: formatDuration↔parseDuration round-trip', () => {
  // 精确域：ms 为 1000 正整数倍且 >= 1000 → 恒等（整除路径或 s 分支兜底均精确）。
  // 用 k*1000 生成（而非 filter）避免 fc 对 1/1000 通过率的 filter 重试浪费。
  it('精确域 round-trip 恒等', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }).map(k => k * 1000),
        ms => {
          expect(parseDuration(formatDuration(ms))).toBe(ms)
        },
      ),
    )
  })

  // 全域：Math.round 兜底会破坏非整除域恒等（如 1500 → '2s'），
  // 只断言输出可解析且解析值 >= 0（C3 不变量边界）。
  it('全域输出恒可解析且 >= 0（不断言恒等）', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000_000 }),
        ms => {
          const out = formatDuration(ms)
          const parsed = parseDuration(out)
          expect(parsed).toBeDefined()
          expect(parsed!).toBeGreaterThanOrEqual(0)
        },
      ),
    )
  })
})
