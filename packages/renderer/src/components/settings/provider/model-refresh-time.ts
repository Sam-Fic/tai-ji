/**
 * 设置页供应商行「最后刷新」时间的展示格式化（纯函数，now 显式传入便于单测）。
 * 相对/日历档位：<45s 刚刚 → <1h N 分钟前 → 当天 HH:mm → 昨天 HH:mm → MM-DD HH:mm；
 * 精确到秒的完整时间由 formatModelRefreshFullTime 提供（悬停 tooltip）。
 */
type TranslateFn = (key: string, named?: Record<string, string | number>) => string

const PAD_WIDTH = 2
const JUST_NOW_WINDOW_MS = 45_000
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

function pad2(n: number): string {
  return String(n).padStart(PAD_WIDTH, '0')
}

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function formatModelCatalogRefreshedAt(
  ts: number | undefined,
  now: number,
  t: TranslateFn,
): string {
  if (ts === undefined || !Number.isFinite(ts)) return t('settings.provider.lastRefreshNever')
  const diff = now - ts
  if (diff < JUST_NOW_WINDOW_MS) return t('settings.provider.lastRefreshJustNow')
  if (diff < HOUR_MS) {
    return t('settings.provider.lastRefreshMinutesAgo', { n: Math.max(1, Math.floor(diff / MINUTE_MS)) })
  }
  const d = new Date(ts)
  const nowDate = new Date(now)
  if (isSameDay(d, nowDate)) return t('settings.provider.lastRefreshToday', { time: hhmm(d) })
  if (isSameDay(d, new Date(now - DAY_MS))) {
    return t('settings.provider.lastRefreshYesterday', { time: hhmm(d) })
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm(d)}`
}

export function formatModelRefreshFullTime(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm(d)}:${pad2(d.getSeconds())}`
}
