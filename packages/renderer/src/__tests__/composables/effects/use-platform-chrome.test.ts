// usePlatformChrome 真实模块单测：顶边 hover mousemove 监听（分歧登记 1.3 custom 分支）。
// 锁四件事：① 挂载条件 = 全屏 && fullscreenReveal==='custom'（mac native 不挂）；
// ② 阈值 y<=4 置真 / y>44 置假；③ 迟滞带（4<y<=44）保持当前态；④ 退出全屏摘监听并归零。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, defineComponent } from 'vue'

const ipcMock = vi.hoisted(() => {
  const cbs: ((v: boolean) => void)[] = []
  return {
    cbs,
    // lib/ipc 的 onFullscreenChanged(cb) 直通登记（jsdom 无 electronAPI，api?. 短路不会到这里）
    onFullscreenChanged: (cb: (v: boolean) => void) => {
      cbs.push(cb)
      return () => {}
    },
    windowToggleFullscreen: vi.fn(),
    windowIsFullscreen: vi.fn(async () => false),
  }
})
vi.mock('@/lib/ipc', () => ({
  onFullscreenChanged: ipcMock.onFullscreenChanged,
  windowToggleFullscreen: ipcMock.windowToggleFullscreen,
  windowIsFullscreen: ipcMock.windowIsFullscreen,
}))

import {
  usePlatformChrome,
  useTopEdgeHover,
  __resetChromeCapsMemoForTest,
  __resetTopEdgeHoverForTest,
  __resetPlatformChromeListenerForTest,
} from '@/composables/effects/usePlatformChrome'

const Probe = defineComponent({
  setup() {
    usePlatformChrome()
    const { isTopEdgeHovered } = useTopEdgeHover()
    return { isTopEdgeHovered }
  },
  template: '<div data-testid="probe">{{ isTopEdgeHovered }}</div>',
})

const winUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/148.0 Safari/537.36'
const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/148.0 Safari/537.36'

function setUa(ua: string): void {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })
}

const move = (y: number): void => {
  window.dispatchEvent(new MouseEvent('mousemove', { clientY: y }))
}

describe('usePlatformChrome 顶边 hover mousemove 监听（分歧登记 1.3）', () => {
  let uaDesc: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    ipcMock.cbs.length = 0
    __resetPlatformChromeListenerForTest()
    uaDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent')
    __resetChromeCapsMemoForTest()
    __resetTopEdgeHoverForTest()
  })

  afterEach(() => {
    if (uaDesc) Object.defineProperty(window.navigator, 'userAgent', uaDesc)
    setUa(winUa)
    __resetChromeCapsMemoForTest()
  })

  it('win 全屏：mousemove y<=4 置真 / y>44 置假 / 迟滞带保持', async () => {
    setUa(winUa)
    __resetChromeCapsMemoForTest()
    const w = mount(Probe)
    await flushPromises() // 启动同步查询（windowIsFullscreen→false）落定
    expect(w.text()).toBe('false')

    ipcMock.cbs.at(-1)!(true)
    await flushPromises()
    move(2) // y<=4 → 置真
    await nextTick()
    expect(w.text()).toBe('true')
    move(20) // 迟滞带 → 保持真
    await nextTick()
    expect(w.text()).toBe('true')
    move(300) // y>44 → 置假
    await nextTick()
    expect(w.text()).toBe('false')
  })

  it('win 非全屏：mousemove 不翻转（监听未挂载）', async () => {
    setUa(winUa)
    __resetChromeCapsMemoForTest()
    const w = mount(Probe)
    await flushPromises()
    move(2)
    expect(w.text()).toBe('false')
  })

  it('mac（native 分支）：即使全屏也不挂监听（系统菜单栏联动接管）', async () => {
    setUa(macUa)
    __resetChromeCapsMemoForTest()
    const w = mount(Probe)
    await flushPromises()
    ipcMock.cbs.at(-1)!(true)
    await flushPromises()
    move(2)
    expect(w.text()).toBe('false')
  })

  it('退出全屏：监听摘除 + hover 归零（再次 move 不翻转）', async () => {
    setUa(winUa)
    __resetChromeCapsMemoForTest()
    const w = mount(Probe)
    await flushPromises()
    ipcMock.cbs.at(-1)!(true)
    await flushPromises()
    move(2)
    await nextTick()
    expect(w.text()).toBe('true')

    ipcMock.cbs.at(-1)!(false)
    await flushPromises()
    expect(w.text()).toBe('false') // 摘除即归零
    move(2) // 监听已摘 → 不翻转
    await nextTick()
    expect(w.text()).toBe('false')
  })
})
