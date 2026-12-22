/**
 * PaneHead / InspectorHead / DetailSurface 原语测试（overlay-drawer 方案 C，spec §4.1-4/§4.2）。
 *
 * mock 型单测：结构与类名契约断言（happy-dom 无 CSS 引擎，类存在即契约）——44px 高度
 * token 类（--panel-head-h）、--panel-pad 内边距、hairline 底边、data-surface 标记、
 * 步进钮 testid 透传。零真实 fs/进程/网络。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/pane-head.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PaneHead from '../pane-head/PaneHead.vue'
import InspectorHead from '../inspector-head/InspectorHead.vue'
import DetailSurface from '../detail-surface/DetailSurface.vue'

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
