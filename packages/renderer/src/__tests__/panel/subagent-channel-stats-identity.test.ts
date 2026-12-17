// @vitest-environment happy-dom

/**
 * SubagentChannelStats 身份切换重置聚合弹层开合（P3-13）：
 * 组件实例跨子代理复用时，open 不得从旧身份泄漏到新身份。
 * Popover 原语局部 stub（只保留 v-model:open 契约，避免 happy-dom 弹层事件层噪音）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/subagent-channel-stats-identity.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { usePanelStore, ROOT_PANEL_ID } from '@/stores/panel'
import { useSubagentStore, subagentVirtualId } from '@/stores/subagent'

vi.mock('@/components/ui/popover', async () => {
  const { defineComponent, h } = await import('vue')
  const Popover = defineComponent({
    name: 'PopoverStub',
    props: { open: { type: Boolean, default: false } },
    emits: ['update:open'],
    setup(props, { slots }) {
      return () => h('div', { 'data-testid': 'popover-stub', 'data-open': String(props.open) }, slots.default?.())
    },
  })
  const Passthrough = defineComponent({
    setup(_, { slots }) {
      return () => h('div', slots.default?.())
    },
  })
  return { Popover, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})

import { Popover } from '@/components/ui/popover'
import SubagentChannelStats from '@/components/panel/SubagentChannelStats.vue'

const MAIN_SID = 'main-x'
const VID1 = subagentVirtualId(MAIN_SID, 'sa-1')
const VID2 = subagentVirtualId(MAIN_SID, 'sa-2')

let wrapper: ReturnType<typeof mount> | null = null

beforeEach(() => {
  setActivePinia(createPinia())
  usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
  useSubagentStore().applyRecords(MAIN_SID, [
    { subagentId: 'sa-1', sessionFile: '/sub/sa-1.jsonl', agent: 'general-purpose', slug: 'a', task: 't', status: 'running', model: 'p/m1', chatCapable: true } as never,
    { subagentId: 'sa-2', sessionFile: '/sub/sa-2.jsonl', agent: 'general-purpose', slug: 'b', task: 't', status: 'running', model: 'p/m2', chatCapable: true } as never,
  ])
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('SubagentChannelStats 聚合弹层 open 随身份切换重置', () => {
  it('open=true 后切换 sessionId → open 复位 false', async () => {
    wrapper = mount(SubagentChannelStats, { props: { sessionId: VID1, aggregated: true } })
    await flushPromises()
    const popover = wrapper.findComponent(Popover)
    expect(popover.attributes('data-open')).toBe('false')

    popover.vm.$emit('update:open', true)
    await flushPromises()
    expect(wrapper.findComponent(Popover).attributes('data-open')).toBe('true')

    await wrapper.setProps({ sessionId: VID2 })
    await flushPromises()
    expect(wrapper.findComponent(Popover).attributes('data-open')).toBe('false')
  })
})
