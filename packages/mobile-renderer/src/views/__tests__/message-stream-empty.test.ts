// MobileMessageStream 空态门槛（P3-5）：「暂无消息」仅历史回填完成（core hydrated
// 信号）后的空列表才显；未 hydrate（首挂载历史回填在途）显骨架占位——防假空态闪烁。
//
// 三视角：DOM 断言为使用者面（空态文案 / 骨架占位互斥呈现 + 空态文案 i18n 全路径）；
// 门槛信号 = 真实 chatStore hydrated 分区（hydrate 注入驱动翻转，不经 mock——构建者面
// 语义「门槛读的就是 core 同一信号源」构造性成立）。
// mock 策略：virtua Virtualizer stub（happy-dom 无真实布局，viewportSize=0 不窗口化——
// 对齐 chat-screen.test 先例）；app-runtime 全真实（组件不触发连接，导入即用真实分区）。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { resetChatModuleStateForTest } from '@taiji/core'
import type { Message } from '@taiji/shared'
import MobileMessageStream from '../MobileMessageStream.vue'
import { i18n } from '../../i18n'
import { chatStore } from '../../shell/app-runtime'

vi.mock('virtua/vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    Virtualizer: defineComponent({
      name: 'MockVirtualizer',
      props: { data: { type: Array, default: () => [] }, scrollRef: { type: Object, default: null } },
      setup(_: unknown, { expose }: { expose: (api: Record<string, unknown>) => void }) {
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
          ctx.data.map((item, index) => (ctx.$slots.default?.({ item, index }) ?? []) as never) as never,
        )
      },
    }),
  }
})

const SID = 'sid-msg-stream-empty'

const t = i18n.global.t as (key: string) => string

function mountStream(): VueWrapper {
  return mount(MobileMessageStream, {
    props: { sessionId: SID },
    global: { plugins: [i18n] },
  })
}

function userMsg(id: string): Message {
  return { id, role: 'user', content: [{ type: 'text', text: '在吗' }], status: 'complete', timestamp: Date.now() }
}

beforeEach(() => {
  resetChatModuleStateForTest()
  chatStore.disposeSession(SID)
})

describe('空态门槛（P3-5：hydrated ∧ 空列表才显「暂无消息」）', () => {
  it('未 hydrate + 空列表 → 无空态文案，显骨架占位（首挂载历史在途不闪假空态）', () => {
    const wrapper = mountStream()

    expect(wrapper.find('[data-testid="mobile-message-stream-empty"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="mobile-message-stream-loading"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('hydrate 后 + 空列表 → 显「暂无消息」空态（i18n 全路径），骨架退场', async () => {
    const wrapper = mountStream()
    chatStore.hydrate(SID, [])
    await nextTick()

    const empty = wrapper.find('[data-testid="mobile-message-stream-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toBe(t('mobile.messageStream.empty'))
    expect(wrapper.find('[data-testid="mobile-message-stream-loading"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('hydrate 后 + 有消息 → 空态与骨架均不在场（内容正常渲染）', async () => {
    const wrapper = mountStream()
    chatStore.hydrate(SID, [userMsg('u1')])
    await nextTick()

    expect(wrapper.find('[data-testid="mobile-message-stream-empty"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="mobile-message-stream-loading"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
