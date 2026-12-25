/**
 * Composer 队列区 UI 集成测试（compact-queued-messages W2 → 投递所有权内核 u3c 迁移）。
 *
 * [u3c/D7 迁移] 原断言（compact 期间 Enter → 本地入队 + flush 提交 + `/`·`!` 拒绝入队）随
 * 「renderer 只提交不判定」（D1）与 defer 队列退役整体改写：
 * - 发送：占用期（compacting）Enter / 发送按钮 → 与 idle 同路径的**统一提交**（useChat.send
 *   → 乐观气泡 + delivery.submit），lane 由 runtime 内核判定（queued/steer 由内核承接）；
 *   占用期不再有 `/`·`!` 例外拒绝分支（命令文本与 idle 态同语义，bash/slash 检查不变）。
 *   [2026-10 用户裁决] 压缩期**发送位按钮**是「终止压缩」（stop，点击 → abort 中止压缩
 *   流程，见 composer-send-button-states.test.ts）——排队提交改由 ⏎ 承担（本文件 TC11/
 *   TC18 的 Enter 路径不变：内核 queued 投递路径 + compaction-end flush）。
 * - 队列区：数据源 = session.delivery 帧派生视图（core getDeliveryProjectionRef），真 QueueBubble
 *   渲染 → 行可见 + 状态 chip（排队中/投递中/发送未确认）
 * - × 撤销：真 QueueBubble 点击 → useQueueRows.onCancelEntry → delivery.cancel RPC；
 *   成功回草稿（cancel reply 全文 + segments → ComposerInput.setText）
 * - failed 行重试钮：点击 → cancel 取回全文 + delivery.submit 同内容重投
 *
 * 策略（对齐 composer-bash-mode.test.ts 结构范本）：
 * - 真 pinia + 真 chatStore（occupancy 派生视图驱动发送位与 sessionPhase）
 * - 真 QueueBubble / 真 useQueueRows（DOM 断言范围）+ mock useChat（spy 化 send/...）
 * - mock '@/api/domains/delivery'（cancel/submit RPC 断言范围）+ useToast（断言 toastError）
 * - mock ComposerInput（emit input 设 draft + emit keydown Enter 触发 onSend；expose
 *   setText/getSegments 供撤销回草稿断言）
 * - 帧到达模拟：直接写 core 派生视图 ref（帧消费链路由 core useChat handler 承担，u3b 已覆盖）
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/composer-compact-queue.test.ts（本文件登记在 domain-map.json panel 域，默认档被排除）
 */
// helper import 必须先于项目内模块（@/api mock factory 在模块图加载期执行，TDZ 约束）
import { composerApiModule, composerChildStubs, composerFlowModule, composerSessionStoreModule, makeComposerInputMock } from '../helpers/composer-mount'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { textToSegments } from '@taiji/shared'
import { replaceDeliveryProjection, resetDeliveryProjectionForTest } from '@taiji/core'
import type { DeliveryFrameEntry } from '@taiji/core'
import { useChatStore } from '@/stores/chat'

// ── mock useChat（spy 化 send / followUp / compact）+ useToast + delivery 域 ──
const chatApiMock = vi.hoisted(() => ({
  send: vi.fn(() => Promise.resolve()),
  followUp: vi.fn(() => Promise.resolve()),
  abort: vi.fn(() => Promise.resolve()),
  compact: vi.fn(() => Promise.resolve()),
  editAndResend: vi.fn(),
  hydrateHistory: vi.fn(),
  sendBash: vi.fn(() => Promise.resolve()),
  abortBash: vi.fn(() => Promise.resolve()),
}))
const toastMock = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warning: vi.fn() }))
const deliveryMock = vi.hoisted(() => ({
  cancelDelivery: vi.fn(),
  submitDelivery: vi.fn(),
  drainDelivery: vi.fn(),
}))

vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => chatApiMock,
  resetChatModuleState: vi.fn(),
}))
vi.mock('@/composables/useToast', () => ({
  useToast: () => toastMock,
}))
vi.mock('@/api/domains/delivery', () => ({ delivery: deliveryMock }))
vi.mock('@/composables/features/new-task/useNewTaskFlow', () => composerFlowModule())
vi.mock('@/api', () => ({
  ...composerApiModule(),
  // flush 链路经 api.chat.send 提交（与 useChat mock 同一 vi.fn，断言范围不分裂）
  chat: { send: chatApiMock.send, streamSubscribe: vi.fn(() => () => {}) },
}))
vi.mock('@/stores/session', () => composerSessionStoreModule())

// ── ComposerInput mock：emit input 设 draft + emit keydown Enter 触发 onSend ──
// ComposerInput mock 单源 helper 基型（expose 面含 getText）；QueueBubble 不 stub：
// 队列区 DOM 断言走真组件（单源化后行渲染是 u3c 验收范围）——从 helper stubs 排除
const { lastInputText, ComposerInputMock } = makeComposerInputMock()
const { QueueBubble: _queueReal, ...childStubsNoQueue } = composerChildStubs
const otherStubs = {
  ComposerInput: ComposerInputMock,
  ...childStubsNoQueue,
}

import Composer from '@/components/panel/Composer.vue'
// resetChatModuleState 来自被 mock 的 useChat 模块（vi.fn，测试隔离占位）
import { resetChatModuleState } from '@/composables/features/chat/useChat'

/** 写投递派生视图（模拟内核 session.delivery 帧到达后的派生视图状态）。
 *  [W3 单键隔离迁移] 写路径 = replaceDeliveryProjection 单键 set（真实 KeyedShallowMap
 *  槽位 shallowRef 推进）；旧 ref.value 整表替换写法在稳定视图对象上只换属性引用，
 *  不触任何响应式源——挂载后的写入不再唤醒行派生 computed。 */
function setProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  replaceDeliveryProjection(sid, entries)
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  lastInputText.value = ''
  resetDeliveryProjectionForTest()
  deliveryMock.cancelDelivery.mockResolvedValue({ messageId: 'u-1', cancelled: true, content: '被撤销的文本' })
  deliveryMock.submitDelivery.mockResolvedValue({ messageId: 'm-new', state: 'queued', lane: 'queued' })
  resetChatModuleState()
})

function mountComposer(props: { sessionId: string | null; variant?: 'panel' | 'landing' }) {
  return mount(Composer, { props, global: { stubs: otherStubs } })
}

/** 模拟用户输入文本（不触发发送；按钮路径 TC12 复用） */
async function typeText(wrapper: ReturnType<typeof mountComposer>, text: string): Promise<void> {
  wrapper.findComponent(ComposerInputMock).vm.$emit('input', text)
  await wrapper.vm.$nextTick()
}

/** 模拟用户输入文本 + Enter 发送（mods 透传 KeyboardEventInit，如 Alt+⏎） */
async function typeAndEnter(
  wrapper: ReturnType<typeof mountComposer>,
  text: string,
  mods: KeyboardEventInit = {},
): Promise<void> {
  await typeText(wrapper, text)
  wrapper.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter', ...mods }))
  await flushPromises()
  await wrapper.vm.$nextTick() // onSend 是 async：flushPromises 排空 await 恢复链（isSending 复位 + clearInput）后再渲染
}

describe('Composer compact 期间发送（u3c/D1：统一提交，占用不拦截）', () => {
  it('TC11: compact 期间 ⏎ → 走统一提交（useChat.send）+ 输入清空 + 发送位 stop 态（title=终止压缩）', async () => {
    const chat = useChatStore()
    chat.setOccupancy('s1', { turn: 'idle', compacting: true, bash: false })
    const wrapper = mountComposer({ sessionId: 's1' })
    await typeAndEnter(wrapper, 'hello')

    // 统一提交：占用期不再本地判定投递路径（lane 归内核），提交链与 idle 同路径
    expect(chatApiMock.send).toHaveBeenCalledWith('s1', textToSegments('hello'))
    // 输入已清空（clearInput → ComposerInput.clear）
    expect(wrapper.findComponent(ComposerInputMock).vm.clear).toHaveBeenCalled()
    // DOM：发送位为 stop 态（无内容 + 压缩 → 停止，title 分型=终止压缩；排队由 ⏎ 承担）
    expect(wrapper.find('.stop-btn').exists()).toBe(true)
    expect(wrapper.find('.stop-btn').attributes('title')).toBe('终止压缩')
    expect(wrapper.find('[data-testid="composer-send-btn"]').exists()).toBe(false)
  })

  it('TC12: compact 期有内容 → 发送按钮（D5 行为变更点：点击=统一提交内核排队，不 abort）；提交清空后 stop 回归', async () => {
    // [chat-flow-consistency D5] 有内容恒发送（任何占用组合）：压缩期按钮不再是「终止压缩」
    // 停止入口——点击走统一提交（内核 queued 排队）；中止入口保留在无内容格（TC17）。
    const chat = useChatStore()
    chat.setOccupancy('s1', { turn: 'idle', compacting: true, bash: false })
    const wrapper = mountComposer({ sessionId: 's1' })
    await typeText(wrapper, 'world')

    const sendBtn = wrapper.find('[data-testid="composer-send-btn"]')
    expect(sendBtn.exists()).toBe(true)
    expect(sendBtn.attributes('title')).toBe('排队发送 · ⏎')
    expect(sendBtn.attributes('disabled')).toBeUndefined()

    await sendBtn.trigger('click')
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(chatApiMock.send).toHaveBeenCalled()
    expect(chatApiMock.abort).not.toHaveBeenCalled()
    // 提交成功清空输入（clear → emitInput('')）→ 无内容 + 压缩 → stop 回归（中止入口回位）
    expect(wrapper.find('.stop-btn').exists()).toBe(true)
    expect(wrapper.find('.stop-btn').attributes('title')).toBe('终止压缩')
  })

  it('TC17: compact 态无输入 → 发送位 stop 仍可点（canSubmit 不拦停止），点击 → abort', async () => {
    const chat = useChatStore()
    chat.setOccupancy('s1', { turn: 'idle', compacting: true, bash: false })
    const wrapper = mountComposer({ sessionId: 's1' })
    await wrapper.vm.$nextTick()

    const stopBtn = wrapper.find('.stop-btn')
    expect(stopBtn.exists()).toBe(true)
    expect(stopBtn.attributes('disabled')).toBeUndefined()

    await stopBtn.trigger('click')
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(chatApiMock.abort).toHaveBeenCalled()
    expect(chatApiMock.send).not.toHaveBeenCalled()
  })

  it('TC18: compact 期间 Alt+⏎ → 统一提交（非判定集合成员，不 followUp）', async () => {
    const chat = useChatStore()
    chat.setOccupancy('s1', { turn: 'idle', compacting: true, bash: false })
    const wrapper = mountComposer({ sessionId: 's1' })
    await typeAndEnter(wrapper, 'alt-msg', { altKey: true })

    // compacting 不在 ACTIVE_TURN_PHASES 判定集合（chat-flow-consistency D5 后 Alt 分流
    // 读 isActiveTurn）→ Alt+⏎ 走统一提交；followUp 不被调
    expect(chatApiMock.followUp).not.toHaveBeenCalled()
    expect(chatApiMock.send).toHaveBeenCalledWith('s1', textToSegments('alt-msg'))
  })
})

describe('Composer 队列区单源渲染 + 撤销 / 重试（u3c/D7 + V9/V10）', () => {
  it('帧派生视图到达 → 真 QueueBubble 渲染行（状态 chip = 排队中 / 投递中，用户可见）', async () => {
    const wrapper = mountComposer({ sessionId: 's1' })
    expect(wrapper.find('[data-testid="queue-bubble"]').exists()).toBe(false)

    setProjection('s1', [
      { messageId: 'u-a', preview: '第一条排队消息', state: 'queued', lane: 'queued' },
      { messageId: 'u-b', preview: '第二条投递中', state: 'delivering', lane: 'steer' },
    ])
    await wrapper.vm.$nextTick()

    expect(wrapper.find('[data-testid="queue-bubble"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('第一条排队消息')
    expect(wrapper.text()).toContain('排队中')
    expect(wrapper.text()).toContain('第二条投递中')
    expect(wrapper.text()).toContain('投递中')
  })

  it('direct 投递路径与已 delivered 条目不出现在队列区（气泡原位 / 已入流）', async () => {
    const wrapper = mountComposer({ sessionId: 's1' })
    setProjection('s1', [
      { messageId: 'u-d', preview: 'direct 待确认气泡', state: 'delivering', lane: 'direct' },
      { messageId: 'u-x', preview: '已送达', state: 'delivered', lane: 'steer' },
    ])
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="queue-bubble"]').exists()).toBe(false)
  })

  it('V9 撤销：点击 × → delivery.cancel(sid, messageId) + 文本回输入框（setText DOM 载体）', async () => {
    deliveryMock.cancelDelivery.mockResolvedValueOnce({
      messageId: 'u-a',
      cancelled: true,
      content: '被撤销的文本',
      segments: [{ type: 'text', text: '被撤销的文本' }],
    })
    const wrapper = mountComposer({ sessionId: 's1' })
    setProjection('s1', [{ messageId: 'u-a', preview: '被撤销的文本', state: 'queued', lane: 'queued' }])
    await wrapper.vm.$nextTick()

    await wrapper.find('[data-testid="queue-cancel-u-a"]').trigger('click')
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(deliveryMock.cancelDelivery).toHaveBeenCalledWith('s1', 'u-a')
    // 草稿回填：空输入态 → restoreSegments 整段恢复（ComposerInput.setText = 输入框可见内容）
    expect(wrapper.findComponent(ComposerInputMock).vm.setText).toHaveBeenCalledWith('被撤销的文本')
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('V10 不可撤（cancelled=false）→ toast 反馈，不回草稿', async () => {
    deliveryMock.cancelDelivery.mockResolvedValueOnce({ messageId: 'u-a', cancelled: false, reason: 'already delivered' })
    const wrapper = mountComposer({ sessionId: 's1' })
    setProjection('s1', [{ messageId: 'u-a', preview: '已交付的消息', state: 'delivering', lane: 'steer' }])
    await wrapper.vm.$nextTick()

    await wrapper.find('[data-testid="queue-cancel-u-a"]').trigger('click')
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(toastMock.error).toHaveBeenCalledWith('无法撤销：already delivered')
    expect(wrapper.findComponent(ComposerInputMock).vm.setText).not.toHaveBeenCalled()
  })

  it('failed 行 → 重试钮可见；点击 → cancel 取回全文 + delivery.submit 同内容重投（消息域收敛口径）', async () => {
    const wrapper = mountComposer({ sessionId: 's1' })
    setProjection('s1', [{ messageId: 'u-f', preview: '未确认送达的文本', state: 'failed', lane: 'queued' }])
    await wrapper.vm.$nextTick()
    deliveryMock.cancelDelivery.mockResolvedValueOnce({ messageId: 'u-f', cancelled: true, content: '未确认送达的文本' })

    // DOM：红色标识 + 重试钮
    expect(wrapper.find('[data-testid="queue-state-u-f"]').text()).toBe('发送未确认')
    const retry = wrapper.find('[data-testid="queue-retry-u-f"]')
    expect(retry.exists()).toBe(true)

    await retry.trigger('click')
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(deliveryMock.cancelDelivery).toHaveBeenCalledWith('s1', 'u-f')
    expect(deliveryMock.submitDelivery).toHaveBeenCalledWith('s1', '未确认送达的文本', undefined, undefined)
  })

  it('堆叠区（QueueBubble）为拖放落点：dragover/drop 监听经单根 fallthrough 落根元素（drop 准入）', async () => {
    const wrapper = mountComposer({ sessionId: 's1' })
    setProjection('s1', [{ messageId: 'u-a', preview: '排队中的消息', state: 'queued', lane: 'queued' }])
    await wrapper.vm.$nextTick()
    const bubble = wrapper.find('[data-testid="queue-bubble"]')
    expect(bubble.exists()).toBe(true)

    // dragover 准入：dragdrop.onDragOver 本体不 preventDefault（dragdrop.ts 只置 isDragOver），
    // defaultPrevented=true 只能来自 Composer 模板 @dragover.prevent 经单根 fallthrough 落
    // QueueBubble 根元素——缺监听时该区域 drop 不被允许（回归锚定：监听移除即红）。
    const dragover = new Event('dragover', { bubbles: true, cancelable: true })
    bubble.element.dispatchEvent(dragover)
    expect(dragover.defaultPrevented).toBe(true)

    // drop 落点生效：空 dataTransfer（非图片文件分支，dragdrop.onDrop 本体此分支不
    // preventDefault）→ defaultPrevented 仍 true ⇒ @drop 监听已落根元素，.prevent 拦掉
    // 浏览器默认导航（file:// 会被主进程 will-navigate 白名单 preventDefault 拦下成
    // 静默无动作，故落点必须显式接线到 shell onDrop 同一实现）。
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    bubble.element.dispatchEvent(drop)
    expect(drop.defaultPrevented).toBe(true)
  })
})
