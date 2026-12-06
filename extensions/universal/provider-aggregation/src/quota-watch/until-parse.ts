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

export type UntilParseResult =
  | { ok: true; untilMs: number }
  | { ok: false; reason: string }

/**
 * 解析 `<until>` 文法。返回 epoch ms；匹配不上三种文法、或解析出的时刻不在
 * `now + minLeadMs` 之后（已过去 / 太近）都算失败，reason 供回执拼接原文。
 */
export function parseUntil(raw: string, nowMs: number, minLeadMs: number = MIN_LEAD_MS): UntilParseResult {
  const rel = raw.match(/^\+(\d+)([smhd])$/)
  if (rel !== null) {
    const value = Number(rel[1])
    const unit = RELATIVE_UNIT_MS[rel[2] as string] ?? 0
    const target = nowMs + value * unit
    if (target <= nowMs + minLeadMs) return { ok: false, reason: `相对截止时刻过早（须晚于当前 ${Math.round(minLeadMs / 1000)} 秒）` }
    return { ok: true, untilMs: target }
  }

  const clock = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (clock !== null) {
    const hour = Number(clock[1])
    const minute = Number(clock[2])
    const second = Number(clock[3] ?? 0)
    if (hour > 23 || minute > 59 || second > 59) return { ok: false, reason: '时刻字段超出钟表范围' }
    const today = new Date(nowMs)
    today.setHours(hour, minute, second, 0)
    // 已过取明天（文法约定）
    const target = today.getTime() > nowMs ? today.getTime() : today.getTime() + DAY_MS
    if (target <= nowMs + minLeadMs) return { ok: false, reason: `时刻过早（已过取明天后仍须晚于当前 ${Math.round(minLeadMs / 1000)} 秒）` }
    return { ok: true, untilMs: target }
  }

  const absolute = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (absolute !== null) {
    const [, y, mo, d, h, mi, s] = absolute
    const target = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0), 0).getTime()
    // Date 对非法字段（如 13 月）滚动到合法值——解析结果与原文语义不符即拒绝
    const roundTrip = new Date(target)
    const matches = roundTrip.getFullYear() === Number(y) && roundTrip.getMonth() === Number(mo) - 1
      && roundTrip.getDate() === Number(d) && roundTrip.getHours() === Number(h) && roundTrip.getMinutes() === Number(mi)
      && roundTrip.getSeconds() === Number(s ?? 0)
    if (!matches || Number.isNaN(target)) return { ok: false, reason: '日期字段不构成合法时刻' }
    if (target <= nowMs + minLeadMs) return { ok: false, reason: `绝对截止时刻过早（须晚于当前 ${Math.round(minLeadMs / 1000)} 秒）` }
    return { ok: true, untilMs: target }
  }

  return { ok: false, reason: '不匹配任何受支持的写法（+2m / 18:11 / 2026-12-08T09:00）' }
}
