// @vitest-environment jsdom
// [U1 sanitize] DOMPurify 需要 nodeName getter 在 Node.prototype 上（realm 安全缓存 getter
// 依赖它）；happy-dom 把 nodeName 定义在各元素子类，DOMPurify 3.4.11 在 happy-dom 下把
// 所有元素判为不允许标签（P1 探针实证）——markdown 管线测试族统一跑 jsdom。
/**
 * MessageStream 真实挂载测试（同 SUT 单文件；原 MessageStream-eviction.test.ts /
 * MessageStream-truncated-bar.test.ts 并入——两源的 mock 边界本就互相对齐：virtua 无布局
 * stub / ChatViewDeps 装配 mock / useChat 编排 mock，合并后共用一份；各节的 SID / helper /
 * fake timers hook 下沉节内）。
 *
 * 覆盖：
 * - [E5 / 缺陷 D] 主会话被 chat LRU 驱逐 → 组件内 TurnRenderCache 分区换新空缓存，渲染不回归
 *   （来源节 MessageStream-eviction）
 * - [u4d-truncated-ui] 历史预算截断顶部条接线（必测 ①-④）+ [RD-1#4] 加载更早失败显形
 *   + 慢网兜底细线 hist-line（来源节 MessageStream-truncated-bar）
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/MessageStream.eviction-truncated-bar.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { VNode } from 'vue'
import type { Message } from '@taiji/shared'

// ── virtua mock：全量渲染 scoped slot 的 stub（jsdom 无布局）──
//    ctx 显式标注——本文件受 typecheck-test 全量化管辖，不享存量债务 exclude
type MockVirtualizerCtx = {
  data: unknown[]
  keepMounted: number[] | undefined
  $slots: { default?: (slotProps: { item: unknown; index: number }) => VNode[] }
}

vi.mock('virtua/vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    Virtualizer: defineComponent({
      name: 'MockVirtualizer',
      props: {
        data: { type: Array, default: () => [] },
        keepMounted: { type: Array, default: () => [] },
        scrollRef: { type: Object, default: null },
      },
      setup() {
        return {
          scrollSize: 600,
          scrollOffset: 0,
          viewportSize: 400,
          cache: {},
          scrollToIndex: vi.fn(),
          getItemOffset: vi.fn(() => 0),
          getItemSize: vi.fn(() => 200),
          findItemIndex: vi.fn(() => 0),
          scrollTo: vi.fn(),
          scrollBy: vi.fn(),
        }
      },
      render(ctx: MockVirtualizerCtx) {
        const data = ctx.data
        const indexes = new Set<number>(ctx.keepMounted ?? [])
        for (let i = 0; i < data.length; i += 1) indexes.add(i)
        return h(
          'div',
          { class: 'mock-virtualizer' },
          [...indexes].flatMap((idx) => ctx.$slots.default?.({ item: data[idx], index: idx }) ?? []),
        )
      },
    }),
  }
})

// createTurnRenderCache 计数 spy（驱逐节：缓存重建观测点）：包真实实现并透传——行为不变，
// 截断顶部条节的 mock 边界（真实缓存）与并入前一致
const createTurnRenderCacheMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/logic/messageTurns', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/composables/logic/messageTurns')>()
  return {
    ...mod,
    createTurnRenderCache: () => {
      createTurnRenderCacheMock()
      return mod.createTurnRenderCache()
    },
  }
})

// loadMoreHistory spy：必测③ 断言点击「加载更早」路由到既有 load-more 通路
const loadMoreHistoryMock = vi.hoisted(() => vi.fn())
const hasMoreMock = vi.hoisted(() => ({ value: false }))

vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({
    editAndResend: vi.fn(),
    loadMoreHistory: loadMoreHistoryMock,
    hasMoreHistory: () => hasMoreMock.value,
  }),
  resetChatModuleState: vi.fn(),
}))

// 壳 deps mock（MessageStream 装配 useChatViewDeps，本文件不关心块渲染）：
// 单例取 helpers/chat-stream-mount 的 chatDepsMock（工厂内动态 import——vi.mock 工厂
// 惰性执行，静态导入绑定在此时已初始化）
vi.mock('@/composables/panel/useChatViewDeps', async () => {
  const { chatDepsMock } = await import('@/__tests__/helpers/chat-stream-mount')
  return { useChatViewDeps: () => chatDepsMock }
})
vi.mock('@/composables/features/sidebar/useSidebar', () => ({
  useSidebar: () => ({ forkSession: vi.fn(), abortHandoff: vi.fn() }),
}))

import MessageStream from '@/components/panel/MessageStream.vue'
import { useChatStore } from '@/stores/chat'
import { triggerSessionEvictions } from '@taiji/core'

beforeEach(() => {
  setActivePinia(createPinia())
  createTurnRenderCacheMock.mockClear()
  loadMoreHistoryMock.mockReset()
  hasMoreMock.value = false
})

// ═══ 来源节：MessageStream-eviction.test.ts —— LRU 驱逐释放 TurnRenderCache ═══
describe('MessageStream-eviction', () => {
  const SID = 'sess-eviction'

  function makeMsg(id: string): Message {
    return { id, role: 'user', content: `msg-${id}`, status: 'complete', timestamp: Date.now() }
  }

  function mountStream() {
    return mount(MessageStream, {
      props: { sessionId: SID },
      global: {
        stubs: {
          Turn: { name: 'Turn', props: { turn: { type: Object, required: true } }, template: '<div data-testid="turn-stub" />' },
          SystemNotice: { name: 'SystemNotice', template: '<div data-testid="system-notice-stub" />' },
          BashOutputBlock: { name: 'BashOutputBlock', template: '<div data-testid="bash-output-stub" />' },
          ForkNotice: { name: 'ForkNotice', template: '<div />' },
          SkillNoticeInline: { name: 'SkillNoticeInline', template: '<div />' },
        },
      },
      attachTo: document.body,
    })
  }

  describe('[E5/缺陷 D] MessageStream 驱逐释放 TurnRenderCache', () => {
    it('triggerSessionEvictions(sid) → 缓存重建（新空缓存替换旧分区值），渲染不回归', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1'), makeMsg('m2')])

      const wrapper = mountStream()
      // 首渲染建立分区：init 工厂至少调一次（turnCacheState.current 惰性 init）
      const afterMount = createTurnRenderCacheMock.mock.calls.length
      expect(afterMount).toBeGreaterThanOrEqual(1)
      expect(wrapper.findAll('[data-testid="turn-stub"]').length).toBeGreaterThanOrEqual(1)

      // LRU 驱逐该主会话 → 回调命中 hasPartition → updateFor 换新空缓存
      triggerSessionEvictions(SID)
      expect(createTurnRenderCacheMock.mock.calls.length).toBe(afterMount + 1)

      // 渲染不回归：缓存是纯派生（重算透明），消息照常渲染
      expect(wrapper.findAll('[data-testid="turn-stub"]').length).toBeGreaterThanOrEqual(1)

      // 驱逐 ≠ 销毁：分区未标 deletedSids（未走 cleanup），后续消息写入照常渲染
      store.hydrate(SID, [makeMsg('m1'), makeMsg('m2'), makeMsg('m3')])
      await wrapper.vm.$nextTick()
      expect(wrapper.findAll('[data-testid="turn-stub"]').length).toBeGreaterThanOrEqual(1)
      // 缓存未再重建（复用驱逐后的新缓存做增量派生）
      expect(createTurnRenderCacheMock.mock.calls.length).toBe(afterMount + 1)

      wrapper.unmount()
    })

    it('无关会话驱逐零扰动：本组件分区不重建', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])

      const wrapper = mountStream()
      const afterMount = createTurnRenderCacheMock.mock.calls.length
      expect(afterMount).toBeGreaterThanOrEqual(1)

      // 驱逐其他会话 → 本组件 SID 分区不命中 → 不重建
      triggerSessionEvictions('sess-other')
      expect(createTurnRenderCacheMock.mock.calls.length).toBe(afterMount)
      expect(wrapper.findAll('[data-testid="turn-stub"]').length).toBeGreaterThanOrEqual(1)

      wrapper.unmount()
    })

    it('组件卸载反注册：unmount 后驱逐不再触发缓存重建', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])

      const wrapper = mountStream()
      const afterMount = createTurnRenderCacheMock.mock.calls.length
      wrapper.unmount()

      triggerSessionEvictions(SID)
      expect(createTurnRenderCacheMock.mock.calls.length).toBe(afterMount)
    })
  })
})

// ═══ 来源节：MessageStream-truncated-bar.test.ts —— 截断顶部条 / 加载更早 / 慢网细线 ═══
describe('MessageStream-truncated-bar', () => {
  const SID = 'sess-truncated-bar'

  function makeMsg(id: string): Message {
    return { id, role: 'user', content: `msg-${id}`, status: 'complete', timestamp: Date.now() }
  }

  function mountStream() {
    return mount(MessageStream, {
      props: { sessionId: SID },
      global: {
        stubs: {
          Turn: { name: 'Turn', props: { turn: { type: Object, required: true } }, template: '<div data-testid="turn-stub" />' },
          SystemNotice: { name: 'SystemNotice', template: '<div data-testid="system-notice-stub" />' },
          BashOutputBlock: { name: 'BashOutputBlock', template: '<div data-testid="bash-output-stub" />' },
          ForkNotice: { name: 'ForkNotice', template: '<div />' },
          SkillNoticeInline: { name: 'SkillNoticeInline', template: '<div />' },
        },
      },
      attachTo: document.body,
    })
  }

  /** 冲净微任务 + 一轮 DOM 更新（handleLoadMore 内 await loadMoreHistory + nextTick）。 */
  async function flushPromises(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  describe('MessageStream 截断顶部条（u4d）', () => {
    it('必测① truncated=true：渲染「已加载最近 20 轮」+「加载更早」按钮可见', () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      // 截断窗口状态（hydrate 接线产物；core 侧字段断言见 truncated-window.test.ts）
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true

      const wrapper = mountStream()
      const bar = wrapper.find('[data-testid="truncated-history-bar"]')
      expect(bar.exists()).toBe(true)
      // 用户可见文案（N = loadedTurns，zh-CN locale）
      expect(wrapper.find('[data-testid="truncated-history-info"]').text()).toBe('已加载最近 20 轮')
      // 「加载更早」入口可见且可点
      const btn = wrapper.find('[data-testid="load-more-history"]')
      expect(btn.exists()).toBe(true)
      expect(btn.text()).toContain('加载更早')
      wrapper.unmount()
    })

    it('必测② truncated=false：顶部条不存在（A6 回归）', () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: false, loadedTurns: 20, totalTurnsEstimate: 20 })
      hasMoreMock.value = false

      const wrapper = mountStream()
      expect(wrapper.find('[data-testid="truncated-history-bar"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="load-more-history"]').exists()).toBe(false)
      wrapper.unmount()
    })

    it('必测③ 点击「加载更早」→ loadMoreHistory(sessionId) 被调（[u6] 游标翻页通路入口）', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true
      loadMoreHistoryMock.mockResolvedValue(undefined)

      const wrapper = mountStream()
      await wrapper.find('[data-testid="load-more-history"]').trigger('click')
      expect(loadMoreHistoryMock).toHaveBeenCalledTimes(1)
      expect(loadMoreHistoryMock).toHaveBeenCalledWith(SID)
      wrapper.unmount()
    })

    it('必测④ [RD-1#4] 加载更早失败 → 错误行显形（「加载失败 + 重试」）+ 顶部条不消失 + 重试再走通路', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true
      // core loadMoreHistory 的失败返回值（false = RPC 失败，窗口状态未变）
      loadMoreHistoryMock.mockResolvedValue(false)

      const wrapper = mountStream()
      await wrapper.find('[data-testid="load-more-history"]').trigger('click')
      await flushPromises()

      // 失败显形：错误行渲染（旧实现仅 console.warn，用户侧「点了没反应」）
      const errorBar = wrapper.find('[data-testid="load-more-error-bar"]')
      expect(errorBar.exists()).toBe(true)
      expect(wrapper.find('[data-testid="load-more-error-text"]').text()).toBe('加载失败')
      // truncated 窗口未变 → 顶部条仍在（失败 ≠ 已到头）
      expect(wrapper.find('[data-testid="truncated-history-bar"]').exists()).toBe(true)

      // 重试入口：再次走既有 load-more 通路
      await wrapper.find('[data-testid="load-more-retry"]').trigger('click')
      await flushPromises()
      expect(loadMoreHistoryMock).toHaveBeenCalledTimes(2)
      expect(loadMoreHistoryMock).toHaveBeenLastCalledWith(SID)
      wrapper.unmount()
    })

    it('必测④ 反向 [RD-1#4] 加载成功 → 不渲染错误行（A 形态无回归）', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true
      loadMoreHistoryMock.mockResolvedValue(true)

      const wrapper = mountStream()
      await wrapper.find('[data-testid="load-more-history"]').trigger('click')
      await flushPromises()

      expect(wrapper.find('[data-testid="load-more-error-bar"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="truncated-history-bar"]').exists()).toBe(true)
      wrapper.unmount()
    })
  })

  /** fake timers 下的微任务冲刷（handleLoadMore：await loadMoreHistory → await nextTick → finally）。
    本地 flushPromises 用 setTimeout(0)，假计时器下永不触发，故不可复用。 */
  async function flushMicro(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1)
  }

  describe('MessageStream 慢网兜底细线（hist-line，OpenDesign spec §2.2）', () => {
    beforeEach(() => {
      setActivePinia(createPinia())
      loadMoreHistoryMock.mockReset()
      hasMoreMock.value = false
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('慢载（>150ms 未完成）：细线带 is-on 显形；完成后摘除（160ms 淡出由 CSS transition 承担）', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true
      let resolveLoad!: (v: boolean) => void
      loadMoreHistoryMock.mockReturnValueOnce(
        new Promise<boolean>((r) => {
          resolveLoad = r
        }),
      )

      const wrapper = mountStream()
      const line = wrapper.find('[data-testid="history-load-line"]')
      const sweep = line.find('i')
      // 常驻挂载（淡出依赖 transition，不条件挂载）；未加载时零指示
      expect(line.exists()).toBe(true)
      expect(line.classes()).toContain('pointer-events-none')
      expect(line.classes()).toContain('sticky')
      expect(sweep.classes()).not.toContain('is-on')
      expect(sweep.classes()).toContain('opacity-0')

      await wrapper.find('[data-testid="load-more-history"]').trigger('click')
      await vi.advanceTimersByTimeAsync(149)
      expect(sweep.classes()).not.toContain('is-on') // 150ms 阈值内不显
      await vi.advanceTimersByTimeAsync(2)
      expect(sweep.classes()).toContain('is-on') // 超 150ms 慢载显形
      expect(sweep.classes()).toContain('opacity-100')

      resolveLoad(true)
      await flushMicro()
      expect(sweep.classes()).not.toContain('is-on') // 完成即复位
      expect(sweep.classes()).toContain('opacity-0')
      wrapper.unmount()
    })

    it('快载（<150ms 完成）：细线全程不显（零指示防闪烁）', async () => {
      const store = useChatStore()
      store.hydrate(SID, [makeMsg('m1')])
      store.setHistoryWindow(SID, { truncated: true, loadedTurns: 20, totalTurnsEstimate: 42 })
      hasMoreMock.value = true
      loadMoreHistoryMock.mockResolvedValue(true)

      const wrapper = mountStream()
      await wrapper.find('[data-testid="load-more-history"]').trigger('click')
      await vi.advanceTimersByTimeAsync(300)

      const sweep = wrapper.find('[data-testid="history-load-line"] i')
      expect(sweep.classes()).not.toContain('is-on')
      expect(sweep.classes()).toContain('opacity-0')
      wrapper.unmount()
    })
  })
})
