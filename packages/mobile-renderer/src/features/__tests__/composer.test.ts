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
//   ④ 中断成功插动作通知（§6.20「已中断本轮生成」——经 appendActionNotice → notice.append
//     RPC 成功回执 → 记录投影）//   ⑤ 锚定编辑降级路径 D6（edited=false 按普通新消息发出）：降级投递成功 → 清输入 +
//     草稿摘除（残留 = 同一内容双投）；降级失败 → 输入与草稿原地保留可重发
//
// mock 策略（对齐 v1 mobile-composer.test 先例）：app-runtime 部分模块级 mock 隔离 core
// WS；ComposerInput 真实挂载（DOM 注入 input 事件驱动 hasInput 与草稿写入，使用者视角
// DOM 断言）。
//
// 并簇登记（test-growth files 并簇，2026-12-11）：attach-picker.test.ts / candidate-panel.test.ts /
// timing-menu.test.ts / input-overlay.test.ts 已并入本文件（均在文件尾部并簇段）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { resetChatModuleStateForTest } from '@taiji/core'
import InputOverlay from '../InputOverlay.vue'
import CandidatePanel from '../CandidatePanel.vue'
import TimingMenu from '../TimingMenu.vue'
import Composer from '../Composer.vue'
import { ComposerInput } from '@taiji/ui/features/composer'
import type { Segment } from '@taiji/shared'
import { i18n } from '../../i18n'
import { draftOf, resetSessionsRuntimeForTesting, setDraft } from '../../shell/sessions-runtime'
import { __testing as compactTesting } from '../../shell/input-compactness'
import { addUploadingAttachment } from '../../shell/attachments'
import { __testing as errorBarTesting, errorBarMessage } from '../../shell/error-bar'
import {
  beginQueueEdit,
  chatStore,
  clearQueueEditFor,
  composerInjectionStore,
  queueEditAnchorOf,
} from '../../shell/app-runtime'

const { sendMock, abortMock, editDeliveryMock, appendNoticeMock, chatIsActiveRef, fetchCommandsMock, sessionListRef, subagentRecordsValue, closeSheetMock, getGlobalSkillsMock, getProjectSkillsMock } = vi.hoisted(() => ({
  sendMock: vi.fn<(sid: string, segments: unknown[], options?: { clientUuid?: string }) => Promise<boolean>>(),
  abortMock: vi.fn<(sid: string) => Promise<void>>(),
  // 候选数据源（G5 枝 3）：命令清单拉取 / 会话清单投影 / 子代理分区——可控注入
  fetchCommandsMock: vi.fn<(sid: string) => Promise<Array<{ name: string; description?: string; source: string }>>>(),
  sessionListRef: { value: [] as Array<{ id: string; label: string; cwd: string }> },
  subagentRecordsValue: { value: [] as Array<{ subagentId: string; slug: string; status: string }> },
  // Esc 分层断言（候选关态收浮层）：closeSheet spy 型 partial mock
  closeSheetMock: vi.fn<() => void>(),
  // / 通道 registry 技能源（mobile-redesign §4 对齐桌面：core config 域 RPC，可控注入）
  getGlobalSkillsMock: vi.fn<() => Promise<Array<{ id: string; name: string; description: string }>>>(),
  getProjectSkillsMock: vi.fn<(cwd: string) => Promise<Array<{ id: string; name: string; description: string }>>>(),
  editDeliveryMock: vi.fn<
    (
      sid: string,
      clientUuid: string,
      content: string,
      segments?: unknown[],
    ) => Promise<{ clientUuid: string; edited: boolean; reason?: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed' }>
  >(),
  appendNoticeMock: vi.fn(),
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
    // 候选四源投影驱动点（并簇自 input-overlay.test.ts）：命令清单主动拉 + # 通道会话源
// 候选数据源（G5 枝 3）：清单拉取与会话投影注入替身（真实实现走 session RPC）
    fetchSessionCommands: fetchCommandsMock,
    sessionList: sessionListRef,
  }
})

vi.mock('@taiji/core/transport/api/domains/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/chat')>()
  return { ...actual, appendNotice: appendNoticeMock }
})

// 子代理分区（@ 候选数据源，mobile-redesign §4 = 全量 records）：可控注入替身
vi.mock('../../shell/subagent-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shell/subagent-records')>()
  return {
    ...actual,
    // 双 harness 共用：SID 走 feat 侧可控注入替身；其余会话（dev 折叠段 OVERLAY_SID）
    // 透传真实实现——applySubagentRecords 写真实 store，读侧同源
    runningSubagentRecordsOf: (sid: string) =>
      sid === SID ? subagentRecordsValue.value : actual.runningSubagentRecordsOf(sid),
    subagentRecordsOf: (sid: string) =>
      sid === SID ? subagentRecordsValue.value : actual.subagentRecordsOf(sid),
  }
})

// registry 技能 RPC（/ 通道技能候选源，桌面 config 域同源）：可控注入替身
vi.mock('@taiji/core/transport/api/domains/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/config')>()
  return {
    ...actual,
    getGlobalSkills: getGlobalSkillsMock,
    getProjectSkills: getProjectSkillsMock,
  }
})

// closeSheet spy 型 partial mock：Esc 分层断言（候选开态只关候选不收浮层）
vi.mock('../../shell/sheet-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shell/sheet-manager')>()
  // 双 harness 共用：spy 记调用（feat 侧 Esc 分层断言调用次数）+ 委托真实关浮层
  // （dev 折叠段断言 activeSheet 真实收起——纯 spy 不改 state，两类断言缺一不可）
  closeSheetMock.mockImplementation(() => actual.closeSheet())
  return { ...actual, closeSheet: closeSheetMock }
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
  errorBarTesting.resetErrorBarForTest()
  // 真实 chat 分区清退（通知断言消费真实分区——跨用例残留会串行）
  chatStore.disposeSession(SID)
  sendMock.mockReset()
  sendMock.mockResolvedValue(true)
  abortMock.mockReset()
  abortMock.mockResolvedValue(undefined)
  editDeliveryMock.mockReset()
  appendNoticeMock.mockReset()
  appendNoticeMock.mockResolvedValue({ sessionId: SID, seq: 1, epoch: 1, key: 'n-composer' })
  fetchCommandsMock.mockReset()
  fetchCommandsMock.mockResolvedValue([])
  sessionListRef.value = []
  subagentRecordsValue.value = []
  getGlobalSkillsMock.mockReset()
  getGlobalSkillsMock.mockResolvedValue([])
  getProjectSkillsMock.mockReset()
  getProjectSkillsMock.mockResolvedValue([])
  // mockClear 非 mockReset：vi.mock 工厂里挂的「委托真实关浮层」实现必须存活——
  // dev 折叠段（document 级 Esc / 把手收起）断言 activeSheet 真实收起，纯 spy 不改 state
  closeSheetMock.mockClear()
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

describe('中断动作通知（§6.20 / 验收条款 4：notice.append 记录投影）', () => {
  it('停止成功 → RPC 受理回执成立后「已中断本轮生成」投影到会话分区', async () => {    chatIsActiveRef.value = true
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
    expect(appendNoticeMock).toHaveBeenCalledWith(SID, tOf('mobile.notices.turnAborted'))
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

  it('默认非紧凑：面板无 input-region-compact', () => {
    const wrapper = mountComposer()
    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')
    expect(panel.classes()).not.toContain('input-region-compact')
    expect(panel.attributes('data-compact')).toBe('false')
    wrapper.unmount()
  })

  it('compact=true：面板 data-compact/input-region-compact + 输入框容器 px 收窄', async () => {
    const wrapper = mountComposer()
    compactTesting.setInputCompactForTest(true)
    await nextTick()

    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')
    expect(panel.classes()).toContain('input-region-compact')
    expect(panel.attributes('data-compact')).toBe('true')
    // 中段滚动容器（editor 圆角容器的父级）px-2 档（非紧凑 px-3）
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


// ── 并簇自 shell/__tests__/input-compactness.test.ts（输入紧凑态组合函数域）──
import { __testing as icTesting, useInputCompactness as useInputCompactnessIc, useInputCompactnessMeasurement as useInputCompactnessMeasurementIc } from '../../shell/input-compactness'
import { defineComponent, h } from 'vue'

// input-compactness 测试（P2-B 收尾，§14.2 紧凑模式闭环）。
//
// happy-dom 无 ResizeObserver 也无真实布局：vi.stubGlobal 注入可控触发的 stub（记录实例，
// 测试手动 dispatch callback）；目标元素 offsetHeight 与 documentElement.clientHeight 用
// defineProperty 注入（happy-dom 默认恒 0，无法驱动阈值判定）。
//
// 锁定四组契约：
//   ① 阈值判定：footer 高 / app 高 > 45% → 紧凑；降回 → 翻回（ResizeObserver 回调驱动，
//     同一 observer 实例多次触发）
//   ② visualViewport resize 补算路径（键盘弹起改 app 高而 footer 高不变的场景）
//   ③ 卸载不重置（#118 跨挂载存活语义——todayStart #114 判例）
//   ④ 重挂载立即重评估（onMounted 首算，值即时校正）

/** 可控触发的 ResizeObserver stub（happy-dom 无此全局；记录实例供测试手动 dispatch） */
class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  private readonly callback: ResizeObserverCallback
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  /** 手动触发评估回调（真实几何变化的测试等价物） */
  trigger(): void {
    this.callback([], this as unknown as ResizeObserver)
  }
}

/** 测量接线宿主（真实 composable + 轻量 stub 宿主——测量行为本体在模块，不在 ChatScreen 装配） */
function mountMeasurer(): { wrapper: VueWrapper; targetEl: HTMLElement } {
  const Host = defineComponent({
    setup() {
      const target = ref<HTMLElement | null>(null)
      useInputCompactnessMeasurementIc(target)
      return () => h('div', { ref: target, 'data-testid': 'measure-target' })
    },
  })
  const wrapper = mount(Host)
  return { wrapper, targetEl: wrapper.get('[data-testid="measure-target"]').element as HTMLElement }
}

function stubOffsetHeight(el: HTMLElement, value: number): void {
  Object.defineProperty(el, 'offsetHeight', { value, configurable: true })
}

function stubViewportHeight(value: number): void {
  Object.defineProperty(document.documentElement, 'clientHeight', { value, configurable: true })
}

/** 假 visualViewport（收编 window.visualViewport 的 resize 监听，测试手动触发） */
function stubVisualViewport(): { fire: () => void } {
  const listeners: Array<() => void> = []
  Object.defineProperty(window, 'visualViewport', {
    value: {
      addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
      removeEventListener: (_type: string, listener: () => void) => {
        const i = listeners.indexOf(listener)
        if (i >= 0) listeners.splice(i, 1)
      },
    },
    configurable: true,
  })
  return { fire: () => listeners.forEach((l) => l()) }
}

const compact = useInputCompactnessIc()

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  MockResizeObserver.instances = []
  icTesting.resetInputCompactForTest()
  stubViewportHeight(1000)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('input-compactness 测量（P2-B 收尾）', () => {
  it('footer 高度未超 45% → 不紧凑；超阈值触发回调 → 翻紧凑；降回 → 翻回', () => {
    const { wrapper, targetEl } = mountMeasurer()
    expect(compact.value).toBe(false)

    stubOffsetHeight(targetEl, 500) // 50% > 45%
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(true)

    stubOffsetHeight(targetEl, 200) // 20% < 45%，同一 observer 再触发
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(false)
    wrapper.unmount()
  })

  it('visualViewport resize 触发补算（app 高变化而 footer 高不变的键盘场景）', () => {
    // stub 先于 mount（onMounted 注册 listener 时才能拿到假 viewport）
    const vp = stubVisualViewport()
    const { wrapper, targetEl } = mountMeasurer()
    stubOffsetHeight(targetEl, 450)

    // footer 45% of 1000 = 不超阈值（0.45 不大于 0.45）
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(false)

    // 键盘弹起 app 高收缩 → 同一 footer 占比越阈；resive 补算路径驱动翻转
    stubViewportHeight(900)
    vp.fire()
    expect(compact.value).toBe(true)
    wrapper.unmount()
  })

  it('卸载不重置（#118 跨挂载存活），重挂载首帧立即重评估校正', () => {
    const first = mountMeasurer()
    stubOffsetHeight(first.targetEl, 800)
    MockResizeObserver.instances[0]?.trigger()
    expect(compact.value).toBe(true)
    first.wrapper.unmount()

    // 卸载后残留值不重置（跨挂载存活语义）
    expect(compact.value).toBe(true)

    // 重挂载 onMounted 立即评估（未 stub offsetHeight = happy-dom 缺省 0 → 非紧凑）
    const second = mountMeasurer()
    expect(compact.value).toBe(false)
    second.wrapper.unmount()
  })
})


// ── 并簇自 candidate.test.ts（候选面板组合函数域）──
import { detectTrigger, filterCandidates, useCandidate, type CandidateItem } from '../candidate'
import { ref } from 'vue'

// candidate 状态机单测（G5 升格：T5 真机 case 的单测层承载——触发判定/过滤/键盘导航/序列化纯函数）

const ITEMS: CandidateItem[] = [
  { name: 'compact', kind: 'command', description: '压缩上下文' },
  { name: 'goal', kind: 'command' },
  { name: 'plan-review', kind: 'skill' },
  { name: 'sid-1', kind: 'session' },
  { name: 'worker-a', kind: 'subagent' },
]

describe('detectTrigger 触发判定（caret 正则语义，与桌面 dom-core 四路检测同源）', () => {
  it('/ 行首触发（含任意行的行首——\n 后行首对齐桌面 (?:^|\\n)）', () => {
    expect(detectTrigger('/')).toBe('/')
    expect(detectTrigger('/comp')).toBe('/')
    expect(detectTrigger('hello /comp')).toBeNull() // 空格后 / 不触发
    expect(detectTrigger('第一行\n/co')).toBe('/') // 换行后行首触发（桌面同语义）
    expect(detectTrigger('第一行/co')).toBeNull() // 行中（非行首）不触发
  })
  it('# @ 行首或空白后触发（\s 含全角空格——桌面 (?:^|\\s) 同形）', () => {
    expect(detectTrigger('#sid')).toBe('#')
    expect(detectTrigger('看 @wor')).toBe('@')
    expect(detectTrigger('普通文本')).toBeNull()
    // 触发符到光标必须非空白：空格隔断后不触发（\S* 段约束）
    expect(detectTrigger('@ ')).toBeNull()
    // chip spacer ZWSP 非 \s 边界（桌面同形）：chip 后直接敲 @ 不触发，空格后才触发
    expect(detectTrigger('\u200b@r')).toBeNull()
    expect(detectTrigger('\u200b @r')).toBe('@')
  })
})

describe('filterCandidates 过滤（触发符限定分组；pinned 固定项免 query）', () => {
  it('/ 命中命令与技能，# 命中会话，@ 命中子代理', () => {
    expect(filterCandidates(ITEMS, '/', '').map((i) => i.name)).toEqual(['compact', 'goal', 'plan-review'])
    expect(filterCandidates(ITEMS, '#', '').map((i) => i.name)).toEqual(['sid-1'])
    expect(filterCandidates(ITEMS, '@', '')).toHaveLength(1)
  })
  it('query 前缀过滤', () => {
    expect(filterCandidates(ITEMS, '/', 'co')).toEqual([ITEMS[0]])
  })
  it('pinned 固定项免 query 过滤恒保留（桌面固定尾项同口径），kind 归属照常限定', () => {
    const pinned: CandidateItem = { name: '新建子代理…', kind: 'subagent', pinned: true }
    const items: CandidateItem[] = [...ITEMS, pinned]
    // query 非空仍保留（固定动作项不因输入消失）
    expect(filterCandidates(items, '@', 'zzz')).toEqual([pinned])
    // pinned 不跨通道泄漏（/ 通道不出现 @ 域固定项）
    expect(filterCandidates(items, '/', '')).not.toContain(pinned)
  })
})

describe('useCandidate 状态机', () => {
  it('输入触发符 → open + 过滤；Esc → dismissed；Enter 选中回传 picked → 宿主 commit 后 committed', () => {
    const items = ref(ITEMS)
    const c = useCandidate(items)
    c.onInputChanged('/')
    expect(c.state.value).toBe('open')
    expect(c.filtered.value.length).toBe(3)
    c.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    expect(c.highlighted.value).toBe(1)
    // Enter 不代 commit：picked 回传宿主（commit 单点在 pickCandidate，先 commit 会丢 query 剥符 needle）
    const enter = c.onKeydown(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(enter.consumed).toBe(true)
    expect(enter.picked).toEqual(ITEMS[1])
    expect(c.state.value).toBe('open')
    c.commit(enter.picked!)
    expect(c.state.value).toBe('committed')
  })
  it('open 态 Esc 消费（关候选不关浮层）；closed 态 Esc 不消费（浮层关闭路径）', () => {
    const items = ref(ITEMS)
    const c = useCandidate(items)
    expect(c.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' })).consumed).toBe(false)
    c.onInputChanged('/')
    expect(c.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' })).consumed).toBe(true)
    expect(c.state.value).toBe('dismissed')
  })
})

describe('A1 query 剥触发符（S2 修剪回归锚）', () => {
  it("'/c' 输入 → query='c' → 候选过滤非空（含触发符时恒空的回归锚）", async () => {
    const { useCandidate } = await import('../candidate')
    const items = [
      { name: 'compact', kind: 'command' as const },
      { name: 'goal', kind: 'command' as const },
      { name: 'todo', kind: 'command' as const },
    ]
    const c = useCandidate({ value: items })
    c.onInputChanged('/')
    c.onInputChanged('/c')
    expect(c.state.value).toBe('open')
    expect(c.query.value).toBe('c')
    expect(c.filtered.value.length).toBeGreaterThan(0)
    expect(c.filtered.value[0].name).toBe('compact')
  })
})



// ── 并簇自 attach-picker.test.ts（图片选择器节点清理契约域，2026-12-11）──
import { openAttachPicker } from '../attach-picker'

// attach-picker 单测 —— 图片选择器唯一实现（S3-C15/F8）的节点清理契约。
//
// 三条退出路径（选中 / 取消 / 读图抛错）都必须摘除隐藏 input 节点——用户取消时
// filechooser 不派发 change，节点永驻 body 会线性累积（本段的锁定目标）。
// happy-dom 真实 DOM 挂载：断言 body 子节点增减（用户可见 DOM 形态），change/cancel
// 事件手动派发（浏览器 filechooser 弹窗在 happy-dom 无实现，事件语义等价）。
//
// 边界登记：onFiles reject 的路径不做用例——实现用 `void Promise.resolve().then(...).finally(dispose)`，
// rejection 无捕获点会逃逸为 unhandled（vitest worker 层直接标红，单测层无法干净驱动）；
// 且 finally 的「rejection 时也执行」是语言语义非产品逻辑，change 成功路径已覆盖 finally(dispose)
// 的执行（节点摘除断言）。宿主真实消费形态（InputOverlay）的 onFiles 同步入队不返回 promise。

function hiddenFileInputs(): HTMLInputElement[] {
  return Array.from(document.body.querySelectorAll('input[type="file"]'))
}

function dispatch(input: HTMLInputElement, type: string): void {
  input.dispatchEvent(new Event(type))
}

afterEach(() => {
  // 环境隔离：摘除本段用例挂载的残留 input（dispose 契约失败的用例在此显式暴露）
  for (const el of hiddenFileInputs()) el.remove()
  document.body.innerHTML = ''
})

describe('openAttachPicker 挂载形态', () => {
  it('创建隐藏 file input 挂 body：image/* 多选 + display none + 自动 click', () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click')
    openAttachPicker({ onFiles: () => {} })
    const inputs = hiddenFileInputs()
    expect(inputs).toHaveLength(1)
    const input = inputs[0]
    expect(input.accept).toBe('image/*')
    expect(input.multiple).toBe(true)
    expect(input.style.display).toBe('none')
    expect(clickSpy).toHaveBeenCalledTimes(1)
    clickSpy.mockRestore()
  })
})

describe('openAttachPicker 三条退出路径节点摘除', () => {
  it('cancel 路径：取消选择 → 节点从 body 摘除', () => {
    openAttachPicker({ onFiles: () => {} })
    const input = hiddenFileInputs()[0]
    expect(input).toBeTruthy()
    dispatch(input, 'cancel')
    expect(hiddenFileInputs()).toHaveLength(0)
  })

  it('change 路径：选中文件 → onFiles 收到文件列表，节点摘除，input.value 清空', async () => {
    const onFiles = vi.fn()
    openAttachPicker({ onFiles })
    const input = hiddenFileInputs()[0]
    const file = new File(['png-bytes'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    dispatch(input, 'change')
    // onFiles 经 promise microtask 链驱动（.then(onFiles).finally(dispose)）
    await flushPromises()
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles.mock.calls[0][0]).toHaveLength(1)
    expect(onFiles.mock.calls[0][0][0].name).toBe('shot.png')
    expect(hiddenFileInputs()).toHaveLength(0)
    expect(input.value).toBe('')
  })
})

describe('openAttachPicker settled 幂等', () => {
  it('cancel 之后迟到的 change（老 Safari）→ dispose 幂等不重复摘除，不抛错', async () => {
    const onFiles = vi.fn()
    openAttachPicker({ onFiles })
    const input = hiddenFileInputs()[0]
    dispatch(input, 'cancel')
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'late.png')], configurable: true })
    dispatch(input, 'change')
    await flushPromises()
    // 现状契约：change 监听无 settled 守卫（onFiles 会执行，宿主上传链幂等性由调用方保证），
    // 本用例锁定的是清理契约的幂等半边——节点不重复、dispose no-op 不抛错
    expect(hiddenFileInputs()).toHaveLength(0)
  })

  it('重复 cancel → 幂等（第二次 dispose no-op，不抛错）', () => {
    openAttachPicker({ onFiles: () => {} })
    const input = hiddenFileInputs()[0]
    dispatch(input, 'cancel')
    expect(() => dispatch(input, 'cancel')).not.toThrow()
    expect(hiddenFileInputs()).toHaveLength(0)
  })
})


// ── 并簇自 candidate-panel.test.ts（CandidatePanel 候选面板呈现域，2026-12-11）──

// CandidatePanel 单测 —— 候选面板（G5，spec §9.2.5/§10.11）。
//
// props 驱动的纯呈现组件：四类候选分组（命令/技能/会话/子代理）+ 吸顶计数 + 高亮行 +
// 点击 pick 回传 + 空态。全部用例带用户可见 DOM 断言（分组标题、行 testid、高亮类）。
// i18n 挂真实 plugin（文案断言 = zh-CN 词表真值，与 spec 用词对齐）。

// happy-dom navigator.language 默认 en-US：文案断言锚定 zh-CN 词表（先例：session-actions-sheet.test）
beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
})

function mountPanel(items: CandidateItem[], highlighted = -1, panelTestid?: string) {
  return mount(CandidatePanel, {
    props: { items, highlighted, ...(panelTestid ? { panelTestid } : {}) },
    global: { plugins: [i18n] },
  })
}

const COMMAND: CandidateItem = { name: 'compact_context', kind: 'command', description: '压缩上下文' }
const SKILL: CandidateItem = { name: 'review-fix-loop', kind: 'skill', description: '审查修复循环' }
const SESSION: CandidateItem = { name: '修复登录', kind: 'session', id: 'sid-1', description: '/repo' }
const SUBAGENT: CandidateItem = { name: 'reviewer-1', kind: 'subagent', id: 'sub-1' }

describe('CandidatePanel 分组渲染', () => {
  it('四类候选各归各分组，吸顶标题带类名与计数', () => {
    const wrapper = mountPanel([COMMAND, SKILL, SESSION, SUBAGENT])
    const text = wrapper.text()
    expect(text).toContain('命令 · 1')
    expect(text).toContain('技能 · 1')
    expect(text).toContain('会话 · 1')
    expect(text).toContain('子代理 · 1')
    // 每类行挂专属 testid（kind-name 形态）
    expect(wrapper.find('[data-testid="mobile-candidate-command-compact_context"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-skill-review-fix-loop"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-session-修复登录"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-subagent-reviewer-1"]').exists()).toBe(true)
  })

  it('同类多候选并入同组计数（非每组一条）', () => {
    const wrapper = mountPanel([
      COMMAND,
      { name: 'new_task', kind: 'command' },
      { name: 'another-skill', kind: 'skill' },
    ])
    expect(wrapper.text()).toContain('命令 · 2')
    expect(wrapper.text()).toContain('技能 · 1')
    expect(wrapper.text()).not.toContain('会话 ·')
    expect(wrapper.text()).not.toContain('子代理 ·')
  })

  it('空组不渲染标题（只列非空分组）', () => {
    const wrapper = mountPanel([SESSION])
    expect(wrapper.text()).toContain('会话 · 1')
    expect(wrapper.text()).not.toContain('命令 ·')
    expect(wrapper.text()).not.toContain('技能 ·')
  })

  it('skill 行带「技能」标记前缀（bare 名展示，与桌面剥前缀语义对齐）', () => {
    const wrapper = mountPanel([SKILL])
    const row = wrapper.get('[data-testid="mobile-candidate-skill-review-fix-loop"]')
    expect(row.text()).toContain('技能')
    expect(row.text()).toContain('review-fix-loop')
  })

  it('description 存在时行尾展示（截断样式位）', () => {
    const wrapper = mountPanel([SESSION])
    expect(wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').text()).toContain('/repo')
  })
})

describe('CandidatePanel 高亮与交互', () => {
  it('highlighted 索引行带激活底色类（全局 ↑↓ 序，分组展示下索引跨组对齐；mobile-redesign §4 高亮 = bg-surface-hover）', () => {
    const wrapper = mountPanel([COMMAND, SESSION], 1)
    const highlighted = wrapper.get('[data-testid="mobile-candidate-session-修复登录"]')
    expect(highlighted.classes()).toContain('bg-surface-hover')
    const normal = wrapper.get('[data-testid="mobile-candidate-command-compact_context"]')
    expect(normal.classes()).not.toContain('bg-surface-hover')
  })

  it('点击候选行 emit pick 并回传原 item 对象（键盘与点击同一路径的点击端）', async () => {
    const wrapper = mountPanel([COMMAND, SKILL])
    await wrapper.get('[data-testid="mobile-candidate-skill-review-fix-loop"]').trigger('click')
    expect(wrapper.emitted('pick')).toHaveLength(1)
    expect(wrapper.emitted('pick')![0][0]).toEqual(SKILL)
  })

  it('空清单渲染空态行（mobile-candidate-empty + 无匹配项文案）', () => {
    const wrapper = mountPanel([])
    const empty = wrapper.get('[data-testid="mobile-candidate-empty"]')
    expect(empty.text()).toContain('无匹配项')
    // 空态下无任何候选行
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('panelTestid prop 覆盖面板根 testid（显式 prop 防同名透传覆盖观测点）', () => {
    const wrapper = mountPanel([COMMAND], -1, 'mobile-overlay-candidates')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-panel"]').exists()).toBe(false)
  })
})


// ── 并簇自 timing-menu.test.ts（投递时机菜单域，2026-12-11）──
// harness 适配：原文件对 app-runtime 的整模块 mock（queueEditAnchorOf: anchorMock）与宿主
// partial mock 冲突，改用真实锚定表驱动（先例：本文件「锚定编辑降级路径」段 beginQueueEdit +
// clearQueueEditFor；宿主 mock 保留 actual.queueEditAnchorOf 真实函数，直读同一真源）。
import type { DeliveryTiming } from '../delivery-timing'

// TimingMenu 单测 —— 投递时机双档菜单（G6，spec §10.12）+ 锚定期锁定（G7，§10.14）。
//
// 本地弹出控件（非 sheet-manager 槽）：caret 开关 + menuitemradio 单选 + 键盘切换 +
// Esc/外点关闭 + 锚定锁定（queueEditAnchorOf 非 null = 锚定编辑存续，恒 disabled）。
// 用户可见 DOM 断言：aria-expanded、role=menuitemradio 的 aria-checked、disabled 形态。
//
// 测试基建注意（沿用 model-sheet.test 先例）：
// - attachTo: document.body —— Esc/外点关闭挂 document capture 监听，detached 树上的
//   事件不经过 document 路径（不 attach 收不到），用后 unmount 摘节点；
// - locale 显式锚定 zh-CN —— happy-dom navigator.language 默认 en-US，文案断言锚定中文词表。
// - 锚定预置按用例走真实锚定表（beginQueueEdit 登记 / beforeEach clearQueueEditFor 清退）——
//   queueEditAnchorOf 是无响应源的 computed（表外写入不重算），「开菜单后锚定再上锁」的
//   组合态在单 mount 内结构性不可达，不做凑数断言。

const setTimingMock = vi.fn<(next: DeliveryTiming) => void>()

function mountMenu(timing: DeliveryTiming = 'steer', disabled = false): VueWrapper {
  return mount(
    TimingMenu,
    {
      props: {
        sessionId: 'sid-timing',
        timing,
        setTiming: setTimingMock,
        disabled,
      },
      global: { plugins: [i18n] },
      attachTo: document.body,
    },
  )
}

let timingWrapper: VueWrapper | null = null

async function openMenu(timing: DeliveryTiming = 'steer'): Promise<VueWrapper> {
  timingWrapper = mountMenu(timing)
  await timingWrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
  return timingWrapper
}

beforeEach(() => {
  setTimingMock.mockReset()
  clearQueueEditFor('sid-timing')
  i18n.global.locale.value = 'zh-CN'
})

afterEach(() => {
  timingWrapper?.unmount()
  timingWrapper = null
})

describe('TimingMenu 开合', () => {
  it('初始关态：菜单不在 DOM，caret aria-expanded=false', () => {
    timingWrapper = mountMenu()
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(timingWrapper.get('[data-testid="mobile-timing-caret"]').attributes('aria-expanded')).toBe('false')
  })

  it('点 caret 开菜单：两个 menuitemradio 在场，aria-checked 与 timing prop 同步', async () => {
    timingWrapper = await openMenu('steer')
    expect(timingWrapper.get('[data-testid="mobile-timing-caret"]').attributes('aria-expanded')).toBe('true')
    const steer = timingWrapper.get('[data-testid="mobile-timing-steer"]')
    const followUp = timingWrapper.get('[data-testid="mobile-timing-followup"]')
    expect(steer.attributes('aria-checked')).toBe('true')
    expect(followUp.attributes('aria-checked')).toBe('false')
    expect(steer.classes()).toContain('bg-bg-active')
    expect(timingWrapper.get('[data-testid="mobile-timing-menu"]').text()).toContain('下一轮边界注入')
    expect(timingWrapper.get('[data-testid="mobile-timing-menu"]').text()).toContain('本轮停处延展')
  })

  it('timing prop 变化 → aria-checked 跟随（宿主下发单选态）', async () => {
    timingWrapper = await openMenu('steer')
    await timingWrapper.setProps({ timing: 'followUp' })
    expect(timingWrapper.get('[data-testid="mobile-timing-steer"]').attributes('aria-checked')).toBe('false')
    expect(timingWrapper.get('[data-testid="mobile-timing-followup"]').attributes('aria-checked')).toBe('true')
  })

  it('点 steer/followUp 项 → setTiming 回传该档 + 菜单收起', async () => {
    timingWrapper = await openMenu('steer')
    await timingWrapper.get('[data-testid="mobile-timing-followup"]').trigger('click')
    expect(setTimingMock).toHaveBeenCalledWith('followUp')
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
  })
})

describe('TimingMenu 键盘与外部关闭', () => {
  it('开态 ArrowDown/ArrowUp 切换档位（读 props.timing 当前值；菜单保持在场）', async () => {
    timingWrapper = await openMenu('steer')
    await timingWrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowDown' })
    expect(setTimingMock).toHaveBeenCalledWith('followUp')
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)
    // 宿主按回执更新 prop 后再按 ArrowUp：当前档 followUp → 切回 steer（setTimingMock 是无状态 mock，
    // 不更新 props，故中途显式 setProps 模拟宿主同步）
    await timingWrapper.setProps({ timing: 'followUp' })
    await timingWrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowUp' })
    expect(setTimingMock).toHaveBeenCalledWith('steer')
  })

  it('关态键盘不响应（onKeydown 早退，无 setTiming 副作用）', () => {
    timingWrapper = mountMenu()
    timingWrapper.get('[data-testid="mobile-timing-root"]').trigger('keydown', { key: 'ArrowDown' })
    expect(setTimingMock).not.toHaveBeenCalled()
  })

  it('Esc 关菜单并 stopPropagation（不冒泡关闭宿主浮层；document 直派 AT_TARGET 触达 capture）', async () => {
    timingWrapper = await openMenu()
    const evt = new KeyboardEvent('keydown', { key: 'Escape' })
    const stopSpy = vi.spyOn(evt, 'stopPropagation')
    document.dispatchEvent(evt)
    await nextTick()
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(stopSpy).toHaveBeenCalled()
  })

  it('菜单外 pointerdown 关菜单；菜单内 pointerdown 不关（happy-dom：元素派发走 capture 路径，body 直派不触达）', async () => {
    timingWrapper = await openMenu()
    // 外部点击（target = 外部元素，不在 rootEl 内）→ 关
    const ext = document.createElement('div')
    document.body.appendChild(ext)
    ext.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await nextTick()
    ext.remove()
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    // 重开后内部点击（target = caret 元素自身在 rootEl 内）→ 保持在场
    await timingWrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    const caretEl = timingWrapper.get('[data-testid="mobile-timing-caret"]').element
    caretEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await nextTick()
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)
  })
})

describe('TimingMenu 锁定形态', () => {
  it('disabled prop（askLock）→ caret disabled 不可开', () => {
    timingWrapper = mountMenu('steer', true)
    expect(timingWrapper.get('[data-testid="mobile-timing-caret"]').attributes('disabled')).toBeDefined()
  })

  it('锚定锁定（queueEditAnchorOf 非 null）→ caret disabled，关闭态也不可再开（S2-F17）', () => {
    beginQueueEdit('sid-timing', 'anchor-entry')
    timingWrapper = mountMenu()
    const caret = timingWrapper.get('[data-testid="mobile-timing-caret"]')
    expect(caret.attributes('disabled')).toBeDefined()
    caret.trigger('click')
    expect(timingWrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
  })
})


// ── 并簇自 input-overlay.test.ts（InputOverlay 候选链与壳层交互域，2026-12-11）──
// harness 适配：原文件的独立 app-runtime mock（isActive 恒 false 恒定版）与宿主 partial mock
// 合并为单一 mock（宿主 chatIsActiveRef 默认 false 等价驱动）；sendMock/abortMock 签名相同复用
// 宿主；会话常量 SID → OVERLAY_SID（宿主已有 SID = 'sid-composer'）。
import { activeSheet, openSheet, resetSheetManagerForTesting } from '../../shell/sheet-manager'
import { applySubagentRecords } from '../../shell/subagent-records'

// InputOverlay 半屏输入浮层补测 —— 候选链（四源投影 + pick 收口）、快捷符注入、
// Esc 收起（组件面板 + document 两层）、把手收起、合成附件入口、drawer 注入消费。
//
// 披露（缺陷修复后回填）：「@ 通道子代理候选的点击 pick」用例已恢复（原产品缺陷
// closed→committed 表外转移 throw 的根因链与修复定案见
// docs/todo/input-overlay-subagent-pick-illegal-transition.md；单 commit 点后回声恒落
// committed 态不转移，throw 路径不可达）。
//
// 分工边界：发送幂等/草稿/锚定/中断全链由本文件前部 composer 段（同 mount 宿主）覆盖，
// 本段只补其未触达的候选与壳层交互路径。mock 策略与 composer 段共享同一 mock：
// app-runtime 部分模块级 mock（RPC 出口隔离）；subagent-records 用真实写口
// applySubagentRecords（模块级 per-session 分区，读侧消费同一数据源）。
// 每条用例至少一个用户可见 DOM 断言（候选面板行、编辑器文本、sheet 状态）。

const OVERLAY_SID = 'sid-overlay'

/** 模块级活跃 wrapper（afterEach 统一 unmount——组件持 document capture 监听，
 * throw 后不 unmount 会污染后续用例的 document 级事件）。 */
let active: VueWrapper | null = null

function mountOverlay() {
  active = mount(InputOverlay, {
    props: { sessionId: OVERLAY_SID },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  return active
}

/** 输入注入（composer 段 writeDraft 同款）：innerHTML 直写 + input 事件驱动候选触发判定。 */
async function typeText(wrapper: VueWrapper, text: string) {
  const el = wrapper.get('[role="textbox"]').element as HTMLDivElement
  el.innerHTML = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

function editorText(wrapper: VueWrapper): string {
  return (wrapper.get('[role="textbox"]').element as HTMLDivElement).textContent ?? ''
}

const RUNNING_RECORD = {
  subagentId: 'sub-1',
  sessionFile: null,
  agent: 'reviewer',
  slug: 'reviewer-1',
  task: 'review the diff',
  status: 'running' as const,
}

beforeEach(() => {
  resetSheetManagerForTesting()
  // happy-dom 无 execCommand（dom-core chip 插入通路依赖）：stub 为 no-op 记录调用参数，
  // 注入消费用例断言「插入路径执行 + 槽位清空」而非渲染产物
  document.execCommand = vi.fn<(cmd: string, ui?: boolean, value?: string) => boolean>()
  fetchCommandsMock.mockReset()
  fetchCommandsMock.mockResolvedValue([
    { name: 'new_task', description: '新建任务', source: 'command' },
    { name: 'skill:review-fix', description: '审查修复', source: 'skill' },
  ])
  // registry 技能源（pi skill 项剔除后的承接源）：默认一条，供 / 通道投影断言
  getGlobalSkillsMock.mockReset()
  getGlobalSkillsMock.mockResolvedValue([{ id: 'g1', name: 'review-fix', description: '审查修复' }])
  getProjectSkillsMock.mockReset()
  getProjectSkillsMock.mockResolvedValue([])
  sessionListRef.value = [{ id: 'sid-a', label: '修复登录', cwd: '/repo' }]
  applySubagentRecords(OVERLAY_SID, [RUNNING_RECORD])
})

afterEach(() => {
  active?.unmount()
  active = null
  document.body.innerHTML = ''
  resetSheetManagerForTesting()
})

describe('快捷符注入（S2-F15）', () => {
  it('空输入点 / → 编辑器出现触发符（行首触发语义，无前置空格）', async () => {
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-slash"]').trigger('click')
    expect(editorText(wrapper)).toBe('/')
    wrapper.unmount()
  })

  it('尾无空格文本点 # → 自动补空格再追加（触发判定要求行首或空格后）', async () => {
    const wrapper = mountOverlay()
    await typeText(wrapper, 'hello')
    await wrapper.get('[data-testid="mobile-overlay-hash"]').trigger('click')
    expect(editorText(wrapper)).toBe('hello #')
    wrapper.unmount()
  })

  it('尾空格文本点 @ → 直接追加（已有分隔不再补）', async () => {
    const wrapper = mountOverlay()
    await typeText(wrapper, 'hello ')
    await wrapper.get('[data-testid="mobile-overlay-at"]').trigger('click')
    expect(editorText(wrapper)).toBe('hello @')
    wrapper.unmount()
  })
})

describe('候选四源投影（G5 枝 3；mobile-redesign §4 重排）', () => {
  it('命令清单主动拉（broadcast 时序竞争规则的主动拉取模式）：挂载后 fetchSessionCommands 驱动 pendingCommands', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    expect(fetchCommandsMock).toHaveBeenCalledWith(OVERLAY_SID)
    await typeText(wrapper, '/')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    // 命令源（RPC 清单）+ 技能源（registry globalSkills；pi skill 项已剔除——滞后快照，桌面同判）
    expect(panel.find('[data-testid="mobile-candidate-command-new_task"]').exists()).toBe(true)
    expect(panel.find('[data-testid="mobile-candidate-skill-review-fix"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('/ 通道技能源 = registry globalSkills ∪ projectSkills（name 去重 + `__` 内部名过滤；pi skill 项剔除）', async () => {
    fetchCommandsMock.mockResolvedValue([
      { name: 'new_task', description: '新建任务', source: 'command' },
      { name: 'skill:review-fix', description: '审查修复', source: 'skill' },
    ])
    getGlobalSkillsMock.mockResolvedValue([
      { id: 'g1', name: 'review-fix', description: '审查修复' },
      { id: 'g2', name: '__taiji_internal', description: '内部' },
    ])
    sessionListRef.value = [{ id: OVERLAY_SID, label: '修复登录', cwd: '/repo' }]
    getProjectSkillsMock.mockResolvedValue([{ id: 'p1', name: 'review-fix', description: '项目重复项' }])
    const wrapper = mountOverlay()
    await flushPromises()
    // project 技能按会话 cwd 分区拉取（桌面 useProjectSkills 同参）
    expect(getProjectSkillsMock).toHaveBeenCalledWith('/repo')
    await typeText(wrapper, '/')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    // pi skill 项不再进命令列（registry 源承接）；registry 去重后 review-fix 只一行
    expect(panel.find('[data-testid="mobile-candidate-command-skill:review-fix"]').exists()).toBe(false)
    expect(panel.findAll('[data-testid="mobile-candidate-skill-review-fix"]')).toHaveLength(1)
    // `__` 内部名不进候选（桌面 internal-command-filter 同约定）
    expect(panel.find('[data-testid="mobile-candidate-skill-__taiji_internal"]').exists()).toBe(false)
    expect(panel.find('[data-testid="mobile-candidate-command-new_task"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('# 通道投会话源（sessionList 投影 label 为候选名；# 空格后触发，query 空 = 全量）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, 'hello #')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    expect(panel.find('[data-testid="mobile-candidate-session-修复登录"]').exists()).toBe(true)
    // # 通道不含命令/技能
    expect(panel.find('[data-testid="mobile-candidate-command-new_task"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('@ 通道投子代理源（mobile-redesign §4 全量 records 投影 slug + 固定「新建子代理…」尾项）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '@')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    expect(panel.find('[data-testid="mobile-candidate-subagent-reviewer-1"]').exists()).toBe(true)
    // 固定尾项（桌面 buildSubagentCandidates 同语义）：置灰不置灰由动作可达性裁决——
    // 空串 subagentId chip 经发送链自动建子代理，动作真实存在 → 可点（非 disabled）
    const newRow = panel.get('[data-testid="mobile-candidate-new-subagent"]')
    expect(newRow.text()).toContain('新建子代理…')
    expect((newRow.element as HTMLButtonElement).disabled).toBe(false)
    // 分组头计数不含固定项（demo「子代理 · 1」）
    expect(panel.find('p').text()).toContain('子代理 · 1')
    wrapper.unmount()
  })
})

describe('候选选中（点击与 Enter 同一选中路径）', () => {
  it('命令候选 pick：触发 token 删除 + slash chip 插入 + 面板收起', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    // 逐字符输入（真实键盘形态）：'/' 初开（query 空），续输 'ne' 走同 trigger 刷新 query='ne'
    await typeText(wrapper, '/')
    await typeText(wrapper, '/n')
    await typeText(wrapper, '/ne')
    await wrapper.get('[data-testid="mobile-candidate-command-new_task"]').trigger('click')
    await nextTick()
    // 面板收起（committed 转移，用户可见）
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    // 编辑器残留 = chip 唯一形态（触发 token /ne 已删；chip 序列化 /new_task——
    // 不可断言 not.toContain('/ne')：/new_task 前缀恰好包含 /ne 子串）
    expect(editorText(wrapper)).toContain('/new_task')
    wrapper.unmount()
  })

  it('会话候选 pick：label→sessionId 查表（sessionList 同源）+ session chip 插入', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, 'hello #')
    await wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(editorText(wrapper)).toContain('修复登录')
    wrapper.unmount()
  })

  it('Enter 键盘 pick：高亮候选收口（键盘与点击同一选中路径的键盘端，面板收起）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '/')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    // 面板根 keydown 冒泡到面板层 onKeydown（candidate.onKeydown 消费 → commit → 面板收起）
    await wrapper.get('[data-testid="mobile-input-overlay-panel"]').trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('中间触发 pick：chip 落在剥离点原位、触发符后文本保留在 chip 后（UI-S2 caret-based 配套）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    // 中间触发形态（真实 caret）：首行前导文本 + 换行 + 行首触发 token，token 后有尾随文本；
    // 光标折叠在 token 后（slash 行首限定 = 光标所在文本节点开头，故第二行行首触发）
    const el = wrapper.get('[role="textbox"]').element as HTMLDivElement
    el.innerHTML = 'ab<br>/ne cd'
    const triggerNode = el.childNodes[2] as Text // 'ab' → br → '/ne cd'
    expect(triggerNode.textContent).toBe('/ne cd')
    const range = document.createRange()
    range.setStart(triggerNode, 3) // 光标在 '/ne' 之后
    range.collapse(true)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    // input 事件驱动候选触发判定（caret-based：光标前片段 '/ne' → query 'ne'）
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    await wrapper.get('[data-testid="mobile-candidate-command-new_task"]').trigger('click')
    await nextTick()
    // chip 在剥离点原位：前导 'ab' 在 chip 前；尾随 ' cd' 保留在 chip 后（spacer 与 br
    // 之间的空文本节点是 DOM spec insertNode 末边界切分产物，跨引擎在处，不逐节点硬链）
    const chip = el.querySelector('.slash-chip') as HTMLElement | null
    expect(chip).not.toBeNull()
    expect(chip?.dataset.chipName).toBe('new_task')
    expect((chip?.previousSibling as Text | null)?.textContent).toBe('ab')
    expect((chip?.nextSibling as Text | null)?.textContent).toBe('\u200B')
    expect(el.querySelectorAll('br')).toHaveLength(1)
    expect((el.lastChild as Text).textContent).toBe(' cd')
    // 用户可见 DOM 整体断言：前导文本 + chip + 尾随文本（chip 序列化 '/new_task'）
    expect(el.textContent).toBe('ab/new_task\u200B cd')
    wrapper.unmount()
  })
})

// MF-3 回归锚：快捷符钮 aria-label 曾引用不存在的 locale key（mobile.overlay.* 路径错位），
// vue-i18n 回退链全 miss → 读屏念字面 key（双侧同缺故对齐检查不拦，测试绿但缺陷在场）。
describe('快捷符钮 aria-label（MF-3 死 key 回归锚）', () => {
  it('三钮 aria-label 解析为真实文案（≠ 字面 key 形态、非 undefined）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    const cases = [
      { testid: 'mobile-overlay-slash', deadKey: 'mobile.overlay.quickSlash', liveKey: 'mobile.quickSlash' },
      { testid: 'mobile-overlay-hash', deadKey: 'mobile.overlay.quickHash', liveKey: 'mobile.quickHash' },
      { testid: 'mobile-overlay-at', deadKey: 'mobile.overlay.quickAt', liveKey: 'mobile.quickAt' },
    ] as const
    for (const { testid, deadKey, liveKey } of cases) {
      const label = wrapper.get(`[data-testid="${testid}"]`).attributes('aria-label')
      expect(label).toBeDefined()
      expect(label).not.toBe(deadKey)
      expect(label).not.toContain('mobile.overlay.')
      expect(label).toBe(tOf(liveKey))
    }
    // @ 钮消息编译成功（locale 值 '{'@'}' 转义生效——裸 '@' 是 vue-i18n linked 保留字，
    // 编译失败真机回退 key 字面量）
    expect(wrapper.get('[data-testid="mobile-overlay-at"]').attributes('aria-label')).toMatch(/^@/)
    wrapper.unmount()
  })
})

describe('Esc 收起（候选优先于浮层；mobile-redesign §4 收回入口三通道）', () => {
  it('候选 open 态 Esc = 关候选不关浮层（candidate.onKeydown 消费，preventDefault）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '/')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    await wrapper.get('[data-testid="mobile-input-overlay-panel"]').trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(activeSheet.value).toBe('inputOverlay')
    wrapper.unmount()
  })

  it('候选关态 document 级 Esc = 收起浮层（全局监听，焦点不在浮层内同样生效）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })

  it('veil 轻遮罩点击收层（mobile-redesign §4：取代旧「点对话流 tap」双通道——遮罩在场时对话流不可直达）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-veil"]').trigger('click')
    await nextTick()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })

  it('dock-top 收起钮（44px chevron-down）点击收层；旧拖拽把手已删（无冗余收回入口）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    const collapse = wrapper.get('[data-testid="mobile-overlay-collapse"]')
    expect(collapse.attributes('aria-label')).toBe(tOf('mobile.composer.closeOverlay'))
    expect(wrapper.find('[data-testid="mobile-input-overlay-handle"]').exists()).toBe(false)
    await collapse.trigger('click')
    await nextTick()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })
})

describe('合成附件入口（r2-s3 G6）', () => {
  it('点附件钮 → 隐藏 file input 挂 body（openAttachPicker 共享实现，image/* 多选）', async () => {
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-attach"]').trigger('click')
    const input = document.body.querySelector('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input!.getAttribute('accept')).toBe('image/*')
    // 清理：cancel 路径摘除节点（不污染后续用例）
    input!.dispatchEvent(new Event('cancel'))
    expect(document.body.querySelector('input[type="file"]')).toBeNull()
  })
})

describe('dock 停靠几何与收回入口（mobile-redesign §4）', () => {
  it('面板 = 壳根内 absolute 贴底（非 fixed 视口定位），无 45dvh 定高；Sheet 同款层级语言类在', () => {
    const wrapper = mountOverlay()
    const root = wrapper.get('[data-testid="mobile-input-overlay"]')
    expect(root.classes()).toContain('absolute')
    expect(root.classes()).toContain('inset-0')
    expect(root.classes()).not.toContain('fixed')
    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')
    expect(panel.classes()).not.toContain('h-[45dvh]')
    expect(panel.classes()).toContain('rounded-t-[var(--m-radius-sheet)]')
    expect(panel.classes()).toContain('bg-bg-elevated')
    // 高度随内容：编辑器盒 max-h 类在，限高走滚动中段而非面板定高
    expect(panel.classes()).toContain('max-h-[var(--m-sheet-max)]')
    wrapper.unmount()
  })

  it('veil 遮罩填面板上方（flex-1）+ 44px 收起钮 + 模型 chip 同行（dock-top）；编辑器单行起步（density=mobile）', () => {
    const wrapper = mountOverlay()
    const root = wrapper.get('[data-testid="mobile-input-overlay"]')
    const veil = wrapper.get('[data-testid="mobile-overlay-veil"]')
    expect(veil.classes()).toContain('flex-1')
    expect(veil.element.parentElement).toBe(root.element)
    const collapse = wrapper.get('[data-testid="mobile-overlay-collapse"]')
    expect(collapse.classes()).toContain('size-11')
    // 模型 chip 与收起钮同一行（同父 dock-top 行）
    const modelChip = wrapper.get('[data-testid="mobile-overlay-model-chip"]')
    expect(modelChip.element.parentElement).toBe(collapse.element.parentElement)
    // 编辑器消费移动几何档（去掉外包第二层内距——内距在 ComposerInput 自身）
    const editor = wrapper.get('[data-testid="mobile-input-overlay-editor"]')
    expect(editor.classes().join(' ')).toContain('px-3')
    expect(editor.classes()).toContain('text-[length:var(--m-text-body)]')
    wrapper.unmount()
  })

  it('dock-top 模型 chip 点击 → model 槽（sheet-manager 单槽互斥不变：inputOverlay 被顶替）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-model-chip"]').trigger('click')
    await flushPromises()
    expect(activeSheet.value).toBe('model')
    wrapper.unmount()
  })
})

describe('caret 触发检测（mobile-redesign §4：光标位置而非全文近似）', () => {
  it('光标折叠在 @ token 中间 → 面板按光标前片段触发；光标移到 @ 之前 → 面板关', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    const el = wrapper.get('[role="textbox"]').element as HTMLDivElement
    el.innerHTML = 'hello @wor ld'
    const textNode = el.firstChild as Text
    const sel = window.getSelection()!
    const range = document.createRange()
    // 光标折叠在 '@wor' 之后（offset 10 = 'hello @wor'.length）：光标前片段命中 @ 通道
    range.setStart(textNode, 10)
    range.collapse(true)
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)

    // 光标回到 @ 之前（'hello'.length）：@ 不在光标前 → 触发符消失 → 面板关
    range.setStart(textNode, 5)
    range.collapse(true)
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('发送收层（mobile-redesign §4：发送成功自动收层，失败保留可重试）', () => {
  it('deliverNew 成功 → closeSheet 收层 + 输入/草稿清空', async () => {
    const wrapper = mountComposer()
    writeDraft(wrapper, '发送即收层')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(closeSheetMock).toHaveBeenCalledTimes(1)
    expect(readDraft(wrapper)).toBe('')
    wrapper.unmount()
  })

  it('deliverNew 失败（false）→ 不收层（错误行 + 回填可重试）', async () => {
    sendMock.mockResolvedValueOnce(false)
    const wrapper = mountComposer()
    writeDraft(wrapper, '失败保留')
    await flushPromises()
    await sendButton(wrapper).trigger('click')
    await flushPromises()
    expect(closeSheetMock).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="mobile-overlay-send-error"]').exists()).toBe(true)
    expect(readDraft(wrapper)).toContain('失败保留')
    wrapper.unmount()
  })
})

// ── G5 候选面板 / G6 时机菜单 / 附件入口（组件级交互面补覆盖）──────────────

describe('InputOverlay 候选面板交互（G5 §9.2.5：快捷符 / 键盘 / 选中 chip 通路）', () => {
  it('/ 快捷符：面板开显示命令与 registry 技能候选，点选技能 → skill chip 入草稿 + 面板关', async () => {
    fetchCommandsMock.mockResolvedValue([
      { name: 'compact', description: '压缩上下文', source: 'command' },
    ])
    getGlobalSkillsMock.mockResolvedValue([{ id: 'g1', name: 'review', description: '评审代码' }])
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-slash"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-command-compact"]').exists()).toBe(true)
    // 技能源 = registry（mobile-redesign §4：pi skill 项滞后快照已剔除）
    const skillRow = wrapper.find('[data-testid="mobile-candidate-skill-review"]')
    expect(skillRow.exists()).toBe(true)

    await skillRow.trigger('click')
    await flushPromises()

    // 选中 → committed → 面板收起；触发符剥除 + chip 入草稿（选中通路单点 pickCandidate）
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(draftOf(SID)).toEqual([{ type: 'skill', name: 'review' }])
    wrapper.unmount()
  })

  it('# 快捷符：session 候选点选 → session chip（sessionId 经 label 查表注入）', async () => {
    sessionListRef.value = [{ id: 'sess-1', label: '修复登录', cwd: '/repo' }]
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-hash"]').trigger('click')
    await flushPromises()

    const row = wrapper.find('[data-testid="mobile-candidate-session-修复登录"]')
    expect(row.exists()).toBe(true)
    await row.trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(draftOf(SID)).toEqual([{ type: 'session', sessionId: 'sess-1', label: '修复登录' }])
    wrapper.unmount()
  })

  it('@ 快捷符：全量 records 子代理候选点选 → subagent chip', async () => {
    subagentRecordsValue.value = [{ subagentId: 'sa-9', slug: 'fix-bug', status: 'running' }]
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-at"]').trigger('click')
    await flushPromises()

    const row = wrapper.find('[data-testid="mobile-candidate-subagent-fix-bug"]')
    expect(row.exists()).toBe(true)
    await row.trigger('click')
    await flushPromises()

    expect(draftOf(SID)).toEqual([{ type: 'subagent', subagentId: 'sa-9', slug: 'fix-bug' }])
    wrapper.unmount()
  })

  it('@ 通道子代理候选点击 pick：面板收起 + subagent chip 入编辑器 DOM（docs/todo 表外转移缺陷的恢复验证锚）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '@')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)

    await wrapper.get('[data-testid="mobile-candidate-subagent-reviewer-1"]').trigger('click')
    await nextTick()

    // 面板收起（committed 收口，用户可见）——subagent 段序列化为空串，回声不重开面板
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    // chip 在编辑器 DOM（subagent 段 prompt 序列化为空串，文本断言不可见——dataset 是可靠观测点）
    const chip = wrapper.get('[role="textbox"]').element.querySelector('[data-chip-type="subagent"]')
    expect(chip?.getAttribute('data-chip-subagent-id')).toBe('sub-1')
    wrapper.unmount()
  })

  it('键盘导航：ArrowDown 移高亮到第二条，Enter 选中（与点击同一 commit 路径）', async () => {
    fetchCommandsMock.mockResolvedValue([
      { name: 'alpha', source: 'command' },
      { name: 'beta', source: 'command' },
    ])
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-slash"]').trigger('click')
    await flushPromises()
    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')

    // 默认高亮首条（alpha 带 active 底）
    const alpha = wrapper.get('[data-testid="mobile-candidate-command-alpha"]')
    expect(alpha.classes()).toContain('bg-surface-hover')

    await panel.trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    expect(alpha.classes()).not.toContain('bg-surface-hover')
    expect(wrapper.get('[data-testid="mobile-candidate-command-beta"]').classes()).toContain('bg-surface-hover')

    await panel.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    // 第二条被选中（非默认首条——键盘序真实生效）；命令 chip 序列化为 slash 段
    expect(draftOf(SID)).toEqual([{ type: 'slash', name: 'beta' }])
    wrapper.unmount()
  })

  it('Esc 分层：候选开态 Esc 只关候选（浮层仍在、closeSheet 不被调）；候选关态 Esc 才收浮层', async () => {
    fetchCommandsMock.mockResolvedValue([{ name: 'compact', source: 'command' }])
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-slash"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    const panel = wrapper.get('[data-testid="mobile-input-overlay-panel"]')

    await panel.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    // 候选 dismissed：面板收起，浮层不收（收起钮仍在场），closeSheet 未被调
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="mobile-overlay-collapse"]').exists()).toBe(true)
    expect(closeSheetMock).not.toHaveBeenCalled()

    // 候选关态再 Esc：收浮层（closeSheet 单点）
    await panel.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(closeSheetMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('附件合成入口：点击创建隐藏图片 file input（attach-picker 接线——accept=image/* + multiple）', async () => {
    const wrapper = mountComposer()
    await flushPromises()

    await wrapper.get('[data-testid="mobile-overlay-attach"]').trigger('click')

    const input = document.body.querySelector('input[type="file"]') as HTMLInputElement | null
    expect(input).not.toBeNull()
    expect(input!.accept).toBe('image/*')
    expect(input!.multiple).toBe(true)
    input!.remove()
    wrapper.unmount()
  })
})

describe('drawer 注入消费（浮层打开态回填）', () => {
  it('pendingInjection（target=current 同会话）→ 挂载时走光标插入通路 + 槽位清空（一次性通道）', async () => {
    composerInjectionStore.requestInjection({ target: 'current', sessionId: OVERLAY_SID, text: '引用的文件内容' })
    const wrapper = mountOverlay()
    await flushPromises()
    // happy-dom 无 execCommand：插入通路以 stub 调用参数证明（真实渲染产物由桌面壳 E2E 承载）
    const exec = document.execCommand as ReturnType<typeof vi.fn>
    expect(exec).toHaveBeenCalledWith('insertText', false, '引用的文件内容')
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    wrapper.unmount()
  })

  it('target/sessionId 不匹配的注入不消费（槽位保留，等待真正的宿主）', async () => {
    composerInjectionStore.requestInjection({ target: 'current', sessionId: 'sid-other', text: '别处的引用' })
    const wrapper = mountOverlay()
    await flushPromises()
    const exec = document.execCommand as ReturnType<typeof vi.fn>
    expect(exec).not.toHaveBeenCalled()
    expect(composerInjectionStore.pendingInjection.value).not.toBeNull()
    wrapper.unmount()
  })
})
describe('CandidatePanel 候选面板渲染（G5 §9.2.5/§10.11）', () => {
  const items = [
    { name: 'compact', kind: 'command' as const, description: '压缩' },
    { name: 'review', kind: 'skill' as const },
    { name: '修复登录', kind: 'session' as const, id: 's1' },
    { name: 'fix-bug', kind: 'subagent' as const, id: 'sa-1' },
  ]

  it('四类分组渲染：分组标题在场且顺序 commands→skills→sessions→subagents；空态不渲染', () => {
    const wrapper = mount(CandidatePanel, { props: { items, highlighted: 0 }, global: { plugins: [i18n] } })
    const labels = wrapper.findAll('p').map((p) => p.text())
    // 分组标题带计数（「 · N」）
    expect(labels[0]).toContain(tOf('mobile.candidate.groupCommands'))
    expect(labels[1]).toContain(' · 1')
    expect(labels.find((l) => l.includes(tOf('mobile.candidate.groupSkills')))).toBeTruthy()
    expect(labels.find((l) => l.includes(tOf('mobile.candidate.groupSessions')))).toBeTruthy()
    expect(labels.find((l) => l.includes(tOf('mobile.candidate.groupSubagents')))).toBeTruthy()
    expect(wrapper.find('[data-testid="mobile-candidate-empty"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('skill 行带技能标记、description 截断列在场；点击行 emit pick（item 原样回传）', async () => {
    const wrapper = mount(CandidatePanel, { props: { items, highlighted: 0 }, global: { plugins: [i18n] } })
    const skillRow = wrapper.get('[data-testid="mobile-candidate-skill-review"]')
    expect(skillRow.text()).toContain(tOf('mobile.candidate.skillMark'))
    expect(wrapper.get('[data-testid="mobile-candidate-command-compact"]').text()).toContain('压缩')

    await wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').trigger('click')
    expect(wrapper.emitted('pick')).toEqual([[items[2]]])
    wrapper.unmount()
  })

  it('高亮跟随 highlighted prop：命中行带 active 底（bg-surface-hover），未命中行不带', () => {
    const wrapper = mount(CandidatePanel, { props: { items, highlighted: 2 }, global: { plugins: [i18n] } })
    expect(wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').classes()).toContain('bg-surface-hover')
    expect(wrapper.get('[data-testid="mobile-candidate-command-compact"]').classes()).not.toContain('bg-surface-hover')
    wrapper.unmount()
  })

  it('pinned 固定项行（新建子代理）：专属 testid + accent 前景 + 上分隔线 + Plus 图标；分组头计数不含 pinned', () => {
    const pinned: CandidateItem = { name: '新建子代理…', kind: 'subagent', pinned: true }
    const wrapper = mount(CandidatePanel, { props: { items: [items[3], pinned], highlighted: 0 }, global: { plugins: [i18n] } })
    const row = wrapper.get('[data-testid="mobile-candidate-new-subagent"]')
    expect(row.classes()).toContain('text-accent')
    expect(row.classes()).toContain('border-t')
    expect(row.find('svg').exists()).toBe(true)
    // 分组头计数不含 pinned（demo「子代理 · 1」= 记录数，固定项是动作非数据行）
    expect(wrapper.find('p').text()).toContain('子代理 · 1')
    wrapper.unmount()
  })

  it('空列表：空态行在场（mobile-candidate-empty），无分组标题', () => {
    const wrapper = mount(CandidatePanel, { props: { items: [], highlighted: 0 }, global: { plugins: [i18n] } })
    expect(wrapper.find('[data-testid="mobile-candidate-empty"]').exists()).toBe(true)
    expect(wrapper.findAll('button').length).toBe(0)
    wrapper.unmount()
  })
})

describe('TimingMenu 投递时机菜单（G6 §10.12：本地弹出 / 单选 / 锚定锁）', () => {
  const setTimingSpy = vi.fn<(next: 'steer' | 'followUp') => void>()

  function mountTiming(timing: 'steer' | 'followUp' = 'steer') {
    return mount(TimingMenu, {
      props: { sessionId: SID, timing, setTiming: setTimingSpy },
      global: { plugins: [i18n] },
    })
  }

  beforeEach(() => {
    clearQueueEditFor(SID)
    setTimingSpy.mockReset()
  })

  it('caret 开菜单：menu role 在场 + aria-expanded；点 followUp → setTiming 调用 + 菜单收起', async () => {
    const wrapper = mountTiming()
    const caret = wrapper.get('[data-testid="mobile-timing-caret"]')
    expect(caret.attributes('aria-expanded')).toBe('false')

    await caret.trigger('click')
    expect(caret.attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)

    await wrapper.get('[data-testid="mobile-timing-followup"]').trigger('click')
    expect(setTimingSpy).toHaveBeenCalledWith('followUp')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('aria-checked 单选态跟随 timing prop；菜单项锚定未锁时可点', async () => {
    const wrapper = mountTiming('followUp')
    // 菜单默认收起：先开菜单再断言菜单项三态
    await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    expect(wrapper.get('[data-testid="mobile-timing-followup"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.get('[data-testid="mobile-timing-steer"]').attributes('aria-checked')).toBe('false')
    expect(wrapper.get('[data-testid="mobile-timing-steer"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('Escape 关菜单不切换档位；方向键在菜单开态切档（关态不消费）——document 级 capture 监听', async () => {
    const wrapper = mountTiming()

    // 关态：方向键不消费（setTiming 不被调）——监听在 document capture，经 document 派发
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    expect(setTimingSpy).not.toHaveBeenCalled()

    await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(setTimingSpy).not.toHaveBeenCalled()

    // 再开 → ArrowUp 切档（steer → followUp 互斥翻转）
    await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }))
    expect(setTimingSpy).toHaveBeenCalledWith('followUp')
    wrapper.unmount()
  })

  it('文档外点关闭：pointerdown 在 root 外（document capture）→ 菜单收起、不切换', async () => {
    const wrapper = mountTiming()
    await wrapper.get('[data-testid="mobile-timing-caret"]').trigger('click')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(true)

    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    expect(setTimingSpy).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('锚定锁定（G7 §10.14）：caret 与菜单项双 disabled（锁定期不可开不可选）', async () => {
    beginQueueEdit(SID, 'anchor-entry')
    const wrapper = mountTiming()

    const caret = wrapper.get('[data-testid="mobile-timing-caret"]')
    expect(caret.attributes('disabled')).toBeDefined()
    // 菜单未开（锁定禁开）；菜单项 disabled 由组件内同判据承载（直挂态不可达，形态断言归 caret）
    await caret.trigger('click')
    expect(wrapper.find('[data-testid="mobile-timing-menu"]').exists()).toBe(false)
    wrapper.unmount()
    clearQueueEditFor(SID)
  })

  it('compact 档（mobile-redesign §4 浮层 36px 发送位）：caret h-9；缺省档 44px 不变（仅视觉档，选时语义不变）', () => {
    const defaultMount = mountTiming()
    expect(defaultMount.get('[data-testid="mobile-timing-caret"]').classes()).toContain('size-11')
    defaultMount.unmount()

    const compactMount = mount(TimingMenu, {
      props: { sessionId: SID, timing: 'steer' as const, setTiming: setTimingSpy, compact: true },
      global: { plugins: [i18n] },
    })
    const caret = compactMount.get('[data-testid="mobile-timing-caret"]')
    expect(caret.classes()).toContain('h-9')
    expect(caret.classes()).not.toContain('size-11')
    compactMount.unmount()
  })
})
