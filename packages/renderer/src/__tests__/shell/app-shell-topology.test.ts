/**
 * AppShell 拓扑渲染 gate（review MF-5）：D-6 拓扑回填的回归防线。
 *
 * 覆盖（ui-replica M2：demo Workbench.vue .app 为窗口 frame 视觉权威）：
 *  - 三个拓扑 testid 存在：app-shell / app-shell-aside / app-shell-main
 *  - 关键类：AppShell py-[4px] pr-[4px]（demo .app padding 4px 4px 4px 0：上/右/下 4、左 0 透明融合）、
 *    根容器无 gap（侧栏-main 缝由 SidebarResizeHandle 元素承载，缝宽恒 4px，
 *    2026-10-11 用户裁决「侧栏-main 缝 4px」的现行承载形态）、aside pt-[44px]（44px traffic-light 安全区，恒定；px 定值）、
 *    MainPanel 为透明布局容器（三卡化 2026-10-04：float-panel 壳下沉到三块内容卡）
 *  - 侧栏-main 卡缝 handle 两态成对：展开态渲染 sidebar-resize-handle（可拖动调侧栏宽度）、
 *    折叠态消失（main 贴左无缝）
 *  - TrafficLight 挂载在 AsideRegion 内（ui-replica M2：AppShell 左边距 0 后 aside 左缘 = 窗口 x0，
 *    left-[8px]/top-[14px] = 窗口 (8,18)，14px 圆点中心 y25 与 chrome 行严格共线（ADR-0200））
 *  - 三平台统一态（ADR-0200 全自绘档 + 圆角轮廓 A）：根节点三平台均无 rounded-[10px]、
 *    aside-drag-strip 三平台均渲染、TrafficLight 自绘圆点三平台均渲染——原「平台两态」
 *    （mac 根圆角 + 无条带 / 其余无圆角 + 有条带）的 renderer 侧分支已归零
 *
 * Mock 策略（沿用 sidebar-layout / session-status-icons 既有模式，避免全局副作用）：
 *  - useSettingsShell 置空（AppShell 壳副作用，非拓扑被测对象）
 *  - SettingsModal / Workspace / Sidebar stub（重组件依赖树，非拓扑被测对象）
 *  - useSidebar stub（AppShell 仅消费 syncSessionToPanel）
 *  - 其余（AsideRegion / AppNavControls / TrafficLight / MainPanel / SidebarResizeHandle + stores）走真实实现
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/shell/app-shell-topology.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { platformChromeMock } from '@/__tests__/helpers/platform-chrome-mock'

vi.mock('@/composables/shell/useSettingsShell', () => ({
  useSettingsShell: () => {},
}))
vi.mock('@/components/settings/SettingsModal.vue', () => ({
  default: { name: 'SettingsModal', template: '<div data-testid="settings-modal-stub" />' },
}))
vi.mock('@/components/workspace/Workspace.vue', () => ({
  default: { name: 'Workspace', template: '<div />' },
}))
vi.mock('@/components/sidebar/Sidebar.vue', () => ({
  default: { name: 'Sidebar', template: '<div data-testid="sidebar-stub" />' },
}))
vi.mock('@/composables/features/sidebar/useSidebar', () => ({
  useSidebar: () => ({ syncSessionToPanel: vi.fn() }),
}))

/** usePlatformChrome mock：共享态在 helpers/platform-chrome-mock（isFullscreen 换装真 ref + detectPlatform 可切换；
 *  TrafficLight.test.ts 同范式）。本文件默认平台 mac（jsdom 下真实模块也回退 'mac'，行为一致）。 */
vi.mock('@/composables/effects/usePlatformChrome', async () => {
  const { installPlatformChromeMock } = await import('@/__tests__/helpers/platform-chrome-mock')
  return installPlatformChromeMock('mac')
})

import AppShell from '@/components/shell/AppShell.vue'
import { useSidebarStore } from '@/stores/sidebar'

beforeEach(() => {
  setActivePinia(createPinia())
  platformChromeMock.isFullscreen.value = false
  platformChromeMock.isTopEdgeHovered.value = false
  platformChromeMock.detectPlatform.mockReturnValue('mac')
  // 折叠态/宽度持久化跨测试隔离：上一用例写入的持久化值不得泄漏进下一用例的 store 初始化
  localStorage.removeItem('taiji:side-collapsed')
  localStorage.removeItem('taiji:side-width')
})

describe('AppShell 拓扑渲染 gate（刻意调整形态回归防线）', () => {
  it('展开态：三个拓扑 testid 存在 + 关键类（py-[4px] pr-[4px] / 根无 gap / 卡缝 handle / aside pt-[44px] / main 透明布局容器）', () => {
    const wrapper = mount(AppShell)

    // ① app-shell 根容器：demo .app padding 4px 4px 4px 0（py-[4px] pr-[4px]，左 0 侧栏透明融合贴边）+ relative 定位基准
    const shell = wrapper.find('[data-testid="app-shell"]')
    expect(shell.exists()).toBe(true)
    expect(shell.classes()).toContain('py-[4px]')
    expect(shell.classes()).toContain('pr-[4px]')
    expect(shell.classes()).toContain('relative')
    // 根容器无 gap 类：侧栏-main 缝由 SidebarResizeHandle 元素承载（可拖动调宽），不走 flex gap
    expect(shell.classes().some((c) => c.startsWith('gap-'))).toBe(false)

    // ② 卡缝 handle（展开态渲染）：4px 缝本体（w-1）+ separator 语义
    const handle = wrapper.find('[data-testid="sidebar-resize-handle"]')
    expect(handle.exists()).toBe(true)
    expect(handle.classes()).toContain('w-1')
    expect(handle.attributes('role')).toBe('separator')

    // ③ aside：pt-[44px](44px) traffic-light 安全区恒定（px 定值）
    const aside = wrapper.find('[data-testid="app-shell-aside"]')
    expect(aside.exists()).toBe(true)
    expect(aside.classes()).toContain('pt-[44px]')

    // ④ main 布局容器：三卡化后壳样式（rounded/border/bg）下沉到内容卡，本体透明
    const main = wrapper.find('[data-testid="app-shell-main"]')
    expect(main.exists()).toBe(true)
    expect(main.classes()).not.toContain('rounded-[10px]')
    expect(main.classes()).not.toContain('border')
    expect(main.classes()).not.toContain('bg-surface')
  })

  it('折叠态：卡缝 handle 消失（main 贴左无缝），展开恢复', async () => {
    const sidebar = useSidebarStore()
    const wrapper = mount(AppShell)
    expect(wrapper.find('[data-testid="sidebar-resize-handle"]').exists()).toBe(true)

    sidebar.userCollapsed = true
    await nextTick()
    expect(wrapper.find('[data-testid="sidebar-resize-handle"]').exists()).toBe(false)

    sidebar.userCollapsed = false
    await nextTick()
    expect(wrapper.find('[data-testid="sidebar-resize-handle"]').exists()).toBe(true)
  })

  it('TrafficLight 挂载在 AsideRegion 内：left-[8px]/top-[14px] = 窗口 (8,18)，圆点中心 y25 与 chrome 行共线（ADR-0200）', () => {
    const wrapper = mount(AppShell)

    // traffic-light 在 aside 内（aside 左缘 x0 后 left-[8px] → 窗口 x8；top-[14px] + inset 4px + 半径 7 → 中心 y25）
    const tl = wrapper.find('.traffic-light')
    expect(tl.exists()).toBe(true)
    expect(tl.classes()).toContain('left-[8px]')
    expect(tl.element.parentElement).toBe(
      wrapper.find('[data-testid="app-shell-aside"]').element,
    )
  })

  it('TrafficLight 全屏态 opacity-0 + pointer-events-none 成对（review MF-1）', async () => {
    const wrapper = mount(AppShell)
    expect(wrapper.find('.traffic-light').exists()).toBe(true)
    // 全屏态灯组迁入顶部触发条 = DOM 换实例，expectFullscreenChromePairing 持首帧 DOMWrapper 不适用；
    // 每次态切换后按选择器重 find 校验成对（opacity-0 ⇔ pointer-events-none ⇔ 全屏且未到顶）
    const tlNow = () => wrapper.find('.traffic-light')
    expect(tlNow().classes()).not.toContain('opacity-0')

    platformChromeMock.isFullscreen.value = true
    await nextTick()
    expect(tlNow().classes()).toContain('opacity-0')
    expect(tlNow().classes()).toContain('pointer-events-none')

    platformChromeMock.isFullscreen.value = false
    await nextTick()
    expect(tlNow().classes()).not.toContain('opacity-0')
    expect(tlNow().classes()).not.toContain('pointer-events-none')
  })

  it('全屏态（win，custom 分支）：灯组迁入菜单栏横条（分歧登记 1.3；后代关系保 mouseleave 语义），常态在 aside', async () => {
    platformChromeMock.detectPlatform.mockReturnValue('win')
    const wrapper = mount(AppShell)
    // 常态：灯组在 aside，无触发条
    expect(wrapper.find('.traffic-light').element.parentElement).toBe(
      wrapper.find('[data-testid="app-shell-aside"]').element,
    )
    expect(wrapper.find('[data-testid="fullscreen-top-trigger"]').exists()).toBe(false)

    platformChromeMock.isFullscreen.value = true
    await nextTick()
    // 全屏：触发条（鼠标捕获区 44px）出现，内含菜单栏横条；灯组唯一实例且是横条后代（不重复渲染）
    const trigger = wrapper.find('[data-testid="fullscreen-top-trigger"]')
    expect(trigger.exists()).toBe(true)
    expect(trigger.classes()).toContain('h-[44px]')
    const menubar = wrapper.find('[data-testid="fullscreen-menubar"]')
    expect(menubar.exists()).toBe(true)
    expect(menubar.classes()).toContain('h-[24px]')
    expect(menubar.classes()).toContain('bg-surface-2')
    expect(menubar.classes()).toContain('border-hairline')
    const tls = wrapper.findAll('.traffic-light')
    expect(tls).toHaveLength(1)
    expect(tls[0].element.parentElement).toBe(menubar.element)
    // 灯组全屏态 top-[5px] = 24px 横条内垂直居中（灯心 y12 = 横条中线，原生菜单栏灯组位）
    expect(tls[0].classes()).toContain('top-[5px]')
    expect(tls[0].classes()).not.toContain('top-[14px]')
    // 横条初始藏窗口上缘外（-translate-y-full），鼠标到顶滑下（translate-y-0），离开缩回
    expect(menubar.classes()).toContain('-translate-y-full')
    expect(menubar.classes()).not.toContain('translate-y-0')

    await trigger.trigger('mouseenter')
    expect(platformChromeMock.isTopEdgeHovered.value).toBe(true)
    expect(menubar.classes()).toContain('translate-y-0')
    expect(tls[0].classes()).not.toContain('opacity-0')
    await trigger.trigger('mouseleave')
    expect(platformChromeMock.isTopEdgeHovered.value).toBe(false)
    expect(menubar.classes()).toContain('-translate-y-full')
    expect(tls[0].classes()).toContain('opacity-0')
  })

  it('mac（native 分支）全屏：不渲染自绘触发条（系统菜单栏联动接管），灯组恒隐藏', async () => {
    platformChromeMock.detectPlatform.mockReturnValue('mac')
    const wrapper = mount(AppShell)
    platformChromeMock.isFullscreen.value = true
    await nextTick()
    expect(wrapper.find('[data-testid="fullscreen-top-trigger"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="fullscreen-menubar"]').exists()).toBe(false)
    // 自绘灯组全屏恒 hidden（结构性保证：mac 不渲染触发条 → isTopEdgeHovered 恒 false →
    // hidden = isFullscreen && !hover 恒真），mac 全屏由系统菜单栏下拉自带灯组（分歧登记 1.3）
    const tl = wrapper.find('.traffic-light')
    expect(tl.element.parentElement).toBe(wrapper.find('[data-testid="app-shell-aside"]').element)
    expect(tl.classes()).toContain('opacity-0')
    expect(tl.classes()).toContain('pointer-events-none')
  })

  it('退出全屏：触发条卸载、灯组回 aside、顶部 hover 标记归零', async () => {
    platformChromeMock.detectPlatform.mockReturnValue('win')
    const wrapper = mount(AppShell)
    platformChromeMock.isFullscreen.value = true
    platformChromeMock.isTopEdgeHovered.value = true
    await nextTick()
    expect(wrapper.find('[data-testid="fullscreen-top-trigger"]').exists()).toBe(true)

    platformChromeMock.isFullscreen.value = false
    await nextTick()
    expect(wrapper.find('[data-testid="fullscreen-top-trigger"]').exists()).toBe(false)
    expect(wrapper.find('.traffic-light').element.parentElement).toBe(
      wrapper.find('[data-testid="app-shell-aside"]').element,
    )
    // 退出全屏时 hover 标记归零（触发条已卸载，mouseleave 不保证触发）——由 usePlatformChrome
    // 监听器负责；此处 mock 不走真实监听，锁死「归零」语义落在真实模块的 onFullscreenChanged
  })
})

describe('AppShell 三平台统一态（ADR-0200 全自绘档 + 圆角轮廓 A）', () => {
  // 自绘档前这里是「平台两态」：mac 保留根圆角 + 无拖拽条带，win/linux 无根圆角 + 有条带。
  // 全自绘档后 renderer 侧平台分支归零——三平台同一 DOM，参数化三值断言同一组期望，
  // 任一平台重新长出分支（圆角复活 / 条带 v-if 平台化）都会红。
  it.each(['mac', 'win', 'linux'] as const)(
    '%s 态：根节点无 rounded-[10px]（轮廓 A：方角窗口里应用内圆角会产生四角色差块）',
    (platform) => {
      platformChromeMock.detectPlatform.mockReturnValue(platform)
      const wrapper = mount(AppShell)

      const shell = wrapper.find('[data-testid="app-shell"]')
      expect(shell.classes()).not.toContain('rounded-[10px]')
      expect(shell.classes()).toContain('py-[4px]')
      expect(shell.classes()).toContain('pr-[4px]')
      expect(wrapper.find('[data-testid="app-shell-aside"]').classes()).toContain('pt-[44px]')
    },
  )

  it.each(['mac', 'win', 'linux'] as const)(
    '%s 态：aside-drag-strip 三平台渲染（自绘档 mac 亦自理拖拽，替代原系统拖拽区）',
    (platform) => {
      platformChromeMock.detectPlatform.mockReturnValue(platform)
      const wrapper = mount(AppShell)

      const strip = wrapper.find('[data-testid="aside-drag-strip"]')
      expect(strip.exists()).toBe(true)
      expect(strip.classes()).toContain('h-[44px]')
      expect(strip.classes()).toContain('[-webkit-app-region:drag]')
    },
  )

  it.each(['mac', 'win', 'linux'] as const)(
    '%s 态：TrafficLight 自绘圆点渲染（原 mac 空占位分支已删）',
    (platform) => {
      platformChromeMock.detectPlatform.mockReturnValue(platform)
      const wrapper = mount(AppShell)

      const dots = wrapper.findAll('.tl-dot')
      expect(dots).toHaveLength(3)
    },
  )

  it('折叠态：拖拽条带被 aside 折叠视觉裁剪（flexBasis:0 + overflow-hidden，登记接受的分叉）', async () => {
    platformChromeMock.detectPlatform.mockReturnValue('win')
    const sidebar = useSidebarStore()
    const wrapper = mount(AppShell)
    expect(wrapper.find('[data-testid="aside-drag-strip"]').exists()).toBe(true)

    sidebar.userCollapsed = true
    await nextTick()
    // aside 折叠 = flexBasis:0 + overflow-hidden → 条带仍在 DOM 但被裁剪不可见
    // （jsdom 不计算布局，断言裁剪机制而非视觉结果）；拖拽面缩回 PanelHeader 40px 标题栏
    const aside = wrapper.find('[data-testid="app-shell-aside"]')
    expect((aside.element as HTMLElement).style.flexBasis).toBe('0px')
    expect(aside.classes()).toContain('overflow-hidden')

    sidebar.userCollapsed = false
    await nextTick()
    expect((aside.element as HTMLElement).style.flexBasis).not.toBe('0px')
  })
})
