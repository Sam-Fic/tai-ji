/**
 * 展示原语族测试（同族零 mock 并簇）：Button 变体扩展（remote-use-mobile-v2 §6.9 /
 * spec §6.1：quiet / destructive / icon-44 净新增，存量 variant 零变化）+
 * Skeleton（remote-use-mobile-v2 §6.9 / spec §6.9）+ InlineNotice（remote-use-mobile-v2
 * §6.9 / spec §6.8）。
 *
 * Button 三视角：构建者 = cva 变体表输出断言；使用者 = mount 后钮上类名（用户可见样式
 * 载体）；观察者 = 缺省 variant/size 拼接不变（桌面默认路径零变化的回归锁）。
 * Skeleton：胶囊条形 + 扫光内件 + aria-hidden（装饰不进读屏）+ 尺寸经 class 注入。
 * InlineNotice：五档 tone 的配色 + 图标 + role（danger=alert / 其余=status）、文案渲染、
 * 行动插槽（错误常驻可重试的行动入口由消费方放）。
 *
 * 运行：cd packages/ui && npx vitest run src/primitives/__tests__/button-variants.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { buttonVariants, Button } from '../button'
import Skeleton from '../skeleton/Skeleton.vue'
import InlineNotice from '../inline-notice/InlineNotice.vue'

describe('Button 变体扩展（spec §6.1，additive）', () => {
  it('quiet：透明底 + mid 字 + hover 提亮（静默图标钮档）', () => {
    expect(buttonVariants({ variant: 'quiet' })).toContain('text-neutral-mid')
    expect(buttonVariants({ variant: 'quiet' })).toContain('hover:text-neutral-fg')
    // mount 级：类真实落在钮上
    const w = mount(Button, { props: { variant: 'quiet' } })
    expect(w.find('button').classes()).toContain('text-neutral-mid')
  })

  it('destructive：--danger-soft 底 + --danger-text 字（spec §6.1 破坏动作档）', () => {
    expect(buttonVariants({ variant: 'destructive' })).toContain('bg-danger-soft')
    expect(buttonVariants({ variant: 'destructive' })).toContain('text-[color:var(--danger-text)]')
    const w = mount(Button, { props: { variant: 'destructive' } })
    expect(w.find('button').classes()).toContain('bg-danger-soft')
  })

  it('icon-36：低强调小档 36px（mobile v3 设置入口），存量档不变', () => {
    expect(buttonVariants({ size: 'icon-36' })).toContain('size-9')
  })

  it('icon-44：--m-tap 触控档（44px），存量 icon（40px）不变', () => {
    expect(buttonVariants({ size: 'icon-44' })).toContain('h-[var(--m-tap)]')
    expect(buttonVariants({ size: 'icon-44' })).toContain('w-[var(--m-tap)]')
    expect(buttonVariants({ size: 'icon' })).toContain('h-10 w-10')
    const w = mount(Button, { props: { size: 'icon-44' } })
    expect(w.find('button').classes()).toContain('h-[var(--m-tap)]')
  })

  it('存量 variant 表零变化：default/secondary/ghost/danger/danger-solid 五档类串回归锁', () => {
    expect(buttonVariants({ variant: 'default' })).toContain('bg-accent text-accent-fg hover:bg-accent-hover')
    expect(buttonVariants({ variant: 'secondary' })).toContain('bg-transparent border border-border text-neutral-fg hover:bg-surface-hover')
    expect(buttonVariants({ variant: 'ghost' })).not.toContain('bg-accent')
    expect(buttonVariants({ variant: 'danger' })).toContain('text-danger hover:bg-danger-soft')
    expect(buttonVariants({ variant: 'danger-solid' })).toContain('bg-danger text-[color:var(--danger-fg)] hover:brightness-110')
  })
})

describe('Skeleton（spec §6.9 加载占位）', () => {
  it('胶囊条形 + 扫光内件 + aria-hidden（装饰元素不进读屏）', () => {
    const w = mount(Skeleton, { props: { class: 'h-4 w-full' } })
    expect(w.classes()).toContain('rounded-full')
    expect(w.classes()).toContain('bg-surface-2')
    expect(w.attributes('aria-hidden')).toBe('true')
    expect(w.find('.skeleton-sweep').exists()).toBe(true)
  })

  it('尺寸由消费方 class 注入（首屏列表 = 行高/宽度属屏级布局，非原语契约）', () => {
    const w = mount(Skeleton, { props: { class: 'h-4 w-full' } })
    expect(w.classes()).toContain('h-4')
    expect(w.classes()).toContain('w-full')
  })
})

describe('InlineNotice（spec §6.8 内联反馈条）', () => {
  it('danger 档：danger-soft 底 + danger-text 字 + role=alert（打断读屏）', () => {
    const w = mount(InlineNotice, { props: { tone: 'danger', text: '未送达，检查网络后重试' } })
    expect(w.classes()).toContain('bg-danger-soft')
    expect(w.classes()).toContain('text-[color:var(--danger-text)]')
    expect(w.attributes('role')).toBe('alert')
    expect(w.find('[data-testid="inline-notice-text"]').text()).toBe('未送达，检查网络后重试')
    expect(w.find('svg').exists()).toBe(true)
  })

  it('success/warn/offline/neutral 档：各自配色，role=status（播报不打断）', () => {
    const cases = [
      { tone: 'success', cls: 'bg-success-soft' },
      { tone: 'warn', cls: 'bg-warn-soft' },
      { tone: 'offline', cls: 'bg-warn-soft' },
      { tone: 'neutral', cls: 'bg-surface' },
    ] as const
    for (const c of cases) {
      const w = mount(InlineNotice, { props: { tone: c.tone, text: 'x' } })
      expect(w.classes(), c.tone).toContain(c.cls)
      expect(w.attributes('role'), c.tone).toBe('status')
    }
  })

  it('行动插槽：错误可重试的行动入口经消费方放置并可达', () => {
    const w = mount(InlineNotice, {
      props: { tone: 'danger', text: '未送达' },
      slots: { default: '<button type="button">重试</button>' },
    })
    expect(w.find('[data-testid="inline-notice-action"] button').text()).toBe('重试')
  })

  it('tone 缺省 = neutral（soft 底 + 中性字）', () => {
    const w = mount(InlineNotice, { props: { text: 'x' } })
    expect(w.classes()).toContain('bg-surface')
  })
})
