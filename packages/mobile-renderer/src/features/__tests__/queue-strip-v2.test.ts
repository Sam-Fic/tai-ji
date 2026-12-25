// QueueSheet 五态状态机测试（remote-use-mobile-v2 §6.22 / 验收条款 1）。
//
// §6.22 状态机契约逐条锁定：
//   queued    → 「排队中」+ 取消 × 可点（delivery.cancel）+ 编辑可入
//   delivering → 「投递中」，取消/编辑钮结构性不在 DOM（§11.4 表：不可取消/不可编辑——
//               显示与事实一致；P2-3 后生产分支 v-if 同守卫，本测锁生产分支防再度逃逸）
//   failed    → 「发送未确认」+ 重试钮 → cancel 取回全文 + delivery.submit 同内容重投
//               （消息域收敛口径）+ 编辑钮禁用态在场不可入（§11.4 表 failed 可编辑：否）
//   delivered → 不渲染（core deliveryQueueEntries 谓词滤除）；cancelled 不在快照条目状态
//   词表（DeliveryFrameEntry.state 四值，取消即离场）——两者「不显示」均为结构性保证，
//   本测以 DOM 负断言锁定。
//
// timing 徽标读帧 intent（B1 透传，§10.12 timing 是意图）：after-run→追加 / interrupt→插话 /
// 缺失（旧 runtime 帧）→「—」占位——lane 是 runtime 派生，不冒充 timing（§21.1）。
// 取消/重试错误就近条目级（§9.2.6）：行下小字 mobile-queue-row-error；唯一 Sheet 级残留位
// mobile-queue-sheet-notice 仅条目已离场的契约违规（撤销成功但原文取不回）可达。
//
// mock 策略（对齐 v1 queue-strip.test.ts「仅 transport 出口 mock、派生视图经 core 读口直写」
// 立场）：cancelDelivery / submitDelivery / peekDelivery 三出口模块级 mock；行派生消费 core
// 派生视图真读口。宿主恒走生产 Sheet 分支（reka teleport 到 body，document.body 查询——
// model-sheet.test / permission-sheet.test 先例）：plain 测试分支形态退役，防「测试盖 plain、
// 生产分支守卫逃逸」再度发生（P2-3 教训）。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { replaceDeliveryProjection, resetChatModuleStateForTest } from '@taiji/core'
import type { DeliveryFrameEntry } from '@taiji/core'
import QueueSheet from '../QueueSheet.vue'
// r2-s2 G7 两层形态：QueueStrip = 摘要条，动作编排全部在 QueueSheet——本文件宿主 = 生产
// Sheet 分支（:open 强制展开，teleport 查询），动作断言不变
import { i18n } from '../../i18n'
import { clearQueueEditFor, queueEditAnchorOf, composerInjectionStore } from '../../shell/app-runtime'

const { cancelDeliveryMock, submitDeliveryMock, peekDeliveryMock } = vi.hoisted(() => ({
  cancelDeliveryMock: vi.fn(),
  submitDeliveryMock: vi.fn(),
  peekDeliveryMock: vi.fn(),
}))

vi.mock('@taiji/core/transport/api/domains/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/chat')>()
  return { ...actual, cancelDelivery: cancelDeliveryMock, submitDelivery: submitDeliveryMock, peekDelivery: peekDeliveryMock }
})

const SID = 'sid-queue-strip-v2'

function entry(
  messageId: string,
  state: DeliveryFrameEntry['state'],
  lane: DeliveryFrameEntry['lane'],
  preview = messageId,
  intent?: DeliveryFrameEntry['intent'],
): DeliveryFrameEntry {
  return { messageId, preview, state, lane, ...(intent !== undefined ? { intent } : {}) }
}

/** 写 core 派生视图（state topic last-value 语义：每帧整体替换；W3 迁移后写口 = 单键 replace） */
function setProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  replaceDeliveryProjection(sid, entries)
}

async function mountSheet(sessionId = SID) {
  // 生产 Sheet 分支：reka Sheet teleport 到 body——attachTo + document.body 查询才能断言
  // （model-sheet.test 先例）；Sheet content 挂载异步，mount 后 flush 才可见
  const wrapper = mount(QueueSheet, {
    props: { sessionId, open: true },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  await flushPromises()
  return wrapper
}

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

/** 队列行（teleport 后按 body 查询；顺序 = 帧序） */
function rowsOf(): DOMWrapper<HTMLElement>[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-testid="mobile-queue-row"]')).map(
    (el) => new DOMWrapper(el),
  )
}

function tOf(key: string, params?: Record<string, unknown>): string {
  return (i18n.global.t as (key: string, params?: Record<string, unknown>) => string)(key, params)
}

beforeEach(() => {
  resetChatModuleStateForTest()
  cancelDeliveryMock.mockReset()
  submitDeliveryMock.mockReset().mockResolvedValue({ messageId: 'm-new', state: 'queued' as const, lane: 'queued' as const })
  peekDeliveryMock.mockReset().mockResolvedValue({ messageId: '', found: true, content: '' })
  clearQueueEditFor(SID)
  composerInjectionStore.clearInjection()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('QueueSheet 五态状态机（§6.22 / 验收条款 1）', () => {
  it('queued：行渲染 + 状态徽标「排队中」+ 取消 × 在场可点 → delivery.cancel 透传；timing 徽标缺 intent 回退「—」', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'q1', cancelled: true, content: '排队文本' })
    setProjection(SID, [entry('q1', 'queued', 'queued', '排队消息甲')])
    const wrapper = await mountSheet()

    const row = rowsOf()[0]!
    expect(row.find('[data-testid="mobile-queue-state-queued"]').text()).toBe(
      tOf('mobile.queueStrip.stateQueued'),
    )
    expect(row.text()).toContain('排队消息甲')
    // 旧 runtime 帧无 intent：timing 位「—」占位（lane 'queued' 不冒充 timing，§21.1）
    expect(row.get('[data-testid="mobile-queue-timing"]').text()).toBe('—')

    const cancelBtn = row.get('[data-testid="mobile-queue-cancel"]')
    expect(cancelBtn.attributes('aria-label')).toBe(tOf('mobile.queueStrip.cancel'))
    await cancelBtn.trigger('click')
    await flushPromises()
    expect(cancelDeliveryMock).toHaveBeenCalledTimes(1)
    expect(cancelDeliveryMock).toHaveBeenCalledWith(SID, 'q1')
    wrapper.unmount()
  })

  it('timing 徽标读帧 intent（B1 透传，§10.12）：after-run→追加、interrupt→插话（TimingMenu 同词表）', async () => {
    setProjection(SID, [
      entry('t1', 'queued', 'queued', '追加条目', 'after-run'),
      entry('t2', 'queued', 'steer', '插话条目', 'interrupt-at-turn-boundary'),
    ])
    const wrapper = await mountSheet()

    const rows = rowsOf()
    expect(rows[0]!.get('[data-testid="mobile-queue-timing"]').text()).toBe(
      tOf('mobile.composer.timingFollowUp'),
    )
    expect(rows[1]!.get('[data-testid="mobile-queue-timing"]').text()).toBe(
      tOf('mobile.composer.timingSteer'),
    )
    wrapper.unmount()
  })

  it('delivering：状态徽标「投递中」+ 取消/编辑/重试钮结构性全不在 DOM（§6.22 不可取消 + §11.4 不可编辑——生产分支 v-if，P2-3 防逃逸）', async () => {
    setProjection(SID, [entry('f1', 'delivering', 'steer', '投递中消息')])
    const wrapper = await mountSheet()

    const row = rowsOf()[0]!
    expect(row.find('[data-testid="mobile-queue-state-delivering"]').text()).toBe(
      tOf('mobile.queueStrip.stateDelivering'),
    )
    expect(row.find('[data-testid="mobile-queue-cancel"]').exists()).toBe(false)
    expect(row.find('[data-testid="mobile-queue-edit"]').exists()).toBe(false)
    expect(row.find('[data-testid="mobile-queue-retry"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('failed：状态徽标「发送未确认」+ 重试钮在场可点 → cancel 取回全文 + submitDelivery 同内容重投；编辑钮禁用态在场不可入（§11.4 failed 可编辑：否，点击零副作用）', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'x1', cancelled: true, content: '失败消息' })
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    const row = rowsOf()[0]!
    expect(row.find('[data-testid="mobile-queue-state-failed"]').text()).toBe(
      tOf('mobile.queueStrip.stateFailed'),
    )
    // 编辑禁用态：在场（对比 in-flight 结构性缺席）但 aria-disabled + 入口守卫拦截
    const editBtn = row.get('[data-testid="mobile-queue-edit"]')
    expect(editBtn.attributes('aria-disabled')).toBe('true')
    await editBtn.trigger('click')
    await flushPromises()
    expect(peekDeliveryMock).not.toHaveBeenCalled()
    expect(queueEditAnchorOf(SID)).toBeNull()

    const retryBtn = row.get('[data-testid="mobile-queue-retry"]')
    expect(retryBtn.text()).toContain(tOf('mobile.queueStrip.retry'))
    await retryBtn.trigger('click')
    await flushPromises()
    expect(cancelDeliveryMock).toHaveBeenCalledTimes(1)
    expect(cancelDeliveryMock).toHaveBeenCalledWith(SID, 'x1')
    // 同内容重投（runtime 生成新 messageId = 新消息，UI 不承诺幂等）
    expect(submitDeliveryMock).toHaveBeenCalledTimes(1)
    expect(submitDeliveryMock).toHaveBeenCalledWith(SID, '失败消息', undefined, undefined)
    wrapper.unmount()
  })

  it('failed 重试 cancel 失败 → 条目级错误行（就近 §9.2.6，不静默），重试钮恢复可点', async () => {
    cancelDeliveryMock.mockRejectedValue(new Error('ws down'))
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()

    const row = rowsOf()[0]!
    const errLine = row.get('[data-testid="mobile-queue-row-error"]')
    expect(errLine.attributes('role')).toBe('alert')
    expect(errLine.text()).toBe(tOf('mobile.queueStrip.retryFailed', { msg: 'ws down' }))
    // 失败后重试钮恢复（aria-disabled 翻回 false——可重试）
    expect(row.get('[data-testid="mobile-queue-retry"]').attributes('aria-disabled')).toBe('false')
    wrapper.unmount()
  })

  it('重试在途防重入：retrying 期重复点击只走一次 cancel+submit 编排', async () => {
    let resolveRpc!: (v: { messageId: string; cancelled: boolean; content?: string }) => void
    cancelDeliveryMock.mockImplementation(() => new Promise((resolve) => (resolveRpc = resolve)))
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    expect(cancelDeliveryMock).toHaveBeenCalledTimes(1)
    resolveRpc({ messageId: 'x1', cancelled: true, content: '失败消息' })
    await flushPromises()
    expect(submitDeliveryMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('delivered 不渲染（core 谓词滤除）+ cancelled 不在快照条目状态词表（四值，取消即离场）——「不显示」由内核结构性保证', async () => {
    setProjection(SID, [
      entry('d1', 'delivered', 'queued', '已入流消息'),
      entry('q1', 'queued', 'queued', '排队消息'),
    ])
    const wrapper = await mountSheet()

    const rows = rowsOf()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text()).toContain('排队消息')
    expect(document.body.textContent).not.toContain('已入流消息')
    wrapper.unmount()
  })

  it('混合帧：三态同行渲染互不干扰，行内动作按状态机分流（queued=×+编辑、delivering=三钮全无、failed=重试+编辑禁用）', async () => {
    setProjection(SID, [
      entry('q1', 'queued', 'queued', '排队甲'),
      entry('f1', 'delivering', 'steer', '投递乙'),
      entry('x1', 'failed', 'queued', '失败丙'),
    ])
    const wrapper = await mountSheet()

    const rows = rowsOf()
    expect(rows).toHaveLength(3)
    // queued：取消在场、编辑可入、重试不在
    expect(rows[0]!.find('[data-testid="mobile-queue-cancel"]').exists()).toBe(true)
    expect(rows[0]!.find('[data-testid="mobile-queue-edit"]').attributes('aria-disabled')).toBe('false')
    expect(rows[0]!.find('[data-testid="mobile-queue-retry"]').exists()).toBe(false)
    // in-flight：取消/编辑/重试结构性全不在（只读）
    expect(rows[1]!.find('[data-testid="mobile-queue-cancel"]').exists()).toBe(false)
    expect(rows[1]!.find('[data-testid="mobile-queue-edit"]').exists()).toBe(false)
    expect(rows[1]!.find('[data-testid="mobile-queue-retry"]').exists()).toBe(false)
    // failed：重试在场、编辑禁用态、取消不在
    expect(rows[2]!.find('[data-testid="mobile-queue-retry"]').exists()).toBe(true)
    expect(rows[2]!.find('[data-testid="mobile-queue-edit"]').attributes('aria-disabled')).toBe('true')
    expect(rows[2]!.find('[data-testid="mobile-queue-cancel"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('QueueSheet 取消失败三分支（§3.4 失败域拆分 + §9.2.6 就近显示，各自明确反馈不静默）', () => {
  it('RPC 异常：条目级错误行（含异常消息），取消钮恢复可点', async () => {
    cancelDeliveryMock.mockRejectedValue(new Error('ws reset'))
    setProjection(SID, [entry('q9', 'queued', 'queued', '排队消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-cancel"]').trigger('click')
    await flushPromises()

    const errLine = rowsOf()[0]!.get('[data-testid="mobile-queue-row-error"]')
    expect(errLine.attributes('role')).toBe('alert')
    expect(errLine.text()).toBe(tOf('mobile.queueStrip.cancelFailed', { msg: 'ws reset' }))
    // cancellingId 已复位（防重入锁不跨失败残留）
    expect(rowsOf()[0]!.get('[data-testid="mobile-queue-cancel"]').attributes('aria-disabled')).toBe('false')
    wrapper.unmount()
  })

  it('不可撤（cancelled=false 无 reason）：条目级错误行 cancelUnavailable 文案，不回填草稿', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'q9', cancelled: false })
    setProjection(SID, [entry('q9', 'queued', 'queued', '排队消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-cancel"]').trigger('click')
    await flushPromises()

    expect(rowsOf()[0]!.get('[data-testid="mobile-queue-row-error"]').text()).toBe(
      tOf('mobile.queueStrip.cancelUnavailable'),
    )
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    wrapper.unmount()
  })

  it('不可撤（cancelled=false 带 reason）：reason 入条目级错误行', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'q9', cancelled: false, reason: 'already delivering' })
    setProjection(SID, [entry('q9', 'queued', 'queued', '排队消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-cancel"]').trigger('click')
    await flushPromises()

    expect(rowsOf()[0]!.get('[data-testid="mobile-queue-row-error"]').text()).toBe(
      tOf('mobile.queueStrip.cancelUnavailableWithReason', { reason: 'already delivering' }),
    )
    wrapper.unmount()
  })

  it('cancelled=true 但回执文本缺失/空白（契约违规）：条目已离场无处就近 → Sheet 级残留提示出声，不静默回空草稿', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'q9', cancelled: true, content: '   ' })
    setProjection(SID, [entry('q9', 'queued', 'queued', '排队消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-cancel"]').trigger('click')
    await flushPromises()

    const notice = bodyEl('mobile-queue-sheet-notice')
    expect(notice).not.toBeNull()
    expect(notice!.getAttribute('role')).toBe('alert')
    expect(notice!.textContent).toBe(tOf('mobile.queueStrip.restoreContentMissing'))
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    wrapper.unmount()
  })
})

describe('QueueSheet 行内编辑（chat-flow-consistency D6：锚定 + peek 预填 + 放弃/离场解除）', () => {
  it('点编辑钮：peek 全文 → composerInjection 注入预填 + 编辑提示条在场（锚定登记）', async () => {
    peekDeliveryMock.mockResolvedValue({ messageId: 'e1', found: true, content: '条目全文' })
    setProjection(SID, [entry('e1', 'queued', 'queued', '条目预览')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()

    expect(peekDeliveryMock).toHaveBeenCalledWith(SID, 'e1')
    expect(queueEditAnchorOf(SID)).toBe('e1')
    expect(composerInjectionStore.pendingInjection.value?.text).toBe('条目全文')
    expect(bodyEl('mobile-queue-edit-banner')).not.toBeNull()
    wrapper.unmount()
  })

  it('conflict 拦截：已锚定 e1 时点 e2 → editConflict 提示，锚定不换', async () => {
    peekDeliveryMock.mockResolvedValue({ messageId: 'e1', found: true, content: '全文一' })
    setProjection(SID, [entry('e1', 'queued', 'queued', '预览一'), entry('e2', 'queued', 'queued', '预览二')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()
    // 同条目重复点击幂等 no-op（already-editing-same：无提示不重复 peek）
    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()
    expect(peekDeliveryMock).toHaveBeenCalledTimes(1)
    expect(bodyEl('mobile-queue-edit-notice')).toBeNull()

    // 他行编辑 → conflict 提示，锚定仍 e1
    await rowsOf()[1]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()
    expect(bodyEl('mobile-queue-edit-notice')!.textContent).toBe(
      tOf('mobile.queueStrip.editConflict'),
    )
    expect(queueEditAnchorOf(SID)).toBe('e1')
    wrapper.unmount()
  })

  it('peek RPC 失败：锚定解除 + editPeekFailed 提示（不静默）', async () => {
    peekDeliveryMock.mockRejectedValue(new Error('peek boom'))
    setProjection(SID, [entry('e1', 'queued', 'queued', '预览一')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()

    expect(queueEditAnchorOf(SID)).toBeNull()
    expect(bodyEl('mobile-queue-edit-notice')!.textContent).toBe(
      tOf('mobile.queueStrip.editPeekFailed', { msg: 'peek boom' }),
    )
    wrapper.unmount()
  })

  it('peek 回执 found=false / 空文本（条目已离场）：editGone + 锚定解除', async () => {
    peekDeliveryMock.mockResolvedValue({ messageId: 'e1', found: false })
    setProjection(SID, [entry('e1', 'queued', 'queued', '预览一')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()

    expect(queueEditAnchorOf(SID)).toBeNull()
    expect(bodyEl('mobile-queue-edit-notice')!.textContent).toBe(
      tOf('mobile.queueStrip.editGone'),
    )
    wrapper.unmount()
  })

  it('放弃编辑（提示条按钮）：锚定解除 + 提示条消失（草稿文本保留——放弃的是保位意图）', async () => {
    peekDeliveryMock.mockResolvedValue({ messageId: 'e1', found: true, content: '条目全文' })
    setProjection(SID, [entry('e1', 'queued', 'queued', '预览一')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()
    await new DOMWrapper(bodyEl('mobile-queue-edit-abandon')!).trigger('click')
    await flushPromises()

    expect(queueEditAnchorOf(SID)).toBeNull()
    expect(bodyEl('mobile-queue-edit-banner')).toBeNull()
    // 已注入的预填文本不被撤回（草稿保留语义）
    expect(composerInjectionStore.pendingInjection.value?.text).toBe('条目全文')
    wrapper.unmount()
  })

  it('条目离场自动解除（Q3 帧驱动 watch）：锚定条目从快照消失 → 锚定清空 + 提示条消失', async () => {
    peekDeliveryMock.mockResolvedValue({ messageId: 'e1', found: true, content: '条目全文' })
    setProjection(SID, [entry('e1', 'queued', 'queued', '预览一')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-edit"]').trigger('click')
    await flushPromises()
    expect(queueEditAnchorOf(SID)).toBe('e1')

    // 帧更新：锚定条目离场（快照只剩他条目）→ watch 自动清锚定
    setProjection(SID, [entry('other', 'queued', 'queued', '其他条目')])
    await flushPromises()

    expect(queueEditAnchorOf(SID)).toBeNull()
    expect(bodyEl('mobile-queue-edit-banner')).toBeNull()
    wrapper.unmount()
  })
})

// 重试编排分支补全（消息域收敛口径）：cancel 拒绝 / 全文缺失 / 重投失败 / 错误清场 /
// 键盘路径。行级错误就近条目（§9.2.6），Sheet 级 notice 仅条目已离场契约违规可达。
describe('QueueSheet 重试编排分支（cancel + submitDelivery 两步）', () => {
  it('重试 cancel 拒绝（cancelled=false 带 reason）→ 行级错误 cancelUnavailableWithReason，零重投', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'x1', cancelled: false, reason: 'busy' })
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()

    expect(submitDeliveryMock).not.toHaveBeenCalled()
    expect(rowsOf()[0]!.get('[data-testid="mobile-queue-row-error"]').text()).toBe(
      tOf('mobile.queueStrip.cancelUnavailableWithReason', { reason: 'busy' }),
    )
    wrapper.unmount()
  })

  it('重试撤销成功但全文取回为空 → Sheet 级 notice restoreContentMissing（契约违规不静默），零重投', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'x1', cancelled: true, content: '   ' })
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()

    expect(submitDeliveryMock).not.toHaveBeenCalled()
    expect(bodyEl('mobile-queue-sheet-notice')!.textContent).toBe(tOf('mobile.queueStrip.restoreContentMissing'))
    wrapper.unmount()
  })

  it('重试重投失败 → 失败条目已移除、全文回草稿兜底（内容不丢）+ 行级错误 retryFailed', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'x1', cancelled: true, content: '要保住的内容' })
    submitDeliveryMock.mockRejectedValue(new Error('ws down'))
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()

    expect(submitDeliveryMock).toHaveBeenCalledWith(SID, '要保住的内容', undefined, undefined)
    // 全文回草稿兜底（composerInjection 通道）
    expect(composerInjectionStore.pendingInjection.value?.text).toBe('要保住的内容')
    expect(rowsOf()[0]!.get('[data-testid="mobile-queue-row-error"]').text()).toBe(
      tOf('mobile.queueStrip.retryFailed', { msg: 'ws down' }),
    )
    wrapper.unmount()
  })

  it('行级错误清场：失败残留 → 再次重试成功清除（错误键不跨重试残留）', async () => {
    cancelDeliveryMock
      .mockResolvedValueOnce({ messageId: 'x1', cancelled: false, reason: 'busy' })
      .mockResolvedValueOnce({ messageId: 'x1', cancelled: true, content: '全文' })
    setProjection(SID, [entry('x1', 'failed', 'queued', '失败消息')])
    const wrapper = await mountSheet()

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()
    expect(rowsOf()[0]!.find('[data-testid="mobile-queue-row-error"]').exists()).toBe(true)

    await rowsOf()[0]!.get('[data-testid="mobile-queue-retry"]').trigger('click')
    await flushPromises()
    expect(rowsOf()[0]!.find('[data-testid="mobile-queue-row-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('键盘路径：retry / cancel / edit 的 keydown.enter 与 click 同编排', async () => {
    cancelDeliveryMock.mockResolvedValue({ messageId: 'id-in', cancelled: true, content: '全文' })
    peekDeliveryMock.mockResolvedValue({ messageId: 'q1', found: true, content: '条目全文' })
    setProjection(SID, [entry('q1', 'queued', 'queued', '排队甲'), entry('x1', 'failed', 'queued', '失败乙')])
    const wrapper = await mountSheet()

    const rows = rowsOf()
    await rows[1]!.get('[data-testid="mobile-queue-retry"]').trigger('keydown.enter')
    await flushPromises()
    expect(cancelDeliveryMock).toHaveBeenCalledWith(SID, 'x1')

    await rows[0]!.get('[data-testid="mobile-queue-cancel"]').trigger('keydown.enter')
    await flushPromises()
    expect(cancelDeliveryMock).toHaveBeenCalledWith(SID, 'q1')

    await rows[0]!.get('[data-testid="mobile-queue-edit"]').trigger('keydown.enter')
    await flushPromises()
    expect(peekDeliveryMock).toHaveBeenCalledWith(SID, 'q1')
    wrapper.unmount()
  })
})
