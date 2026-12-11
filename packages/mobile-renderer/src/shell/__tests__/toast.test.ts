// toast 单测 —— 移动壳轻量 Toast 通道（mobile-v3 §17.4 / AC-33）。
//
// shell/toast.ts 是模块级单槽状态（showToast 写入 + 显示窗期满自动撤展）；呈现层
// ShellToast.vue 纯展示消费。用例直接 mount ShellToast 断言用户可见形态（role=status
// 旁白位 + 文本渲染），timer 语义用 fake timers 确定性驱动（自动消退是显示语义常量，
// 非任务超时——ADR-0190 白名单口径，撤展不挂任何判死/重试语义）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ShellToast from '../../views/ShellToast.vue'
import { TOAST_DISPLAY_MS, __testing, showToast, toastMessage } from '../toast'

beforeEach(() => {
  vi.useFakeTimers()
  __testing.resetToastForTest()
})

afterEach(() => {
  __testing.resetToastForTest()
  vi.useRealTimers()
})

describe('shell/toast 单槽状态', () => {
  it('showToast 写入单槽文本（ShellToast 渲染 role=status 确认行）', () => {
    showToast('已复制')
    expect(toastMessage.value).toBe('已复制')
    const wrapper = mount(ShellToast)
    const node = wrapper.find('[data-testid="shell-toast"]')
    expect(node.exists()).toBe(true)
    expect(node.attributes('role')).toBe('status')
    expect(node.attributes('aria-live')).toBe('polite')
    expect(node.text()).toBe('已复制')
  })

  it('空槽不渲染（null = 不挂载确认行）', () => {
    const wrapper = mount(ShellToast)
    expect(wrapper.find('[data-testid="shell-toast"]').exists()).toBe(false)
  })

  it('窗期满自动撤展（TOAST_DISPLAY_MS 显示语义；fake timers 确定性驱动）', () => {
    showToast('已切换偏好')
    expect(toastMessage.value).toBe('已切换偏好')
    vi.advanceTimersByTime(TOAST_DISPLAY_MS - 1)
    expect(toastMessage.value).toBe('已切换偏好')
    vi.advanceTimersByTime(1)
    expect(toastMessage.value).toBeNull()
    const wrapper = mount(ShellToast)
    expect(wrapper.find('[data-testid="shell-toast"]').exists()).toBe(false)
  })

  it('后发覆盖先发：先发条窗期满不再撤后发条（覆盖式单槽，timer 单一）', () => {
    showToast('第一条')
    vi.advanceTimersByTime(TOAST_DISPLAY_MS - 1)
    showToast('第二条')
    // 先发条窗期满时后发条仍在场（先发 timer 已被 clearTimeout 摘除）
    vi.advanceTimersByTime(1)
    expect(toastMessage.value).toBe('第二条')
    // 后发条自己的窗期满才撤展
    vi.advanceTimersByTime(TOAST_DISPLAY_MS)
    expect(toastMessage.value).toBeNull()
  })

  it('resetToastForTest 清槽并摘除挂起 timer（跨用例隔离出口）', () => {
    showToast('残留条')
    __testing.resetToastForTest()
    expect(toastMessage.value).toBeNull()
    // 挂起 timer 已被摘除：推进窗期不产生副作用
    vi.advanceTimersByTime(TOAST_DISPLAY_MS * 2)
    expect(toastMessage.value).toBeNull()
  })
})
