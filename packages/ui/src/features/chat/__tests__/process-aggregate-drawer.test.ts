/**
 * 工具详情通道测试（两段）：
 * ① ToolDetailDrawer 原语壳交互（primitives/dialog 右贴边模态形态：开 / 关 / Esc / 焦点归还 / Tab 循环）；
 * ② 过程卡成员行点击 → 右抽屉 toolCall tab（2026-11-28 用户裁决：过程卡单步详情进右抽屉 tab，
 *    不再走 420px 浮层；经壳注入的 chatViewDeps.openDrawer 编排，本组件零抽屉状态）。
 *
 * 测试模式（设计 §5 U4 基建坑）：reka Dialog 经 Portal teleport 到 document.body，
 * mount attachTo body + flushPromises 后用 document.body.querySelector 断言
 * （primitives/dialog/__tests__/ConfirmDialog.test.ts 既有模式）；Esc/Tab 用原生
 * KeyboardEvent dispatchEvent（bubbles）冒泡到 DismissableLayer / FocusScope 容器触发。
 *
 * 运行：根目录 node scripts/run-domain-tests.mjs chat（本文件落 features/chat/__tests__/，
 * 经 chat 切片 glob 自动并入域触发收集）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ToolDetailDrawer } from '../../../primitives/dialog'
import { useDrawerControl } from '@taiji/core/domain/drawer'
import type { FlatBlock, ProcessSegment, ProcessSegmentCounts, ProcessSegmentUnit } from '@taiji/core/domain/chat'
import type { ToolCall } from '@taiji/shared'
import AggregateExpandedBody from '../process-aggregate/AggregateExpandedBody.vue'
import { ChatViewDepsKey } from '../chat-view-deps'
import { createMockDeps } from './helpers'

/** 焦点陷阱容器（reka DismissableLayer 渲染的 role=dialog 面板，teleport 到 body） */
function drawerEl(): HTMLElement {
  const el = document.body.querySelector('[role="dialog"]')
  if (!(el instanceof HTMLElement)) throw new Error('抽屉面板未找到（role=dialog），现有：' + document.body.innerHTML.slice(0, 200))
  return el
}

function testidEl(testid: string): HTMLElement {
  const el = document.body.querySelector(`[data-testid="${testid}"]`)
  if (!(el instanceof HTMLElement)) throw new Error(`data-testid=${testid} 未找到`)
  return el
}

/** mountDrawer 入参（壳 props + 字符串模板插槽；类型化消解 slots 选项的 unknown 赋值） */
async function mountDrawer(props: {
  open?: boolean
  title?: string
  fallbackFocusTarget?: HTMLElement | null
  slots?: Record<string, string>
} = {}) {
  // slots 是 mount 选项（与 props 平级），从入参对象里拆出
  const { slots, ...rest } = props
  const wrapper = mount(ToolDetailDrawer, {
    props: { open: false, ...rest },
    slots,
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

/** 打开抽屉并断言焦点已进入抽屉（reka FocusScope 挂载自动聚焦首个可聚焦元素） */
async function openDrawer(wrapper: Awaited<ReturnType<typeof mountDrawer>>) {
  wrapper.setProps({ open: true })
  await flushPromises()
  const drawer = drawerEl()
  expect(drawer.contains(document.activeElement), '打开后焦点应自动进入抽屉').toBe(true)
  return drawer
}

/** 在元素上派发 Tab keydown（bubbles 冒泡到 FocusScope 容器触发循环） */
function dispatchTab(target: Element, shift = false): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true }))
}

afterEach(() => {
  document.body.innerHTML = ''
})

// 壳（ToolDetailDrawer 缺省标题）与装配组件（AggregateExpandedBody → SegmentToolRow）都消费 useI18n：字典模式（键命中出文案，
// process-aggregate-block.test.ts 同范式）。
vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../../__tests__/helpers/i18n-mock')
  return i18nMock({
    'panel.message.aggDetailTitle': '详情',
    'panel.message.aggRowFailed': '失败',
    'panel.message.aggGroupRunning': '进行中',
    'panel.message.aggStatusDone': '已完成',
    'panel.message.aggDetailStillRunning': '仍在执行',
    'panel.message.aggDetailParams': '参数',
    'panel.message.aggDetailOutput': '输出',
    'panel.message.aggToolRowNoDetail': '移动端暂无详情入口',
  })
})

describe('ToolDetailDrawer（工具详情抽屉壳）', () => {
  it('开：Portal 渲染 role=dialog + aria-modal + 420px 右贴边形态类 + 插槽内容上屏', async () => {
    await mountDrawer({
      open: true,
      title: 'bash · 详情',
      slots: { default: '<p>命令：pnpm test</p>' },
    })
    const drawer = drawerEl()
    // 可访问性契约：role=dialog 由 reka 承担、aria-modal 壳补齐
    expect(drawer.getAttribute('aria-modal')).toBe('true')
    expect(testidEl('tool-detail-drawer')).toBe(drawer)
    expect(document.body.textContent).toContain('bash · 详情')
    // 内容插槽承接（命令/参数/输出等由装配方经插槽传入）
    expect(document.body.textContent).toContain('命令：pnpm test')
    // 420px 右贴边形态在壳层定型（消费点直接用）：宽档 + 右贴边 + 全高
    const cls = drawer.getAttribute('class') ?? ''
    expect(cls).toContain('w-[420px]')
    expect(cls).toContain('right-0')
    expect(cls).toContain('inset-y-0')
  })

  it('关：open 翻转 false 后抽屉从 DOM 卸载（Portal 内容移除）', async () => {
    const wrapper = await mountDrawer({ open: true })
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    wrapper.setProps({ open: false })
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="tool-detail-drawer"]')).toBeNull()
  })

  it('Esc 关闭：面板内 Escape keydown → emit update:open(false)', async () => {
    const wrapper = await mountDrawer({ open: true })
    drawerEl().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    const events = wrapper.emitted('update:open')
    expect(events).toBeTruthy()
    expect((events as unknown[][])[(events as unknown[]).length - 1][0]).toBe(false)
  })

  it('焦点归还：关闭后归还触发行（open 时刻的焦点元素）', async () => {
    const container = document.createElement('div')
    container.setAttribute('data-testid', 'chat-container')
    document.body.appendChild(container)
    const trigger = document.createElement('button')
    trigger.textContent = '工具行'
    container.appendChild(trigger)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    const wrapper = await mountDrawer()
    await openDrawer(wrapper)
    // 开启期间焦点在抽屉内，触发行不再持有焦点
    expect(document.activeElement).not.toBe(trigger)

    wrapper.setProps({ open: false })
    await flushPromises()
    expect(document.activeElement).toBe(trigger)
  })

  it('焦点归还降级：触发行已卸载 → 归还 fallbackFocusTarget（对话流容器）', async () => {
    const container = document.createElement('div')
    container.setAttribute('data-testid', 'chat-container')
    document.body.appendChild(container)
    const trigger = document.createElement('button')
    trigger.textContent = '工具行'
    container.appendChild(trigger)
    trigger.focus()

    const wrapper = await mountDrawer({ fallbackFocusTarget: container })
    await openDrawer(wrapper)
    // 触发行被虚拟滚动卸载（断连）
    trigger.remove()

    wrapper.setProps({ open: false })
    await flushPromises()
    expect(document.activeElement).toBe(container)
  })

  it('Tab 焦点循环：末位元素 Tab 回首位，首位元素 shift+Tab 到末位', async () => {
    await mountDrawer({
      open: true,
      slots: { default: '<div><button data-testid="slot-a">A</button><button data-testid="slot-b">B</button></div>' },
    })
    const drawer = drawerEl()
    const closeBtn = drawer.querySelector('header button')
    const slotA = testidEl('slot-a')
    const slotB = testidEl('slot-b')
    // DOM 序 tabbable 边缘：首位 = header 关闭钮，末位 = 插槽末按钮
    expect(closeBtn).not.toBeNull()

    // 末位 → Tab → 首位（closeAutoFocus 循环回卷）
    slotB.focus()
    dispatchTab(slotB)
    expect(document.activeElement).toBe(closeBtn)

    // 首位 → shift+Tab → 末位
    dispatchTab(closeBtn as HTMLElement, true)
    expect(document.activeElement).toBe(slotB)
  })
})

// ─── 过程卡成员行点击 → 右抽屉 toolCall tab（2026-11-28 用户裁决：进右抽屉，不走浮层）────
// 装配链：AggregateExpandedBody（open-detail 事件终结于此）→ 经壳注入的 chatViewDeps.openDrawer
// 打开右抽屉「工具调用」tab；选中态/开合态全在 core drawer 域，本组件零抽屉状态。

let flatSeqNb = 0
function nbToolFlat(over: Partial<ToolCall> = {}): FlatBlock {
  const tc: ToolCall = {
    id: `nb-tc-${++flatSeqNb}`,
    toolName: 'bash',
    input: { command: 'pnpm vitest run --reporter=dot' },
    output: 'Test Files  2 passed (2)',
    status: 'completed',
    startTime: 1000,
    endTime: 5000,
    ...over,
  }
  return {
    assistantId: 'a1',
    assistantStatus: 'streaming',
    block: { kind: 'tool', ref: tc },
    flatIndex: flatSeqNb - 1,
  }
}

function nbCounts(): ProcessSegmentCounts {
  return {
    categoryCounts: { explore: 0, edit: 0, exec: 1 },
    thinkingCount: 0,
    totalDurationMs: 4000,
    failedCount: 0,
    retryCount: 0,
  }
}

function nbSegment(members: FlatBlock[]): ProcessSegment {
  return {
    id: `seg:nb-${members[0]?.flatIndex ?? 0}`,
    members,
    groups: [],
    units: members.map((b) => ({ kind: 'member', block: b })) as ProcessSegmentUnit[],
    counts: nbCounts(),
    followedByText: true,
  }
}

/** mount 展开区并回传 mock deps（openDrawer 是 vi.fn，可断言调用参数） */
async function mountExpandedBody(members: FlatBlock[], sessionId = 'sess-drawer-test') {
  const deps = createMockDeps()
  const wrapper = mount(AggregateExpandedBody, {
    props: { segment: nbSegment(members), sessionId },
    attachTo: document.body,
    global: { provide: { [ChatViewDepsKey as symbol]: deps } },
  })
  await flushPromises()
  return { wrapper, deps }
}

describe('过程卡成员行点击 → 右抽屉 toolCall tab（经壳 openDrawer dep）', () => {
  it('点击成员行 → openDrawer("toolCall", { toolCallId, toolCallSiblingIds })：兄弟序 = 窗口工具行 id 序（行序，含运行中行）', async () => {
    const a = nbToolFlat()
    const b = nbToolFlat({ status: 'running', endTime: undefined })
    const c = nbToolFlat()
    const { wrapper, deps } = await mountExpandedBody([a, b, c])
    const rows = wrapper.findAll('[data-testid="agg-tool-row"]')
    expect(rows).toHaveLength(3)
    await rows[1].trigger('click')
    expect(deps.openDrawer).toHaveBeenCalledTimes(1)
    expect(deps.openDrawer).toHaveBeenCalledWith('toolCall', {
      toolCallId: 'nb-tc-2',
      toolCallSiblingIds: ['nb-tc-1', 'nb-tc-2', 'nb-tc-3'],
    })
  })

  it('不再是浮层：点击后 body 无 role=dialog（模态抽屉通道退役）', async () => {
    const { wrapper } = await mountExpandedBody([nbToolFlat()])
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="tool-detail-drawer"]')).toBeNull()
  })

  it('本组件不直写右抽屉控制态（开合态/选中态归 core drawer 域经 dep 编排）：点击后 core isOpen 不变', async () => {
    const { wrapper } = await mountExpandedBody([nbToolFlat()], 'sess-ctrl')
    expect(useDrawerControl().isOpen.value).toBe(false)
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('click')
    // dep 是 mock（不转发 core）→ 控制态保持关闭：证明本组件没有绕过 dep 直写 core 控制态
    expect(useDrawerControl().isOpen.value).toBe(false)
  })

  // ── MF-12：无详情宿主（移动壳）不再静默吞点击 ──────────────────────────────
  //
  // 移动壳无右抽屉，chatViewDeps.openDrawer 注入为 no-op（登记处
  // docs/todo/mobile-tool-call-detail-carrier.md）。壳经 supportsToolDetail:false 显式声明
  // 「我没有详情载体」，成员行转禁用态：禁用光标 + title 提示 + aria-disabled，且不再发
  // open-detail（发了只会抵达 no-op）。桌面壳不声明该字段（缺省 = 有能力），路径字节不变。
  it('MF-12: 壳声明 supportsToolDetail:false → 成员行显式禁用态（title 提示 + aria-disabled + 禁用光标），点击不再发 open-detail', async () => {
    const deps = createMockDeps({ supportsToolDetail: false })
    const wrapper = mount(AggregateExpandedBody, {
      props: { segment: nbSegment([nbToolFlat()]), sessionId: 'sess-no-detail' },
      attachTo: document.body,
      global: { provide: { [ChatViewDepsKey as symbol]: deps } },
    })
    await flushPromises()
    const row = wrapper.find('[data-testid="agg-tool-row"]')
    expect(row.attributes('title')).toBe('移动端暂无详情入口')
    expect(row.attributes('aria-disabled')).toBe('true')
    expect(row.classes()).toContain('cursor-default')
    expect(row.classes()).not.toContain('cursor-pointer')
    await row.trigger('click')
    expect(deps.openDrawer).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('MF-12: 桌面壳不声明该字段（缺省 = 有能力）→ 光标/提示/事件与既有桌面形态逐字一致', async () => {
    const { wrapper, deps } = await mountExpandedBody([nbToolFlat()], 'sess-has-detail')
    const row = wrapper.find('[data-testid="agg-tool-row"]')
    expect(row.classes()).toContain('cursor-pointer')
    expect(row.classes()).not.toContain('cursor-default')
    expect(row.attributes('title')).toBeUndefined()
    expect(row.attributes('aria-disabled')).toBeUndefined()
    await row.trigger('click')
    expect(deps.openDrawer).toHaveBeenCalledTimes(1)
  })
})
