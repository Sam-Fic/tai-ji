// grouping 单测（mobile 债务 W1：S3-A8 搜索补分支 / S3-B14 日界单一事实源）：
// ① matchesQuery 命中 gitBranch（undefined 分支安全跳过，不抛错）；
// ② dayBucketOf 纯函数注入固定 start 的跨午夜分桶（参数注入而非 fake timers）；
// ③ todayStart 推进后 time 分组重算（fake timers 驱动零点闹钟——timer 测试禁真等待）。
// 附：projectLineOf 抽取等价（SessionRow projectLine 单源化后的行为锚定）。
//
// mock 型逻辑单测（TEST-STRATEGY 分层）：deps 全合成输入束（app-runtime-sessions.test
// 同款形态），不触 transport / 真实分区；零点推进经 vi.useFakeTimers({ toFake }) 显式
// 圈定 setTimeout/clearTimeout/Date，afterEach 复位真实时钟不泄漏。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@taiji/shared'
import type { MobileGroupingDeps, MobileRowStatus, MobileSessionRowModel } from '../sessions-runtime'
import {
  armMidnightRollover,
  dayBucketOf,
  groupedList,
  matchesQuery,
  MS_PER_DAY,
  projectLineOf,
  refreshTodayStart,
} from '../grouping'

function summaryOf(overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id'>): SessionSummary {
  return { label: `会话-${overrides.id}`, cwd: '/tmp/project', status: 'done', lastActiveAt: 0, ...overrides }
}

function modelOf(summary: SessionSummary, status: MobileRowStatus = 'done'): MobileSessionRowModel {
  return { summary, status, unread: false }
}

/** 分组 deps 合成输入束（全 false 默认——time 分桶只走 summary 字段，不进 chat 派生） */
function depsOf(): MobileGroupingDeps {
  return {
    chat: { getMessages: () => [], isGenerating: () => false },
    isSubscribed: () => false,
    isActive: () => false,
    isCompacting: () => false,
    hasBackgroundWork: () => false,
    hasBlockingOverlay: () => false,
    isUnread: () => false,
  }
}

function timeBucketKeys(rows: readonly MobileSessionRowModel[]): string[] {
  return groupedList(rows, 'time', depsOf()).map((g) => g.key)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('搜索（S3-A8：matchesQuery 四字段）', () => {
  it('gitBranch 命中搜索词', () => {
    const row = modelOf(summaryOf({ id: 's-branch', gitBranch: 'feat/mobile-pay' }))
    expect(matchesQuery(row, 'mobile-pay', '')).toBe(true)
    expect(matchesQuery(row, 'FEAT', '')).toBe(true)
  })

  it('无 gitBranch（undefined）安全跳过——命中判空不抛错，仅按其余字段判', () => {
    const row = modelOf(summaryOf({ id: 's-plain' }))
    expect(matchesQuery(row, 'mobile-pay', '')).toBe(false)
    expect(matchesQuery(row, 'project', '')).toBe(true) // cwd 尾段仍命中
  })
})

describe('日界分桶纯函数（S3-B14：dayBucketOf 注入 start）', () => {
  it('跨午夜边界：昨天 23:59 → yesterday、今天 00:01 → today、前天 → earlier', () => {
    const start = new Date(2026, 5, 16, 0, 0, 0, 0).getTime() // 2026-06-16 本地零点
    expect(dayBucketOf(new Date(2026, 5, 15, 23, 59).getTime(), start)).toBe('yesterday')
    expect(dayBucketOf(new Date(2026, 5, 16, 0, 1).getTime(), start)).toBe('today')
    expect(dayBucketOf(new Date(2026, 5, 14, 12, 0).getTime(), start)).toBe('earlier')
  })

  it('零点整点归 today（>= start 边界含端点）', () => {
    const start = new Date(2026, 5, 16).getTime()
    expect(dayBucketOf(start, start)).toBe('today')
    expect(dayBucketOf(start - MS_PER_DAY, start)).toBe('yesterday')
  })
})

describe('日界事实源推进重算（S3-B14：todayStart 单值）', () => {
  it('零点闹钟触发后，昨天的行从 today 组迁移到 yesterday 组（fake timers 驱动）', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 5, 15, 10, 0, 0)) // 06-15 10:00
    refreshTodayStart()
    armMidnightRollover() // 在 fake 时钟下重新武装（模块加载时的真实闹钟与本测试无关）

    const rows = [modelOf(summaryOf({ id: 's-x', lastActiveAt: new Date(2026, 5, 15, 9, 0).getTime() }))]
    expect(timeBucketKeys(rows)).toEqual(['today'])

    // 推进 24h+1ms：越过 06-16 00:00（闹钟延迟 = 当日零点 + 1 天 − 当前时刻 = 14h）
    vi.advanceTimersByTime(MS_PER_DAY + 1)
    expect(timeBucketKeys(rows)).toEqual(['yesterday'])
  })
})

describe('行内项目/分支行（S3-A8：projectLineOf 抽取等价）', () => {
  it('分支与项目名不同词 → 「尾段 · 分支」；同词/无分支 → 单词', () => {
    expect(projectLineOf(summaryOf({ id: 'a', cwd: '/repo/mobile-app', gitBranch: 'feat/pay' })))
      .toBe('mobile-app · feat/pay')
    expect(projectLineOf(summaryOf({ id: 'b', cwd: '/repo/mobile-app', gitBranch: 'mobile-app' })))
      .toBe('mobile-app')
    expect(projectLineOf(summaryOf({ id: 'c', cwd: '/repo/mobile-app' }))).toBe('mobile-app')
  })
})
