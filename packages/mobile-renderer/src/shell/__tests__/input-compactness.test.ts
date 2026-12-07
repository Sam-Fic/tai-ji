// input-compactness 测试（P2-B 收尾，§14.2 紧凑模式闭环）。
//
// happy-dom 无 ResizeObserver 也无真实布局：vi.stubGlobal 注入可控触发的 stub（记录实例，
// 测试手动 dispatch callback）；目标元素 offsetHeight 与 documentElement.clientHeight 用
// defineProperty 注入（happy-dom 默认恒 0，无法驱动阈值判定）。
//
// 锁定四组契约：
//   ① 阈值判定：footer 高 / app 高 > 45% → 紧凑；降回 → 翻回（ResizeObserver 回调驱动，
//     同一 observer 实例多次触发）
//   ② visualViewport resize 补算路径（键盘弹起改 app 高而 footer 高不变的场景）
//   ③ 卸载不重置（#118 跨挂载存活语义——todayStart #114 判例）
//   ④ 重挂载立即重评估（onMounted 首算，值即时校正）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { __testing, useInputCompactness, useInputCompactnessMeasurement } from '../input-compactness'

/** 可控触发的 ResizeObserver stub（happy-dom 无此全局；记录实例供测试手动 dispatch） */
class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  private readonly callback: ResizeObserverCallback
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  /** 手动触发评估回调（真实几何变化的测试等价物） */
  trigger(): void {
    this.callback([], this as unknown as ResizeObserver)
  }
}

/** 测量接线宿主（真实 composable + 轻量 stub 宿主——测量行为本体在模块，不在 ChatScreen 装配） */
function mountMeasurer(): { wrapper: VueWrapper; targetEl: HTMLElement } {
  const Host = defineComponent({
    setup() {
      const target = ref<HTMLElement | null>(null)
      useInputCompactnessMeasurement(target)
      return () => h('div', { ref: target, 'data-testid': 'measure-target' })
    },
  })
  const wrapper = mount(Host)
  return { wrapper, targetEl: wrapper.get('[data-testid="measure-target"]').element as HTMLElement }
}

function stubOffsetHeight(el: HTMLElement, value: number): void {
  Object.defineProperty(el, 'offsetHeight', { value, configurable: true })
}

function stubViewportHeight(value: number): void {
  Object.defineProperty(document.documentElement, 'clientHeight', { value, configurable: true })
}

/** 假 visualViewport（收编 window.visualViewport 的 resize 监听，测试手动触发） */
function stubVisualViewport(): { fire: () => void } {
  const listeners: Array<() => void> = []
  Object.defineProperty(window, 'visualViewport', {
    value: {
      addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
      removeEventListener: (_type: string, listener: () => void) => {
        const i = listeners.indexOf(listener)
        if (i >= 0) listeners.splice(i, 1)
      },
    },
    configurable: true,
  })
  return { fire: () => listeners.forEach((l) => l()) }
}

const compact = useInputCompactness()

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  MockResizeObserver.instances = []
  __testing.resetInputCompactForTest()
  stubViewportHeight(1000)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('input-compactness 测量（P2-B 收尾）', () => {
  it('footer 高度未超 45% → 不紧凑；超阈值触发回调 → 翻紧凑；降回 → 翻回', () => {
    const { wrapper, targetEl } = mountMeasurer()
    expect(compact.value).toBe(false)

    stubOffsetHeight(targetEl, 500) // 50% > 45%
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(true)

    stubOffsetHeight(targetEl, 200) // 20% < 45%，同一 observer 再触发
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(false)
    wrapper.unmount()
  })

  it('visualViewport resize 触发补算（app 高变化而 footer 高不变的键盘场景）', () => {
    // stub 先于 mount（onMounted 注册 listener 时才能拿到假 viewport）
    const vp = stubVisualViewport()
    const { wrapper, targetEl } = mountMeasurer()
    stubOffsetHeight(targetEl, 450)

    // footer 45% of 1000 = 不超阈值（0.45 不大于 0.45）
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(false)

    // 键盘弹起 app 高收缩 → 同一 footer 占比越阈；resive 补算路径驱动翻转
    stubViewportHeight(900)
    vp.fire()
    expect(compact.value).toBe(true)
    wrapper.unmount()
  })

  it('卸载不重置（#118 跨挂载存活），重挂载首帧立即重评估校正', () => {
    const first = mountMeasurer()
    stubOffsetHeight(first.targetEl, 800)
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(true)
    first.wrapper.unmount()

    // 卸载后残留值不重置（跨挂载存活语义）
    expect(compact.value).toBe(true)

    // 重挂载 onMounted 立即评估（未 stub offsetHeight = happy-dom 缺省 0 → 非紧凑）
    const second = mountMeasurer()
    expect(compact.value).toBe(false)
    second.wrapper.unmount()
  })
})
