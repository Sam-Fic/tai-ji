import { describe, expect, it } from 'vitest'
import { groupedList, matchesQuery, projectGroupDisplayName, projectKeyOf } from '../shell/grouping'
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

  it('project 模式按 projectId 聚合：同项目跨目录归同组、同尾段不同项目不混组（P2-9/D6）', () => {
    const groups = groupedList(
      [
        row({ id: 'a', projectId: 'proj-alpha', cwd: '/r/alpha' }),
        row({ id: 'b', projectId: 'proj-alpha', cwd: '/elsewhere/alpha-mirror' }),
        row({ id: 'c', projectId: 'proj-beta', cwd: '/r/alpha' }),
      ],
      'project',
      deps,
    )
    const keys = groups.map((g) => g.key)
    expect(keys).toContain('proj-alpha')
    expect(keys).toContain('proj-beta')
    expect(groups.find((g) => g.key === 'proj-alpha')?.rows.map((r) => r.summary.id)).toEqual(['a', 'b'])
    expect(groups.find((g) => g.key === 'proj-beta')?.rows.map((r) => r.summary.id)).toEqual(['c'])
  })

  it('project 模式无 projectId 归默认项目组（DEFAULT_PROJECT_ID 键）且恒殿后（P2-9/D6）', () => {
    const groups = groupedList(
      [
        row({ id: 'loose', cwd: '/r/loose' }),
        row({ id: 'owned', projectId: 'proj-alpha', cwd: '/r/alpha' }),
        row({ id: 'default-explicit', projectId: 'proj-default', cwd: '/r/explicit' }),
      ],
      'project',
      deps,
    )
    // 无值（loose）与显式归属默认项目（default-explicit）同组；排序最后
    expect(groups.map((g) => g.key)).toEqual(['proj-alpha', 'proj-default'])
    expect(groups[1]!.rows.map((r) => r.summary.id)).toEqual(['loose', 'default-explicit'])
  })

  it('projectGroupDisplayName：组内首行 cwd 尾段（显示名回退，P2-9）', () => {
    const rows = [row({ id: 'a', projectId: 'proj-alpha', cwd: '/r/alpha' }), row({ id: 'b', cwd: '/x/beta' })]
    expect(projectGroupDisplayName([rows[0]!, rows[1]!])).toBe('alpha')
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
