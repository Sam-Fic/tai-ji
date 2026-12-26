/**
 * ItabStrip 单测 —— 抽屉二级 tab 统一载体（drawer-restyle F8/G4）。
 *
 * 覆盖：
 * - ARIA：role=tablist + aria-label、role=tab + aria-selected、roving tabindex（仅选中项 0）；
 * - 键盘：ArrowLeft/Right 首尾循环、Home/End、Enter/Space 激活（emit select）；
 * - 关闭叉：与 role=tab 为兄弟（不嵌在 tab 内）、点击 emit close 且不误触 select；
 *   无关闭叉项不渲染关闭钮；
 * - 视觉契约：条 44（--itab-strip-h）、项 30（--itab-h）、mono 12、圆角 6、
 *   border + bg-input 底、选中 surface-hover + border-border + neutral-fg（§5.3.1
 *   tab 型基准，〔2026-12-20〕旧 --border-strong 选中边退役）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/itab-strip.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ItabStrip from '@/components/panel/shared/ItabStrip.vue'

const ITEMS = [
  { key: 'a', title: 'Alpha', closable: true },
  { key: 'b', title: 'Beta', closable: false },
  { key: 'c', title: 'Gamma', closable: true },
]

const CLOSE_PROPS = {
  closeTestId: 'itab-close',
  closeTitle: '关闭',
}

function mountStrip(activeKey: string | null = 'a', withCloseTestId = false) {
  return mount(ItabStrip, {
    props: {
      items: ITEMS,
      activeKey,
      tablistLabel: '测试 tab 条',
      ...(withCloseTestId ? CLOSE_PROPS : {}),
    },
    slots: { default: '<span class="itab-label">label</span>' },
  })
}

describe('ItabStrip (ARIA + 键盘)', () => {
  it('tablist/tab 语义 + roving tabindex（仅选中项 0，其余 -1）', () => {
    const wrapper = mountStrip('b')
    const tablist = wrapper.find('[role="tablist"]')
    expect(tablist.exists()).toBe(true)
    expect(tablist.attributes('aria-label')).toBe('测试 tab 条')
    const tabs = wrapper.findAll('[role="tab"]')
    expect(tabs).toHaveLength(3)
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(tabs[1]!.attributes('tabindex')).toBe('0')
    expect(tabs[0]!.attributes('aria-selected')).toBe('false')
    expect(tabs[0]!.attributes('tabindex')).toBe('-1')
    expect(tabs[2]!.attributes('tabindex')).toBe('-1')
  })

  it('ArrowRight/ArrowLeft 首尾循环 + Home/End + Enter/Space 激活（emit select）', async () => {
    const wrapper = mountStrip('a')
    const tabs = wrapper.findAll('[role="tab"]')
    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['b'])
    await tabs[0]!.trigger('keydown', { key: 'ArrowLeft' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['c'])
    await tabs[0]!.trigger('keydown', { key: 'End' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['c'])
    await tabs[0]!.trigger('keydown', { key: 'Home' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['a'])
    await tabs[0]!.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['a'])
    await tabs[0]!.trigger('keydown', { key: ' ' })
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['a'])
  })

  it('click 激活 + 关闭叉 emit close 且不误触 select', async () => {
    const wrapper = mountStrip('a', true)
    await wrapper.findAll('[role="tab"]')[1]!.trigger('click')
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['b'])
    const closes = wrapper.findAll('[data-testid="itab-close"]')
    expect(closes).toHaveLength(2)
    await closes[0]!.trigger('click')
    expect(wrapper.emitted('close')?.at(-1)).toEqual(['a'])
    expect(wrapper.emitted('select')).toEqual([['b']])
  })

  it('无关闭叉项不渲染关闭钮（closable=false）', () => {
    const wrapper = mountStrip('b', true)
    const tabs = wrapper.findAll('[role="tab"]')
    // 只有 a / c 可关闭 → 2 个关闭叉
    expect(wrapper.findAll('[data-testid="itab-close"]')).toHaveLength(2)
    expect(tabs[1]!.find('[data-testid="itab-close"]').exists()).toBe(false)
  })
})

describe('ItabStrip (关闭叉兄弟结构 + 视觉常量)', () => {
  it('关闭叉是 role=tab 的兄弟元素（不嵌套在 tab 内）', () => {
    const wrapper = mountStrip('a', true)
    const tab = wrapper.findAll('[role="tab"]')[0]!
    const close = wrapper.findAll('[data-testid="itab-close"]')[0]!
    expect(tab.element.contains(close.element)).toBe(false)
    expect(close.element.parentElement).toBe(tab.element.parentElement)
  })

  it('视觉常量：条 44/项 30/mono 12/圆角 6/border+bg-input 底/选中 surface-hover+border-border+neutral-fg/关闭叉 20', () => {
    const wrapper = mountStrip('a', true)
    const strip = wrapper.find('[role="tablist"]').element.parentElement as HTMLElement
    expect(strip.className).toContain('h-[var(--itab-strip-h)]')
    expect(strip.className).toContain('border-b')
    expect(strip.className).toContain('border-hairline')
    expect(strip.className).toContain('px-[8px]')
    const tabs = wrapper.findAll('[role="tab"]')
    const active = tabs[0]!
    expect(active.classes()).toEqual(
      expect.arrayContaining([
        'h-[var(--itab-h)]',
        'rounded-[var(--radius-sm)]',
        'font-mono',
        'text-[length:var(--text-xs)]',
        'border',
        'border-border',
        'bg-surface-hover',
        'text-neutral-fg',
      ]),
    )
    const inactive = tabs[1]!
    expect(inactive.classes()).toEqual(expect.arrayContaining(['border-border', 'bg-bg-input', 'text-neutral-mid']))
    expect(inactive.classes()).not.toContain('bg-surface-hover')
    const close = wrapper.findAll('[data-testid="itab-close"]')[0]!
    expect(close.classes()).toEqual(expect.arrayContaining(['h-[20px]', 'w-[20px]', 'hover:bg-danger-soft', 'hover:text-danger']))
  })
})
