// TimingMenu 单测 —— 投递时机双档菜单（G6，spec §10.12）+ 锚定期锁定（G7，§10.14）。
//
// 本地弹出控件（非 sheet-manager 槽）：caret 开关 + menuitemradio 单选 + 键盘切换 +
// Esc/外点关闭 + 锚定锁定（queueEditAnchorOf 非 null = 锚定编辑存续，恒 disabled）。
// 用户可见 DOM 断言：aria-expanded、role=menuitemradio 的 aria-checked、disabled 形态。
//
// 测试基建注意（沿用 model-sheet.test 先例）：
// - attachTo: document.body —— Esc/外点关闭挂 document capture 监听，detached 树上的
//   事件不经过 document 路径（不 attach 收不到），用后 unmount 摘节点；
// - locale 显式锚定 zh-CN —— happy-dom navigator.language 默认 en-US，文案断言锚定中文词表。
// - 锚定 mock 按用例预置 —— anchorLocked 是无响应源的 computed（mock 返回值变化不重算），
//   「开菜单后锚定再上锁」的组合态在单 mount 内结构性不可达，不做凑数断言。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { i18n } from '../../i18n'
import TimingMenu from '../TimingMenu.vue'
import type { DeliveryTiming } from '../delivery-timing'

const { anchorMock } = vi.hoisted(() => ({ anchorMock: vi.fn<() => string | null>() }))

vi.mock('../../shell/app-runtime', () => ({
  queueEditAnchorOf: anchorMock,
}))

const setTimingMock = vi.fn<(next: DeliveryTiming) => void>()

function mountMenu(timing: DeliveryTiming = 'steer', disabled = false): VueWrapper {
  return mount(
    TimingMenu,
    {
      props: {
        sessionId: 'sid-timing',
        timing,
        setTiming: setTimingMock,
        disabled,
      },
      global: { plugins: [i18n] },
      attachTo: document.body,
    },
  )
}

let wrapper: VueWrapper | null = null

async function openMenu(timing: DeliveryTiming = 'steer'): Promise<VueWrapper> {
  wrapper = mountMenu(timing)
  await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
  return wrapper
}

beforeEach(() => {
  setTimingMock.mockReset()
  anchorMock.mockReset()
  anchorMock.mockReturnValue(null)
  i18n.global.locale.value = 'zh-CN'
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('TimingMenu 开合', () => {
  it('初始关态：菜单不在 DOM，caret aria-expanded=false', () => {
    wrapper = mountMenu()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="mobile-timing-caret"]').attributes('aria-expanded')).toBe('false')
  })

  it('点 caret 开菜单：两个 menuitemradio 在场，aria-checked 与 timing prop 同步', async () => {
    wrapper = await openMenu('steer')
    expect(wrapper.get('[data-testid="mobile-timing-caret"]').attributes('aria-expanded')).toBe('true')
    const steer = wrapper.get('[data-testid="mobile-timing-steer"]')
    const followUp = wrapper.get('[data-testid="mobile-timing-followup"]')
    expect(steer.attributes('aria-checked')).toBe('true')
    expect(followUp.attributes('aria-checked')).toBe('false')
    expect(steer.classes()).toContain('bg-bg-active')
    expect(wrapper.get('[data-testid="mobile-timing-menu"]').text()).toContain('下一轮边界注入')
    expect(wrapper.get('[data-testid="mobile-timing-menu"]').text()).toContain('本轮停处延展')
  })

  it('timing prop 变化 → aria-checked 跟随（宿主下发单选态）', async () => {
    wrapper = await openMenu('steer')
    await wrapper.setProps({ timing: 'followUp' })
    expect(wrapper.get('[data-testid="mobile-timing-steer"]').attributes('aria-checked')).toBe('false')
    expect(wrapper.get('[data-testid="mobile-timing-followup"]').attributes('aria-checked')).toBe('true')
  })

  it('点 steer/followUp 项 → setTiming 回传该档 + 菜单收起', async () => {
    wrapper = await openMenu('steer')
    await wrapper.get('[data-testid="mobile-timing-followup"]').trigger('click')
    expect(setTimingMock).toHaveBeenCalledWith('followUp')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
  })
})

describe('TimingMenu 键盘与外部关闭', () => {
  it('开态 ArrowDown/ArrowUp 切换档位（读 props.timing 当前值；菜单保持在场）', async () => {
    wrapper = await openMenu('steer')
    await wrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowDown' })
    expect(setTimingMock).toHaveBeenCalledWith('followUp')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)
    // 宿主按回执更新 prop 后再按 ArrowUp：当前档 followUp → 切回 steer（setTimingMock 是无状态 mock，
    // 不更新 props，故中途显式 setProps 模拟宿主同步）
    await wrapper.setProps({ timing: 'followUp' })
    await wrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowUp' })
    expect(setTimingMock).toHaveBeenCalledWith('steer')
  })

  it('关态键盘不响应（onKeydown 早退，无 setTiming 副作用）', () => {
    wrapper = mountMenu()
    wrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowDown' })
    expect(setTimingMock).not.toHaveBeenCalled()
  })

  it('Esc 关菜单并 stopPropagation（不冒泡关闭宿主浮层；document 直派 AT_TARGET 触达 capture）', async () => {
    wrapper = await openMenu()
    const evt = new KeyboardEvent('keydown', { key: 'Escape' })
    const stopSpy = vi.spyOn(evt, 'stopPropagation')
    document.dispatchEvent(evt)
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(stopSpy).toHaveBeenCalled()
  })

  it('菜单外 pointerdown 关菜单；菜单内 pointerdown 不关（happy-dom：元素派发走 capture 路径，body 直派不触达）', async () => {
    wrapper = await openMenu()
    // 外部点击（target = 外部元素，不在 rootEl 内）→ 关
    const ext = document.createElement('div')
    document.body.appendChild(ext)
    ext.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await nextTick()
    ext.remove()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    // 重开后内部点击（target = caret 元素自身在 rootEl 内）→ 保持在场
    await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    const caretEl = wrapper.get('[data-testid="mobile-timing-caret"]').element
    caretEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)
  })
})

describe('TimingMenu 锁定形态', () => {
  it('disabled prop（askLock）→ caret disabled 不可开', () => {
    wrapper = mountMenu('steer', true)
    expect(wrapper.get('[data-testid="mobile-timing-caret"]').attributes('disabled')).toBeDefined()
  })

  it('锚定锁定（queueEditAnchorOf 非 null）→ caret disabled，关闭态也不可再开（S2-F17）', () => {
    anchorMock.mockReturnValue('client-uuid-1')
    wrapper = mountMenu()
    const caret = wrapper.get('[data-testid="mobile-timing-caret"]')
    expect(caret.attributes('disabled')).toBeDefined()
    caret.trigger('click')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
  })
})
