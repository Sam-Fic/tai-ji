/**
 * `/quota-wait <until>` 截止时刻解析（api.md「命令」节参数文法的纯函数实现）。
 *
 * 三种写法：相对时长 `+<n>s|m|h|d`；当天时刻 `HH:mm` / `HH:mm:ss`（已过取明天）；
 * 绝对时刻 `YYYY-MM-DDTHH:mm[:ss]` 或 `YYYY-MM-DD HH:mm[:ss]`。合法但不超过当前
 * 20 秒（minLeadMs）的时刻同样拒绝（api.md：截止时刻必须晚于当前 20 秒）。
 */

/** 显式截止时刻相对当前的最小提前量缺省（api.md「配置」节；生产调用点经
 * quota-watch-constants 的 QUOTA_WATCH_MIN_LEAD_MS 传注入值，本名是纯函数缺省）。 */
const MIN_LEAD_MS = 20_000

/** 相对时长单位 → 毫秒（文法 s/m/h/d 四词表）。 */
const RELATIVE_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

/** 一天毫秒数（HH:mm 已过取明天的换算锚）。 */
const DAY_MS = 86_400_000

/** 毫秒换算秒的除数（错误文案里把 minLeadMs 折算成秒展示）。 */
const MS_PER_SEC = 1000

/** 相对时长数字段最大位数（防 400 位数字被 Number 解析为 Infinity）。 */
const RELATIVE_MAX_DIGITS = 9

/** 相对时长上限天数（一年；闰年富余 +1 天）。 */
const MAX_RELATIVE_DAYS = 366

/** 相对时长上限（超出即回执非法，不产生不可达截止时刻）。 */
const MAX_RELATIVE_DURATION_MS = MAX_RELATIVE_DAYS * DAY_MS

/** 钟表字段上界（HH:mm[:ss] 文法的合法范围）。 */
const CLOCK_MAX_HOUR = 23
const CLOCK_MAX_MINUTE = 59
const CLOCK_MAX_SECOND = 59

export type UntilParseResult =
  | { ok: true; untilMs: number }
  | { ok: false; reason: string }

/** 文法子解析器返回 null = 本文法不匹配（交给下一文法）。 */
type GrammarParser = (raw: string, nowMs: number, minLeadMs: number) => UntilParseResult | null

/** 相对时长 `+<n>s|m|h|d`（数字段超 9 位仍命中本形态——给长度错误而非文法错误）。 */
function parseRelativeUntil(raw: string, nowMs: number, minLeadMs: number): UntilParseResult | null {
  const rel = raw.match(/^\+(\d{1,9})([smhd])$/)
  if (rel === null) {
    if (/^\+\d+[smhd]$/.test(raw)) return { ok: false, reason: `相对时长数字段过长（最多 ${RELATIVE_MAX_DIGITS} 位）` }
    return null
  }
  const digits = rel[1] as string
  const value = Number(digits)
  const unit = RELATIVE_UNIT_MS[rel[2] as string] ?? 0
  if (digits.length > RELATIVE_MAX_DIGITS || !Number.isSafeInteger(value)) {
    return { ok: false, reason: `相对时长数字段过长（最多 ${RELATIVE_MAX_DIGITS} 位）` }
  }
  const durationMs = value * unit
  if (!Number.isFinite(durationMs) || durationMs > MAX_RELATIVE_DURATION_MS) {
    return { ok: false, reason: '相对时长超出上限（最多 1 年）' }
  }
  const target = nowMs + durationMs
  if (!Number.isFinite(target)) return { ok: false, reason: '相对时长换算后超出可表示时刻范围' }
  if (target <= nowMs + minLeadMs) return { ok: false, reason: `相对截止时刻过早（须晚于当前 ${Math.round(minLeadMs / MS_PER_SEC)} 秒）` }
  return { ok: true, untilMs: target }
}

/** 当天时刻 `HH:mm[:ss]`（已过取明天——文法约定）。 */
function parseClockUntil(raw: string, nowMs: number, minLeadMs: number): UntilParseResult | null {
  const clock = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (clock === null) return null
  const hour = Number(clock[1])
  const minute = Number(clock[2])
  const second = Number(clock[3] ?? 0)
  if (hour > CLOCK_MAX_HOUR || minute > CLOCK_MAX_MINUTE || second > CLOCK_MAX_SECOND) return { ok: false, reason: '时刻字段超出钟表范围' }
  const today = new Date(nowMs)
  today.setHours(hour, minute, second, 0)
  // 已过取明天（文法约定）
  const target = today.getTime() > nowMs ? today.getTime() : today.getTime() + DAY_MS
  if (target <= nowMs + minLeadMs) return { ok: false, reason: `时刻过早（已过取明天后仍须晚于当前 ${Math.round(minLeadMs / MS_PER_SEC)} 秒）` }
  return { ok: true, untilMs: target }
}

/** 绝对时刻 `YYYY-MM-DD[T ]HH:mm[:ss]`（Date 非法字段滚动 → roundTrip 对拍拒绝）。 */
function parseAbsoluteUntil(raw: string, nowMs: number, minLeadMs: number): UntilParseResult | null {
  const absolute = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (absolute === null) return null
  const [, y, mo, d, h, mi, s] = absolute
  const target = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0), 0).getTime()
  // Date 对非法字段（如 13 月）滚动到合法值——解析结果与原文语义不符即拒绝
  const roundTrip = new Date(target)
  const matches = roundTrip.getFullYear() === Number(y) && roundTrip.getMonth() === Number(mo) - 1
    && roundTrip.getDate() === Number(d) && roundTrip.getHours() === Number(h) && roundTrip.getMinutes() === Number(mi)
    && roundTrip.getSeconds() === Number(s ?? 0)
  if (!matches || Number.isNaN(target)) return { ok: false, reason: '日期字段不构成合法时刻' }
  if (target <= nowMs + minLeadMs) return { ok: false, reason: `绝对截止时刻过早（须晚于当前 ${Math.round(minLeadMs / MS_PER_SEC)} 秒）` }
  return { ok: true, untilMs: target }
}

/** 文法表（序即尝试序：相对 → 当天时刻 → 绝对）。 */
const GRAMMARS: readonly GrammarParser[] = [parseRelativeUntil, parseClockUntil, parseAbsoluteUntil]

/**
 * 解析 `<until>` 文法。返回 epoch ms；匹配不上三种文法、或解析出的时刻不在
 * `now + minLeadMs` 之后（已过去 / 太近）都算失败，reason 供回执拼接原文。
 */
export function parseUntil(raw: string, nowMs: number, minLeadMs: number = MIN_LEAD_MS): UntilParseResult {
  for (const grammar of GRAMMARS) {
    const parsed = grammar(raw, nowMs, minLeadMs)
    if (parsed !== null) return parsed
  }
  return { ok: false, reason: '不匹配任何受支持的写法（+2m / 18:11 / 2026-12-08T09:00）' }
}
