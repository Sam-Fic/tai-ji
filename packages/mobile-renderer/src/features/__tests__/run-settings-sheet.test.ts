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
import { useTurnObservation, __testing as turnObservationTesting } from '../turn-observation'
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
})
