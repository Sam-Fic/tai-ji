// @vitest-environment jsdom
// [U1 sanitize] DOMPurify realm 依赖（同族 markdown 管线测试统一 jsdom，见 truncated-bar 同款头注释）
/**
 * MessageStream LRU 驱逐释放 TurnRenderCache 测试（frontend-incremental E5 / 缺陷 D）。
 *
 * 锁定行为：
 * - 主会话被 chat LRU 驱逐（triggerSessionEvictions）→ 组件内 TurnRenderCache 分区被
 *   换成新空缓存（createTurnRenderCache 再调 = 旧缓存对象释放；白盒观测）
 * - 释放不破坏渲染：缓存是纯派生缓存，重算透明——驱逐后消息照常渲染、追加消息仍可达
 *   （驱逐 ≠ 销毁：未走 cleanup(sid)，分区未标 deletedSids，后续写入不被拦截）
 * - 未驱逐会话零扰动：回调按 sid 分区命中判定，无关会话不重建
 *
 * mock 边界对齐 MessageStream-truncated-bar.test.ts（virtua 无布局 stub / ChatViewDeps 装配
 * mock / useChat 编排 mock）；messageTurns 以 importOriginal 包 spy（createTurnRenderCache
 * 调用计数 = 缓存重建观测点，真实实现不受影响）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/MessageStream-eviction.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { VNode } from 'vue'
import type { Message } from '@taiji/shared'

// ── virtua mock：全量渲染 scoped slot 的 stub（jsdom 无布局，truncated-bar 同款；
//    ctx 显式标注——本文件受 typecheck-test 全量化管辖，不享存量债务 exclude）──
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

// createTurnRenderCache 计数 spy（缓存重建观测点）：包真实实现，行为不变
const createTurnRenderCacheMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/logic/messageTurns', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/composables/logic/messageTurns')>()
  return {
    ...mod,
    createTurnRenderCache: (...args: unknown[]) => createTurnRenderCacheMock(...args),
  }
})

// 壳 deps mock（truncated-bar 同款）
vi.mock('@/composables/panel/useChatViewDeps', async () => {
  const { chatDepsMock } = await import('@/__tests__/helpers/chat-stream-mount')
  return { useChatViewDeps: () => chatDepsMock }
})
vi.mock('@/composables/features/sidebar/useSidebar', () => ({
  useSidebar: () => ({ forkSession: vi.fn(), abortHandoff: vi.fn() }),
}))
vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({
    editAndResend: vi.fn(),
    loadMoreHistory: vi.fn(),
    hasMoreHistory: () => false,
  }),
  resetChatModuleState: vi.fn(),
}))

import MessageStream from '@/components/panel/MessageStream.vue'
import { useChatStore } from '@/stores/chat'
import { triggerSessionEvictions } from '@taiji/core'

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

beforeEach(() => {
  setActivePinia(createPinia())
  createTurnRenderCacheMock.mockClear()
})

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
