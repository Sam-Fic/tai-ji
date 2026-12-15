/**
 * MessageStream 四个热路径 composable 的引用稳定性回归（streaming perf W1-G4 H2-H5）。
 *
 * 锁定的行为（每条都对应一个被击穿的下游消费点）：
 * - H2 useSkillNoticeStream：skill-notice 消息引用序列未变时，entries 数组引用与每条
 *   SkillNoticeEntry 引用恒等——下游 canReuseSkillNoticeView 以 prev.entry === item.entry
 *   判定复用，每帧重建 entry 会击穿它（stream-view-items.ts）。
 * - H3 useMessageStreamFollowTriggers：streaming 回合的文本观察只取末条 streaming
 *   assistant（历史 assistant 已定稿内容恒定），297 条 assistant 的巨轮不再逐条
 *   normalizeContent；历史 assistant 内容变化不触发跟随。
 * - H4 useMessageStreamRail：renderItems 引用替换但 turn 成员未变 → railTurns 引用恒等；
 *   末位 turn 换新引用但 rail 可见签名不变 → 引用恒等（放宽路径）；签名真变 → 新引用。
 * - H5 useStreamingPin：pinnedIndexes 元素不变时跨帧返回同一数组引用——它是
 *   <Virtualizer :keepMounted> 的 prop 数据源，每帧新数组会让 virtua 内部 new Set +
 *   排序重跑。
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/panel/__tests__/stream-hotpath-ref-stability.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, defineComponent, effectScope, h, nextTick, ref, shallowRef } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { createPinia } from 'pinia'
import { SKILL_NOTICE_CUSTOM_TYPE, type Message, type MessageStatus } from '@taiji/shared'
import type { MessageTurn } from '@taiji/core/domain/chat'
import type { RenderItem } from '@/composables/logic/messageTurns'
import { resetRailFreezeSlot } from '@taiji/ui'
import {
  createStableSkillNoticeEntries,
  skillNoticeEntriesOfMessages,
  type SkillNoticeStreamItem,
} from '@/composables/panel/useSkillNoticeStream'
import {
  streamingTurnActiveContentLength,
  useMessageStreamFollowTriggers,
} from '@/composables/panel/useMessageStreamFollowTriggers'
import { useMessageStreamRail } from '@/composables/panel/useMessageStreamRail'
import { useStreamingPin } from '@/composables/panel/useStreamingPin'

// ── fixture 工厂 ────────────────────────────────────────────────────

function userMessage(id: string): Message {
  return { id, role: 'user', content: 'q', status: 'complete', timestamp: 1 }
}

function assistantMessage(id: string, text: string, status: MessageStatus = 'complete'): Message {
  return { id, role: 'assistant', content: text, status, timestamp: 2 }
}

function systemMessage(id: string): Message {
  return { id, role: 'system', content: 'bash', status: 'complete', timestamp: 3 }
}

function skillNoticeMessage(id: string, reason: string, skills: string[], clientUuid?: string): Message {
  return {
    id,
    role: 'system',
    customType: SKILL_NOTICE_CUSTOM_TYPE,
    content: '',
    details: { reason, skills, ...(clientUuid !== undefined ? { clientUuid } : {}) },
    display: false,
    status: 'complete',
    timestamp: 4,
  }
}

function turnOf(assistants: Message[], isStreaming = true): MessageTurn {
  return { index: 0, user: null, assistants, isStreaming, hasFoldable: false }
}

function turnRenderItem(turn: MessageTurn): RenderItem {
  return { kind: 'turn', turn }
}

function systemRenderItem(message: Message): RenderItem {
  return { kind: 'systemNotice', message }
}

// ── H2：createStableSkillNoticeEntries 引用稳定派生 ────────────────

describe('createStableSkillNoticeEntries（H2 引用稳定派生）', () => {
  /** 600 条消息基底：3 条 skill-notice 系统消息散布 + 末条 streaming assistant。 */
  function baseMessages(): Message[] {
    const messages: Message[] = []
    for (let i = 0; i < 596; i += 1) messages.push(userMessage(`m-${i}`))
    messages.push(skillNoticeMessage('n1', 'skill_missing', ['alpha'], 'u1'))
    messages.push(skillNoticeMessage('n2', 'budget_exceeded', ['beta']))
    messages.push(skillNoticeMessage('n3', 'marker_malformed', []))
    messages.push(assistantMessage('a-last', 'partial', 'streaming'))
    return messages
  }

  it('600 条消息流式更新末条 assistant：entries 数组引用与每条 entry 引用恒等', () => {
    const entriesOf = createStableSkillNoticeEntries()
    let current = baseMessages()
    const entries1 = entriesOf(current)
    expect(entries1.length).toBe(3)
    // 与无状态全量派生语义一致
    expect(entries1).toEqual(skillNoticeEntriesOfMessages(current))

    let last = entries1
    for (let frame = 0; frame < 100; frame += 1) {
      // 每帧：messages 数组替换（ADR-0039），只有末条 assistant 换新对象（内容增长）
      current = [...current.slice(0, -1), assistantMessage('a-last', `partial-${frame}`, 'streaming')]
      const next = entriesOf(current)
      expect(next).toBe(last)
      expect(next[0]).toBe(entries1[0])
      expect(next[1]).toBe(entries1[1])
      expect(next[2]).toBe(entries1[2])
      last = next
    }
    // 100 帧后内容仍与全量派生一致（引用复用不丢语义）
    expect(last).toEqual(skillNoticeEntriesOfMessages(current))
  })

  it('新增 skill-notice 时返回新数组：旧 entry 引用保留 + 新 entry 内容正确', () => {
    const entriesOf = createStableSkillNoticeEntries()
    const base = baseMessages()
    const before = entriesOf(base)
    // 同一批消息对象上追加新 skill-notice（旧 n1-n3 引用保持 → WeakMap 命中 → entry 引用复用）
    const withNew = [...base.slice(0, -1), assistantMessage('a-last', 'done'), skillNoticeMessage('n4', 'mapping_unavailable', ['gamma'], 'u9')]
    const after = entriesOf(withNew)
    expect(after).not.toBe(before)
    expect(after.length).toBe(4)
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
    expect(after[2]).toBe(before[2])
    expect(after[3]).toEqual({ id: 'n4', clientUuid: 'u9', reason: 'mapping_unavailable', skills: ['gamma'] })
  })

  it('skill-notice 消息被移除 → 数组收缩；reason 畸形消息不产出行且不破坏稳定性', () => {
    const entriesOf = createStableSkillNoticeEntries()
    const base = baseMessages()
    const removed = entriesOf(base.filter((m) => m.id !== 'n2'))
    expect(removed.length).toBe(2)
    expect(removed.map((entry) => entry.id)).toEqual(['n1', 'n3'])

    const malformed = [...base, skillNoticeMessage('n-bad', 'not-a-reason', ['x'])]
    const withMalformed = entriesOf(malformed)
    expect(withMalformed.length).toBe(3)
    // 新数组同成员引用（仅数组壳变化）→ 序列未变 → 严格复用
    expect(entriesOf([...malformed])).toBe(withMalformed)
  })

  it('同一数组引用直通返回上次结果', () => {
    const entriesOf = createStableSkillNoticeEntries()
    const base = baseMessages()
    const first = entriesOf(base)
    expect(entriesOf(base)).toBe(first)
  })
})

// ── H3：streaming 回合文本观察只取末条 streaming assistant ──────────

describe('streamingTurnActiveContentLength（H3）', () => {
  it('297 条 assistant 的 streaming turn 只统计末条 streaming assistant（不扫历史）', () => {
    const history = Array.from({ length: 296 }, (_, i) => assistantMessage(`a-${i}`, 'x'.repeat(10)))
    const turn = turnOf([...history, assistantMessage('a-active', 'abc', 'streaming')])
    // 旧全量求和 = 296×10+3 = 2963；只看活跃末条应为 3
    expect(streamingTurnActiveContentLength(turn)).toBe(3)
  })

  it('turn 内无 streaming assistant 时回落末条 assistant；空 assistants 返回 0', () => {
    const turn = turnOf([assistantMessage('a-1', 'abc'), assistantMessage('a-2', 'abcd')])
    expect(streamingTurnActiveContentLength(turn)).toBe(4)
    expect(streamingTurnActiveContentLength(turnOf([]))).toBe(0)
  })
})

describe('useMessageStreamFollowTriggers 数据信号通路（H3 触发行为）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function mountTriggers(renderItemsRef: Ref<RenderItem[]>) {
    const followIfStuck = vi.fn()
    const Host = defineComponent({
      setup() {
        useMessageStreamFollowTriggers({
          renderItems: computed(() => renderItemsRef.value),
          submitSeq: () => 0,
          scrollEl: ref<HTMLElement | null>(null),
          followIfStuck,
          notifyRoActivity: vi.fn(),
          followToBottomForce: vi.fn(),
          refreshDistanceSnapshot: vi.fn(),
        })
        return () => h('div')
      },
    })
    const wrapper = mount(Host, { global: { plugins: [createPinia()] } })
    return { wrapper, followIfStuck }
  }

  it('活跃末条 streaming assistant 内容增长 → 触发 follow；仅历史 assistant 变化 → 不触发', async () => {
    const history = Array.from({ length: 296 }, (_, i) => assistantMessage(`a-${i}`, 'x'.repeat(10)))
    const renderItemsRef = ref<RenderItem[]>([turnRenderItem(turnOf([...history, assistantMessage('a-active', 'abc', 'streaming')]))])
    const { wrapper, followIfStuck } = mountTriggers(renderItemsRef)

    // 活跃 assistant 增长（同长度数组替换，条数 watch 不触发；只有数据信号通路）
    renderItemsRef.value = [turnRenderItem(turnOf([...history, assistantMessage('a-active', 'abcd', 'streaming')]))]
    await nextTick()
    await vi.advanceTimersByTimeAsync(16) // followFromRo 外层 rAF
    expect(followIfStuck).toHaveBeenCalledTimes(1)

    // 历史 assistant 内容变化（活跃不变 → 观察总长不变）：旧全量求和形态会误触发
    followIfStuck.mockClear()
    const grownHistory = [...history.slice(0, -1), assistantMessage('a-295', 'x'.repeat(11))]
    renderItemsRef.value = [turnRenderItem(turnOf([...grownHistory, assistantMessage('a-active', 'abcd', 'streaming')]))]
    await nextTick()
    await vi.advanceTimersByTimeAsync(16)
    expect(followIfStuck).not.toHaveBeenCalled()

    wrapper.unmount()
  })
})

// ── H4：useMessageStreamRail railTurns 引用稳定 ─────────────────────

describe('useMessageStreamRail railTurns 引用稳定（H4）', () => {
  beforeEach(() => {
    resetRailFreezeSlot()
  })

  function mkTurn(opts: { id: string; text: string; isStreaming: boolean }): MessageTurn {
    return {
      index: 1,
      user: { id: `u-${opts.id}`, role: 'user', content: [{ type: 'text', text: '问题' }], status: 'complete', timestamp: 1 },
      assistants: [assistantMessage(opts.id, opts.text, opts.isStreaming ? 'streaming' : 'complete')],
      isStreaming: opts.isStreaming,
      hasFoldable: false,
    }
  }

  function mountRailHost(itemsRef: Ref<ReadonlyArray<SkillNoticeStreamItem>>) {
    let rail!: ReturnType<typeof useMessageStreamRail>
    const Host = defineComponent({
      setup() {
        rail = useMessageStreamRail({
          sessionId: computed(() => 's-stability'),
          renderItems: computed(() => itemsRef.value),
          vlistRef: shallowRef(null),
        })
        return () => h('div')
      },
    })
    const wrapper = mount(Host, { global: { plugins: [createPinia()] } })
    return { wrapper, railTurns: rail.railTurns as ComputedRef<MessageTurn[]> }
  }

  it('renderItems 引用替换但 turn 成员引用未变 → railTurns 引用恒等且提取正确（system 项跳过）', async () => {
    const t1 = mkTurn({ id: 'a1', text: '甲'.repeat(100), isStreaming: false })
    const t2 = mkTurn({ id: 'a2', text: '乙'.repeat(100), isStreaming: false })
    const sys = systemMessage('b1')
    const itemsRef = shallowRef<ReadonlyArray<SkillNoticeStreamItem>>([turnRenderItem(t1), systemRenderItem(sys), turnRenderItem(t2)])
    const { wrapper, railTurns } = mountRailHost(itemsRef)
    await nextTick()
    const v1 = railTurns.value
    expect(v1).toEqual([t1, t2])

    itemsRef.value = [turnRenderItem(t1), systemRenderItem(sys), turnRenderItem(t2)]
    await nextTick()
    expect(railTurns.value).toBe(v1)
    wrapper.unmount()
  })

  it('末位 turn 换新引用但 rail 可见派生视图签名不变 → railTurns 引用恒等（放宽路径）', async () => {
    const head = mkTurn({ id: 'a1', text: '甲'.repeat(100), isStreaming: false })
    const lastA = mkTurn({ id: 'a2', text: 'x'.repeat(300), isStreaming: true })
    const itemsRef = shallowRef<ReadonlyArray<SkillNoticeStreamItem>>([turnRenderItem(head), turnRenderItem(lastA)])
    const { wrapper, railTurns } = mountRailHost(itemsRef)
    await nextTick()
    const v1 = railTurns.value

    // streaming 末位 turn 每 delta 重建（新对象），正文与 rail 可见字段全部同值
    const lastB = mkTurn({ id: 'a2', text: 'x'.repeat(300), isStreaming: true })
    itemsRef.value = [turnRenderItem(head), turnRenderItem(lastB)]
    await nextTick()
    expect(railTurns.value).toBe(v1)

    // 流止迁移（isStreaming 翻转）→ 签名真变 → 新引用
    const lastC = mkTurn({ id: 'a2', text: 'x'.repeat(300), isStreaming: false })
    itemsRef.value = [turnRenderItem(head), turnRenderItem(lastC)]
    await nextTick()
    expect(railTurns.value).not.toBe(v1)
    expect(railTurns.value[1]?.isStreaming).toBe(false)
    wrapper.unmount()
  })

  it('末位 turn 摘要签名变化（正文前缀变化）→ railTurns 换新引用且内容正确', async () => {
    const head = mkTurn({ id: 'a1', text: '甲'.repeat(100), isStreaming: false })
    const lastA = mkTurn({ id: 'a2', text: 'x'.repeat(300), isStreaming: true })
    const itemsRef = shallowRef<ReadonlyArray<SkillNoticeStreamItem>>([turnRenderItem(head), turnRenderItem(lastA)])
    const { wrapper, railTurns } = mountRailHost(itemsRef)
    await nextTick()
    const v1 = railTurns.value

    const lastB = mkTurn({ id: 'a2', text: `完全不同的开头${'y'.repeat(290)}`, isStreaming: true })
    itemsRef.value = [turnRenderItem(head), turnRenderItem(lastB)]
    await nextTick()
    expect(railTurns.value).not.toBe(v1)
    expect(railTurns.value).toEqual([head, lastB])
    wrapper.unmount()
  })
})

// ── H5：useStreamingPin pinnedIndexes 引用稳定 ──────────────────────

describe('useStreamingPin pinnedIndexes 引用稳定（H5）', () => {
  function pinSetup(items: SkillNoticeStreamItem[]): { itemsRef: Ref<ReadonlyArray<SkillNoticeStreamItem>>; pinnedIndexes: ComputedRef<number[]> } {
    const itemsRef = shallowRef<ReadonlyArray<SkillNoticeStreamItem>>(items)
    let pinned: ComputedRef<number[]> | undefined
    const scope = effectScope()
    scope.run(() => {
      pinned = useStreamingPin({ items: computed(() => itemsRef.value) }).pinnedIndexes
    })
    return { itemsRef, pinnedIndexes: pinned as ComputedRef<number[]> }
  }

  it('pinnedIndexes 元素不变时跨帧返回同一数组引用（toBe）', () => {
    const t1 = turnOf([], false)
    const t2 = turnOf([], true)
    const { itemsRef, pinnedIndexes } = pinSetup([turnRenderItem(t1), turnRenderItem(t2)])
    const v1 = pinnedIndexes.value
    expect(v1).toEqual([1])

    // 新数组同成员：turn 下标集合不变 → 引用稳定
    itemsRef.value = [turnRenderItem(t1), turnRenderItem(t2)]
    expect(pinnedIndexes.value).toBe(v1)

    // 追加 system 项（数组变长，turn 下标不变）→ 引用仍稳定
    itemsRef.value = [turnRenderItem(t1), turnRenderItem(t2), systemRenderItem(systemMessage('b1'))]
    expect(pinnedIndexes.value).toBe(v1)
  })

  it('streaming 集变化 → 返回新数组且内容正确', () => {
    const t1 = turnOf([], false)
    const t2 = turnOf([], true)
    const { itemsRef, pinnedIndexes } = pinSetup([turnRenderItem(t1), turnRenderItem(t2)])
    const v1 = pinnedIndexes.value
    expect(v1).toEqual([1])

    const t3 = turnOf([], true)
    itemsRef.value = [turnRenderItem(t1), turnRenderItem(t2), turnRenderItem(t3)]
    const v2 = pinnedIndexes.value
    expect(v2).not.toBe(v1)
    expect(v2).toEqual([1, 2])
  })
})
