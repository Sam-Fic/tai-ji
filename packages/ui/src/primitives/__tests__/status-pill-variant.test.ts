/**
 * StatusPill 桌面档（StatusBadge / StatusTag 契约）测试（overlay-drawer 方案 C，spec §4.1-5）。
 *
 * 覆盖：badge 档（min-h 20px / 12px mono 600 / border + 软底 / 可选 6px 圆点）、
 * tag 档（11px mono 600 / rounded-xs / 无边框）、tone 语义色映射、testId 透传。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/status-pill-variant.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import StatusPill from '../status-pill/StatusPill.vue'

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
