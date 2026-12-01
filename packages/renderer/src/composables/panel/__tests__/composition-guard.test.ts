/**
 * IME 组合态守卫单测（ADR-0207 输入统一）。
 *
 * 锁死合一判据 shouldSwallow 的双保险语义：窗口级组合标记（compositionstart/end
 * 挂 window capture）与事件自身 isComposing 任一为真即吞键——两条链手拼判据的
 * 收敛点，新增输入区的统一入口。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { useCompositionGuard } from '../composition-flag'

const Host = defineComponent({
  setup() {
    const { composing, shouldSwallow } = useCompositionGuard()
    return { composing, shouldSwallow }
  },
  render() { return h('div') },
})

function keyEvent(isComposing: boolean): KeyboardEvent {
  return { isComposing } as KeyboardEvent
}

describe('useCompositionGuard（ADR-0207）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('无组合态：吞键判据为 false', () => {
    const wrapper = mount(Host)
    expect(wrapper.vm.shouldSwallow(keyEvent(false))).toBe(false)
    wrapper.unmount()
  })

  it('compositionstart 后吞键（窗口 capture 监听生效），compositionend 后恢复', async () => {
    const wrapper = mount(Host)
    expect(wrapper.vm.shouldSwallow(keyEvent(false))).toBe(false)

    window.dispatchEvent(new Event('compositionstart'))
    await wrapper.vm.$nextTick()
    expect(wrapper.vm.composing).toBe(true)
    expect(wrapper.vm.shouldSwallow(keyEvent(false))).toBe(true)

    window.dispatchEvent(new Event('compositionend'))
    await wrapper.vm.$nextTick()
    expect(wrapper.vm.composing).toBe(false)
    expect(wrapper.vm.shouldSwallow(keyEvent(false))).toBe(false)
    wrapper.unmount()
  })

  it('事件自身 isComposing 为真时吞键（引擎乱序面双保险）', () => {
    const wrapper = mount(Host)
    expect(wrapper.vm.shouldSwallow(keyEvent(true))).toBe(true)
    wrapper.unmount()
  })
})
