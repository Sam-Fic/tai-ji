/**
 * virtua 测试 mock（mobile-renderer 侧；桌面同款 helper 简化版——chat-stream-mount.ts
 * virtuaVueMockModule 同构）。happy-dom 无真实布局/ResizeObserver，真 <Virtualizer>
 * viewportSize=0 → 不窗口化渲染任何项；stub 让模板分支对每项真实执行（DOM 断言可用）。
 * 生产零影响（vi.mock 仅测试文件内生效）。
 */
import { defineComponent, h } from 'vue'
import { vi } from 'vitest'

export function virtuaVueMockModule() {
  return {
    Virtualizer: defineComponent({
      name: 'MockVirtualizer',
      props: {
        data: { type: Array, default: () => [] },
        scrollRef: { type: Object, default: null },
      },
      setup(_, { expose }) {
        const api = {
          scrollSize: 600,
          scrollOffset: 0,
          viewportSize: 400,
          cache: {},
          scrollToIndex: vi.fn(),
          getItemOffset: vi.fn(() => 0),
          getItemSize: vi.fn(() => 200),
          findItemIndex: vi.fn(() => 0),
          scrollTo: vi.fn(),
          scrollToItem: vi.fn(),
          scrollBy: vi.fn(),
        }
        expose(api)
        return api
      },
      render(ctx: { data: unknown[]; $slots: { default?: (args: { item: unknown; index: number }) => unknown[] } }) {
        return h(
          'div',
          { class: 'mock-virtualizer', 'data-testid': 'mock-virtualizer' },
          (ctx.data.map((item, index) => (ctx.$slots.default?.({ item, index }) ?? [])) as never) as never,
        )
      },
    }),
  }
}
