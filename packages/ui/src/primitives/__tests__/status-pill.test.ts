/**
 * StatusPill 原语测试（remote-use-mobile-v2 §6.9 / spec §6.5）。
 *
 * 覆盖：六类白名单（待确认/待回答/出错/重试中/后台/已退出）渲染与配色、
 * 白名单外常态不渲染、缺 label 不渲染、22px/12px 规格。
 * 并入桌面档（StatusBadge / StatusTag 契约，overlay-drawer 方案 C，spec §4.1-5）：
 * badge 档（min-h 20px / 12px mono 600 / border + 软底 / 可选 6px 圆点）、tag 档
 * （11px mono 600 / rounded-xs / 无边框）、tone 语义色映射、testId 透传；移动档回归锚。
 * 并入 StatusDot（同 spec §6.5 状态原语）：状态→语义色映射、aria-label、尺寸档、tone 直给档。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/status-pill.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import StatusPill from '../status-pill/StatusPill.vue'
import StatusDot from '../status-dot/StatusDot.vue'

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

// ── StatusPill variant 契约（自同目录 status-pill-variant.test.ts 并簇）──
/**
 * StatusPill 桌面档（StatusBadge / StatusTag 契约）测试（overlay-drawer 方案 C，spec §4.1-5）。
 *
 * 覆盖：badge 档（min-h 20px / 12px mono 600 / border + 软底 / 可选 6px 圆点）、
 * tag 档（11px mono 600 / rounded-xs / 无边框）、tone 语义色映射、testId 透传。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/status-pill-variant.test.ts
 */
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