/**
 * 统计页日期展示辅助：数字格式（M月D日 / MM-DD）走 core stats-compare，星期与完整
 * 日期名跟随 i18n locale（Intl），避免英文界面出现中文星期。
 */

const ISO_MONTH_OFFSET = 1
const MONDAY_FIRST_SHIFT = 6
const DAYS_PER_WEEK = 7
const FALLBACK_YEAR = 1970

/** `YYYY-MM-DD`（本地日）→ Date（本地时区，与账本 `d` 冻结口径一致）；非该形态返回 Invalid Date。 */
export function parseISODate(iso: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return new Date(NaN)
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y ?? FALLBACK_YEAR, (m ?? ISO_MONTH_OFFSET) - ISO_MONTH_OFFSET, d ?? 1)
}

/** 周几短名（跟随 locale，如 `周五` / `Fri`）；非法日期原样返回。 */
export function formatWeekdayShort(iso: string, locale: string): string {
  const d = parseISODate(iso)
  return Number.isNaN(d.getTime()) ? iso : new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d)
}

/** 完整日期（`2026年12月11日周五` / `Fri, Dec 11, 2026`，跟随 locale）；非法日期原样返回。 */
export function formatDateFull(iso: string, locale: string): string {
  const d = parseISODate(iso)
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(d)
}

/** 周一为 0 … 周日为 6（日历行号）。 */
export function weekdayIndexMonday(iso: string): number {
  return (parseISODate(iso).getDay() + MONDAY_FIRST_SHIFT) % DAYS_PER_WEEK
}
