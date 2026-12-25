/**
 * SegmentedControl 原语测试（remote-use-mobile-v2 §6.9 / spec §6.6）。
 *
 * 覆盖：tablist/tab 语义（role + aria-selected）、选中态类（bg-elevated + shadow-1）、
 * 44px 触控档（--m-tap）、点击切换 emit update:modelValue。
 * 并入桌面紧凑档（overlay-drawer 方案 C，spec §4.1-3）：compact track（bg-bg-input /
 * p-[2px] / 圆角 6px）与项（h-7 / 13px / 选中 surface-hover + neutral-fg）、
 * optionAttrs 逐项透传、方向键循环 + Home/End + 焦点跟随；移动档既有形态零漂移。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/segmented-control.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import SegmentedControl from '../segmented-control/SegmentedControl.vue'

const OPTIONS = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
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

// ── SegmentedControl compact 档契约（自同目录 segmented-control-compact.test.ts 并簇）──
/**
 * SegmentedControl 桌面紧凑档测试（overlay-drawer 方案 C，spec §4.1-3）+ 移动档回归锚。
 *
 * 覆盖：compact 档 track（bg-bg-input / p-[2px] / 圆角 6px）与项（h-7 / 13px / 选中
 * surface-hover + neutral-fg）、optionAttrs 逐项透传（testid / id / aria-controls）、
 * 方向键循环 + Home/End + 焦点跟随；移动档既有形态（44px 触控 / bg-elevated + shadow-1）
 * 零漂移。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/segmented-control-compact.test.ts
 */

const OPTIONS_m1 = [  { value: 'trace', label: '实例 2' },
  { value: 'events', label: '事件 5' },
  { value: 'timeline', label: '时间线' },
]

describe('SegmentedControl compact 档（spec §4.1-3 内容子段统一）', () => {
  it('track：bg-bg-input + p-[2px] + 圆角 6px（rounded-sm）；项 h-7 + 13px', () => {
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: OPTIONS_m1, label: '明细段', size: 'compact' } })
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
    const w = mount(SegmentedControl, { props: { modelValue: 'events', options: OPTIONS_m1, label: '明细段', size: 'compact' } })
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
        options: OPTIONS_m1,        label: '明细段',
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
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: OPTIONS_m1, label: '明细段', size: 'compact' } })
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
    const w = mount(SegmentedControl, { props: { modelValue: 'trace', options: OPTIONS_m1, label: '思考档' } })
    await w.find('[data-testid="segmented-control"]').trigger('keydown', { key: 'ArrowRight' })
    expect(w.emitted('update:modelValue')).toBeUndefined()
  })
})
