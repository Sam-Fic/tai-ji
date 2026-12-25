/**
 * EmptyState 原语测试（remote-use-mobile-v2 §6.9 / spec §6.7）。
 *
 * 覆盖：三要素（图标 + 一句说明 + 主行动插槽）渲染结构；description 缺省省略；
 * 用户可见 DOM 断言（图标 svg / 标题文本 / 行动区）。
 * 并入 StateBlock 桌面档契约（overlay-drawer 方案 C，spec §4.1-6）：variant page/compact
 * 两档（图标档 / 标题说明字号档 / data-state-block 标记）、kind error（danger 图标 +
 * fg 标题）、iconClass 覆盖、testId 透传；移动档既有形态（圆形底容器 + --m-* 字号档）
 * 不回归。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/empty-state.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { AlertCircle, Inbox, Loader2 } from '@lucide/vue'
import EmptyState from '../empty-state/EmptyState.vue'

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

// ── EmptyState variant/kind 契约（自同目录 empty-state-variant.test.ts 并簇；AlertCircle/Loader2 import 已并入顶部）──
/**
 * EmptyState StateBlock 契约测试（overlay-drawer 方案 C，spec §4.1-6）+ 移动档回归锚。
 *
 * 覆盖：variant page/compact 两档（图标档 / 标题说明字号档 / data-state-block 标记）、
 * kind error（danger 图标 + fg 标题）、iconClass 覆盖、testId 透传；移动档既有形态
 * （圆形底容器 + --m-* 字号档）不回归。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/empty-state-variant.test.ts
 */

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
