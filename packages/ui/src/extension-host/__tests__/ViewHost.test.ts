/**
 * ViewHost 组件测试（W3 · T5，TC-6~TC-7）。
 *
 * 覆盖用例（design-review TC-6~TC-7，C4 契约）：
 *  - TC-6 渲染 GuiComponent 树：mock ViewHostSource 返回 ansi-text + stats-line 树，
 *    断言 GuiComponentRenderer 渲染出的 DOM 内容（AC9 view 渲染侧）
 *  - TC-7 空态占位：store 无 view 时渲染标题（title ?? viewId）+ 等待提示文案
 *  - 自举补拉（ADR-0097 拉为主）：placeholder 态挂载且分区缺失 → 调 source.refreshView
 *
 * 运行：cd packages/ui && npx vitest run src/extension-host/
 */
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, inject, reactive, unref } from 'vue'
import type { GuiComponent } from '@zhushanwen/extension-protocol'
import { GUI_CUSTOM_REGISTRY_KEY } from '@taiji/core/rendering-protocol/custom-registry'
// 文件内 override 全局 setup 的 vue-i18n mock（键命中 → 字典文案）：空态断言走真实词条
vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../__tests__/helpers/i18n-mock')
  return i18nMock({ 'common.loading': '加载中…' })
})
import ViewHost from '../ViewHost.vue'
import { VIEW_HOST_SOURCE_KEY, type ViewHostSource, type ViewCacheEntry } from '../view-host-source'
import { VIEW_SCOPE_SESSION_KEY } from '../../rendering-protocol/container-navigation-key'

const SESSION = 's1'
const VIEW_ID = 'v1'

/** mock GuiComponent 树：ansi-text（Hello）+ stats-line（CPU 10%） */
function makeTree(): GuiComponent[] {
  return [
    { type: 'ansi-text', props: { lines: ['Hello'] } },
    { type: 'stats-line', props: { items: [{ label: 'CPU', value: '10%' }] } },
  ]
}

/** mock ViewHostSource：getView 查表（可切换 undefined/树）；getViewIds 补全接口 stub（M17 扩展） */
function makeStore(entry?: ViewCacheEntry) {
  const store: ViewHostSource = {
    getView: vi.fn((sessionId: string, viewId: string) => {
      if (sessionId === SESSION && viewId === VIEW_ID) return entry
      return undefined
    }),
    getViewIds: vi.fn(() => []),
  }
  return store
}

/** 命中 (SESSION, VIEW_ID) 的缓存条目（各用例经 overrides 差异化 updatedAt / meta /
 *  placement 等字段，构造本体单点防多份字面量漂移） */
function makeTreeEntry(overrides?: Partial<ViewCacheEntry>): ViewCacheEntry {
  return { viewId: VIEW_ID, pluginId: 'p1', guiTree: makeTree(), updatedAt: 1, ...overrides }
}

function mountHost(store: ViewHostSource, title?: string, empty?: 'placeholder' | 'hidden') {
  return mount(ViewHost, {
    props: { viewId: VIEW_ID, scope: { kind: 'session', sessionId: SESSION }, title, empty },
    global: {
      provide: { [VIEW_HOST_SOURCE_KEY as symbol]: store },
    },
  })
}

/** 条目构造 + 挂载 + 等首帧（entry/store/mount/nextTick 四步序在多用例重复，收敛单点）；
 *  entry 由调用方经 makeTreeEntry overrides 表达差异字段，store 句柄供查询调用断言。 */
async function mountHostWithEntry(entry: ViewCacheEntry, title?: string, empty?: 'placeholder' | 'hidden') {
  const store = makeStore(entry)
  const wrapper = mountHost(store, title, empty)
  await wrapper.vm.$nextTick()
  return { wrapper, store }
}

describe('ViewHost', () => {
  it('TC-6 渲染 GuiComponent 树：mock 树交 GuiComponentRenderer 渲染 DOM（AC9）', async () => {
    const { wrapper, store } = await mountHostWithEntry(makeTreeEntry({ updatedAt: 123 }))

    // ansi-text 原语渲染 'Hello'
    expect(wrapper.find('[data-testid="ansi-text"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Hello')
    // stats-line 原语渲染 CPU/10%
    expect(wrapper.find('[data-testid="gui-stats-line"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('CPU')
    expect(wrapper.text()).toContain('10%')

    // 空态占位不渲染
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(false)
    // 按 sessionId + viewId 查询
    expect(store.getView).toHaveBeenCalledWith(SESSION, VIEW_ID)
  })

  it('TC-7 空态占位：store 无 view 时渲染标题（title 优先，缺省 fallback view-id）+ 等待提示', async () => {
    const store = makeStore(undefined)
    const wrapper = mountHost(store, '我的视图')
    await wrapper.vm.$nextTick()

    const empty = wrapper.find('[data-testid="view-host-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('我的视图')
    expect(empty.text()).toContain('加载中')
    // 无 GuiComponent 渲染
    expect(wrapper.find('[data-testid="ansi-text"]').exists()).toBe(false)
  })

  it('TC-7b 空态标题缺省：无 title prop 时 fallback view-id', async () => {
    const store = makeStore(undefined)
    const wrapper = mountHost(store)
    await wrapper.vm.$nextTick()

    const empty = wrapper.find('[data-testid="view-host-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain(VIEW_ID)
  })

  it('R2 空态 → 渲染态切换：响应式数据源变化后同实例重渲染（MF-4 回归防护）', async () => {
    // 模拟壳层响应式桥（MF-4：壳 provide 的 getView 经 reactive 容器读取，store mutate
    // 触发 computed 失效）——同实例数据变化必须真实触发重渲染，remount 规避不通过。
    const store = reactive<{ entry: ViewCacheEntry | undefined }>({ entry: undefined })
    const source: ViewHostSource = {
      getView: vi.fn(() => store.entry),
      getViewIds: vi.fn(() => []),
    }
    const wrapper = mountHost(source)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(true)

    store.entry = makeTreeEntry({ updatedAt: 456 })
    await wrapper.vm.$nextTick()
    // 同实例重渲染（不 remount）：computed 依赖的 reactive 值变化 → 空态消失 + GuiComponent 渲染
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="ansi-text"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Hello')
  })

  it('R3 无注入 source 时静默空态不崩', () => {
    const wrapper = mount(ViewHost, { props: { viewId: VIEW_ID, scope: { kind: 'session', sessionId: SESSION } } })
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(true)
  })

  it('TC1 empty=hidden 且无 view：组件整体零 DOM（含根节点不渲染）', async () => {
    const store = makeStore(undefined)
    const wrapper = mountHost(store, undefined, 'hidden')
    await wrapper.vm.$nextTick()

    // 零 DOM：仅剩 Vue 的 v-if 注释节点（非元素），无任何 view-host 痕迹
    expect(wrapper.html()).not.toContain('view-host')
    expect(wrapper.find('[data-testid="view-host"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(false)
  })

  it('TC2 empty=hidden 但有 view：正常渲染 GuiComponent 树', async () => {
    const { wrapper } = await mountHostWithEntry(makeTreeEntry({ updatedAt: 789 }), undefined, 'hidden')

    expect(wrapper.find('[data-testid="view-host"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Hello')
    expect(wrapper.text()).toContain('CPU')
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(false)
  })

  it('RL2 条目 placement 字段（composer-tray-protocol D1）：带章条目照常渲染，章随 ViewCacheEntry 契约透传不破坏消费', async () => {
    // ViewHostStore 落盘行为（盖印/透传）在 core 侧单测锁定；本用例锁定 ui 侧消费契约：
    // entry.placement/meta 在场时 ViewHost 渲染不受影响（托盘过滤的判定输入原样可达）
    const entry = makeTreeEntry({
      meta: { badge: '2', title: 'Todos' },
      placement: 'composer.tray',
      updatedAt: 100,
    })
    expect(entry.placement).toBe('composer.tray')
    const { wrapper } = await mountHostWithEntry(entry)

    expect(wrapper.find('[data-testid="ansi-text"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Hello')
  })

  it('TC3 默认 empty（不传）无 view：placeholder 占位回归', async () => {
    const store = makeStore(undefined)
    const wrapper = mountHost(store, '我的视图')
    await wrapper.vm.$nextTick()

    const empty = wrapper.find('[data-testid="view-host-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('我的视图')
    expect(empty.text()).toContain('加载中')
  })

  it('自举补拉（ADR-0097）：placeholder 态挂载分区缺失 → 调 source.refreshView(sessionId, viewId)', () => {
    const refreshView = vi.fn()
    const store: ViewHostSource = { ...makeStore(undefined), refreshView }
    mountHost(store, '我的视图')
    expect(refreshView).toHaveBeenCalledTimes(1)
    expect(refreshView).toHaveBeenCalledWith(SESSION, VIEW_ID)
  })

  it('壳层显式补拉入口（defineExpose refreshView）：session scope 走 refreshView、global scope 走 refreshViewInScope（幂等读，无节流）', async () => {
    // session scope：已有 view（不触发挂载自举）→ 手动调用恰一次，参数同口径
    const sessionRefresh = vi.fn()
    const sessionStore: ViewHostSource = { ...makeStore(makeTreeEntry()), refreshView: sessionRefresh }
    const sessionWrapper = mountHost(sessionStore)
    await sessionWrapper.vm.$nextTick()
    const sessionVm = sessionWrapper.vm as unknown as { refreshView: () => void }
    sessionVm.refreshView()
    expect(sessionRefresh).toHaveBeenCalledTimes(1)
    expect(sessionRefresh).toHaveBeenCalledWith(SESSION, VIEW_ID)

    // global scope：已有 view（不触发挂载自举）→ 手动调用走 scope 联合法
    const scope = { kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' } as const
    const entry: ViewCacheEntry = { viewId: VIEW_ID, pluginId: 'plug-a', guiTree: makeTree(), updatedAt: 1 }
    const globalRefreshInScope = vi.fn((_s: unknown, viewId: string) => (viewId === VIEW_ID ? entry : undefined))
    const globalSource: ViewHostSource = {
      getView: vi.fn(() => undefined),
      getViewIds: vi.fn(() => []),
      getViewInScope: vi.fn(() => entry),
      refreshViewInScope: globalRefreshInScope,
    }
    const globalWrapper = mount(ViewHost, {
      props: { viewId: VIEW_ID, scope },
      global: { provide: { [VIEW_HOST_SOURCE_KEY as symbol]: globalSource } },
    })
    await globalWrapper.vm.$nextTick()
    const globalVm = globalWrapper.vm as unknown as { refreshView: () => void }
    globalVm.refreshView()
    expect(globalRefreshInScope).toHaveBeenCalledTimes(1)
    expect(globalRefreshInScope).toHaveBeenCalledWith(scope, VIEW_ID)
  })

  it('自举补拉不触发：已有 view / empty=hidden / source 无 refreshView（可选方法）', () => {
    const refreshView = vi.fn()
    // 已有 view：不补拉
    const withEntry: ViewHostSource = { ...makeStore(makeTreeEntry()), refreshView }
    mountHost(withEntry)
    // hidden 挂载点：分区无内容属常态，不补拉
    const hiddenEmpty = mountHost({ ...makeStore(undefined), refreshView }, undefined, 'hidden')
    expect(refreshView).not.toHaveBeenCalled()
    expect(hiddenEmpty.find('[data-testid="view-host"]').exists()).toBe(false)
    // source 无 refreshView（可选方法缺省）：静默跳过不崩
    expect(() => mountHost(makeStore(undefined))).not.toThrow()
    expect(refreshView).not.toHaveBeenCalled()
  })

  it('视图会话响应式源：scope 换会话（不重挂）→ 注入源 unref 取当前值；global scope → undefined', async () => {
    // 探针组件注入 VIEW_SCOPE_SESSION_KEY，渲染 unref 后的当前值（= 原语 dispatch 时的取值源）
    const ScopeSessionProbe = defineComponent({
      name: 'ScopeSessionProbe',
      setup() {
        const session = inject(VIEW_SCOPE_SESSION_KEY, undefined)
        return () => h('div', { 'data-testid': 'scope-session-probe' }, unref(session) ?? 'none')
      },
    })
    const entry: ViewCacheEntry = {
      viewId: VIEW_ID,
      pluginId: 'p1',
      guiTree: [{ type: 'custom', props: { component: 'scope-session-probe', props: {} } }],
      updatedAt: 1,
    }
    // 任意 scope 都命中同一树（换会话不换渲染子树，只换注入源——跨会话复用挂载位形态）
    const store: ViewHostSource = {
      getView: vi.fn(() => entry),
      getViewIds: vi.fn(() => []),
      getViewInScope: vi.fn(() => entry),
    }
    const wrapper = mount(ViewHost, {
      props: { viewId: VIEW_ID, scope: { kind: 'session', sessionId: SESSION } },
      global: {
        provide: {
          [VIEW_HOST_SOURCE_KEY as symbol]: store,
          [GUI_CUSTOM_REGISTRY_KEY as symbol]: { 'scope-session-probe': ScopeSessionProbe },
        },
      },
    })
    await wrapper.vm.$nextTick()
    const probeText = (): string => wrapper.find('[data-testid="scope-session-probe"]').text()
    expect(probeText()).toBe(SESSION)

    // 跨会话复用同一挂载位：scope prop 换新会话（组件实例不重建）→ 注入源值跟随新会话
    await wrapper.setProps({ scope: { kind: 'session', sessionId: 's2' } })
    await wrapper.vm.$nextTick()
    expect(probeText()).toBe('s2')

    // global scope 无会话 → undefined（执行器回退焦点会话）
    await wrapper.setProps({ scope: { kind: 'global', mountId: 'provider.authorize', pluginId: 'p1' } })
    await wrapper.vm.$nextTick()
    expect(probeText()).toBe('none')
  })

  it('U2 全局域：scope prop 为 global → 走 getViewInScope / refreshViewInScope（Provider 页挂载位）', async () => {
    const entry: ViewCacheEntry = { viewId: VIEW_ID, pluginId: 'plug-a', guiTree: makeTree(), updatedAt: 1 }
    const getViewInScope = vi.fn((_scope: unknown, viewId: string) => (viewId === VIEW_ID ? entry : undefined))
    const refreshViewInScope = vi.fn()
    const source: ViewHostSource = {
      getView: vi.fn(() => undefined),
      getViewIds: vi.fn(() => []),
      getViewInScope,
      refreshViewInScope,
    }
    const wrapper = mount(ViewHost, {
      props: { viewId: VIEW_ID, scope: { kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' } },
      global: { provide: { [VIEW_HOST_SOURCE_KEY as symbol]: source } },
    })
    await wrapper.vm.$nextTick()

    // 渲染走 scope 读侧；会话域读侧不被触碰（分区键不同）
    expect(getViewInScope).toHaveBeenCalledWith({ kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' }, VIEW_ID)
    expect(wrapper.find('[data-testid="ansi-text"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Hello')
    // 已有 view：不补拉
    expect(refreshViewInScope).not.toHaveBeenCalled()

    // 分区缺失 → 自举补拉走 scope 联合法
    const emptySource: ViewHostSource = {
      getView: vi.fn(() => undefined),
      getViewIds: vi.fn(() => []),
      getViewInScope: vi.fn(() => undefined),
      refreshViewInScope,
    }
    mount(ViewHost, {
      props: { viewId: VIEW_ID, scope: { kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' } },
      global: { provide: { [VIEW_HOST_SOURCE_KEY as symbol]: emptySource } },
    })
    expect(refreshViewInScope).toHaveBeenCalledTimes(1)
    expect(refreshViewInScope).toHaveBeenCalledWith({ kind: 'global', mountId: 'provider.authorize', pluginId: 'plug-a' }, VIEW_ID)
  })
})
