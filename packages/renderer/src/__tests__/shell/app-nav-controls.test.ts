/**
 * AppNavControls + 快捷键符号单一出口单测（ADR-0200）。
 *
 * 两个单位共享同一 mock 目标（@/composables/effects/usePlatformChrome，经
 * helpers/platform-chrome-mock 的完整装配：getChromeCaps 随 detectPlatform 派生），
 * 故同文件承载（原 shortcut-glyphs.test.ts 已并入，describe/it 原样搬运）：
 * - AppNavControls：收敛前该组件零测试文件，66/58 平台分叉无断言。锁死全自绘档后的
 *   统一几何：平移恒 translate-x-[66px]（灯组右缘三平台统一 68，原 mac 66 / 其余 58
 *   双值收敛），全屏态无平移类归位 x=8。
 * - formatShortcut：收敛前符号词表有 4 处独立实现；锁死统一后的输出契约（三平台各一套
 *   期望），消费方（useAppCommands / SystemShortcutSection / usePlatformShortcut /
 *   useSearchModalDeps）不再各自持有词表。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { platformChromeMock } from '@/__tests__/helpers/platform-chrome-mock'

vi.mock('@/composables/effects/usePlatformChrome', async () => {
  const { installPlatformChromeMock } = await import('@/__tests__/helpers/platform-chrome-mock')
  return installPlatformChromeMock('mac')
})

import AppNavControls from '@/components/shell/AppNavControls.vue'
import { formatShortcut } from '@/lib/shortcut-glyphs'

beforeEach(() => {
  setActivePinia(createPinia())
  platformChromeMock.isFullscreen.value = false
  platformChromeMock.isTopEdgeHovered.value = false
  platformChromeMock.detectPlatform.mockReturnValue('mac')
})

describe('AppNavControls：chrome 行统一几何（ADR-0200）', () => {
  it.each(['mac', 'win', 'linux'] as const)('%s：常态平移恒 66px（双值 66/58 已收敛）', (platform) => {
    platformChromeMock.detectPlatform.mockReturnValue(platform)
    const wrapper = mount(AppNavControls)

    const row = wrapper.find('.app-nav-controls')
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('translate-x-[66px]')
    expect(row.classes()).not.toContain('translate-x-[58px]')
  })

  it('全屏态：无平移类归位 x=8（占红黄绿位）', async () => {
    const wrapper = mount(AppNavControls)
    platformChromeMock.isFullscreen.value = true
    await nextTick()

    const row = wrapper.find('.app-nav-controls')
    expect(row.classes()).not.toContain('translate-x-[66px]')
    expect(row.classes()).not.toContain('translate-x-[58px]')
  })

  it('全屏 + 鼠标到顶：整组 opacity-0 + pointer-events-none 让位重现的灯组（MF-1 成对），离开顶部恢复', async () => {
    const wrapper = mount(AppNavControls)
    const row = wrapper.find('.app-nav-controls')
    platformChromeMock.isFullscreen.value = true
    await nextTick()
    expect(row.classes()).not.toContain('opacity-0')

    platformChromeMock.isTopEdgeHovered.value = true
    await nextTick()
    expect(row.classes()).toContain('opacity-0')
    expect(row.classes()).toContain('pointer-events-none')

    platformChromeMock.isTopEdgeHovered.value = false
    await nextTick()
    expect(row.classes()).not.toContain('opacity-0')
    expect(row.classes()).not.toContain('pointer-events-none')
  })

  it('非全屏时顶部 hover 不触发让位（判据为「全屏 && 到顶」合取）', async () => {
    const wrapper = mount(AppNavControls)
    platformChromeMock.isTopEdgeHovered.value = true
    await nextTick()
    expect(wrapper.find('.app-nav-controls').classes()).not.toContain('opacity-0')
  })

  it('三钮齐备：收起侧栏 / 后退 / 前进（32×32 定高，防折叠态灯中线塌缩）', () => {
    const wrapper = mount(AppNavControls)
    const buttons = wrapper.findAll('button')
    expect(buttons).toHaveLength(3)
    expect(wrapper.find('[data-testid="sidebar-collapse-toggle"]').exists()).toBe(true)
    for (const b of buttons) {
      expect(b.classes()).toContain('h-[32px]')
      expect(b.classes()).toContain('w-[32px]')
    }
  })
})

// ═══ 来源：shortcut-glyphs.test.ts（符号词表单一出口）═══
describe('formatShortcut（mac 符号体）', () => {
  it('mod 前缀：⌘N / ⌘⇧G（符号无分隔符）', () => {
    expect(formatShortcut('mod+n')).toBe('⌘N')
    expect(formatShortcut('mod+shift+g')).toBe('⌘⇧G')
    expect(formatShortcut('mod+alt+f')).toBe('⌘⌥F')
  })

  it('特殊键令牌：↵ / Esc / Space', () => {
    expect(formatShortcut('mod+enter')).toBe('⌘↵')
    expect(formatShortcut('escape')).toBe('Esc')
    expect(formatShortcut('mod+space')).toBe('⌘Space')
  })

  it('cmd/command 别名与 mod 等价', () => {
    expect(formatShortcut('cmd+n')).toBe('⌘N')
    expect(formatShortcut('command+shift+p')).toBe('⌘⇧P')
  })
})

describe('formatShortcut（win/linux 单词体）', () => {
  beforeEach(() => {
    platformChromeMock.detectPlatform.mockReturnValue('win')
  })

  it('Ctrl+N / Ctrl+Shift+G（单词 + 加号分隔）', () => {
    expect(formatShortcut('mod+n')).toBe('Ctrl+N')
    expect(formatShortcut('mod+shift+g')).toBe('Ctrl+Shift+G')
    expect(formatShortcut('mod+alt+f')).toBe('Ctrl+Alt+F')
  })

  it('ctrl 令牌映射为 Ctrl（与 mod 同词）', () => {
    expect(formatShortcut('ctrl+k')).toBe('Ctrl+K')
  })
})
