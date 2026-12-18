/**
 * SchedulerPane 组件测试（视图会话归属：响应式注入源 + 切会话补拉）。
 *
 * 契约：ViewHost provide(VIEW_SCOPE_SESSION_KEY, computed(() => scope.sessionId)) 是
 * 响应式源，树内交互在 dispatch 时 unref 取当前值——跨会话重建 workspace 时本组件不
 * 重挂（无 :key 补偿），scope prop 换新会话即注入源换新值，写命令 ctx.viewSessionId
 * 锚到新会话。
 *
 * 替身边界：ViewHost stub 复刻真实 ViewHost 的 provide 表达式（同源 key + 同款
 * computed 响应式源），观测面 = 重挂计数 + 注入源 unref 后的当前值（即 ctx.viewSessionId
 * 的注入源）。真实 ViewHost 的 provide/inject 语义与 interaction-executors 消费归
 * @taiji/ui primitives 测试；本文件只锚定 SchedulerPane 的「会话变 → 不重挂 + 注入源
 * 跟随新会话 + 补拉一次」。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/__tests__/scheduler-pane.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { unref, type Ref } from 'vue'
import SchedulerPane from '../pages/SchedulerPane.vue'

const { state } = vi.hoisted(() => ({
  state: {
    mounts: 0,
    unmounts: 0,
    providedSids: [] as Array<string | undefined>,
    sidSource: undefined as Ref<string | undefined> | string | undefined,
    refreshCalls: 0,
  },
}))

vi.mock('@taiji/ui/extension-host', async () => {
  const { computed, defineComponent, h, provide, onUnmounted } = await import('vue')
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
        // 复刻真实 ViewHost.vue 的 provide 表达式（响应式源：scope 变即注入源新值）
        const sidSource = computed<string | undefined>(() =>
          props.scope?.kind === 'session' ? props.scope.sessionId : undefined,
        )
        state.sidSource = sidSource
        state.providedSids.push(sidSource.value)
        provide(VIEW_SCOPE_SESSION_KEY, sidSource)
        onUnmounted(() => {
          state.unmounts += 1
        })
        expose({
          refreshView: () => {
            state.refreshCalls += 1
          },
        })
        return () =>
          h('div', {
            'data-testid': 'view-host-stub',
            'data-provided-sid': sidSource.value ?? '',
          })
      },
    }),
  }
})

beforeEach(() => {
  state.mounts = 0
  state.unmounts = 0
  state.providedSids = []
  state.sidSource = undefined
  state.refreshCalls = 0
})

describe('SchedulerPane（视图会话归属：响应式注入源 + 切会话补拉）', () => {
  it('挂载：ViewHost 挂一次，注入源 unref 值 = 当前 sessionId，onMounted 补拉一次', () => {
    const wrapper = mount(SchedulerPane, { props: { sessionId: 'sess-a' } })
    expect(state.mounts).toBe(1)
    expect(unref(state.sidSource)).toBe('sess-a')
    expect(state.refreshCalls).toBe(1)
    expect(wrapper.find('[data-testid="view-host-stub"]').attributes('data-provided-sid')).toBe('sess-a')
  })

  it('sessionId prop 变化（跨会话重建 workspace）→ 不重挂，注入源 unref 值跟新会话 + watch 补拉（写路径锚定随新会话）', async () => {
    const wrapper = mount(SchedulerPane, { props: { sessionId: 'sess-a' } })
    await wrapper.setProps({ sessionId: 'sess-b' })
    // 无 :key 补偿：同一 ViewHost 实例继续存活（不卸载重挂），会话归属由响应式源跟随
    expect(state.unmounts).toBe(0)
    expect(state.mounts).toBe(1)
    // 注入源（同一引用）unref 读当前值 = 新会话（写命令 ctx.viewSessionId 随 dispatch 取新值）
    expect(unref(state.sidSource)).toBe('sess-b')
    // watch 补拉腿（幂等 refreshView）
    expect(state.refreshCalls).toBeGreaterThanOrEqual(2)
    expect(wrapper.find('[data-testid="view-host-stub"]').attributes('data-provided-sid')).toBe('sess-b')
  })
})
