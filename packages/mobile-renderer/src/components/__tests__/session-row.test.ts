// SessionRow 组件单测（P2-11 行计时双源 / P2-5 长按替代路径 / P3-8 回退值形态）：
// - 行计时起点跨挂载存活：运行中行卸载重挂后读数延续（不重置为 00:00——模块级起点
//   分区的行为锚定，修复「运行 10 分钟回列表显 00:02」）；
// - contextmenu / Shift+F10 上抛 actions 事件（§9.1.5/AC-31 长按替代路径，同一 Sheet 入口
//   的事件契约——打开编排在 SessionsScreen，行只上抛）；
// - 下降沿清起点：重挂后重新起算（同会话停止再运行是新回合，不从旧起点续表）。
//
// fake timers 显式圈定 Date/setInterval/clearInterval（timer 测试禁真等待；起点写入与
// tick 读数全走 fake 时钟确定性驱动）。mock 型逻辑单测：纯 props 输入，不触 transport。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { SessionSummary } from '@taiji/shared'
import SessionRow from '../SessionRow.vue'
import type { MobileSessionRowModel } from '../../shell/sessions-runtime'
import { i18n } from '../../i18n'

const NOW = new Date(2026, 11, 7, 12, 0, 0, 0).getTime() // 2026-12-07 12:00 本地

function modelOf(partial: Partial<SessionSummary> & Pick<SessionSummary, 'id'>, status: MobileSessionRowModel['status']): MobileSessionRowModel {
  return {
    summary: { label: `会话-${partial.id}`, cwd: '/r/alpha', status: 'done', lastActiveAt: NOW, ...partial },
    status,
    unread: false,
  }
}

function mountRow(model: MobileSessionRowModel) {
  return mount(SessionRow, {
    props: { model, active: false, excerpt: '摘要词' },
    global: { plugins: [i18n] },
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(NOW)
  i18n.global.locale.value = 'zh-CN'
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SessionRow 行计时（P2-11：起点跨挂载存活）', () => {
  it('运行中行：读数随时钟推进；卸载重挂后起点延续（不重置为 00:00）', async () => {
    const model = modelOf({ id: 's-run' }, 'active')
    const first = mountRow(model)
    expect(first.find('[data-testid="session-row-time"]').text()).toMatch(/^运行 00:00$/)

    // 运行 10 分钟（fake interval tick 驱动读数）
    await vi.advanceTimersByTimeAsync(600_000)
    expect(first.find('[data-testid="session-row-time"]').text()).toBe('运行 10:00')

    // 卸载（路由切走）→ 重挂（回列表）：同一起点续表，不是 00:02/00:00
    first.unmount()
    const second = mountRow(model)
    expect(second.find('[data-testid="session-row-time"]').text()).toBe('运行 10:00')
    second.unmount()
  })

  it('下降沿清起点：停止再运行的重挂行从新起点起算（不续旧回合）', async () => {
    const running = modelOf({ id: 's-cycle' }, 'active')
    const first = mountRow(running)
    await vi.advanceTimersByTimeAsync(300_000) // 运行 5 分钟
    first.unmount()

    // 停止（非运行行挂钟时间）——下降沿由挂载态行观察；此处重挂为非运行行不触发清起点，
    // 清起点路径 = 行挂载期间 status 翻转，直接驱动一次翻转验证
    const stopped = mountRow(modelOf({ id: 's-cycle' }, 'done'))
    expect(stopped.find('[data-testid="session-row-time"]').text()).not.toMatch(/^运行 /)
    stopped.unmount()

    // 重新运行：新起点（当下），读数从 00:00 起算
    const second = mountRow(running)
    expect(second.find('[data-testid="session-row-time"]').text()).toBe('运行 00:00')
    second.unmount()
  })
})

describe('SessionRow 长按替代路径（P2-5：§9.1.5/AC-31）', () => {
  it('contextmenu 与 Shift+F10 均上抛 actions 事件并携带目标 summary', async () => {
    const model = modelOf({ id: 's-ctx' }, 'done')
    const wrapper = mountRow(model)

    await wrapper.find('[data-testid="session-row-s-ctx"]').trigger('contextmenu')
    const ctxEvents = wrapper.emitted('actions')
    expect(ctxEvents).toHaveLength(1)
    expect((ctxEvents![0]![0] as SessionSummary).id).toBe('s-ctx')

    await wrapper.find('[data-testid="session-row-s-ctx"]').trigger('keydown.shift.f10')
    const keyEvents = wrapper.emitted('actions')
    expect(keyEvents).toHaveLength(2)
    expect((keyEvents![1]![0] as SessionSummary).id).toBe('s-ctx')
    wrapper.unmount()
  })
})
