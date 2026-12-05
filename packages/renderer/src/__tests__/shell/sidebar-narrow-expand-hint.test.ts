/**
 * 窄窗展开提示交互链（issue #79 方案 D）：PanelHeader 展开钮 × 壳层 composable 真实组合。
 *
 * 覆盖（issue #79 方案 D 交互组件验收：提示出现 + 展开意图记录 + 拉宽后自动展开联动）：
 *  - 窄窗强制收起态点卡头展开钮 → toast 提示出现（文案 = zh-CN sidebarNarrowHint）+
 *    悬停 title 换窄窗文案（sidebarNarrowTooltip）+ 意图=展开（userCollapsed=false）且侧栏仍折叠
 *  - 同文案在列去重：重复点击不堆叠相同提示
 *  - 拉宽出断点（useNarrowWindowCollapse 真 matchMedia change 路径）→ 强制解除自动弹回展开，
 *    卡头 chrome 槽位（含展开钮）消失
 *  - 仅点击时触发：mount 即窄窗不自动弹提示；非窄窗态点展开钮正常展开且无提示
 *
 * 组合方式：宿主组件 setup 挂 useNarrowWindowCollapse + useSidebarNarrowExpandHint
 * （AppShell 的真实挂载组合），渲染真 PanelHeader——比单 mount composable 多覆盖
 * 「卡头按钮点击 → store → 壳层提示」的组件链路，比 mount AppShell 少拖全壳依赖树。
 *
 * Mock 策略（沿用 trace-view.test.ts 的 PanelHeader mount mock 集 + 窄窗节 fake MQL）：
 *  - usePlatformChrome → platformChromeMock（mac；PanelHeader 读 isFullscreen）
 *  - '@/api' spread actual 仅覆写 session 两成员（useSidebar 端口装配链，trace-view 先例）
 *  - matchMedia → 可控 FakeMql；真实断点串由 shared 常量拼出（media 断言锁单一来源）
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/shell/sidebar-narrow-expand-hint.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { platformChromeMock } from '@/__tests__/helpers/platform-chrome-mock'

vi.mock('@/composables/effects/usePlatformChrome', async () => {
  const { installPlatformChromeMock } = await import('@/__tests__/helpers/platform-chrome-mock')
  return installPlatformChromeMock('mac')
})

const apiMock = vi.hoisted(() => ({
  getTraceEntries: vi.fn(),
  fetchCurrentSystemPrompt: vi.fn(),
}))
vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>()
  return {
    ...actual,
    session: {
      ...actual.session,
      getTraceEntries: apiMock.getTraceEntries,
      fetchCurrentSystemPrompt: apiMock.fetchCurrentSystemPrompt,
    },
  }
})

import PanelHeader from '@/components/panel/PanelHeader.vue'
import { useNarrowWindowCollapse } from '@/composables/shell/useNarrowWindowCollapse'
import { useSidebarNarrowExpandHint } from '@/composables/shell/useSidebarNarrowExpandHint'
import { useSidebarStore } from '@/stores/sidebar'
import { useToast } from '@/composables/useToast'
import { NARROW_WINDOW_MAX_WIDTH_PX } from '@taiji/shared'
import zhCN from '@/i18n/locales/zh-CN'

/** 提示/悬停文案（断言基准 = zh-CN locale 真值，不抄字面量） */
const HINT: string = zhCN.panel.header.sidebarNarrowHint
const TOOLTIP: string = zhCN.panel.header.sidebarNarrowTooltip

/** 可控假 MQL：matches 可写 + 手动派发 change（useGlobalShortcuts-forward-keys 同款替身） */
interface FakeMql { // oe-exempt:20261011:test:matchMedia 测试替身类型（无 MQL 实装环境），单实现即终态非等待变体
  matches: boolean
  listeners: Array<(e: { matches: boolean }) => void>
  addEventListener(type: string, fn: (e: { matches: boolean }) => void): void
  removeEventListener(type: string, fn: (e: { matches: boolean }) => void): void
  dispatch(matches: boolean): void
}

function installFakeMatchMedia(initialMatches: boolean): FakeMql {
  const mql: FakeMql = {
    matches: initialMatches,
    listeners: [],
    addEventListener(_type, fn) {
      this.listeners.push(fn)
    },
    removeEventListener(_type, fn) {
      const i = this.listeners.indexOf(fn)
      if (i >= 0) this.listeners.splice(i, 1)
    },
    dispatch(matches) {
      this.matches = matches
      this.listeners.forEach((fn) => fn({ matches }))
    },
  }
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue(mql as unknown as MediaQueryList))
  return mql
}

/** 宿主：AppShell 的窄窗两 composable 真实挂载组合 + 真 PanelHeader */
async function mountHost(initialNarrow: boolean) {
  const mql = installFakeMatchMedia(initialNarrow)
  const Host = defineComponent({
    setup() {
      useNarrowWindowCollapse()
      useSidebarNarrowExpandHint()
      return () =>
        h(PanelHeader, { sessionLabel: 'hint-t', status: 'done' })
    },
  })
  const wrapper = mount(Host)
  // useNarrowWindowCollapse 在 onMounted 才写 viewportNarrow（宿主钩子晚于子组件渲染），
  // PanelHeader 的 chrome 槽位更新落在下一 tick——flush 后 DOM 才反映窄窗折叠形态
  await nextTick()
  return { wrapper, mql }
}

/** toast 单例是模块级状态：每用例清空在列列表，断言只看本用例触发的提示 */
function resetToasts(): void {
  useToast().toasts.value = []
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.unstubAllGlobals()
  localStorage.removeItem('taiji:side-collapsed')
  localStorage.removeItem('taiji:side-width')
  resetToasts()
  platformChromeMock.isFullscreen.value = false
})

describe('窄窗展开提示交互链（#79 方案 D：PanelHeader × 壳层 composable）', () => {
  it('媒体查询串由 shared 阈值拼出（NARROW_WINDOW_MAX_WIDTH_PX 单一来源）', async () => {
    const { wrapper } = await mountHost(false)
    const queries = vi.mocked(globalThis.matchMedia).mock.calls.map((call) => call[0])
    expect(queries).toEqual([`(max-width: ${NARROW_WINDOW_MAX_WIDTH_PX}px)`])
    wrapper.unmount()
  })

  it('mount 即窄窗不自动弹提示（仅点击时触发，裁决点⑤）', async () => {
    const { wrapper } = await mountHost(true)
    const sidebar = useSidebarStore()
    expect(sidebar.viewportNarrow).toBe(true)
    expect(sidebar.collapsed).toBe(true)
    expect(useToast().toasts.value).toEqual([])
    wrapper.unmount()
  })

  it('窄窗强制收起态点展开钮 → 提示出现（warning）+ 悬停 title 换窄窗文案 + 意图=展开仍折叠', async () => {
    const { wrapper } = await mountHost(true)
    const sidebar = useSidebarStore()
    const toggle = wrapper.find('[data-testid="sidebar-collapse-toggle"]')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes('title')).toBe(TOOLTIP)

    await toggle.trigger('click')

    const toasts = useToast().toasts.value
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.message).toBe(HINT)
    expect(toasts[0]!.message).toContain('拉宽')
    expect(toasts[0]!.type).toBe('warning')
    // 展开意图已记录（拉宽后兑现的依据），强制收起态界面不变
    expect(sidebar.userCollapsed).toBe(false)
    expect(sidebar.collapsed).toBe(true)
    expect(sidebar.narrowExpandRequestCount).toBe(1)
    wrapper.unmount()
  })

  it('重复点击去重：同文案在列时不再入列（toast 恒 1 条）', async () => {
    const { wrapper } = await mountHost(true)
    const toggle = wrapper.find('[data-testid="sidebar-collapse-toggle"]')
    await toggle.trigger('click')
    await toggle.trigger('click')
    await toggle.trigger('click')

    const toasts = useToast().toasts.value
    expect(toasts).toHaveLength(1)
    expect(useSidebarStore().narrowExpandRequestCount).toBe(3)
    wrapper.unmount()
  })

  it('拉宽出断点 → 强制解除自动弹回展开，卡头 chrome 槽位（含展开钮）消失', async () => {
    const { wrapper, mql } = await mountHost(true)
    const sidebar = useSidebarStore()
    expect(wrapper.find('[data-testid="sidebar-collapse-toggle"]').exists()).toBe(true)

    mql.dispatch(false)
    await nextTick()

    expect(sidebar.viewportNarrow).toBe(false)
    expect(sidebar.userCollapsed).toBe(false)
    expect(sidebar.collapsed).toBe(false)
    expect(wrapper.find('[data-testid="sidebar-collapse-toggle"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('非窄窗态点展开钮 → 正常展开且无提示（不产生窄窗展开请求）', async () => {
    const { wrapper } = await mountHost(false)
    const sidebar = useSidebarStore()
    // 手动收起（用户显式意图）→ 卡头 chrome 槽位出现展开钮
    sidebar.userCollapsed = true
    await nextTick()
    const toggle = wrapper.find('[data-testid="sidebar-collapse-toggle"]')
    expect(toggle.exists()).toBe(true)
    // 非窄窗态悬停文案 = 常规「展开侧栏」，不是窄窗文案
    expect(toggle.attributes('title')).toBe(zhCN.panel.header.toggleSidebarExpand)

    await toggle.trigger('click')

    expect(sidebar.collapsed).toBe(false)
    expect(sidebar.narrowExpandRequestCount).toBe(0)
    expect(useToast().toasts.value).toEqual([])
    wrapper.unmount()
  })
})
