import { describe, expect, it } from 'vitest'
import { formatModelCatalogRefreshedAt, formatModelRefreshFullTime } from '../model-refresh-time'

const labels: Record<string, string> = {
  'settings.provider.lastRefreshNever': '从未刷新',
  'settings.provider.lastRefreshJustNow': '刚刚',
  'settings.provider.lastRefreshMinutesAgo': '{n} 分钟前',
  'settings.provider.lastRefreshToday': '今天 {time}',
  'settings.provider.lastRefreshYesterday': '昨天 {time}',
}
const t = (key: string, named?: Record<string, string | number>): string => {
  const raw = labels[key] ?? key
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(named?.[k] ?? ''))
}

// 本地时区构造（避免 UTC 字符串跨时区断言漂移）
const baseNow = new Date(2026, 11, 20, 15, 30, 45).getTime()

describe('formatModelCatalogRefreshedAt', () => {
  it('从未刷新（undefined）→ 从未刷新文案', () => {
    expect(formatModelCatalogRefreshedAt(undefined, baseNow, t)).toBe('从未刷新')
  })

  it('<45s 刚刚；45s~1h N 分钟前（下限 1 分钟）', () => {
    expect(formatModelCatalogRefreshedAt(baseNow - 20_000, baseNow, t)).toBe('刚刚')
    expect(formatModelCatalogRefreshedAt(baseNow - 50_000, baseNow, t)).toBe('1 分钟前')
    expect(formatModelCatalogRefreshedAt(baseNow - 12 * 60_000, baseNow, t)).toBe('12 分钟前')
  })

  it('当天超过 1h 显示「今天 HH:mm」，昨天显示「昨天 HH:mm」，更早显示 MM-DD HH:mm', () => {
    const todayMorning = new Date(2026, 11, 20, 8, 5, 0).getTime()
    expect(formatModelCatalogRefreshedAt(todayMorning, baseNow, t)).toBe('今天 08:05')

    const yesterday = new Date(2026, 11, 19, 22, 9, 0).getTime()
    expect(formatModelCatalogRefreshedAt(yesterday, baseNow, t)).toBe('昨天 22:09')

    const older = new Date(2026, 11, 3, 9, 8, 0).getTime()
    expect(formatModelCatalogRefreshedAt(older, baseNow, t)).toBe('12-03 09:08')
  })

  it('formatModelRefreshFullTime 输出精确到秒的完整时间', () => {
    expect(formatModelRefreshFullTime(baseNow)).toBe('2026-12-20 15:30:45')
  })
})
