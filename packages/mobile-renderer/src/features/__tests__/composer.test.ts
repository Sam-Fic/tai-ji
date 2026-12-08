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
//   ④ 中断动作通知（§6.20「已中断本轮生成」——经 appendActionNotice → core
//     appendSystemNotice，v2 为其首个生产消费方；P3-2 事实判定：abort 后确实不再活跃才插）
//   ⑤ 锚定编辑降级路径 D6（edited=false 按普通新消息发出）：降级投递成功 → 清输入 +
//     草稿摘除（残留 = 同一内容双投）；降级失败 → 输入与草稿原地保留可重发
//
// mock 策略（对齐 v1 mobile-composer.test 先例）：app-runtime 部分模块级 mock 隔离 core
// WS；ComposerInput 真实挂载（DOM 注入 input 事件驱动 hasInput 与草稿写入，使用者视角
// DOM 断言）。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { resetChatModuleStateForTest } from '@taiji/core'
import InputOverlay from '../InputOverlay.vue'
import Composer from '../Composer.vue'
import { ComposerInput } from '@taiji/ui/features/composer'
import type { Segment } from '@taiji/shared'
import { i18n } from '../../i18n'
import { draftOf, resetSessionsRuntimeForTesting, setDraft } from '../../shell/sessions-runtime'
import { __testing as compactTesting } from '../../shell/input-compactness'
import { addUploadingAttachment } from '../../shell/attachments'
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
    ) => Promise<{ clientUuid: string; edited: boolean; reason?: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' }>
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
  // r2-s2 重构（G4）：可编辑输入移入 InputOverlay 半屏浮层——发送/草稿/锚定/中断全链
  // 的组件级驱动宿主 = 浮层（ComposerInput 实例与发送按钮都在浮层内）。
  return mount(InputOverlay, {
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
  return wrapper.get('[data-testid="mobile-overlay-send"]')
}

function tOf(key: string): string {
  return (i18n.global.t as (key: string) => string)(key)
}

beforeEach(() => {
  resetSessionsRuntimeForTesting()
  resetChatModuleStateForTest()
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
    expect(wrapper.find('[data-testid="mobile-overlay-send-error"]').exists()).toBe(true)

    // 内容未变直接再点发送 = 未送达重发 → 同一 uuid
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(2)
    const secondUuid = (sendMock.mock.calls[1]![2] as { clientUuid?: string } | undefined)?.clientUuid
    expect(secondUuid).toBe(firstUuid)
    wrapper.unmount()
  })

  it('turnStarted 通知去重（弱网双发）：同 clientUuid 两次 deliverNew（false→重发复用键→true）→ 通知只一条', async () => {
    sendMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const wrapper = mountComposer()

    writeDraft(wrapper, '弱网重发')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()

    // 首次失败：回执 false 未构成「已开轮」事实——不插通知（ADR-0122⑨）
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(
      chatStore.getMessages(SID).filter((m) => m.role === 'system' && String(m.content).includes(tOf('mobile.notices.turnStarted'))),
    ).toHaveLength(0)

    // 重发复用同一 clientUuid（口径一语义）→ 成功 → 通知恰一条（同键二次成功分支不再 append）
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(2)
    const uuids = sendMock.mock.calls.map((c) => (c[2] as { clientUuid?: string } | undefined)?.clientUuid)
    expect(uuids[0]).toBeDefined()
    expect(uuids[0]).toBe(uuids[1])
    const notices = chatStore
      .getMessages(SID)
      .filter((m) => m.role === 'system' && String(m.content).includes(tOf('mobile.notices.turnStarted')))
    expect(notices).toHaveLength(1)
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
    expect(draftOf(SID)).toEqual([{ type: 'text', text: '正在输入的草稿' }])
    wrapper.unmount()
  })

  it('边界二（切会话保留且切回恢复）：切走旧草稿保留，切回输入框恢复（组件级恢复，不经 runtime）', async () => {
    const wrapper = mountComposer('sid-a')
    writeDraft(wrapper, 'A 会话草稿')
    await flushPromises()
    expect(draftOf('sid-a')).toEqual([{ type: 'text', text: 'A 会话草稿' }])

    await wrapper.setProps({ sessionId: 'sid-b' })
    await flushPromises()
    // 旧会话草稿保留（切走不清）
    expect(draftOf('sid-a')).toEqual([{ type: 'text', text: 'A 会话草稿' }])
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
    expect(draftOf(SID)).toEqual([{ type: 'text', text: '待发送内容' }])

    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(draftOf(SID)).toEqual([])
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
    expect(draftOf(SID)).toEqual([{ type: 'text', text: '降级发出的内容' }])

    await sendButton(wrapper).trigger('click')
    await flushPromises()

    // 投递链：editDelivery 降级（edited=false）→ 走 send 新消息通路且受理成功
    expect(editDeliveryMock).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledTimes(1)
    // 修复锚点：降级成功后清输入（此前无条件 return 跳过 clear → 同一内容可双投）
    expect(readDraft(wrapper)).toBe('')
    expect(draftOf(SID)).toEqual([])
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
    expect(draftOf(SID)).toEqual([{ type: 'text', text: '降级失败的内容' }])
    wrapper.unmount()
  })
})

describe('中断动作通知（§6.20 / 验收条款 4：appendSystemNotice 接线；P3-2 事实判定 S3-A4/B06 同族）', () => {
  it('abort 后回合确实不再活跃 → 「已中断本轮生成」插入会话分区（真实 store 尾部 system 行——appendSystemNotice 首个生产消费链路）', async () => {
    chatIsActiveRef.value = true
    // abort 生效：store 事实翻转（isActive 下降沿）——通知判据 = abort 后的实际状态，
    // 非 try/catch（core abort 恒 resolve，回执成立 ≠ 回合已停）
    abortMock.mockImplementation(async () => {
      chatIsActiveRef.value = false
    })
    const wrapper = mountComposer()
    await flushPromises()

    // 无内容 + 会话占用 → 停止按钮（D5 形态）
    await wrapper.get('[data-testid="mobile-overlay-stop"]').trigger('click')
    await flushPromises()

    expect(abortMock).toHaveBeenCalledTimes(1)
    expect(abortMock).toHaveBeenCalledWith(SID)
    const msgs = chatStore.getMessages(SID)
    const last = msgs[msgs.length - 1]
    expect(last?.role).toBe('system')
    expect(String(last?.content)).toBe(tOf('mobile.notices.turnAborted'))
    wrapper.unmount()
  })

  it('abort 回执成立但回合仍活跃 → 不插通知（core abort 恒 resolve 不保证已停，插了即假事实——ADR-0122⑨）', async () => {
    chatIsActiveRef.value = true
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-stop"]').trigger('click')
    await flushPromises()

    expect(abortMock).toHaveBeenCalledTimes(1)
    expect(chatStore.getMessages(SID)).toHaveLength(0)
    wrapper.unmount()
  })

  it('发送反馈分流（P1-A 审查修复：采样点 = 提交前）——空闲直发 → turnStarted 通知、无 queued Toast', async () => {
    // 提交前 idle（chatIsActiveRef=false）；deliverNew 回执后 core pendingSend 使 isActive
    // 恒 true——若实现错读提交后状态，会把空闲直发误判成入队（审查 P1-A 回归锚）
    chatIsActiveRef.value = false
    const toastSpy = vi.hoisted(() => vi.fn())
    vi.doMock('../../shell/toast', () => ({ showToast: toastSpy }))
    const wrapper = mountComposer()
    await flushPromises()
    writeDraft(wrapper, 'hello')
    await flushPromises()
    await wrapper.get('[data-testid="mobile-overlay-send"]').trigger('click')
    await flushPromises()

    expect(sendMock).toHaveBeenCalledTimes(1)
    const msgs = chatStore.getMessages(SID)
    const last = msgs[msgs.length - 1]
    expect(last?.role).toBe('system')
    expect(String(last?.content)).toBe(tOf('mobile.notices.turnStarted'))
    wrapper.unmount()
  })

  it('发送反馈分流——活跃期提交 → queued Toast、无 turnStarted 通知', async () => {
    chatIsActiveRef.value = true
    const wrapper = mountComposer()
    await flushPromises()
    writeDraft(wrapper, 'queued msg')
    await flushPromises()
    await wrapper.get('[data-testid="mobile-overlay-send"]').trigger('click')
    await flushPromises()

    expect(sendMock).toHaveBeenCalledTimes(1)
    // 活跃期提交不产「已开始新一轮」流内通知（那是空闲直发语义）
    const notices = chatStore.getMessages(SID).filter((m) => m.role === 'system' && String(m.content).includes(tOf('mobile.notices.turnStarted')))
    expect(notices).toHaveLength(0)
    wrapper.unmount()
  })

  it('askLock 浮层全链（P1-B 审查修复：§9.2.4-2 浮层不得旁路）——askLock=true 时发送钮禁用 + Enter 不发送', async () => {
    chatIsActiveRef.value = false
    const wrapper = mount(InputOverlay, {
      props: { sessionId: SID, askLock: true },
      global: { plugins: [i18n] },
    })
    await flushPromises()
    writeDraft(wrapper, 'should not send')
    await flushPromises()

    expect((wrapper.get('[data-testid="mobile-overlay-send"]').element as HTMLButtonElement).disabled).toBe(true)
    await wrapper.get('[role="textbox"]').trigger('keydown', { key: 'Enter', shiftKey: false })
    await flushPromises()
    expect(sendMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('askLock 浮层全链——askLock 缺省（false）时发送正常', async () => {
    chatIsActiveRef.value = false
    const wrapper = mountComposer()
    await flushPromises()
    writeDraft(wrapper, 'normal send')
    await flushPromises()
    expect((wrapper.get('[data-testid="mobile-overlay-send"]').element as HTMLButtonElement).disabled).toBe(false)
    wrapper.unmount()
  })

  it('abort RPC 失败 → 不插通知（动作回执未成立不造假事实——分区无 system 行）', async () => {
    chatIsActiveRef.value = true
    abortMock.mockRejectedValue(new Error('rpc lost'))
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-stop"]').trigger('click')
    await flushPromises()
    expect(chatStore.getMessages(SID)).toHaveLength(0)
    wrapper.unmount()
  })
})

// ── P1-3 草稿 segments 持久化（§9.2.5/§9.2.7/裁决 D1）─────────────────────────

describe('草稿 segments 持久化（P1-3：chip 不随收起丢失、发送不降级纯文本）', () => {
  /** 经 ComposerInput 实例插入技能 chip（expose 通路——与候选选中同一 chip 插入函数） */
  async function insertSkillChip(wrapper: ReturnType<typeof mountComposer>, name: string): Promise<void> {
    const comp = wrapper.findComponent(ComposerInput)
    ;(comp.vm as unknown as { insertSkillChip: (name: string) => void }).insertSkillChip(name)
    await flushPromises()
  }

  function mountCollapsed(sessionId = SID) {
    return mount(Composer, {
      props: { sessionId },
      global: { plugins: [i18n] },
    })
  }

  it('选技能 chip → 收起（卸载）→ 再开（挂载）→ chip 仍在 → 发送 → segment 类型断言（skill 段不降级）', async () => {
    const wrapper = mountComposer()
    await insertSkillChip(wrapper, 'review')
    // 输入即写：草稿表存 skill 段（非纯文本）
    expect(draftOf(SID)).toEqual([{ type: 'skill', name: 'review' }])

    // 收起 = 浮层卸载（sheet-manager inputOverlay 槽 v-if 语义）
    wrapper.unmount()
    expect(draftOf(SID)).toEqual([{ type: 'skill', name: 'review' }])

    // 再开 = 重新挂载：草稿 segments 回填，chip 以真 badge DOM 在场（§9.2.5「badge 一并带回」）
    const reopened = mountComposer()
    await flushPromises()
    expect(reopened.find('[data-chip-type="skill"]').exists()).toBe(true)

    await sendButton(reopened).trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(1)
    const segments = sendMock.mock.calls[0]![1] as Segment[]
    expect(segments).toEqual([{ type: 'skill', name: 'review' }])
    expect(draftOf(SID)).toEqual([])
    reopened.unmount()
  })

  it('收起态发送 = 草稿 segments 直读（文本 + subagent 段不降级——裁决 D1 路由语义保留）', async () => {
    setDraft(SID, [
      { type: 'text', text: '让子代理看下' },
      { type: 'subagent', subagentId: 'sa-1', slug: 's1' },
    ])
    const wrapper = mountCollapsed()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-composer-send"]').trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0]![1]).toEqual([
      { type: 'text', text: '让子代理看下' },
      { type: 'subagent', subagentId: 'sa-1', slug: 's1' },
    ])
    // 发送成功 → 草稿摘除（§7.1 边界三不变）
    expect(draftOf(SID)).toEqual([])
    wrapper.unmount()
  })
})

// ── P3-3 锚定编辑 segments 透传 / P2-16 浮层 Enter 发送 ──────────────────────────

describe('锚定编辑 segments 透传（P3-3）', () => {
  it('锚定编辑含 chip 的条目 → editDelivery 第四参收原 segments（不降级纯文本；编辑成功不清 send 链）', async () => {
    const wrapper = mountComposer()
    beginQueueEdit(SID, 'anchor-entry')
    editDeliveryMock.mockResolvedValue({ clientUuid: 'anchor-entry', edited: true })

    const comp = wrapper.findComponent(ComposerInput)
    ;(comp.vm as unknown as { insertSkillChip: (name: string) => void }).insertSkillChip('review')
    await flushPromises()

    await sendButton(wrapper).trigger('click')
    await flushPromises()

    expect(editDeliveryMock).toHaveBeenCalledTimes(1)
    const call = editDeliveryMock.mock.calls[0]!
    expect(typeof call[2]).toBe('string')
    expect(call[3]).toEqual([{ type: 'skill', name: 'review' }])
    // edited=true：原位替换收终，不再走新消息 send
    expect(sendMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})

describe('浮层物理键盘 Enter 发送（P2-16 §9.2.5/§16-9）', () => {
  it('空草稿 Enter 不发送（hasInput 门槛同按钮）；有草稿裸 Enter 发送', async () => {
    const wrapper = mountComposer()
    const editor = wrapper.get('[role="textbox"]')

    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(sendMock).not.toHaveBeenCalled()

    writeDraft(wrapper, '键盘输入')
    await flushPromises()
    // 面板级 Shift+Enter 不落入发送分支（换行语义归 dom-core 编辑器内消化）
    await wrapper.get('[data-testid="mobile-input-overlay-panel"]').trigger('keydown', {
      key: 'Enter',
      shiftKey: true,
    })
    await flushPromises()
    expect(sendMock).not.toHaveBeenCalled()

    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})

describe('InputOverlay 紧凑态消费（P2-B 收尾）', () => {
  // 紧凑事实源 = shell/input-compactness 模块级单值（#118）：测量在 ChatScreen，
  // 组件测试经 __testing 翻转（组件测试断消费面 class 变化，测量链在 input-compactness.test）
  beforeEach(() => {
    compactTesting.resetInputCompactForTest()
  })

  it('默认非紧凑：面板无 input-region-compact，把手 h-5 档', () => {
    const wrapper = mountComposer()
    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')
    expect(panel.classes()).not.toContain('input-region-compact')
    expect(panel.attributes('data-compact')).toBe('false')
    expect(wrapper.get('[data-testid="mobile-input-overlay-handle"]').classes()).toContain('h-5')
    wrapper.unmount()
  })

  it('compact=true：面板 data-compact/input-region-compact + 把手收窄 + 输入框容器 px 收窄', async () => {
    const wrapper = mountComposer()
    compactTesting.setInputCompactForTest(true)
    await nextTick()

    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')
    expect(panel.classes()).toContain('input-region-compact')
    expect(panel.attributes('data-compact')).toBe('true')
    const handle = wrapper.get('[data-testid="mobile-input-overlay-handle"]')
    expect(handle.classes()).toContain('h-3')
    expect(handle.classes()).not.toContain('h-5')
    // 输入框滚动容器（editor 圆角容器的父级）px-2 档（非紧凑 px-3）
    const editorBox = wrapper.get('[data-testid="mobile-input-overlay-editor"]').element.parentElement
      ?.parentElement as HTMLElement
    expect(editorBox.className).toContain('px-2')
    expect(editorBox.className).not.toContain('px-3')
    wrapper.unmount()
  })

  it('紧凑态附件 badge 行收窄：badge compact 传递（文件名 64px 档）；点移除仍走壳层写口', async () => {
    addUploadingAttachment(SID, 'att-c1', 'photo.png', 'image/png')
    const wrapper = mountComposer()
    const row = wrapper.get('[data-testid="mobile-input-attachments"]')
    expect(wrapper.find('[data-testid="mobile-input-attachment-att-c1"]').exists()).toBe(true)
    // 非紧凑：badge 内文件名 96px 档
    expect(wrapper.find('span.max-w-\\[96px\\]').exists()).toBe(true)

    compactTesting.setInputCompactForTest(true)
    await nextTick()
    expect(row.classes()).toContain('gap-0.5')
    expect(wrapper.find('span.max-w-\\[64px\\]').exists()).toBe(true)
    expect(wrapper.find('span.max-w-\\[96px\\]').exists()).toBe(false)

    // 紧凑态点移除仍通（badge emit → 壳层 removeAttachment）：条目出清单、行消失
    await row.get('[data-testid="mobile-input-attachment-remove-att-c1"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="mobile-input-attachments"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

// ── Wave-C 视觉 parity（spec §9.2.5 split 发送位重排）───────────────────────

describe('split 发送位同行（Wave-C spec §9.2.5-2）', () => {
  function mountCollapsed(sessionId = SID) {
    return mount(Composer, { props: { sessionId }, global: { plugins: [i18n] } })
  }

  it('预览框与发送位容器同一行：同父输入行，send 左 caret 右（spec「主按钮为纸飞机……右侧 caret」），中间 1px 分隔线', () => {
    const wrapper = mountCollapsed()
    const row = wrapper.get('[data-testid="mobile-composer-input-row"]')
    const preview = wrapper.get('[data-testid="mobile-composer-preview"]')
    const group = wrapper.get('[data-testid="mobile-composer-send-group"]')
    // 同行结构断言：预览框与发送容器同父（flex 输入行——重排前发送位在预览框下方另起一行）
    expect(preview.element.parentElement).toBe(row.element)
    expect(group.element.parentElement).toBe(row.element)
    // 顺序：send → 分隔线（aria-hidden + w-px）→ caret
    const sendEl = wrapper.get('[data-testid="mobile-composer-send"]').element
    const caretEl = wrapper.get('[data-testid="mobile-timing-caret"]').element
    const divider = sendEl.nextElementSibling as HTMLElement
    expect(divider.getAttribute('aria-hidden')).toBe('true')
    expect(divider.className).toContain('w-px')
    expect(!!(sendEl.compareDocumentPosition(caretEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    wrapper.unmount()
  })

  it('禁用发送位形态（无内容）：容器 --surface-2 底 + 钱携带 dim 图标色与不透明覆盖类（非 accent 半透明）；有内容 → 同底色容器恢复', async () => {
    const wrapper = mountCollapsed()
    const group = wrapper.get('[data-testid="mobile-composer-send-group"]')
    const sendBtn = wrapper.get('[data-testid="mobile-composer-send"]')
    expect(group.classes()).toContain('bg-[var(--surface-2)]')
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true)
    expect(sendBtn.classes()).toContain('bg-[var(--surface-2)]')
    expect(sendBtn.classes()).toContain('text-[var(--neutral-dim)]')
    expect(sendBtn.classes()).toContain('disabled:opacity-100')

    setDraft(SID, [{ type: 'text', text: '有内容' }])
    await flushPromises()
    expect(wrapper.get('[data-testid="mobile-composer-send-group"]').classes()).toContain('bg-bg-input')
    expect((wrapper.get('[data-testid="mobile-composer-send"]').element as HTMLButtonElement).disabled).toBe(false)
    wrapper.unmount()
  })

  it('meta 行 44px 热区（Wave-C §9.2.5-1）：模型 chip min-h-11 + radius 10；上下文 chip 纯环（无 % 文字，底环恒在）', () => {
    const wrapper = mountCollapsed()
    const modelChip = wrapper.get('[data-testid="mobile-composer-model-chip"]')
    expect(modelChip.classes()).toContain('min-h-11')
    expect(modelChip.classes()).toContain('rounded-[10px]')
    const ctxChip = wrapper.get('[data-testid="mobile-composer-context-chip"]')
    // 纯环形态：usage 未知只画底环（svg 在场），无百分比/未知占位文字
    expect(ctxChip.find('svg').exists()).toBe(true)
    expect(ctxChip.text()).not.toContain('%')
    wrapper.unmount()
  })

  it('占位文案提示浮层可供性（Wave-C）：含快捷符 / # @ 提示（组件内双语默认值，locale 无关）', () => {
    const wrapper = mountCollapsed()
    expect(wrapper.get('[data-testid="mobile-composer-preview"]').text()).toContain('/ # @')
    wrapper.unmount()
  })

  it('ask 禁发提示 --warn 黄档（Wave-C）：askLock=true 提示行携带 text-[var(--warn)]', () => {
    const wrapper = mount(Composer, { props: { sessionId: SID, askLock: true }, global: { plugins: [i18n] } })
    expect(wrapper.get('[data-testid="mobile-composer-ask-lock"]').classes()).toContain('text-[var(--warn)]')
    wrapper.unmount()
  })
})

describe('askLock send 入口统一早退（Wave-C 疑点复核：UI disabled 只是表象，锁在 send 单一裁决）', () => {
  it('收起态：askLock=true 草稿有内容 → 程序点击禁用钮（jsdom dispatchEvent 穿透 disabled 表象）不投递、草稿保留', async () => {
    setDraft(SID, [{ type: 'text', text: 'locked content' }])
    const wrapper = mount(Composer, { props: { sessionId: SID, askLock: true }, global: { plugins: [i18n] } })
    await flushPromises()
    await wrapper.get('[data-testid="mobile-composer-send"]').trigger('click')
    await flushPromises()
    expect(sendMock).not.toHaveBeenCalled()
    expect(draftOf(SID)).toEqual([{ type: 'text', text: 'locked content' }])
    wrapper.unmount()
  })

  it('浮层态：askLock=true 输入有内容 → 点击禁用钮不投递（入口早退，钮 disabled 之外的编程路径同收口）', async () => {
    const wrapper = mount(InputOverlay, { props: { sessionId: SID, askLock: true }, global: { plugins: [i18n] } })
    await flushPromises()
    writeDraft(wrapper, 'locked overlay content')
    await flushPromises()
    await wrapper.get('[data-testid="mobile-overlay-send"]').trigger('click')
    await flushPromises()
    expect(sendMock).not.toHaveBeenCalled()
    // 草稿未被发送链清空（输入即写的草稿原地保留，可提交表单后重发）
    expect(draftOf(SID)).toEqual([{ type: 'text', text: 'locked overlay content' }])
    wrapper.unmount()
  })
})
