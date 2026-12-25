// happy-dom 无真实布局，Virtualizer viewportSize=0 不窗口化任何项——mock 全量渲染 stub
//（factory 内联：vi.mock hoist 到 import 之前，不得引用文件顶部 import 变量；与
// mobile-shell-integration.test.ts 同款 stub，另声明 keepMounted prop 供 props 直读断言）
vi.mock('virtua/vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    Virtualizer: defineComponent({
      name: 'MockVirtualizer',
      props: {
        data: { type: Array, default: () => [] },
        scrollRef: { type: Object, default: null },
        keepMounted: { type: Array, default: () => [] },
      },
      setup(_, { expose }) {
        expose({
          scrollSize: 600,
          scrollOffset: 0,
          viewportSize: 400,
          cache: {},
          scrollToIndex: () => {},
          getItemOffset: () => 0,
          getItemSize: () => 200,
          findItemIndex: () => 0,
          scrollTo: () => {},
          scrollToItem: () => {},
          scrollBy: () => {},
        })
        return {}
      },
      render(ctx: { data: unknown[]; $slots: { default?: (args: { item: unknown; index: number }) => unknown[] } }) {
        return h(
          'div',
          { class: 'mock-virtualizer' },
          (ctx.data.map((item, index) => (ctx.$slots.default?.({ item, index }) ?? [])) as unknown[]) as never,
        )
      },
    }),
  }
})
/**
 * MobileMessageStream 热路径增量单测（W1-G5 M1 / M2，frontend-incremental-impl F22）。
 *
 * 三层锚定：
 * 1. helper 纯逻辑（组件普通 <script> 块具名导出的 createTurnCacheRegistry /
 *    createKeepMountedStabilizer）：流式 delta 帧序列下前 N-1 MessageTurn 引用 100% 恒等
 *    （M1 尾部快路径）、:keep-mounted 下标集合不变时同引用复用（M2）、per-session 缓存分区
 *    隔离 + 清理释放（census 门禁契约——packages/mobile-renderer 刻意不调用
 *    useSessionScopedState，组件局部 Map 分区 + registerSessionCleanup 联动）。
 * 2. 组件级真实接线（findComponent 直读 mock Virtualizer 的 data / keepMounted props）：
 *    store 真实流式帧（message_start / text_delta / finalizeSession）驱动下，
 *    :data 前 N-1 turn 引用跨帧恒等、:keep-mounted 跨帧同一数组引用、结束后更新为空数组。
 * 3. 用户可见 DOM：流式文本增长上屏、切 session 内容切换不串台。
 */
import { i18n } from '../i18n'
import { chatStore } from '../shell/app-runtime'
import MobileMessageStream, {
  createKeepMountedStabilizer,
  createTurnCacheRegistry,
} from '../views/MobileMessageStream.vue'
import { resetChatModuleStateForTest } from '@taiji/core'
import { toRenderItemsIncremental } from '@taiji/core/domain/chat'
import type { MessageTurn, RenderItem } from '@taiji/core/domain/chat'
import {
  registerSessionCleanup,
  triggerSessionCleanups,
} from '@taiji/core/foundation/use-session-scoped-state'
import type { Message, ServerMessage } from '@taiji/shared'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const T0 = 1_700_000_000_000

function userMsg(id: string, text: string): Message {
  return { id, role: 'user', content: [{ type: 'text', text }], status: 'complete', timestamp: T0 }
}

function assistantMsg(id: string, content: string, status: Message['status']): Message {
  return { id, role: 'assistant', content, status, timestamp: T0 }
}

function turnsOf(items: readonly RenderItem[]): MessageTurn[] {
  return items.filter((it): it is Extract<RenderItem, { kind: 'turn' }> => it.kind === 'turn').map((it) => it.turn)
}

/** 三轮历史 + 末条 streaming assistant 的会话基线（历史消息引用在前 N-1 位置恒共享） */
function baselineMessages(): Message[] {
  return [
    userMsg('u1', '第一问'),
    assistantMsg('a1', '答一', 'complete'),
    userMsg('u2', '第二问'),
    assistantMsg('a2', '答二', 'complete'),
    userMsg('u3', '第三问'),
    assistantMsg('a3', '答三', 'streaming'),
  ]
}

/** 流式 delta 帧（任务 5a 形态）：仅替换末条消息引用，历史消息引用 === 保持 */
function applyDeltaFrame(msgs: Message[], content: string): Message[] {
  const last = msgs[msgs.length - 1]!
  return [...msgs.slice(0, -1), { ...last, content }]
}

function record(sid: string, type: ServerMessage['type'], payload: Record<string, unknown>): void {
  chatStore.applyRecord(sid, { type, payload: { sessionId: sid, ...payload } } as unknown as ServerMessage)
}

const SID = 'sid-incr-comp'

function mountStream(sessionId: string): VueWrapper {
  return mount(MobileMessageStream, {
    props: { sessionId },
    global: { plugins: [i18n] },
  })
}

beforeEach(() => {
  resetChatModuleStateForTest()
  chatStore.disposeSession(SID)
})

describe('M1 helper：per-session TurnRenderCache + toRenderItemsIncremental', () => {
  it('流式 delta 帧序列：前 N-1 MessageTurn 引用 100% 恒等不变，仅末位 turn 重建', () => {
    const registry = createTurnCacheRegistry()
    const sid = 'sid-incr-a'
    let msgs = baselineMessages()

    const baseline = turnsOf(toRenderItemsIncremental(msgs, false, registry.get(sid), true))
    expect(baseline.length).toBe(3)

    let prevTurns = baseline
    for (let frame = 1; frame <= 5; frame++) {
      const prevMsgs = msgs
      msgs = applyDeltaFrame(prevMsgs, `答三-帧${frame}`)
      // 输入前提自检：delta 帧（slice 共享 + 仅末条替换）历史消息引用恒等
      for (let k = 0; k < msgs.length - 1; k++) expect(msgs[k]).toBe(prevMsgs[k])

      const turns = turnsOf(toRenderItemsIncremental(msgs, false, registry.get(sid), true))
      expect(turns.length).toBe(3)
      // a) 前 N-1 个 MessageTurn 对象引用逐帧 toBe 恒等
      for (let k = 0; k < baseline.length - 1; k++) expect(turns[k]).toBe(prevTurns[k])
      // 末位 turn 随内容更新重建（新引用）
      expect(turns[2]).not.toBe(prevTurns[2])
      prevTurns = turns
    }
  })

  it('尾部 append 形态（streaming 中追加新轮）历史 turn 引用同样恒等', () => {
    const registry = createTurnCacheRegistry()
    const sid = 'sid-incr-append'
    let msgs = baselineMessages()
    const baseline = turnsOf(toRenderItemsIncremental(msgs, false, registry.get(sid), true))

    // 模拟流式收尾后追加新一轮（user + streaming assistant）
    msgs = [...msgs, userMsg('u4', '第四问'), assistantMsg('a4', '', 'streaming')]
    const turns = turnsOf(toRenderItemsIncremental(msgs, false, registry.get(sid), true))
    expect(turns.length).toBe(4)
    for (let k = 0; k < baseline.length; k++) expect(turns[k]).toBe(baseline[k])
    expect(turns[3]!.isStreaming).toBe(true)
  })

  it('同数组引用快路径：零重算返回缓存的渲染项（lastSourceRef 快路径语义在分区上成立）', () => {
    const registry = createTurnCacheRegistry()
    const sid = 'sid-incr-fastpath'
    const msgs = baselineMessages()
    const cache = registry.get(sid)
    const first = toRenderItemsIncremental(msgs, false, cache, true)
    const second = toRenderItemsIncremental(msgs, false, cache, true)
    expect(second).toBe(first)
  })
})

describe('M2 helper：keep-mounted 下标稳定器', () => {
  it('流式轮次下标未变时连续多帧返回同一数组引用；流式结束后正确更新为空数组', () => {
    const registry = createTurnCacheRegistry()
    const stabilizer = createKeepMountedStabilizer()
    const sid = 'sid-incr-b'
    let msgs = [
      userMsg('b-u1', '一问'),
      assistantMsg('b-a1', '一答', 'complete'),
      userMsg('b-u2', '二问'),
      assistantMsg('b-a2', '', 'streaming'),
    ]

    let items = toRenderItemsIncremental(msgs, false, registry.get(sid), true)
    const km1 = stabilizer.next(items)
    expect(km1).toEqual([1]) // turn0 settled、turn1 streaming

    for (let frame = 1; frame <= 4; frame++) {
      msgs = applyDeltaFrame(msgs, `b${frame}`)
      items = toRenderItemsIncremental(msgs, false, registry.get(sid), true)
      // b) 下标集合不变 → toBe 同一数组引用
      expect(stabilizer.next(items)).toBe(km1)
    }

    // 流式结束：末条 status 收尾（新引用替换）+ turnInFlight 复位 false
    const last = msgs[msgs.length - 1]!
    msgs = [...msgs.slice(0, -1), { ...last, status: 'complete' satisfies Message['status'] }]
    items = toRenderItemsIncremental(msgs, false, registry.get(sid), false)
    const kmEnd = stabilizer.next(items)
    expect(kmEnd).toEqual([])
    expect(kmEnd).not.toBe(km1)
    // 结束后连续帧：恒 [] 同一引用
    expect(stabilizer.next(items)).toBe(kmEnd)
  })
})

describe('per-session 缓存分区隔离与清理', () => {
  it('不同 session 各自独立 TurnRenderCache 互不污染；drop 后惰性重建新实例', () => {
    const registry = createTurnCacheRegistry()
    const cacheA = registry.get('sid-a')
    const cacheB = registry.get('sid-b')
    expect(cacheA).not.toBe(cacheB)

    toRenderItemsIncremental(baselineMessages(), false, cacheA, true)
    // sid-a 的喂入不留痕到 sid-b 分区（lastSourceRef 各自独立）
    expect(cacheB.lastSourceRef).toBeNull()
    const msgsB = [userMsg('b-u1', '乙会话'), assistantMsg('b-a1', '', 'streaming')]
    const turnsB = turnsOf(toRenderItemsIncremental(msgsB, false, cacheB, true))
    expect(turnsB.length).toBe(1)
    expect(turnsB[0]!.user?.id).toBe('b-u1')

    // drop：释放旧分区，get 惰性重建新实例
    registry.drop('sid-a')
    expect(registry.get('sid-a')).not.toBe(cacheA)
  })

  it('registerSessionCleanup 联动（组件同款接线）：triggerSessionCleanups 后分区释放', () => {
    const registry = createTurnCacheRegistry()
    const sid = 'sid-cleanup'
    const cache = registry.get(sid)
    toRenderItemsIncremental(baselineMessages(), false, cache, true)

    // 组件 setup 内的同款接线：session 销毁编排触发 cleanup → drop 分区
    const unregister = registerSessionCleanup((s) => {
      registry.drop(s)
    })
    triggerSessionCleanups(sid)
    expect(registry.get(sid)).not.toBe(cache)
    // 清理后的分区从零重建，仍产出正确分组（惰性重建语义）
    const turns = turnsOf(toRenderItemsIncremental(baselineMessages(), false, registry.get(sid), true))
    expect(turns.length).toBe(3)
    unregister()
  })

  it('clear：组件卸载形态全量释放，所有分区惰性重建', () => {
    const registry = createTurnCacheRegistry()
    const cacheX = registry.get('sid-x')
    const cacheY = registry.get('sid-y')
    registry.clear()
    expect(registry.get('sid-x')).not.toBe(cacheX)
    expect(registry.get('sid-y')).not.toBe(cacheY)
  })
})

describe('组件级接线（真实 store 流式帧 → renderItems → Virtualizer props）', () => {
  /** 基线：一轮完整历史 + 未闭合 user 锚（hydrate 整体替换入口，组件 mount 前落位） */
  function seedHistory(): void {
    chatStore.hydrate(SID, [
      userMsg('c-u1', '一问'),
      assistantMsg('c-a1', '一答', 'complete'),
      userMsg('c-u2', '二问'),
    ])
  }

  function vlistPropsOf(wrapper: VueWrapper): { data: RenderItem[]; keepMounted: number[] } {
    const vlist = wrapper.findComponent({ name: 'MockVirtualizer' })
    return {
      data: vlist.props('data') as RenderItem[],
      keepMounted: vlist.props('keepMounted') as number[],
    }
  }

  it('store 真实流式帧驱动：:data 前 N-1 turn 引用跨帧恒等，流式文本上屏', async () => {
    seedHistory()
    const wrapper = mountStream(SID)

    // 基线：2 turns（c-u1+c-a1 / c-u2），无 streaming
    const p0 = vlistPropsOf(wrapper)
    const t0 = turnsOf(p0.data)
    expect(t0.length).toBe(2)
    expect(t0[1]!.isStreaming).toBe(false)
    expect(p0.keepMounted).toEqual([])

    // 流式开始：message_start 追加 streaming assistant（尾部 append → 末位 turn 重建）
    record(SID, 'message.message_start', { key: 'c-live-1' })
    await nextTick()
    const p1 = vlistPropsOf(wrapper)
    const t1 = turnsOf(p1.data)
    expect(t1.length).toBe(2)
    expect(t1[0]).toBe(t0[0]) // 历史 turn 引用恒等（append 形态）
    expect(t1[1]).not.toBe(t0[1])
    expect(t1[1]!.isStreaming).toBe(true)
    expect(p1.keepMounted).toEqual([1])

    // delta ×2：同长度末条替换 → 末位 turn 重建，首位 turn 引用继续恒等
    record(SID, 'message.text_delta', { key: 'c-live-1', contentIndex: 0, from: 0, delta: '你' })
    await nextTick()
    expect(turnsOf(vlistPropsOf(wrapper).data)[0]).toBe(t0[0])
    record(SID, 'message.text_delta', { key: 'c-live-1', contentIndex: 0, from: 1, delta: '好' })
    await nextTick()
    const p3 = vlistPropsOf(wrapper)
    expect(turnsOf(p3.data)[0]).toBe(t0[0])
    expect(p3.data).not.toBe(p1.data) // 渲染项数组随 delta 换新（增量产出）
    // 用户可见 DOM：流式文本上屏（markdown 渲染链含异步段，flushPromises 对齐集成先例）
    await flushPromises()
    expect(wrapper.text()).toContain('你好')

    wrapper.unmount()
  })

  it(':keep-mounted 跨流式帧同一数组引用，结束后更新为空数组（M2 组件级）', async () => {
    seedHistory()
    const wrapper = mountStream(SID)

    record(SID, 'message.message_start', { key: 'c-live-2' })
    await nextTick()
    const km1 = vlistPropsOf(wrapper).keepMounted
    expect(km1).toEqual([1])

    for (const [from, delta] of [[0, '流'], [1, '式'], [2, '中']] as const) {
      record(SID, 'message.text_delta', { key: 'c-live-2', contentIndex: 0, from, delta })
      await nextTick()
      // 连续多帧同一数组引用（M2：Virtualizer :keep-mounted prop 恒定）
      expect(vlistPropsOf(wrapper).keepMounted).toBe(km1)
    }

    // 收尾：streaming assistant 落 complete → streaming 轮次消失
    chatStore.finalizeSession(SID, 'normal')
    await nextTick()
    const kmEnd = vlistPropsOf(wrapper).keepMounted
    expect(kmEnd).toEqual([])
    expect(kmEnd).not.toBe(km1)

    wrapper.unmount()
  })

  it('切 session：各自内容独立渲染不串台（分区隔离的用户可见面）', async () => {
    chatStore.appendUser(SID, [{ type: 'text', text: '甲会话提问' }], 'm-incr-1')
    chatStore.appendUser('sid-incr-comp-b', [{ type: 'text', text: '乙会话提问' }], 'm-incr-2')
    const wrapper = mountStream(SID)
    await flushPromises()
    expect(wrapper.text()).toContain('甲会话提问')

    await wrapper.setProps({ sessionId: 'sid-incr-comp-b' })
    await flushPromises()
    expect(wrapper.text()).toContain('乙会话提问')
    expect(wrapper.text()).not.toContain('甲会话提问')

    // 切回：旧分区缓存复用路径无异常，内容恢复
    await wrapper.setProps({ sessionId: SID })
    await flushPromises()
    expect(wrapper.text()).toContain('甲会话提问')

    wrapper.unmount()
  })
})
