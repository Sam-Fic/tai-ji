// Composer v2 发送幂等两口径 + 会话草稿三条边界 + 中断动作通知测试
//（remote-use-mobile-v2 §7.1 / §6.20 / 验收条款 4-5）。
//
// 锁定四件事：
//   ① 幂等口径一（未送达重发）：send false 后内容未变再点发送 → 复用同一 clientUuid
//     （runtime 按 clientUuid 幂等，防已受理回执丢失双投）；修改内容 → 新键（新意图）
//   ② 幂等口径二边界：送达成功后记录清空 → 下次发送恒新键（两口径不混用——重试走
//     editAndResend 独立通路，不经本组件）
//   ③ 草稿三条边界（载体 = sessions-runtime 草稿表）：输入即写 / 切会话保留且切回恢复 /
//     发送成功摘除条目
//   ④ 中断成功插动作通知（§6.20「已中断本轮生成」——经 appendActionNotice → core
//     appendSystemNotice，v2 为其首个生产消费方）
//   ⑤ 锚定编辑降级路径 D6（edited=false 按普通新消息发出）：降级投递成功 → 清输入 +
//     草稿摘除（残留 = 同一内容双投）；降级失败 → 输入与草稿原地保留可重发
//
// mock 策略（对齐 v1 mobile-composer.test 先例）：app-runtime 部分模块级 mock 隔离 core
// WS；ComposerInput 真实挂载（DOM 注入 input 事件驱动 hasInput 与草稿写入，使用者视角
// DOM 断言）。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { resetChatModuleStateForTest } from '@taiji/core'
import Composer from '../Composer.vue'
import { i18n } from '../../i18n'
import { draftOf, resetSessionsRuntimeForTesting, setDraft } from '../../shell/sessions-runtime'
import { __testing as errorBarTesting, errorBarMessage } from '../../shell/error-bar'
import {
  beginQueueEdit,
  chatStore,
  clearQueueEditFor,
  composerInjectionStore,
  queueEditAnchorOf,
} from '../../shell/app-runtime'

const { sendMock, abortMock, editDeliveryMock, chatIsActiveRef } = vi.hoisted(() => ({
  sendMock: vi.fn<(sid: string, segments: unknown[], options?: { clientUuid?: string }) => Promise<boolean>>(),
  abortMock: vi.fn<(sid: string) => Promise<void>>(),
  editDeliveryMock: vi.fn<
    (
      sid: string,
      clientUuid: string,
      content: string,
      segments?: unknown[],
    ) => Promise<{ clientUuid: string; edited: boolean; reason?: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed' }>
  >(),
  chatIsActiveRef: { value: false },
}))

// chatStore 保留真实实例（appendActionNotice 闭包直引真 store——mock 对象替换拦不到闭包；
// 通知断言 = 真实分区尾部 system 行，恰是验收条款语义「插入会话分区」）。仅派生输入
// （isActive/sessionPhase）注入假值驱动停止/发送分支。
vi.mock('../../shell/app-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shell/app-runtime')>()
  return {
    ...actual,
    chatStore: {
      ...actual.chatStore,
      // occupancy 派生（D5 停止键分支）：isActive 可切——发送分支 / 停止分支两态驱动
      isActive: () => chatIsActiveRef.value,
      sessionPhase: () => ({ turn: 'idle', compacting: false, bash: 'off', handoff: 'off' }),
    },
    useChatInstance: {
      ...actual.useChatInstance,
      send: sendMock,
      abort: abortMock,
    },
    // 锚定编辑分流（D6）RPC 出口：降级路径（edited=false）测试驱动点
    editDelivery: editDeliveryMock,
  }
})

const SID = 'sid-composer'

function mountComposer(sessionId = SID) {
  return mount(Composer, {
    props: { sessionId },
    global: { plugins: [i18n] },
  })
}

/** 输入注入（对齐 v1 mobile-composer.test writeDraft）：innerHTML 直写 + 原生 input 事件
 *  派发——@input 驱动 hasInput 与草稿写入，发送钮 !hasInput 时 disabled。 */
function writeDraft(wrapper: ReturnType<typeof mountComposer>, text: string): void {
  const el = wrapper.get('[role="textbox"]').element as HTMLDivElement
  el.innerHTML = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function readDraft(wrapper: ReturnType<typeof mountComposer>): string {
  return (wrapper.get('[role="textbox"]').element as HTMLDivElement).innerHTML
}

function sendButton(wrapper: ReturnType<typeof mountComposer>) {
  return wrapper.get('[data-testid="mobile-composer-send"]')
}

function tOf(key: string): string {
  return (i18n.global.t as (key: string) => string)(key)
}

beforeEach(() => {
  resetSessionsRuntimeForTesting()
  resetChatModuleStateForTest()
  errorBarTesting.resetErrorBarForTest()
  // 真实 chat 分区清退（通知断言消费真实分区——跨用例残留会串行）
  chatStore.disposeSession(SID)
  sendMock.mockReset()
  sendMock.mockResolvedValue(true)
  abortMock.mockReset()
  abortMock.mockResolvedValue(undefined)
  editDeliveryMock.mockReset()
  // 锚定表（app-runtime queueEditAnchorMap）不随 sessions-runtime 测试复位走——显式解除，
  // 防上一用例锚定残留串入（对齐 queue-strip-v2.test beforeEach 先例）
  clearQueueEditFor(SID)
  chatIsActiveRef.value = false
  composerInjectionStore.clearInjection()
})

describe('发送幂等两口径（§7.1 / 验收条款 5）', () => {
  it('口径一：发送失败（false）后内容未变再点发送 → 复用同一 clientUuid（防已受理回执丢失双投）', async () => {
    sendMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const wrapper = mountComposer()

    writeDraft(wrapper, '弱网消息')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()

    expect(sendMock).toHaveBeenCalledTimes(1)
    const firstCall = sendMock.mock.calls[0]!
    const firstUuid = (firstCall[2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(firstUuid).toMatch(/^u-[0-9a-fA-F-]{36}$/)
    // 失败：草稿回填（setSegments 通路——DOM 恢复）+ 错误行可见
    expect(readDraft(wrapper)).toContain('弱网消息')
    expect(wrapper.find('[data-testid="mobile-composer-send-error"]').exists()).toBe(true)

    // 内容未变直接再点发送 = 未送达重发 → 同一 uuid
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(2)
    const secondUuid = (sendMock.mock.calls[1]![2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(secondUuid).toBe(firstUuid)
    wrapper.unmount()
  })

  it('口径边界：失败后修改内容再发送 → 新 clientUuid（新投递意图，两口径不混用）', async () => {
    sendMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const wrapper = mountComposer()

    writeDraft(wrapper, '原始内容')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    const firstUuid = (sendMock.mock.calls[0]![2] as { clientUuid?: string } | undefined)?.clientUuid

    writeDraft(wrapper, '修改过的内容')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    const secondUuid = (sendMock.mock.calls[1]![2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(secondUuid).toBeDefined()
    expect(secondUuid).not.toBe(firstUuid)
    wrapper.unmount()
  })

  it('口径收口：送达成功后记录清空 → 再发新消息恒新键（不复用历史 uuid）', async () => {
    const wrapper = mountComposer()

    writeDraft(wrapper, '第一条')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    const firstUuid = (sendMock.mock.calls[0]![2] as { clientUuid?: string } | undefined)?.clientUuid

    writeDraft(wrapper, '第二条')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    const secondUuid = (sendMock.mock.calls[1]![2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(secondUuid).toBeDefined()
    expect(secondUuid).not.toBe(firstUuid)
    wrapper.unmount()
  })

  it('每次注入的 uuid 形态 = u-<uuid36>（core 标记正则兼容面——clientUuid ↔ userEntryId 映射契约）', async () => {
    const wrapper = mountComposer()
    writeDraft(wrapper, '形态检查')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    const uuid = (sendMock.mock.calls[0]![2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(uuid).toMatch(/^u-[0-9a-fA-F-]{36}$/)
    wrapper.unmount()
  })
})

describe('会话草稿三条边界（§7.1 / 验收条款 5；载体 = sessions-runtime 草稿表）', () => {
  it('边界一（输入即写）：输入内容即时落草稿表——断线/Sheet 开关不触分区（内存 Map 生命周期 = 会话期间）', async () => {
    const wrapper = mountComposer()
    writeDraft(wrapper, '正在输入的草稿')
    await flushPromises()
    expect(draftOf(SID)).toBe('正在输入的草稿')
    wrapper.unmount()
  })

  it('边界二（切会话保留且切回恢复）：切走旧草稿保留，切回输入框恢复（组件级恢复，不经 runtime）', async () => {
    const wrapper = mountComposer('sid-a')
    writeDraft(wrapper, 'A 会话草稿')
    await flushPromises()
    expect(draftOf('sid-a')).toBe('A 会话草稿')

    await wrapper.setProps({ sessionId: 'sid-b' })
    await flushPromises()
    // 旧会话草稿保留（切走不清）
    expect(draftOf('sid-a')).toBe('A 会话草稿')
    // B 会话无草稿 → 输入框空
    expect(readDraft(wrapper)).toBe('')

    // B 会话写草稿 → 切回 A → A 草稿恢复进输入框
    writeDraft(wrapper, 'B 会话草稿')
    await flushPromises()
    await wrapper.setProps({ sessionId: 'sid-a' })
    await flushPromises()
    expect(readDraft(wrapper)).toContain('A 会话草稿')
    wrapper.unmount()
  })

  it('边界三（发送成功摘除）：clear 通路 → 草稿表条目摘除（空串不存值）；失败保留', async () => {
    const wrapper = mountComposer()
    writeDraft(wrapper, '待发送内容')
    await flushPromises()
    expect(draftOf(SID)).toBe('待发送内容')

    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(draftOf(SID)).toBe('')
    wrapper.unmount()
  })

  it('预置草稿（他处写入）→ 挂载即恢复进输入框（重开聊天页草稿不丢——跨 Sheet 开关边界）', () => {
    setDraft(SID, '预置的草稿')
    const wrapper = mountComposer()
    expect(readDraft(wrapper)).toContain('预置的草稿')
    wrapper.unmount()
  })
})

describe('锚定编辑降级路径（chat-flow-consistency D6：edited=false 按普通新消息发出）', () => {
  it('降级投递成功 → 输入清空 + 草稿摘除 + 锚定解除（成功分支才清输入；残留 = 再点发送双投）', async () => {
    const wrapper = mountComposer()
    // 锚定在挂载后登记（真实时序：进聊天页 → 点 ✎）——挂载期 restoreDraft 的 clear 输入
    // 边沿本身会解除锚定（onInputChange 清空边界），先 mount 再登记防误触
    beginQueueEdit(SID, 'anchor-entry')
    editDeliveryMock.mockResolvedValue({ clientUuid: 'anchor-entry', edited: false, reason: 'cancelled' })

    writeDraft(wrapper, '降级发出的内容')
    await flushPromises()
    expect(draftOf(SID)).toBe('降级发出的内容')

    await sendButton(wrapper).trigger('click')
    await flushPromises()

    // 投递链：editDelivery 降级（edited=false）→ 走 send 新消息通路且受理成功
    expect(editDeliveryMock).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledTimes(1)
    // 修复锚点：降级成功后清输入（此前无条件 return 跳过 clear → 同一内容可双投）
    expect(readDraft(wrapper)).toBe('')
    expect(draftOf(SID)).toBe('')
    expect(queueEditAnchorOf(SID)).toBeNull()
    wrapper.unmount()
  })

  it('降级投递失败 → 输入与草稿原地保留（D6 失败路径可重发，不误清）', async () => {
    const wrapper = mountComposer()
    beginQueueEdit(SID, 'anchor-entry')
    editDeliveryMock.mockResolvedValue({ clientUuid: 'anchor-entry', edited: false, reason: 'cancelled' })
    sendMock.mockResolvedValueOnce(false)

    writeDraft(wrapper, '降级失败的内容')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()

    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(readDraft(wrapper)).toContain('降级失败的内容')
    expect(draftOf(SID)).toBe('降级失败的内容')
    wrapper.unmount()
  })

  it('edit 回执 reason=busy（v13.1 新增词值）→ 错误条分型文案（editBusy）；内容仍降级照发', async () => {
    const wrapper = mountComposer()
    beginQueueEdit(SID, 'anchor-entry')
    editDeliveryMock.mockResolvedValue({ clientUuid: 'anchor-entry', edited: false, reason: 'busy' })

    writeDraft(wrapper, 'busy 降级的内容')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()

    // 分型文案进错误条（Q3 toast 单槽；文案经 i18n 取值不硬编码）
    expect(errorBarMessage.value).toBe(i18n.global.t('mobile.queueStrip.editBusy'))
    // 降级照发（错误条分型不拦截投递，内容不丢）
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(readDraft(wrapper)).toBe('')
    wrapper.unmount()
  })
})

describe('中断动作通知（§6.20 / 验收条款 4：appendSystemNotice 接线）', () => {
  it('停止成功（abort 回执成立）→ 「已中断本轮生成」经 appendActionNotice 插入会话分区（真实 store 尾部 system 行——appendSystemNotice 首个生产消费链路）', async () => {
    chatIsActiveRef.value = true
    const wrapper = mountComposer()
    await flushPromises()

    // 无内容 + 会话占用 → 停止按钮（D5 形态）
    await wrapper.get('[data-testid="mobile-composer-stop"]').trigger('click')
    await flushPromises()

    expect(abortMock).toHaveBeenCalledTimes(1)
    expect(abortMock).toHaveBeenCalledWith(SID)
    const msgs = chatStore.getMessages(SID)
    const last = msgs[msgs.length - 1]
    expect(last?.role).toBe('system')
    expect(String(last?.content)).toBe(tOf('mobile.notices.turnAborted'))
    wrapper.unmount()
  })

  it('abort RPC 失败 → 不插通知（动作回执未成立不造假事实——分区无 system 行）', async () => {
    chatIsActiveRef.value = true
    abortMock.mockRejectedValue(new Error('rpc lost'))
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-composer-stop"]').trigger('click')
    await flushPromises()
    expect(chatStore.getMessages(SID)).toHaveLength(0)
    wrapper.unmount()
  })
})
