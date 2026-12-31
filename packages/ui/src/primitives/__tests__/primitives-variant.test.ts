// 并簇降装载成本：empty-state / pane-head / segmented-control / status-pill 四文件并入本文件（断言原样迁移）

import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { AlertCircle, Inbox, Loader2 } from '@lucide/vue'
import EmptyState from '../empty-state/EmptyState.vue'
import PaneHead from '../pane-head/PaneHead.vue'
import InspectorHead from '../inspector-head/InspectorHead.vue'
import DetailSurface from '../detail-surface/DetailSurface.vue'
import SegmentedControl from '../segmented-control/SegmentedControl.vue'
import StatusPill from '../status-pill/StatusPill.vue'
import StatusDot from '../status-dot/StatusDot.vue'

describe('EmptyState（spec §6.7 空态三要素）', () => {
  it('图标 + 标题 + 说明 + 主行动插槽全渲染（三要素缺一不可的结构载体）', () => {
    const w = mount(EmptyState, {
      props: { icon: Inbox, title: '没有进行中的会话', description: '新建一个任务开始' },
      slots: { default: '<button type="button">新建任务</button>' },
    })
    expect(w.find('svg').exists()).toBe(true)
    expect(w.find('[data-testid="empty-state-title"]').text()).toBe('没有进行中的会话')
    expect(w.find('[data-testid="empty-state-description"]').text()).toBe('新建一个任务开始')
    expect(w.find('[data-testid="empty-state-action"] button').text()).toBe('新建任务')
  })

  it('description 缺省：说明行不渲染，主行动仍可用', () => {
    const w = mount(EmptyState, {
      props: { icon: Inbox, title: '没有进行中的会话' },
      slots: { default: '<button type="button">新建任务</button>' },
    })
    expect(w.find('[data-testid="empty-state-description"]').exists()).toBe(false)
    expect(w.find('[data-testid="empty-state-title"]').text()).toBe('没有进行中的会话')
    expect(w.find('[data-testid="empty-state-action"]').exists()).toBe(true)
  })
})

describe('EmptyState StateBlock 桌面档（spec §4.1-6）', () => {
  it('page 档：icon 24px 档 + 标题 13px 档 + 说明 12px 档 + data-state-block="page"', () => {
    const w = mount(EmptyState, {
      props: { icon: Inbox, title: '暂无工作流', description: '发起一次运行后在此查看', variant: 'page', testId: 'workflow-list-empty' },
    })
    const root = w.find('[data-testid="workflow-list-empty"]')
    expect(root.exists()).toBe(true)
    expect(root.attributes('data-state-block')).toBe('page')
    expect(root.classes()).toContain('flex-1')
    expect(root.find('svg').classes()).toContain('size-6')
    expect(root.classes()).not.toContain('rounded-full')
    const title = w.find('[data-testid="empty-state-title"]')
    expect(title.classes()).toContain('text-[length:var(--text-sm)]')
    expect(title.classes()).toContain('text-neutral-mid')
    const desc = w.find('[data-testid="empty-state-description"]')
    expect(desc.classes()).toContain('text-[length:var(--text-xs)]')
    expect(desc.classes()).toContain('text-neutral-dim')
  })

  it('compact 档：icon 20px 档 + 标题 12px 档 + 说明 11px 档 + p-4', () => {
    const w = mount(EmptyState, {
      props: { icon: Inbox, title: '暂无条目', description: '等待产出', variant: 'compact' },
    })
    expect(w.find('[data-testid="empty-state"]').attributes('data-state-block')).toBe('compact')
    expect(w.find('svg').classes()).toContain('size-5')
    expect(w.find('[data-testid="empty-state-title"]').classes()).toContain('text-[length:var(--text-xs)]')
    expect(w.find('[data-testid="empty-state-description"]').classes()).toContain('text-[length:var(--text-2xs)]')
    expect(w.find('[data-testid="empty-state"]').classes()).toContain('p-4')
  })

  it('kind=error：图标 danger 60% + 标题 neutral-fg；动作槽仍可用', () => {
    const w = mount(EmptyState, {
      props: { icon: AlertCircle, title: '加载失败', description: '网络超时', variant: 'page', kind: 'error' },
      slots: { default: '<button type="button">重试</button>' },
    })
    expect(w.find('svg').classes()).toContain('text-danger')
    expect(w.find('svg').classes()).toContain('opacity-60')
    expect(w.find('[data-testid="empty-state-title"]').classes()).toContain('text-neutral-fg')
    expect(w.find('[data-testid="empty-state-action"] button').text()).toBe('重试')
  })

  it('kind=loading + iconClass 覆盖：旋转类透传到图标', () => {
    const w = mount(EmptyState, {
      props: { icon: Loader2, title: '加载中', variant: 'page', kind: 'loading', iconClass: 'animate-spin text-neutral-dim' },
    })
    expect(w.find('svg').classes()).toContain('animate-spin')
    expect(w.find('svg').classes()).not.toContain('opacity-40')
  })
})

describe('EmptyState 移动档回归锚（variant 缺省 = 既有形态零漂移）', () => {
  it('缺省仍为圆形底容器 + --m-* 字号档；无 data-state-block 标记', () => {
    const w = mount(EmptyState, {
      props: { icon: Inbox, title: '没有进行中的会话', description: '新建一个任务开始' },
    })
    const root = w.find('[data-testid="empty-state"]')
    expect(root.attributes('data-state-block')).toBeUndefined()
    expect(root.find('.rounded-full.bg-surface').exists()).toBe(true)
    expect(w.find('[data-testid="empty-state-title"]').classes()).toContain('text-[length:var(--m-text-callout)]')
    expect(w.find('[data-testid="empty-state-title"]').classes()).not.toContain('text-[length:var(--text-sm)]')
  })
})

// merged from pane-head.test.ts
describe('PaneHead（spec §4.1-4 头行统一）', () => {
  it('44px 头行骨架：--panel-head-h 高度 / --panel-pad 内边距 / 底 hairline', () => {
    const w = mount(PaneHead, { props: { title: '变更集' } })
    const root = w.find('[data-testid="pane-head"]')
    expect(root.exists()).toBe(true)
    expect(root.classes()).toContain('h-[var(--panel-head-h)]')
    expect(root.classes()).toContain('px-[var(--panel-pad)]')
    expect(root.classes()).toContain('border-b')
    expect(root.classes()).toContain('border-hairline')
    expect(root.text()).toContain('变更集')
  })

  it('title/meta 缺省省略；testId 覆盖根锚点（detail-head 等登记 testid 透传）', () => {
    const bare = mount(PaneHead, {})
    expect(bare.text()).toBe('')
    const named = mount(PaneHead, { props: { title: 'README.md', meta: 'v3', testId: 'detail-head' } })
    expect(named.find('[data-testid="detail-head"]').exists()).toBe(true)
    expect(named.text()).toContain('README.md')
    expect(named.text()).toContain('v3')
  })

  it('leading/actions/默认槽全渲染（左簇 / 中部内容 / 右簇动作）', () => {
    const w = mount(PaneHead, {
      props: {},
      slots: {
        leading: '<span data-testid="ph-leading">lead</span>',
        default: '<span data-testid="ph-body">body</span>',
        actions: '<span data-testid="ph-actions">act</span>',
      },
    })
    expect(w.find('[data-testid="ph-leading"]').exists()).toBe(true)
    expect(w.find('[data-testid="ph-body"]').exists()).toBe(true)
    expect(w.find('[data-testid="ph-actions"]').exists()).toBe(true)
  })
})

describe('InspectorHead（spec §4.1-11 检查器头行统一）', () => {
  it('继承 PaneHead 高度档；‹ › 步进钮按 canPrev/canNext 禁用并上抛', async () => {
    const w = mount(InspectorHead, { props: { canPrev: true, canNext: false, prevLabel: '上一条', nextLabel: '下一条' } })
    const root = w.find('[data-testid="inspector-head"]')
    expect(root.classes()).toContain('h-[var(--panel-head-h)]')
    expect(root.classes()).toContain('px-[var(--panel-pad)]')
    const prev = w.find('[data-testid="inspector-head-prev"]')
    const next = w.find('[data-testid="inspector-head-next"]')
    expect(prev.attributes('disabled')).toBeUndefined()
    expect(next.attributes('disabled')).toBeDefined()
    await prev.trigger('click')
    expect(w.emitted('prev')).toHaveLength(1)
    expect(w.emitted('next')).toBeUndefined()
  })

  it('badge / position 槽位与登记 testid 透传（trace-inspector-* 锚点保留）', () => {
    const w = mount(InspectorHead, {
      props: {
        badge: 'tool_call',
        badgeClass: 'bg-accent-soft text-accent',
        badgeTestId: 'trace-inspector-badge',
        position: '3 / 12',
        positionTestId: 'trace-inspector-position',
        prevTestId: 'trace-inspector-prev',
        nextTestId: 'trace-inspector-next',
        canPrev: true,
        canNext: true,
      },
    })
    expect(w.find('[data-testid="trace-inspector-badge"]').text()).toBe('tool_call')
    expect(w.find('[data-testid="trace-inspector-position"]').text()).toBe('3 / 12')
    expect(w.find('[data-testid="trace-inspector-prev"]').exists()).toBe(true)
    expect(w.find('[data-testid="trace-inspector-next"]').exists()).toBe(true)
    expect(w.find('[data-testid="trace-inspector-badge"]').classes()).toContain('bg-accent-soft')
  })

  it('actions 槽渲染（复制等收尾动作归消费方）', () => {
    const w = mount(InspectorHead, {
      props: {},
      slots: { actions: '<span data-testid="ih-action">copy</span>' },
    })
    expect(w.find('[data-testid="ih-action"]').exists()).toBe(true)
  })
})

describe('DetailSurface（spec §4.4 阶段 3 布局原语）', () => {
  it('surface 语言：bg-surface + 左 hairline + data-surface="detail" 标记', () => {
    const w = mount(DetailSurface, { props: {}, slots: { default: '<p>body</p>' } })
    const root = w.find('[data-testid="detail-surface"]')
    expect(root.classes()).toContain('bg-surface')
    expect(root.classes()).toContain('border-l')
    expect(root.classes()).toContain('border-hairline')
    expect(root.attributes('data-surface')).toBe('detail')
    expect(w.find('[data-testid="detail-surface-body"]').text()).toContain('body')
  })

  it('padded 档给体滚动区 --panel-pad；缺省体贴边；as=div 不产生双层 landmark', () => {
    const padded = mount(DetailSurface, { props: { padded: true } })
    expect(padded.find('[data-testid="detail-surface-body"]').classes()).toContain('p-[var(--panel-pad)]')
    const bare = mount(DetailSurface, { props: {} })
    expect(bare.find('[data-testid="detail-surface-body"]').classes()).not.toContain('p-[var(--panel-pad)]')
    const divAs = mount(DetailSurface, { props: { as: 'div' } })
    expect(divAs.find('div[data-testid="detail-surface"]').exists()).toBe(true)
    expect(divAs.find('aside').exists()).toBe(false)
  })

  it('head 槽渲染（PaneHead/InspectorHead 挂点）', () => {
    const w = mount(DetailSurface, {
      props: {},
      slots: { head: '<div data-testid="ds-head">head</div>', default: '<span>x</span>' },
    })
    expect(w.find('[data-testid="ds-head"]').exists()).toBe(true)
  })
})

// merged from segmented-control.test.ts
const OPTIONS = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

const COMPACT_OPTIONS = [
  { value: 'trace', label: '实例 2' },
  { value: 'events', label: '事件 5' },
  { value: 'timeline', label: '时间线' },
]

describe('SegmentedControl（spec §6.6 段控）', () => {
  it('tablist 语义 + 选中段 aria-selected（spec「role=tablist + aria-selected」）', () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'medium', options: OPTIONS, label: '思考档' } })
    expect(w.attributes('role')).toBe('tablist')
    expect(w.attributes('aria-label')).toBe('思考档')
    const tabs = w.findAll('[role="tab"]')
    expect(tabs).toHaveLength(3)
    expect(tabs[1].attributes('aria-selected')).toBe('true')
    expect(tabs[0].attributes('aria-selected')).toBe('false')
  })

  it('选中段 = bg-elevated + shadow-1，未选段无选中底（spec 选中态「tab 型」）', () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'medium', options: OPTIONS, label: '思考档' } })
    const tabs = w.findAll('[role="tab"]')
    expect(tabs[1].classes()).toContain('bg-bg-elevated')
    expect(tabs[1].classes()).toContain('shadow-1')
    expect(tabs[0].classes()).not.toContain('bg-bg-elevated')
    // 每段 ≥44px 触控
    for (const tab of tabs) expect(tab.classes()).toContain('min-h-[var(--m-tap)]')
  })

  it('点击未选段 emit update:modelValue 携带目标 value', async () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'low', options: OPTIONS, label: '思考档' } })
    await w.find('[data-testid="segmented-option-high"]').trigger('click')
    expect(w.emitted('update:modelValue')).toEqual([['high']])
  })

  it('空 modelValue（非段值形态）：全段 aria-selected=false 无选中底，roving tabindex 锚首段保键盘可达', () => {
    const w = mount(SegmentedControl, { props: { modelValue: '', options: OPTIONS, label: '思考档' } })
    const tabs = w.findAll('[role="tab"]')
    for (const tab of tabs) {
      expect(tab.attributes('aria-selected')).toBe('false')
      expect(tab.classes()).not.toContain('bg-bg-elevated')
      expect(tab.classes()).not.toContain('shadow-1')
    }
    // 全 -1 会把段控整体键盘锁死——无选中时锚点落首段（tabindex=0），其余 -1
    expect(tabs[0].attributes('tabindex')).toBe('0')
    expect(tabs[1].attributes('tabindex')).toBe('-1')
    expect(tabs[2].attributes('tabindex')).toBe('-1')
  })
})

describe('SegmentedControl compact 档（spec §4.1-3 内容子段统一）', () => {
  it('track：bg-bg-input + p-[2px] + 圆角 6px（rounded-sm）；项 h-7 + 13px', () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: COMPACT_OPTIONS, label: '明细段', size: 'compact' } })
    expect(w.classes()).toContain('bg-bg-input')
    expect(w.classes()).toContain('p-[2px]')
    expect(w.classes()).toContain('rounded-sm')
    expect(w.classes()).not.toContain('bg-surface-2')
    const tabs = w.findAll('[role="tab"]')
    for (const tab of tabs) {
      expect(tab.classes()).toContain('h-7')
      expect(tab.classes()).toContain('text-[length:var(--text-sm)]')
      // 移动 44px 触控档不进 compact
      expect(tab.classes()).not.toContain('min-h-[var(--m-tap)]')
    }
  })

  it('选中态 = surface-hover + neutral-fg（§5.3.1 tab 型基准，无 bg-elevated / shadow-1）', () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'events', options: COMPACT_OPTIONS, label: '明细段', size: 'compact' } })
    const tabs = w.findAll('[role="tab"]')
    expect(tabs[1].classes()).toContain('bg-surface-hover')
    expect(tabs[1].classes()).toContain('text-neutral-fg')
    expect(tabs[1].classes()).not.toContain('bg-bg-elevated')
    expect(tabs[1].classes()).not.toContain('shadow-1')
    expect(tabs[0].classes()).toContain('text-neutral-dim')
  })

  it('optionAttrs 逐项透传（run-detail-tab-* / canvas-detail-tab-* 锚点经此保留）', () => {
    const w = mount(SegmentedControl, {
      props: {
        modelValue: 'trace',
        options: COMPACT_OPTIONS,
        label: '明细段',
        size: 'compact',
        optionAttrs: (option) => ({
          'data-testid': `run-detail-tab-${option.value}`,
          id: `run-detail-tab-${option.value}`,
          'aria-controls': `panel-${option.value}`,
        }),
      },
    })
    const tab = w.find('[data-testid="run-detail-tab-trace"]')
    expect(tab.exists()).toBe(true)
    expect(tab.attributes('id')).toBe('run-detail-tab-trace')
    expect(tab.attributes('aria-controls')).toBe('panel-trace')
  })

  it('方向键循环切段 + Home/End + aria-selected 跟随；点击仍 emit', async () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: COMPACT_OPTIONS, label: '明细段', size: 'compact' } })
    const root = w.find('[data-testid="segmented-control-compact"]')
    await root.trigger('keydown', { key: 'ArrowRight' })
    expect(w.emitted('update:modelValue')).toEqual([['events']])
    await root.trigger('keydown', { key: 'End' })
    expect(w.emitted('update:modelValue')).toEqual([['events'], ['timeline']])
    await root.trigger('keydown', { key: 'Home' })
    expect(w.emitted('update:modelValue')).toEqual([['events'], ['timeline'], ['trace']])
    await w.find('[data-testid="segmented-option-timeline"]').trigger('click')
    expect(w.emitted('update:modelValue')?.at(-1)).toEqual(['timeline'])
  })

  it('移动档 keydown 零动作（方向键处理只进桌面档）', async () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: OPTIONS, label: '思考档' } })
    await w.find('[data-testid="segmented-control"]').trigger('keydown', { key: 'ArrowRight' })
    expect(w.emitted('update:modelValue')).toBeUndefined()
  })
})

// merged from status-pill.test.ts
describe('StatusPill（spec §6.5 状态胶囊，六类白名单）', () => {
  it('六类各自渲染 label 与对应语义配色（用户可见文案 + 色双通道）', () => {
    const cases = [
      { status: 'pending', label: '待确认', cls: 'bg-warn-soft' },
      { status: 'waiting', label: '待回答', cls: 'bg-warn-soft' },
      { status: 'error', label: '出错', cls: 'bg-danger-soft' },
      { status: 'retrying', label: '重试中', cls: 'bg-warn-soft' },
      { status: 'working', label: '后台', cls: 'bg-accent-soft' },
      { status: 'dead', label: '已退出', cls: 'bg-surface-2' },
    ] as const
    for (const c of cases) {
      const w = mount(StatusPill, { props: { status: c.status, label: c.label } })
      expect(w.text(), c.status).toBe(c.label)
      expect(w.classes(), c.status).toContain(c.cls)
      // 规格：22px 高 + 12px 字（--m-text-cap）
      expect(w.classes(), c.status).toContain('h-[22px]')
      expect(w.classes(), c.status).toContain('text-[length:var(--m-text-cap)]')
    }
  })

  it('白名单外常态（streaming/done/stopped 等）不渲染——常态交状态点与页头状态行', () => {
    for (const status of ['streaming', 'done', 'stopped', 'compacting'] as const) {
      const w = mount(StatusPill, { props: { status, label: '任意' } })
      expect(w.find('span').exists(), status).toBe(false)
    }
  })

  it('命中六类但未传 label：不渲染（本原语不放死中文，文案由壳层 i18n 提供）', () => {
    const w = mount(StatusPill, { props: { status: 'waiting' } })
    expect(w.find('span').exists()).toBe(false)
  })
})

describe('StatusPill badge 档（StatusBadge）', () => {
  it('min-h 20px / 12px mono 600 / rounded-full / border + 软底 + 状态色', () => {
    const w = mount(StatusPill, {
      props: { label: '运行中', variant: 'badge', tone: 'accent', testId: 'run-status-pill' },
    })
    const root = w.find('[data-testid="run-status-pill"]')
    expect(root.exists()).toBe(true)
    expect(root.classes()).toContain('min-h-[20px]')
    expect(root.classes()).toContain('rounded-full')
    expect(root.classes()).toContain('border')
    expect(root.classes()).toContain('bg-accent-soft')
    expect(root.classes()).toContain('text-accent')
    expect(root.classes()).toContain('font-mono')
    expect(root.classes()).toContain('text-[length:var(--text-xs)]')
    expect(root.classes()).toContain('font-semibold')
    expect(root.text()).toContain('运行中')
  })

  it('dot 圆点可选；中性 tone = hairline 边无软底', () => {
    const withDot = mount(StatusPill, { props: { label: '进行中', variant: 'badge', tone: 'success', dot: true } })
    expect(withDot.find('span span').exists()).toBe(true)
    expect(withDot.find('span span').classes()).toContain('size-1.5')
    const neutral = mount(StatusPill, { props: { label: '已取消', variant: 'badge', tone: 'neutral' } })
    expect(neutral.classes()).toContain('border-hairline')
    expect(neutral.classes()).toContain('text-neutral-mid')
    expect(neutral.classes()).not.toContain('bg-accent-soft')
  })

  it('五 tone 全映射（Record 全键对照防静默丢档）', () => {
    const cases = [
      { tone: 'accent' as const, cls: 'bg-accent-soft' },
      { tone: 'success' as const, cls: 'bg-success-soft' },
      { tone: 'danger' as const, cls: 'bg-danger-soft' },
      { tone: 'warn' as const, cls: 'bg-warn-soft' },
      { tone: 'neutral' as const, cls: 'border-hairline' },
    ]
    for (const c of cases) {
      const w = mount(StatusPill, { props: { label: 'x', variant: 'badge', tone: c.tone } })
      expect(w.classes(), c.tone).toContain(c.cls)
    }
  })
})

describe('StatusPill tag 档（StatusTag）', () => {
  it('11px mono 600 / rounded-xs / px-1.5 / 无边框无底', () => {
    const w = mount(StatusPill, { props: { label: 'must-fix 2', variant: 'tag', tone: 'warn', testId: 'must-fix-tag' } })
    const root = w.find('[data-testid="must-fix-tag"]')
    expect(root.classes()).toContain('text-[length:var(--text-2xs)]')
    expect(root.classes()).toContain('font-mono')
    expect(root.classes()).toContain('font-semibold')
    expect(root.classes()).toContain('rounded-[var(--radius-xs)]')
    expect(root.classes()).toContain('px-1.5')
    expect(root.classes()).not.toContain('border')
    expect(root.classes()).not.toContain('rounded-full')
    expect(root.text()).toBe('must-fix 2')
  })

  it('tag 档 tone 仅字色（密集位置不进底色）', () => {
    const w = mount(StatusPill, { props: { label: 'x', variant: 'tag', tone: 'danger' } })
    expect(w.classes()).toContain('text-danger')
    expect(w.classes()).not.toContain('bg-danger-soft')
  })
})

describe('StatusPill 移动档回归锚（variant 缺省零漂移）', () => {
  it('白名单外状态 + variant=badge 桌面档：按桌面档渲染（不再受六类白名单约束）', () => {
    // done 在移动档白名单外（不渲染），但 badge 档按 tone 正常渲染
    const w = mount(StatusPill, { props: { status: 'done', label: '完成', variant: 'badge', tone: 'success' } })
    expect(w.find('[data-testid="status-badge"]').text()).toContain('完成')
    const legacy = mount(StatusPill, { props: { status: 'done', label: '完成' } })
    expect(legacy.find('span').exists()).toBe(false)
  })
})

describe('StatusDot（spec §6.5 状态色点）', () => {
  it('进行族（streaming/pending/compacting/working）= accent 底 + 脉冲类', () => {
    for (const status of ['streaming', 'pending', 'compacting', 'working'] as const) {
      const w = mount(StatusDot, { props: { status, label: '进行中' } })
      expect(w.classes(), status).toContain('bg-accent')
      expect(w.classes(), status).toContain('status-dot--pulse')
    }
  })

  it('等待族（waiting/retrying）= warn；error = danger；done = success', () => {
    expect(mount(StatusDot, { props: { status: 'waiting', label: 'x' } }).classes()).toContain('bg-warn')
    expect(mount(StatusDot, { props: { status: 'retrying', label: 'x' } }).classes()).toContain('bg-warn')
    expect(mount(StatusDot, { props: { status: 'error', label: 'x' } }).classes()).toContain('bg-danger')
    expect(mount(StatusDot, { props: { status: 'done', label: 'x' } }).classes()).toContain('bg-success')
  })

  it('stopped = dim；dead = faint（两者不脉冲）', () => {
    const stopped = mount(StatusDot, { props: { status: 'stopped', label: 'x' } })
    const dead = mount(StatusDot, { props: { status: 'dead', label: 'x' } })
    expect(stopped.classes()).toContain('bg-neutral-dim')
    expect(dead.classes()).toContain('bg-neutral-faint')
    expect(stopped.classes()).not.toContain('status-dot--pulse')
    expect(dead.classes()).not.toContain('status-dot--pulse')
  })

  it('无文字纯点：label 上 aria-label（spec「颜色 + 文字双通道；无文字的纯点必须带 aria-label」）', () => {
    const w = mount(StatusDot, { props: { status: 'error', label: '会话出错' } })
    expect(w.attributes('aria-label')).toBe('会话出错')
    expect(w.attributes('role')).toBe('img')
  })

  it('尺寸档：缺省 7px（size-[7px]，方案 C 两档统一），sm = 6px（size-1.5）', () => {
    expect(mount(StatusDot, { props: { status: 'done', label: 'x' } }).classes()).toContain('size-[7px]')
    expect(mount(StatusDot, { props: { status: 'done', label: 'x', size: 'sm' } }).classes()).toContain('size-1.5')
  })

  it('桌面 tone 直给档：中性 opacity 单源（pending 40% / 终态 50%），优先于 status 词表', () => {
    const pending = mount(StatusDot, { props: { tone: 'neutral-pending', label: 'x' } })
    expect(pending.classes()).toContain('bg-neutral-dim')
    expect(pending.classes()).toContain('opacity-40')
    const terminal = mount(StatusDot, { props: { tone: 'neutral-terminal', label: 'x' } })
    expect(terminal.classes()).toContain('bg-neutral-dim')
    expect(terminal.classes()).toContain('opacity-50')
    const running = mount(StatusDot, { props: { tone: 'accent', label: 'x' } })
    expect(running.classes()).toContain('bg-accent')
    expect(running.classes()).toContain('status-dot--pulse')
    // tone 优先：status=done 但 tone=danger → danger 胜出
    const override = mount(StatusDot, { props: { status: 'done', tone: 'danger', label: 'x' } })
    expect(override.classes()).toContain('bg-danger')
    expect(override.classes()).not.toContain('bg-success')
  })
})
