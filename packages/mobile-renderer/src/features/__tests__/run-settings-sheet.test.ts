// RunSettingsSheet 组件级单测（W4 运行设置 Sheet 快照冻结修复；verify-taiji
// scenarios/mobile-s3-run-settings.mjs 的单测承载层——testid mobile-run-settings-* 对齐）。
//
// 锁定行为：
// ① Sheet 打开期间观察分区推进 → 轮次/步数渲染跟随（同一 Sheet 节点现查非快照；写口 =
//    useTurnObservation 观察实例，Sheet 只经 turnObservationOf 读口消费——不自建观察
//    实例，双实例双计上升沿被结构性排除）；
// ② 分区缺失（观察者未挂载）→ 轮次/步数显占位「—」不抛错，ended/子代理/停止结构不受
//    影响（S3-F2 已落地形态保持）；
// ③ 观察者卸载 → 分区随处置挂点移除，已打开的 Sheet 读口落空转占位（挂点① onBeforeUnmount）；
// ④ 回合结束（下降沿）→ 分区定格终值，「已结束」态仍呈现最终轮次/步数（§9.2.9 结束态
//    呈现语义，快照时代的冻结呈现保留）。
//
// mock 策略（对齐 tool-detail-diff-review.test 先例）：app-runtime 全模块 fake——chatStore
// isActive/getMessages 为用例受控源（ref 载体，写口 watch 与读口 computed 的响应式依赖
// 与真 store 同构）；subagent-records fake（子代理计数受控）。Sheet 原语走真实 reka。
// timer：观察实例挂载 setInterval（TIMER_TICK_MS 产品功能定时）——fake timers 承接；
// toFake 不含 setImmediate/Date（flushPromises 走 setImmediate、上升沿记 Date.now）。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick } from 'vue'
import type { Message, SubagentRecord, ToolCall } from '@taiji/shared'
import RunSettingsSheet from '../RunSettingsSheet.vue'
import { useTurnObservation, turnObservationOf, __testing as turnObservationTesting } from '../turn-observation'
import { resetSheetManagerForTesting } from '../../shell/sheet-manager'
import { i18n } from '../../i18n'

// ── app-runtime 全模块 fake（零真 store；isActive/getMessages 为用例受控源）─────────

const holder = vi.hoisted(() => ({
  activeRef: undefined as unknown as { value: Record<string, boolean> },
  messagesRef: undefined as unknown as { value: Message[] },
  subagentsRef: undefined as unknown as { value: SubagentRecord[] },
}))

vi.mock('../../shell/app-runtime', async () => {
  const { ref } = await import('vue')
  const activeRef = ref<Record<string, boolean>>({})
  const messagesRef = ref<Message[]>([])
  holder.activeRef = activeRef
  holder.messagesRef = messagesRef
  return {
    chatStore: {
      isActive: (sid: string) => activeRef.value[sid] ?? false,
      getMessages: () => messagesRef.value,
    },
    liveStateOf: () => undefined,
    useChatInstance: { abort: vi.fn(async () => undefined) },
    appendActionNotice: vi.fn(),
  }
})

vi.mock('../../shell/subagent-records', async () => {
  const { ref } = await import('vue')
  const subagentsRef = ref<SubagentRecord[]>([])
  holder.subagentsRef = subagentsRef
  return { runningSubagentRecordsOf: () => subagentsRef.value }
})

// ── fixtures（对齐 tool-detail-diff-review.test 形态）────────────────────────────

let seq = 0
function toolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  seq += 1
  return {
    id: `tc-${seq}`,
    toolName: 'bash',
    input: { command: 'sleep 6' },
    status: 'completed',
    startTime: 1_000,
    endTime: 1_250,
    ...overrides,
  }
}

function assistantWith(...toolCalls: ToolCall[]): Message {
  seq += 1
  return { id: `m-${seq}`, role: 'assistant', content: '', status: 'complete', toolCalls, timestamp: 1_000 }
}

function userMsg(): Message {
  seq += 1
  return { id: `m-${seq}`, role: 'user', content: 'go', status: 'complete', timestamp: 1_000 }
}

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

// ── 观察写口挂载（useTurnObservation 唯一写实例——ChatScreen 同位；读口禁自建）──────

let observer: VueWrapper | null = null
let wrapper: VueWrapper | null = null

function mountObserver(sid: string, active: boolean): void {
  holder.activeRef.value = { ...holder.activeRef.value, [sid]: active }
  const Harness = defineComponent({
    setup() {
      useTurnObservation(computed(() => sid))
      return () => h('div')
    },
  })
  observer = mount(Harness)
}

async function mountSheet(sid: string): Promise<VueWrapper> {
  const w = mount(RunSettingsSheet, {
    props: { sessionId: sid, payload: { sessionId: sid } },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  return w
}

describe('RunSettingsSheet 数值源（W4 观察分区读口）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    resetSheetManagerForTesting()
    turnObservationTesting.resetTurnObservationForTest()
    holder.activeRef.value = {}
    holder.messagesRef.value = []
    holder.subagentsRef.value = []
    // 断言词表锚 zh-CN（与真机 T2 locale 同侧；happy-dom navigator.language 为 en）
    ;(i18n.global.locale as unknown as { value: string }).value = 'zh-CN'
  })

  afterEach(() => {
    observer?.unmount()
    observer = null
    wrapper?.unmount()
    wrapper = null
    document.body.innerHTML = ''
    turnObservationTesting.resetTurnObservationForTest()
    resetSheetManagerForTesting()
    vi.useRealTimers()
    ;(i18n.global.locale as unknown as { value: string }).value = 'en-US'
  })

  it('Sheet 打开期间分区数值推进 → 轮次/步数渲染跟随（同一 Sheet 节点，读口现查非快照）', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'running', endTime: undefined }))]
    mountObserver('sid-live', true)
    wrapper = await mountSheet('sid-live')
    // 上升沿已记（round=1）；工具在途 → 0/1
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('1')
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('0/1')

    // 工具帧推进（running → completed 原地翻转）→ 同一 Sheet 节点跟随（快照修复判据）
    const done = toolCall({ status: 'completed' })
    holder.messagesRef.value = [userMsg(), assistantWith(done)]
    await nextTick()
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('1/1')

    // 第二个工具入列 → total 增长同样跟随
    holder.messagesRef.value = [userMsg(), assistantWith(done), assistantWith(toolCall({ status: 'running', endTime: undefined }))]
    await nextTick()
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('1/2')
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('1')
  })

  it('分区缺失（观察者未挂载）→ 轮次/步数占位「—」不抛错；ended/子代理结构不受影响', async () => {
    wrapper = await mountSheet('sid-ghost')
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('—')
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('—')
    // ended 结构（S3-F2）：非活跃会话打开 → 「已结束」标记 + 停止钮不渲染 + 子代理值段在场
    expect(bodyEl('mobile-run-settings-ended')?.textContent).toContain(i18n.global.t('mobile.runSettings.ended'))
    expect(bodyEl('mobile-run-settings-stop')).toBeNull()
    expect((bodyEl('mobile-run-settings-subagents-value')?.textContent ?? '').trim().length).toBeGreaterThan(0)
  })

  it('观察者卸载 → 分区随处置挂点移除，已打开的 Sheet 读口落空转占位（挂点① onBeforeUnmount）', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'running', endTime: undefined }))]
    mountObserver('sid-live', true)
    wrapper = await mountSheet('sid-live')
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('1')

    observer?.unmount()
    observer = null
    await nextTick()
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('—')
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('—')
  })

  it('停止过 → 新回合上升沿重置停止态（ended 不被上一轮 stopped 拉真，页头/面板状态同源）', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'completed' }))]
    mountObserver('sid-reset', true)
    wrapper = await mountSheet('sid-reset')
    expect(bodyEl('mobile-run-settings-stop')).not.toBeNull()
    // 停止本轮（Teleport 树内经物理 DOM 点）→ abort 生效 isActive 翻 false → ended=true
    ;(document.querySelector('[data-testid="mobile-run-settings-stop"]') as HTMLElement).click()
    holder.activeRef.value = { 'sid-reset': false }
    await flushPromises()
    expect(bodyEl('mobile-run-settings-stop')).toBeNull()
    expect(bodyEl('mobile-run-settings-ended')).not.toBeNull()
    // 回合 2 上升沿：stopped 重置 → ended=false → 停止钮回归、结束行消失
    holder.activeRef.value = { 'sid-reset': true }
    await nextTick()
    expect(bodyEl('mobile-run-settings-stop')).not.toBeNull()
    expect(bodyEl('mobile-run-settings-ended')).toBeNull()
  })

  it('回合结束（下降沿）→ 分区定格终值，「已结束」态仍呈现最终轮次/步数（§9.2.9）', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'completed' }))]
    mountObserver('sid-live', true)
    holder.activeRef.value = { 'sid-live': false }
    await nextTick()
    wrapper = await mountSheet('sid-live')
    expect(bodyEl('mobile-run-settings-round')?.textContent).toBe('1')
    expect(bodyEl('mobile-run-settings-steps')?.textContent).toBe('1/1')
    // ended 结构：已结束标记 + 停止钮消失（快照时代的终值呈现语义保留）
    expect(bodyEl('mobile-run-settings-ended')).not.toBeNull()
    expect(bodyEl('mobile-run-settings-stop')).toBeNull()
  })

  // ── P2-20 重试链续轮（Wave-A）：pi attempt 内自动重试 = attempt 收尾（下降沿定格）
  //    → 重试新流（重新上升沿）→ 再收尾（再定格）。无续轮判定时最后窗口胜出，定格被
  //    覆盖成 0 工具 + 亚秒时长（真机「已结束」态 00:00 / 0/0 的根因）。 ──
  it('重试链续轮：error 收尾 + 无新 user 的重新上升沿延续同轮——定格不被空窗覆盖', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'completed' }))]
    mountObserver('sid-retry', true)
    // attempt 收尾：以 error 收尾定格（pi attempt 级 finalize，retryStates 不清）
    holder.activeRef.value = { 'sid-retry': false }
    holder.messagesRef.value = [
      ...holder.messagesRef.value,
      { id: 'm-err', role: 'assistant', content: '', status: 'error', timestamp: 2 } as Message,
    ]
    await nextTick()
    const first = turnObservationOf('sid-retry')
    expect(first?.completedSteps).toBe(1)
    expect(first?.totalSteps).toBe(1)
    expect(first?.endedDurationMs).not.toBeNull()
    // 重试新流：无新 user + 尾部 error 的重新上升沿 → 延续同轮（轮次不推进、轮锚不动、
    // 观察起点按定格时长回推重建）
    holder.activeRef.value = { 'sid-retry': true }
    await nextTick()
    const resumed = turnObservationOf('sid-retry')
    expect(resumed?.observedRound).toBe(1)
    expect(resumed?.observedStartAt).not.toBeNull()
    expect(resumed?.completedSteps).toBe(1)
    expect(resumed?.totalSteps).toBe(1)
    // 重试窗口再收尾 → 全窗口重写定格（不是 0/0）
    holder.activeRef.value = { 'sid-retry': false }
    await nextTick()
    const final = turnObservationOf('sid-retry')
    expect(final?.completedSteps).toBe(1)
    expect(final?.totalSteps).toBe(1)
    expect(final?.endedDurationMs).not.toBeNull()
  })

  it('正常收尾后的新 user 轮次 → 新回合（续轮判定不误吞真新轮）', async () => {
    holder.messagesRef.value = [userMsg(), assistantWith(toolCall({ status: 'completed' }))]
    mountObserver('sid-new', true)
    holder.activeRef.value = { 'sid-new': false }
    await nextTick()
    expect(turnObservationOf('sid-new')?.observedRound).toBe(1)
    // 新 user 入分区 + 新上升沿 → 轮次推进、定格清零（与续轮分支互斥的对照面）
    holder.messagesRef.value = [...holder.messagesRef.value, userMsg()]
    holder.activeRef.value = { 'sid-new': true }
    await nextTick()
    expect(turnObservationOf('sid-new')?.observedRound).toBe(2)
    expect(turnObservationOf('sid-new')?.endedDurationMs).toBeNull()
  })
})
