import { describe, expect, it } from 'vitest'
import { groupedList, matchesQuery, projectKeyOf } from '../shell/grouping'
import type { MobileGroupingDeps, MobileSessionRowModel } from '../shell/sessions-runtime'
import type { SessionSummary } from '@taiji/shared'

function summary(partial: Partial<SessionSummary>): SessionSummary {
  return {
    id: 's1', label: '会话', cwd: '/repo/alpha', status: 'idle',
    lastActiveAt: Date.now(), ...partial,
  }
}
function row(partial: Partial<SessionSummary>): MobileSessionRowModel {
  return { summary: summary(partial), status: (partial.status === 'active' ? 'active' : 'idle') as MobileSessionRowModel['status'], unread: false }
}
const deps = {
  chat: {}, isSubscribed: () => false, isActive: () => false, isCompacting: () => false,
  hasBackgroundWork: () => false, hasBlockingOverlay: () => false, isUnread: () => false,
} as unknown as MobileGroupingDeps

describe('groupedList', () => {
  it('time 模式产出今天组并带置顶排序（运行中优先）', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', status: 'active' })]
    const groups = groupedList(rows, 'time', deps)
    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('today')
    expect(groups[0].rows[0].summary.id).toBe('b')
  })

  it('time 模式空组不产出（昨天有会话时只有 yesterday 组）', () => {
    const now = new Date()
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
    const noonOfYesterday = startOfYesterday + 12 * 3_600_000
    const groups = groupedList([row({ id: 'e', lastActiveAt: noonOfYesterday })], 'time', deps)
    expect(groups.map((g) => g.key)).toEqual(['yesterday'])
  })

  it('project 模式按 cwd 尾段聚合且组头为项目名原文', () => {
    const groups = groupedList([row({ id: 'a', cwd: '/r/alpha' }), row({ id: 'b', cwd: '/r2/alpha' }), row({ id: 'c', cwd: '/r/beta' })], 'project', deps)
    const keys = groups.map((g) => g.key)
    expect(keys).toContain('alpha')
    expect(keys).toContain('beta')
    expect(groups.find((g) => g.key === 'alpha')?.rows).toHaveLength(2)
  })

  it('status 模式三桶 D7 边界且空组不渲染', () => {
    const groups = groupedList([row({ id: 'run', status: 'active' }), row({ id: 'done' })], 'status', deps)
    expect(groups.map((g) => g.key)).toEqual(['running', 'settled'])
  })
})

describe('matchesQuery 三字段', () => {
  it('label / 摘要 / 项目名（cwd 尾段）三字段命中', () => {
    const m = row({ label: '修复登录' })
    expect(matchesQuery(m, '登录', '')).toBe(true)
    expect(matchesQuery(m, 'alpha', '')).toBe(true)
    expect(matchesQuery(m, '尾段摘要词', '含尾段摘要词的摘录')).toBe(true)
    expect(matchesQuery(m, 'zzz', '')).toBe(false)
  })
})

describe('projectKeyOf', () => {
  it('cwd 尾段；根路径兜底', () => {
    expect(projectKeyOf('/repo/alpha')).toBe('alpha')
    expect(projectKeyOf('/')).toBe('/')
  })
})
