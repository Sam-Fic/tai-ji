// Sheet 单槽状态机单测（remote-use-mobile-v2 §6.13 验收条款 3：打开新的先关旧的；
// spec §4.3 浮层互斥 / A36 同一时刻最多一个 Sheet；mobile-v3 P0 枝 1：判别联合载荷 +
// 单槽替换 + 焦点起点记忆 + closeAutoFocus 三分支守卫）。
//
// 纯逻辑单测（manager 槽位状态机 + 焦点链，happy-dom 承载焦点 API）；壳级 Sheet 挂载
// 消费（App 级占位挂载 / 守卫绑定 / 消费方关闭）归 mobile-shell.spec.ts。本单元锁
// manager 自身契约：单槽覆盖语义 + 判别载荷 + 封闭词表 + 同名幂等 + 起点生命周期。
//
// 并簇登记：toast.test.ts 已并入本文件（test-growth files 并簇，2026-12-11）——
// toast 与 sheet 同族（壳级单槽状态机：单槽写入 + 覆盖语义 + 消费方呈现隔离）。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { watch } from 'vue'
import ShellToast from '../../views/ShellToast.vue'
import { TOAST_DISPLAY_MS, __testing as toastTesting, showToast, toastMessage } from '../toast'
import {
  activeSheet,
  closeSheet,
  consumeSheetFocusAnchor,
  handleSheetCloseAutoFocus,
  openSheet,
  resetSheetManagerForTesting,
  sheetFocusAnchor,
  sheetPayloadOf,
  sheetSessionIdOf,
  sheetState,
  type SheetName,
  type ToolDetailSheetPayload,
} from '../sheet-manager'

const toolPayload: ToolDetailSheetPayload = {
  sessionId: 'sid-tool',
  toolCallId: 'tc-1',
  toolCallSiblingIds: ['tc-1', 'tc-2'],
}

describe('Sheet 单例互斥（§6.13）', () => {
  beforeEach(() => {
    resetSheetManagerForTesting()
  })

  it('初始全关（null）；打开即活动槽位', () => {
    expect(activeSheet.value).toBeNull()
    expect(sheetState.value).toBeNull()
    openSheet('form')
    expect(activeSheet.value).toBe('form')
  })

  it('打开新的先关旧的（单槽覆盖：旧 Sheet 不残留）', () => {
    openSheet('sessionActions')
    expect(activeSheet.value).toBe('sessionActions')
    openSheet('model')
    expect(activeSheet.value).toBe('model')
    openSheet('newTask')
    expect(activeSheet.value).toBe('newTask')
  })

  it('带载荷槽被普通槽顶掉（单槽覆盖），载荷随槽清空', () => {
    openSheet('toolDetail', toolPayload)
    expect(sheetPayloadOf('toolDetail')).toEqual(toolPayload)
    openSheet('newTask')
    expect(activeSheet.value).toBe('newTask')
    expect(sheetPayloadOf('toolDetail')).toBeUndefined()
  })

  it('closeSheet 归 null；null 态调用幂等', () => {
    openSheet('permission')
    closeSheet()
    expect(activeSheet.value).toBeNull()
    expect(() => closeSheet()).not.toThrow()
    expect(activeSheet.value).toBeNull()
  })

  it('无载荷同名重复打开幂等（不翻转、不闪烁）', () => {
    openSheet('subagentList')
    openSheet('subagentList')
    expect(activeSheet.value).toBe('subagentList')
  })

  it('Sheet 名词表封闭（S2-F27 现行 10 槽：r2-s2 新增 inputOverlay/queue；新增 Sheet 先扩表）', () => {
    const all: SheetName[] = [
      'newTask',
      'sessionActions',
      'form',
      'permission',
      'model',
      'subagentList',
      'toolDetail',
      'diffReview',
      'inputOverlay',
      'queue',
    ]
    expect(all).toHaveLength(10)
  })
})

describe('判别联合载荷（mobile-v3 P0 枝 1）', () => {
  beforeEach(() => {
    resetSheetManagerForTesting()
  })

  it('toolDetail 载荷入槽：sheetPayloadOf 判别收窄，sheetState 槽位携带 payload', () => {
    openSheet('toolDetail', toolPayload)
    expect(activeSheet.value).toBe('toolDetail')
    expect(sheetState.value).toEqual({ name: 'toolDetail', payload: toolPayload })
    expect(sheetPayloadOf('toolDetail')).toEqual(toolPayload)
    expect(sheetPayloadOf('diffReview')).toBeUndefined()
    // 判别收窄：name === 'toolDetail' 成员上 payload 形状可直取（类型层同款断言在 .types.ts）
    const s = sheetState.value
    expect(s?.name === 'toolDetail' && s.payload.toolCallId).toBe('tc-1')
  })

  it('同名重开幂等：载荷更新不重放（槽名不变 → 槽位视图零变化，载荷原地更新）', () => {
    openSheet('toolDetail', toolPayload)
    const replayed: Array<string | null> = []
    // flush:'sync'：computed 槽名变化即时通知——同名重开不产生任何通知（「不重放」机器判据）
    const stop = watch(activeSheet, (n) => replayed.push(n), { flush: 'sync' })
    openSheet('toolDetail', { ...toolPayload, toolCallId: 'tc-2' })
    stop()
    expect(replayed).toEqual([])
    expect(sheetPayloadOf('toolDetail')?.toolCallId).toBe('tc-2')
  })

  it('sheetSessionIdOf：会话上下文槽载荷 sessionId；无载荷槽恒 null', () => {
    expect(sheetSessionIdOf()).toBeNull()
    openSheet('toolDetail', toolPayload)
    expect(sheetSessionIdOf()).toBe('sid-tool')
    openSheet('diffReview', { sessionId: 'sid-diff', filePath: 'src/app.ts' })
    expect(sheetSessionIdOf()).toBe('sid-diff')
    openSheet('model')
    expect(sheetSessionIdOf()).toBeNull()
  })

  it('runSettings 载荷引用形态（W4）：只携带归属 sessionId，数值由 Sheet 现查分区', () => {
    openSheet('runSettings', { sessionId: 'sid-run' })
    expect(activeSheet.value).toBe('runSettings')
    expect(sheetPayloadOf('runSettings')).toEqual({ sessionId: 'sid-run' })
    // 形状锁：快照三件套已退役，载荷键集恒 = ['sessionId']（引用形态，无窗口值成员）
    const p = sheetPayloadOf('runSettings')
    expect(p !== undefined && Object.keys(p)).toEqual(['sessionId'])
    expect(sheetSessionIdOf()).toBe('sid-run')
  })

  it('queue 载荷化（P3-14 §12.3）：queue 槽进会话上下文槽判（sheetSessionIdOf 非 null）', () => {
    openSheet('queue', { sessionId: 'sid-queue' })
    expect(activeSheet.value).toBe('queue')
    expect(sheetPayloadOf('queue')).toEqual({ sessionId: 'sid-queue' })
    expect(sheetSessionIdOf()).toBe('sid-queue')
    // 单槽覆盖后载荷随槽清空，sheetSessionIdOf 回落 null
    openSheet('model')
    expect(sheetPayloadOf('queue')).toBeUndefined()
    expect(sheetSessionIdOf()).toBeNull()
  })
})

describe('焦点起点记忆（mobile-v3 P0 枝 1）', () => {
  let trigger: HTMLButtonElement
  let other: HTMLButtonElement

  beforeEach(() => {
    resetSheetManagerForTesting()
    trigger = document.createElement('button')
    other = document.createElement('button')
    document.body.append(trigger, other)
  })

  afterEach(() => {
    document.body.innerHTML = ''
    resetSheetManagerForTesting()
  })

  it('null→X 记录起点；X→Y 单槽替换与同名重开不动起点（起点恒属最初打开者）', () => {
    trigger.focus()
    openSheet('toolDetail', toolPayload)
    expect(sheetFocusAnchor.value).toBe(trigger)
    openSheet('model') // X→Y 替换：不动
    expect(sheetFocusAnchor.value).toBe(trigger)
    openSheet('model') // 同名重开：不动
    expect(sheetFocusAnchor.value).toBe(trigger)
  })

  it('closeSheet 只清槽位；起点由归还消费清除（consume 读且清，幂等）', () => {
    trigger.focus()
    openSheet('toolDetail', toolPayload)
    closeSheet()
    expect(activeSheet.value).toBeNull()
    expect(sheetFocusAnchor.value).toBe(trigger) // 只清槽位，起点保留
    expect(consumeSheetFocusAnchor()).toBe(trigger) // 归还消费：读取
    expect(sheetFocusAnchor.value).toBeNull() // 且清空
    expect(consumeSheetFocusAnchor()).toBeNull() // 幂等
  })
})

describe('closeAutoFocus 三分支守卫（Q4-A）', () => {
  let trigger: HTMLButtonElement
  let other: HTMLButtonElement

  beforeEach(() => {
    resetSheetManagerForTesting()
    trigger = document.createElement('button')
    other = document.createElement('button')
    document.body.append(trigger, other)
  })

  afterEach(() => {
    document.body.innerHTML = ''
    resetSheetManagerForTesting()
  })

  it('分支①：槽位已有新 Sheet（被顶掉槽的关闭波）只 preventDefault 不聚焦、起点留给新槽', () => {
    trigger.focus()
    openSheet('toolDetail', toolPayload)
    openSheet('model') // 槽位已被新 Sheet 占据
    const evt = new Event('closeAutoFocus', { cancelable: true })
    const pd = vi.spyOn(evt, 'preventDefault')
    handleSheetCloseAutoFocus(evt)
    expect(pd).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger) // 守卫未做任何聚焦动作
    expect(sheetFocusAnchor.value).toBe(trigger) // 起点未消费，留给新 Sheet 的关闭波
  })

  it('分支②：全关且起点存活 → preventDefault 压 reka 缺省 + 手动归还起点（归还消费后清）', () => {
    trigger.focus()
    openSheet('toolDetail', toolPayload)
    closeSheet()
    other.focus() // reka 缺省归还的触发元素已被顶替：守卫应归还起点而非保持当前焦点
    const evt = new Event('closeAutoFocus', { cancelable: true })
    const pd = vi.spyOn(evt, 'preventDefault')
    const focusSpy = vi.spyOn(trigger, 'focus')
    handleSheetCloseAutoFocus(evt)
    expect(pd).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger) // 归还起点
    // 归还不滚动（G15 / T1b ④）：起点常已随虚拟滚动移出视口——裸 focus() 会把消息流
    // 滚回触发行（阅读位置丢失），归还必须携 preventScroll。
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(sheetFocusAnchor.value).toBeNull() // 归还消费后清
  })

  it('分支③：无起点 → 不拦（reka 缺省归还兜底）', () => {
    const evt = new Event('closeAutoFocus', { cancelable: true })
    const pd = vi.spyOn(evt, 'preventDefault')
    handleSheetCloseAutoFocus(evt)
    expect(pd).not.toHaveBeenCalled()
  })
})

// ── 并簇自 toast.test.ts（壳级 Toast 单槽域，2026-12-11）──

// toast 单测 —— 移动壳轻量 Toast 通道（mobile-v3 §17.4 / AC-33）。
//
// shell/toast.ts 是模块级单槽状态（showToast 写入 + 显示窗期满自动撤展）；呈现层
// ShellToast.vue 纯展示消费。用例直接 mount ShellToast 断言用户可见形态（role=status
// 旁白位 + 文本渲染），timer 语义用 fake timers 确定性驱动（自动消退是显示语义常量，
// 非任务超时——ADR-0190 白名单口径，撤展不挂任何判死/重试语义）。
describe('shell/toast 单槽状态', () => {
  // 原 toast.test.ts 的文件级 hooks 只服务本 describe，并簇后收进 describe 作用域（语义等价）
  beforeEach(() => {
    vi.useFakeTimers()
    toastTesting.resetToastForTest()
  })

  afterEach(() => {
    toastTesting.resetToastForTest()
    vi.useRealTimers()
  })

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
    toastTesting.resetToastForTest()
    expect(toastMessage.value).toBeNull()
    // 挂起 timer 已被摘除：推进窗期不产生副作用
    vi.advanceTimersByTime(TOAST_DISPLAY_MS * 2)
    expect(toastMessage.value).toBeNull()
  })
})
