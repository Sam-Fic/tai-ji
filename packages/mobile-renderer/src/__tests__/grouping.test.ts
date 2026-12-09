import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import {
  armMidnightRollover,
  dayBucketOf,
  groupedList,
  matchesQuery,
  MS_PER_DAY,
  projectGroupDisplayName,
  projectKeyOf,
  projectLineOf,
  refreshTodayStart,
} from '../shell/grouping'
import type { MobileGroupingDeps, MobileRowStatus, MobileSessionRowModel } from '../shell/sessions-runtime'
import SessionRow from '../components/SessionRow.vue'
import { i18n } from '../i18n'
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


// ── 并簇自 shell/__tests__/grouping.test.ts（W1 搜索补分支 + 日界单一事实源 + projectLineOf 锚定）──
// grouping 单测（mobile 债务 W1：S3-A8 搜索补分支 / S3-B14 日界单一事实源）：
// ① matchesQuery 命中 gitBranch（undefined 分支安全跳过，不抛错）；
// ② dayBucketOf 纯函数注入固定 start 的跨午夜分桶（参数注入而非 fake timers）；
// ③ todayStart 推进后 time 分组重算（fake timers 驱动零点闹钟——timer 测试禁真等待）。
// 附：projectLineOf 抽取等价（SessionRow projectLine 单源化后的行为锚定）。
//
// mock 型逻辑单测（TEST-STRATEGY 分层）：deps 全合成输入束（app-runtime-sessions.test
// 同款形态），不触 transport / 真实分区；零点推进经 vi.useFakeTimers({ toFake }) 显式
// 圈定 setTimeout/clearTimeout/Date，afterEach 复位真实时钟不泄漏。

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


// ── 并簇自 components/__tests__/session-row.test.ts（SessionRow 行组件渲染域，与分组模型同源）──
// SessionRow 组件单测（P2-11 行计时双源 / P2-5 长按替代路径 / P3-8 回退值形态）：
// - 行计时起点跨挂载存活：运行中行卸载重挂后读数延续（不重置为 00:00——模块级起点
//   分区的行为锚定，修复「运行 10 分钟回列表显 00:02」）；
// - contextmenu / Shift+F10 上抛 actions 事件（§9.1.5/AC-31 长按替代路径，同一 Sheet 入口
//   的事件契约——打开编排在 SessionsScreen，行只上抛）；
// - 下降沿清起点：重挂后重新起算（同会话停止再运行是新回合，不从旧起点续表）。
//
// fake timers 显式圈定 Date/setInterval/clearInterval（timer 测试禁真等待；起点写入与
// tick 读数全走 fake 时钟确定性驱动）。mock 型逻辑单测：纯 props 输入，不触 transport。

const ROW_NOW = new Date(2026, 11, 7, 12, 0, 0, 0).getTime() // 2026-12-07 12:00 本地

function rowModelOf(partial: Partial<SessionSummary> & Pick<SessionSummary, 'id'>, status: MobileSessionRowModel['status']): MobileSessionRowModel {
  return {
    summary: { label: `会话-${partial.id}`, cwd: '/r/alpha', status: 'done', lastActiveAt: ROW_NOW, ...partial },
    status,
    unread: false,
  }
}

function mountRow(model: MobileSessionRowModel) {
  return mount(SessionRow, {
    props: { model, active: false, excerpt: '摘要词' },
    global: { plugins: [i18n] },
  })
}

describe('SessionRow 行计时（P2-11：起点跨挂载存活）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(ROW_NOW)
    i18n.global.locale.value = 'zh-CN'
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('运行中行：读数随时钟推进；卸载重挂后起点延续（不重置为 00:00）', async () => {
    const model = rowModelOf({ id: 's-run' }, 'active')
    const first = mountRow(model)
    expect(first.find('[data-testid="session-row-time"]').text()).toMatch(/^运行 00:00$/)

    // 运行 10 分钟（fake interval tick 驱动读数）
    await vi.advanceTimersByTimeAsync(600_000)
    expect(first.find('[data-testid="session-row-time"]').text()).toBe('运行 10:00')

    // 卸载（路由切走）→ 重挂（回列表）：同一起点续表，不是 00:02/00:00
    first.unmount()
    const second = mountRow(model)
    expect(second.find('[data-testid="session-row-time"]').text()).toBe('运行 10:00')
    second.unmount()
  })

  it('下降沿清起点：停止再运行的重挂行从新起点起算（不续旧回合）', async () => {
    const running = rowModelOf({ id: 's-cycle' }, 'active')
    const first = mountRow(running)
    await vi.advanceTimersByTimeAsync(300_000) // 运行 5 分钟
    first.unmount()

    // 停止（非运行行挂钟时间）——下降沿由挂载态行观察；此处重挂为非运行行不触发清起点，
    // 清起点路径 = 行挂载期间 status 翻转，直接驱动一次翻转验证
    const stopped = mountRow(rowModelOf({ id: 's-cycle' }, 'done'))
    expect(stopped.find('[data-testid="session-row-time"]').text()).not.toMatch(/^运行 /)
    stopped.unmount()

    // 重新运行：新起点（当下），读数从 00:00 起算
    const second = mountRow(running)
    expect(second.find('[data-testid="session-row-time"]').text()).toBe('运行 00:00')
    second.unmount()
  })
})

describe('SessionRow 长按替代路径（P2-5：§9.1.5/AC-31）', () => {
  it('contextmenu 与 Shift+F10 均上抛 actions 事件并携带目标 summary', async () => {
    const model = rowModelOf({ id: 's-ctx' }, 'done')
    const wrapper = mountRow(model)

    await wrapper.find('[data-testid="session-row-s-ctx"]').trigger('contextmenu')
    const ctxEvents = wrapper.emitted('actions')
    expect(ctxEvents).toHaveLength(1)
    expect((ctxEvents![0]![0] as SessionSummary).id).toBe('s-ctx')

    await wrapper.find('[data-testid="session-row-s-ctx"]').trigger('keydown.shift.f10')
    const keyEvents = wrapper.emitted('actions')
    expect(keyEvents).toHaveLength(2)
    expect((keyEvents![1]![0] as SessionSummary).id).toBe('s-ctx')
    wrapper.unmount()
  })
})

