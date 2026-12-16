import { describe, expect, it, beforeEach , afterEach} from 'vitest'
import {
  SHELL_KEYBOARD_INSET_VAR,
  SHELL_VIEWPORT_HEIGHT_VAR,
  useVisualViewport,
  type VisualViewportLike,
} from '../use-visual-viewport'
import { mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { i18n } from '../../i18n'
import { sessionStore } from '../app-runtime'
import { hasConnectedOnce, shellConnectionState } from '../connection-view'
import { resetRouteForTesting } from '../route'
import App from '../../App.vue'


/** 假 viewport：监听器可枚举 + 手动派生事件（resize/scroll），height 可改写模拟键盘弹起 */
class FakeViewport implements VisualViewportLike {
  height = 800
  private readonly listeners = new Map<string, Set<() => void>>()

  addEventListener(type: 'resize' | 'scroll', listener: () => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: 'resize' | 'scroll', listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: 'resize' | 'scroll'): void {
    this.listeners.get(type)?.forEach((listener) => listener())
  }

  listenerCount(type: 'resize' | 'scroll'): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

function rootVar(): string {
  return document.documentElement.style.getPropertyValue(SHELL_VIEWPORT_HEIGHT_VAR)
}

function keyboardInsetVar(): string {
  return document.documentElement.style.getPropertyValue(SHELL_KEYBOARD_INSET_VAR)
}

describe('useVisualViewport 高度接管（§6.16）', () => {
  beforeEach(() => {
    document.documentElement.style.removeProperty(SHELL_VIEWPORT_HEIGHT_VAR)
    document.documentElement.style.removeProperty(SHELL_KEYBOARD_INSET_VAR)
  })

  it('启用即写入初值（挂载时高度即时正确，不等首个事件）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp)
    expect(rootVar()).toBe('800px')
    cleanup()
  })

  it('resize 事件 → 变量跟随（键盘弹起 height 收缩场景）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp)
    vp.height = 412
    vp.emit('resize')
    expect(rootVar()).toBe('412px')
    cleanup()
  })

  it('scroll 事件同样驱动更新（iOS 地址栏收缩可视区变化的另一事件源）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp)
    vp.height = 700
    vp.emit('scroll')
    expect(rootVar()).toBe('700px')
    cleanup()
  })

  it('cleanup 解绑监听：事件不再更新变量，且变量被清除（卸载不留壳外残留）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp)
    expect(vp.listenerCount('resize')).toBe(1)
    expect(vp.listenerCount('scroll')).toBe(1)
    cleanup()
    expect(vp.listenerCount('resize')).toBe(0)
    expect(vp.listenerCount('scroll')).toBe(0)
    vp.height = 300
    vp.emit('resize')
    expect(rootVar()).toBe('')
  })

  it('viewport 不可用（缺省且 window.visualViewport 为 null）→ 不接管、不抛错、零监听', () => {
    // happy-dom 的 window.visualViewport 为 undefined——缺省路径即注入 null 等价形态
    const cleanup = useVisualViewport(null)
    expect(rootVar()).toBe('')
    expect(() => cleanup()).not.toThrow()
  })
})

describe('键盘 inset 写入（mobile-redesign §4 B 地基）', () => {
  beforeEach(() => {
    document.documentElement.style.removeProperty(SHELL_KEYBOARD_INSET_VAR)
  })

  it('height < innerHeight → inset = 差值（iOS 键盘顶起形态）；同步驱动（无定时器）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp, () => 800)
    vp.height = 560
    vp.emit('resize')
    expect(keyboardInsetVar()).toBe('240px')
    cleanup()
  })

  it('height ≥ innerHeight → inset 归零（安卓 resizes-content：innerHeight 随页缩小，变量恒 0px）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp, () => 400)
    vp.height = 400
    vp.emit('resize')
    expect(keyboardInsetVar()).toBe('0px')
    // 负差值同样钳到 0（scroll 抖动防护）
    vp.height = 480
    vp.emit('scroll')
    expect(keyboardInsetVar()).toBe('0px')
    cleanup()
  })

  it('cleanup 清除 inset 变量（卸载不留壳外残留）', () => {
    const vp = new FakeViewport()
    const cleanup = useVisualViewport(vp, () => 800)
    vp.height = 500
    vp.emit('resize')
    expect(keyboardInsetVar()).toBe('300px')
    cleanup()
    expect(keyboardInsetVar()).toBe('')

  })
})

// ══════════════════════════════ safe-area.spec.ts 并入区（2026-12-16 fold）══════════════════════════════
//
// safe-area 环境量呈现测试（safe-area-inset-* 在 src 全目录的消费面锁定）——视口/安全区主题同族并入（visual-viewport + safe-area 同屏适配域），用例逐字保留。


// vitest 运行时 cwd 即包根（vitest.config.ts 所在目录）
const pkgRoot = process.cwd()

describe('A16: safe-area env() 消费存在（样式源断言，TC-8 形态）', () => {
  it('tokens.css 定义四向 --safe-area-* 变量（env(safe-area-inset-*, 0px) 带 0px 回退）', () => {
    const css = readFileSync(resolve(pkgRoot, 'src/styles/tokens.css'), 'utf-8')
    expect(css).toContain('--safe-area-top: env(safe-area-inset-top, 0px)')
    expect(css).toContain('--safe-area-right: env(safe-area-inset-right, 0px)')
    expect(css).toContain('--safe-area-bottom: env(safe-area-inset-bottom, 0px)')
    expect(css).toContain('--safe-area-left: env(safe-area-inset-left, 0px)')
  })

  it('index.html viewport 含 viewport-fit=cover（env() 非零前提，A16 证据锚点）', () => {
    const html = readFileSync(resolve(pkgRoot, 'index.html'), 'utf-8')
    expect(html).toMatch(/name="viewport"[^>]*viewport-fit=cover/)
  })
})

describe('A16: safe-area 布局类挂载（DOM 断言，TC-1 形态）', () => {
  let wrapper: ReturnType<typeof mountApp> | null = null

  function mountApp() {
    return mount(App, { global: { plugins: [i18n] } })
  }

  beforeEach(() => {
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  it('壳根 mobile-shell 挂顶部 + 横向 + 底部 safe-area 类（视图态无关，一处覆盖）', () => {
    wrapper = mountApp()
    const shell = wrapper.get('[data-testid="mobile-shell"]')
    expect(shell.classes()).toContain('pt-[var(--safe-area-top)]')
    expect(shell.classes()).toContain('pr-[var(--safe-area-right)]')
    expect(shell.classes()).toContain('pb-[var(--safe-area-bottom)]')
    expect(shell.classes()).toContain('pl-[var(--safe-area-left)]')
  })
})
