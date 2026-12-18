/**
 * SchedulerPane 组件测试（P-A1 修复回归：ViewHost 随会话重挂契约）。
 *
 * 缺陷锚点：ViewHost setup 期 provide(VIEW_SCOPE_SESSION_KEY, scope.sessionId) 是纯值
 * 非响应式（ViewHost.vue「provide 值是纯值非 ref——scope prop 挂载后不变」）——跨会话
 * 重建 workspace 时 SchedulerPane 不重挂，provide 滞留旧会话 id，树内动作命令的
 * ctx.viewSessionId（= interaction-executors inject 同一 key 的消费源）仍锚旧会话，写
 * 路径会话锚定失效。修复 = ViewHost 加 :key="sessionId"，session 变必须重挂。
 *
 * 替身边界：ViewHost stub 复刻真实 ViewHost 的 provide 表达式（同源 key + 同款 scope
 * 判定），观测面 = 重挂计数 + 每次挂载的 provide 值（即 ctx.viewSessionId 的注入源）。
 * 真实 ViewHost 的 provide/inject 语义与 interaction-executors 消费归 @taiji/ui
 * primitives 测试；本文件只锚定 SchedulerPane 的「会话变 → 重挂 → 注入源换新」。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/__tests__/scheduler-pane.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import SchedulerPane from '../pages/SchedulerPane.vue'

const { state } = vi.hoisted(() => ({
  state: {
    mounts: 0,
    unmounts: 0,
    providedSids: [] as Array<string | undefined>,
    refreshCalls: 0,
  },
}))

vi.mock('@taiji/ui/extension-host', async () => {
  const { defineComponent, h, provide, onUnmounted } = await import('vue')
  const { VIEW_SCOPE_SESSION_KEY } = await import('@taiji/ui/rendering-protocol')
  return {
    ViewHost: defineComponent({
      name: 'ViewHostStub',
      props: {
        viewId: { type: String, required: true },
        scope: { type: Object, required: true },
        empty: { type: String, default: undefined },
      },
      setup(props, { expose }) {
        state.mounts += 1
        // 复刻真实 ViewHost.vue 的 provide 表达式（纯值非响应式——重挂才能换新）
        const sid: string | undefined = props.scope?.kind === 'session' ? props.scope.sessionId : undefined
        state.providedSids.push(sid)
        provide(VIEW_SCOPE_SESSION_KEY, sid)
        onUnmounted(() => {
          state.unmounts += 1
        })
        expose({
          refreshView: () => {
            state.refreshCalls += 1
          },
        })
        return () => h('div', { 'data-testid': 'view-host-stub', 'data-provided-sid': sid ?? '' })
      },
    }),
  }
})

beforeEach(() => {
  state.mounts = 0
  state.unmounts = 0
  state.providedSids = []
  state.refreshCalls = 0
})

describe('SchedulerPane（P-A1：ViewHost 随会话重挂——provide 纯值契约）', () => {
  it('挂载：ViewHost 挂一次，provide 值 = 当前 sessionId，onMounted 补拉一次', () => {
    const wrapper = mount(SchedulerPane, { props: { sessionId: 'sess-a' } })
    expect(state.mounts).toBe(1)
    expect(state.providedSids).toEqual(['sess-a'])
    expect(state.refreshCalls).toBe(1)
    expect(wrapper.find('[data-testid="view-host-stub"]').attributes('data-provided-sid')).toBe('sess-a')
  })

  it('sessionId prop 变化（跨会话重建 workspace）→ ViewHost 卸载重挂，新实例 provide 新会话 id + 补拉（写路径锚定跟随新会话）', async () => {
    const wrapper = mount(SchedulerPane, { props: { sessionId: 'sess-a' } })
    await wrapper.setProps({ sessionId: 'sess-b' })
    // 旧实例卸载（滞留旧会话 id 的注入源随之销毁）+ 新实例挂载
    expect(state.unmounts).toBe(1)
    expect(state.mounts).toBe(2)
    // provide 值随重挂更新——ctx.viewSessionId 的注入源换新会话（缺陷场景下此处仍为 sess-a）
    expect(state.providedSids).toEqual(['sess-a', 'sess-b'])
    // 重挂 = onMounted 再补拉（key 通道）+ watch 补拉腿（幂等 refreshView）
    expect(state.refreshCalls).toBeGreaterThanOrEqual(2)
    expect(wrapper.find('[data-testid="view-host-stub"]').attributes('data-provided-sid')).toBe('sess-b')
  })
})
