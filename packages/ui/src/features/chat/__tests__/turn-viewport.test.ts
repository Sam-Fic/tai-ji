import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useTurnViewport } from '../composables/useTurnViewport'

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = []
  readonly observed: Element[] = []
  disconnected = false
  constructor(readonly callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this)
  }
  observe(el: Element): void { this.observed.push(el) }
  disconnect(): void { this.disconnected = true }
  emit(isIntersecting: boolean): void {
    const target = this.observed[0]
    this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
}

function fixture() {
  return defineComponent({
    setup() {
      const { root, offscreen } = useTurnViewport()
      return () => h('div', { ref: root, class: offscreen.value ? 'turn-offscreen' : '' }, 'turn')
    },
  })
}

afterEach(() => { vi.unstubAllGlobals(); MockIntersectionObserver.instances = [] })

describe('useTurnViewport', () => {
  it('按 IntersectionObserver 事实标记屏外并在视口内恢复，卸载断开观察', async () => {
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
    const wrapper = mount(fixture())
    await nextTick()
    const observer = MockIntersectionObserver.instances[0]
    expect(observer.observed).toEqual([wrapper.element])
    expect(wrapper.classes()).not.toContain('turn-offscreen')

    observer.emit(false)
    await nextTick()
    expect(wrapper.classes()).toContain('turn-offscreen')

    observer.emit(true)
    await nextTick()
    expect(wrapper.classes()).not.toContain('turn-offscreen')

    wrapper.unmount()
    expect(observer.disconnected).toBe(true)
  })

  it('无 IntersectionObserver 时保持可见，不回退轮询或滚动猜测', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const wrapper = mount(fixture())
    expect(wrapper.text()).toBe('turn')
    expect(wrapper.classes()).not.toContain('turn-offscreen')
    wrapper.unmount()
  })
})
