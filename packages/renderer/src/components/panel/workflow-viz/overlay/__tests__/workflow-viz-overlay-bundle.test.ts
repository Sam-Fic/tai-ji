/**
 * workflow-viz overlay 域合并产物（overlay 重构两层面板壳接线版）：三文件同产物。
 *
 * 并入来源（基名）：
 *  - overlay-shell（壳层 focus trap + 遮罩，9 例；零 mock，真实 key-orchestrator）
 *  - workflow-viz-overlay（工作区壳 L1/L2 + Guard，两层面板契约）
 *  - workflow-viz-overlay-host（宿主编排 + opener 反查 + 骨架通道 + workspace 级联）
 *
 * mock 注册与互斥核查（三源归一）：
 *  - run/WorkflowInstancePage.vue：stub（实例页容器树含 InstanceHeader/AgentPane/
 *    RunDetailContainer 对话流链路，bundle 只关心壳↔容器挂载门控与 props 契约；
 *    容器自身行为归 run/__tests__ 六文件）。
 *  - '@/components/canvas/CanvasPane.vue' + pages/canvas-pane-async：两级 stub（画布
 *    主体拉 canvas RPC，bundle 只关心 CanvasDetailHost 挂载位与 :key 重挂契约；中间模块
 *    断开 VTU 对模块 proxy 的探测链，本体 re-export 源拦死动态 import 竞速窗口）。
 *  - '@/composables/use-canvas-sync'：useCanvasSync stub store + closeCanvasTab spy
 *    （L2 canvas tab 关闭打标包装的接线断言；列表行为经 B14 静态 + 真机 e2e）。
 *  - '@/api' + session domain：getWorkflows/getWorkflowDag mock（列表首拉 + 骨架通道）。
 *  - shellThrowBox 透传 stub（保留真实壳渲染；Host 级 D10 fallback 用例的可控抛错触发源）。
 *  - BrowserOverlay / useToast（opener 反查兜底）/ Guard guardMounts（kind 门控观测）。
 *  - vue-i18n：vitest-i18n-setup 全局注入 zh-CN locale——文案断言用真实中文词。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=1 npx vitest run src/components/panel/workflow-viz/overlay/__tests__/workflow-viz-overlay-bundle.test.ts（TAIJI_SKIP_REAL_PI=1；本文件登记在 domain-map.json subagent 域，默认档被排除——单文件直跑也必须带 TAIJI_TEST_DOMAIN=1，否则命中域排除清单报 No test files found）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import type { Ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import OverlayShell from '../OverlayShell.vue'
import WorkflowVizOverlay from '../WorkflowVizOverlay.vue'
import WorkflowVizOverlayGuard from '../WorkflowVizOverlayGuard.vue'
import WorkflowVizOverlayHost from '../WorkflowVizOverlayHost.vue'
import {
  closeWorkflowVizOverlay,
  closeWorkflowVizOverlayForSession,
  openCanvasTab,
  openSchedulerTab,
  openWorkflowVizOverlay,
  runDagStateOf,
} from '../workflow-viz-overlay'
import { getOverlayFocusTrapPanel, registerOverlayFocusTrapPanel, focusComposer } from '@/composables/features/app/key-orchestrator'
import { bindDrawerSessionId, bindWorkflowOverlayOpener, openWorkflow, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import {
  activeCanvasIdOf,
  activeRunIdOf,
  closeOverlay,
  closeTab,
  getOverlayControlState,
  getWorkspaceState,
  openBrowser,
  runTabKey,
  switchL1,
} from '@taiji/core/domain/overlay'
import { useWorkflowStore } from '@/stores/workflow'
import { usePanelStore } from '@/stores/panel'
import type { WorkflowRunRecord } from '@taiji/shared'

// ── core SSOT 读出派生视图（workspace 口径：开合态 + workspace 状态机都在 core）──────

/** 浮层是否开着（读 core SSOT） */
function isOverlayOpen(): boolean {
  return getOverlayControlState().isOpen
}

/** 当前激活 run 派生视图（workspace L1=workflow 且激活 L2 为 run 实例 tab 时非 null） */
function currentRun(): { sessionId: string; runId: string } | null {
  const ws = getWorkspaceState()
  const rid = activeRunIdOf(ws)
  return ws.sessionId !== '' && rid !== null ? { sessionId: ws.sessionId, runId: rid } : null
}

vi.mock('@taiji/core/transport/api/domains/session', () => ({
  getWorkflows: vi.fn(),
  getWorkflowRunEvents: vi.fn(),
  getWorkflowDag: vi.fn(),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})
import * as sessionApi from '@taiji/core/transport/api/domains/session'
const mockGetWorkflows = vi.mocked(sessionApi.getWorkflows)
const mockGetDag = vi.mocked(sessionApi.getWorkflowDag)

// ── mock：壳透传 stub（保留真实壳渲染；Host 级 D10 fallback 用例经 shellThrowBox 可控
// 抛错触发 Guard onErrorCaptured——语义：Guard 树内子组件抛错 → fallback 事件）。

const { shellThrowBox } = vi.hoisted(() => ({ shellThrowBox: { value: false } }))
vi.mock('../WorkflowVizOverlay.vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  const actual = await importOriginal<typeof import('../WorkflowVizOverlay.vue')>()
  return {
    default: defineComponent({
      name: 'PassthroughWorkflowVizOverlay',
      inheritAttrs: false,
      emits: ['close'],
      setup(_props, { attrs, slots, emit }) {
        if (shellThrowBox.value) throw new Error('shell boom')
        return () => h(actual.default as never, { ...attrs, onClose: () => emit('close') } as never, slots as never)
      },
    }),
  }
})

// ── mock：WorkflowInstancePage（实例页容器 stub——挂载门控与 props 契约断言边界）────

vi.mock('../run/WorkflowInstancePage.vue', () => ({
  default: defineComponent({
    name: 'WorkflowInstancePageStub',
    props: { sessionId: { type: String, required: true }, runId: { type: String, required: true } },
    setup(props: { sessionId: string; runId: string }) {
      return () => h('div', { 'data-testid': 'workflow-instance-page-stub', 'data-run-id': props.runId, 'data-session-id': props.sessionId })
    },
  }),
}))

// ── mock：CanvasPane（画布主体 stub——CanvasDetailHost 挂载位与 :key 重挂断言边界）──

// 防线终点：拦本体 re-export 源。CanvasDetailHost 经 defineAsyncComponent 动态
// import('./canvas-pane-async') 取件，动态 import 的 mock 拦截存在解析竞速窗口（竞速
// 失败 = 真实 CanvasPane 挂载，其 setup 即 loadCanvas 拉 canvas RPC，mock 型层不可达）；
// 本体的静态 import 通道无竞速——无论中间模块是否被拦，re-export 解析到的都是 stub。
vi.mock('@/components/canvas/CanvasPane.vue', () => ({
  default: defineComponent({
    name: 'CanvasPaneStub',
    props: { canvasId: { type: String, required: true }, sessionId: { type: String, required: true } },
    setup(props: { canvasId: string }) {
      return () => h('div', { 'data-testid': 'canvas-pane-stub', 'data-canvas-id': props.canvasId })
    },
  }),
}))

vi.mock('../pages/canvas-pane-async', () => ({
  // 具名 re-export 中间模块的 stub（CanvasDetailHost loader 经此取组件——普通对象
  // 断开 VTU 对模块 proxy 的 __isTeleport 等探测链）；画布主体行为归真机 e2e
  CanvasPane: {
    name: 'CanvasPaneStub',
    props: { canvasId: { type: String, required: true }, sessionId: { type: String, required: true } },
    computed: {
      displayId(): string {
        const p = this as unknown as { canvasId: string }
        return p.canvasId
      },
    },
    template: '<div data-testid="canvas-pane-stub" :data-canvas-id="displayId" />',
  },
}))

// ── mock：use-canvas-sync（CanvasListPage stub store + 新壳 L2 canvas 关闭 spy）────

const { closeCanvasTabMock, canvasSyncRefs } = vi.hoisted(() => ({
  closeCanvasTabMock: vi.fn(),
  canvasSyncRefs: {} as {
    list?: Ref<Array<{ canvasId: string; name: string; statement: string; converged: boolean; openMustFix: number; reviewStatus: string }>>
    listLoading?: Ref<boolean>
    listLoaded?: Ref<boolean>
    listError?: Ref<string | null>
  },
}))
vi.mock('@/composables/use-canvas-sync', async () => {
  const { ref } = await import('vue')
  canvasSyncRefs.list = ref([])
  canvasSyncRefs.listLoading = ref(false)
  canvasSyncRefs.listLoaded = ref(true)
  canvasSyncRefs.listError = ref(null)
  const store = () => ({
    list: canvasSyncRefs.list!,
    listLoading: canvasSyncRefs.listLoading!,
    listLoaded: canvasSyncRefs.listLoaded!,
    listError: canvasSyncRefs.listError!,
    listCanvases: vi.fn(async () => {}),
    canvasOf: () => null,
    loadErrorOf: () => null,
    isClosedByUser: () => false,
    // 形状对齐真实 CanvasStore 接口（stores/canvas.ts loadCanvas）：纵深防御——任何
    // 残余挂载路径触达真实组件族时调用点 no-op，不产生 unhandled rejection（exit 1）。
    loadCanvas: vi.fn(async () => {}),
  })
  return { useCanvasSync: store, closeCanvasTab: closeCanvasTabMock }
})

// ── mock：useToast（opener 反查兜底 error toast）────────────────────────────────

const { toastErrorMock } = vi.hoisted(() => ({ toastErrorMock: vi.fn() }))
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ error: toastErrorMock, info: vi.fn() }),
}))

// ── mock：BrowserOverlay stub（kind 门控用例经 openBrowser 换入 browser 内容）────

vi.mock('@/components/panel/BrowserOverlay.vue', () => ({
  default: { name: 'BrowserOverlayStub', template: '<div />' },
}))

// ── mock：Guard 实例身份记录（kind 门控对账观测范围；真实回落语义保留）────────────

const { guardMounts } = vi.hoisted(() => ({ guardMounts: { instances: [] as symbol[] } }))
vi.mock('../WorkflowVizOverlayGuard.vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  const actual = await importOriginal<typeof import('../WorkflowVizOverlayGuard.vue')>()
  return {
    default: defineComponent({
      name: 'CountingWorkflowVizOverlayGuard',
      inheritAttrs: false,
      emits: ['fallback'],
      setup(_props, { attrs, slots, emit }) {
        guardMounts.instances.push(Symbol('guard-instance'))
        return () => h(actual.default, { ...attrs, onFallback: () => emit('fallback') }, slots)
      },
    }),
  }
})

// ═══════════ 来源节：overlay-shell ═══════════

// 骨架通道 mock 形态：runtime readDag2 成功臂恒带 skeleton（dag 为兼容 wire，测试不消费）
const SAMPLE_DAG_REPLY = { nodes: [], edges: [], phases: [], parallelGroups: [], loops: [] }
const SAMPLE_SKELETON = { parsed: true, callSites: [], phases: [], declaredPhases: [] }

describe('overlay-shell', () => {
function mountShell(props: Record<string, unknown> = {}, slots?: Record<string, unknown>): VueWrapper {
  return mount(OverlayShell, {
    props: {
      open: true,
      label: '浮层标题',
      closeLabel: '关闭',
      ...props,
    },
    ...(slots ? { slots } : {}),
  })
}

afterEach(() => {
  // 注销陷阱目标（用例间隔离——注册点是模块级单例，泄漏会让下个用例误判）
  registerOverlayFocusTrapPanel(null)
})

describe('OverlayShell 壳（黑盒 DOM）', () => {
  it('open=false 不渲染；open=true 渲染 dialog 形态 + aria 文案（观察者形态）', () => {
    const closed = mountShell({ open: false })
    expect(closed.find('[data-testid="wfvz-overlay"]').exists()).toBe(false)
    const opened = mountShell()
    const panel = opened.find('[data-testid="wfvz-overlay-panel"]')
    expect(panel.exists()).toBe(true)
    expect(panel.attributes('role')).toBe('dialog')
    expect(panel.attributes('aria-modal')).toBe('true')
    expect(panel.attributes('aria-label')).toBe('浮层标题')
    expect(opened.find('[data-testid="wfvz-overlay-close"]').attributes('aria-label')).toBe('关闭')
  })

  it('标题栏 slot 与 body slot 透传（内容侧注入 header 信息与内容区）', () => {
    const wrapper = mountShell({}, {
      title: () => h('span', { 'data-testid': 'shell-title-probe' }, '标题内容'),
      default: () => h('div', { 'data-testid': 'shell-body-probe' }, '正文内容'),
    })
    const title = wrapper.find('[data-testid="shell-title-probe"]')
    expect(title.exists()).toBe(true)
    expect(wrapper.find('[data-testid="wfvz-overlay-header"]').element.contains(title.element)).toBe(true)
    expect(wrapper.find('[data-testid="shell-body-probe"]').text()).toBe('正文内容')
  })

  it('两通道关闭①：右上关闭按钮点击 → close', async () => {
    const wrapper = mountShell()
    await wrapper.find('[data-testid="wfvz-overlay-close"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('两通道关闭②：点遮罩（面板外区域）→ close；面板内点击不关', async () => {
    const wrapper = mountShell()
    await wrapper.find('[data-testid="wfvz-overlay"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)

    const second = mountShell()
    await second.find('[data-testid="wfvz-overlay-panel"]').trigger('click')
    expect(second.emitted('close')).toBeUndefined()
  })

  it('ESC 不由壳消费（display-containers §6.7 唯一属主 = 栈序编排器，负向锚防双监听双触发）', async () => {
    const wrapper = mountShell()
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(e)
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(e.defaultPrevented, '壳不消费 Esc（连 preventDefault 约束也不置位）').toBe(false)
  })

  it('IME 组合态壳级零动作（检查单源在编排器 isComposing 前置——组合态 Esc 不发 close）', async () => {
    const wrapper = mountShell()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('close')).toBeUndefined()
  })
})

describe('OverlayShell Tab 焦点陷阱注册点 + 焦点契约（构建者白盒）', () => {
  it('open→面板 ref 注册为陷阱目标 / close→注销；壳自身不监听 Tab（Tab 事件零动作）', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const wrapper = mount(OverlayShell, {
      props: { open: true, label: '浮层标题', closeLabel: '关闭' },
      attachTo: host,
    })
    try {
      await wrapper.vm.$nextTick()
      const panel = wrapper.find('[data-testid="wfvz-overlay-panel"]').element as HTMLElement
      expect(getOverlayFocusTrapPanel(), 'open 后面板注册给编排器浮层分支').toBe(panel)
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      window.dispatchEvent(e)
      expect(e.defaultPrevented).toBe(false)

      await wrapper.setProps({ open: false })
      await wrapper.vm.$nextTick()
      expect(getOverlayFocusTrapPanel(), 'close 后注销陷阱目标').toBe(null)
    } finally {
      wrapper.unmount()
      host.remove()
    }
  })

  it('卸载同样注销陷阱目标（不留模块级残留指向已卸载面板）', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const wrapper = mount(OverlayShell, {
      props: { open: true, label: '浮层标题', closeLabel: '关闭' },
      attachTo: host,
    })
    await wrapper.vm.$nextTick()
    expect(getOverlayFocusTrapPanel()).not.toBe(null)
    wrapper.unmount()
    expect(getOverlayFocusTrapPanel(), '卸载后注销').toBe(null)
    host.remove()
  })

  it('焦点契约（display-containers §6.7）：打开 focus 面板；关闭后焦点回 composer', async () => {
    const box = document.createElement('div')
    box.className = 'composer-box'
    box.setAttribute('data-testid', 'composer-box')
    const input = document.createElement('div')
    input.setAttribute('contenteditable', 'true')
    box.appendChild(input)
    document.body.appendChild(box)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const wrapper = mount(OverlayShell, {
      props: { open: false, label: '浮层标题', closeLabel: '关闭' },
      attachTo: host,
    })
    await wrapper.setProps({ open: true })
    await wrapper.vm.$nextTick()
    const panel = wrapper.find('[data-testid="wfvz-overlay-panel"]').element as HTMLElement
    expect(document.activeElement, '打开即 focus 面板（安全默认焦点）').toBe(panel)

    await wrapper.setProps({ open: false })
    await wrapper.vm.$nextTick()
    expect(document.activeElement, '关闭后焦点回 composer 而非旧焦点锚').toBe(input)
    wrapper.unmount()
    host.remove()
    box.remove()
  })
})
})

// ═══════════ 来源节：workflow-viz-overlay（两层面板壳）═══════════

describe('workflow-viz-overlay', () => {
const SID = 's1'

/** 工作区壳挂载（新 props 契约 { open, sessionId }；workspace 态由 core 转移函数驱动）。
 *  stubs:false：VTU 默认 stub 会拦截 async 组件（CanvasPane stub）的 __isTeleport 探测
 *  链并触发 vitest mock proxy 严格访问错——本节组件树无需要 stub 的原语，直接关。 */
function mountOverlay(props: Record<string, unknown> = {}): VueWrapper {
  return mount(WorkflowVizOverlay, {
    props: { open: true, sessionId: SID, ...props },
    global: { stubs: false },
  })
}

beforeEach(() => {
  // 新壳触 store（workflow/canvas）——本节自备 pinia；closeOverlay 同步清空 workspace
  //（用例间的 L1/tab 残留会串下一个用例的视角断言）；缺省空列表 reply 消除噪音拉取
  setActivePinia(createPinia())
  closeOverlay()
  mockGetWorkflows.mockResolvedValue({ workflows: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
  registerOverlayFocusTrapPanel(null)
})

describe('工作区壳（黑盒 DOM：L1/L2 两层 tab）', () => {
  it('open=false 零 DOM；open=true 渲染 overlay-root + L1 三段 + 右侧唯一关闭钮（关闭钮在 tablist 兄弟位）', () => {
    const closed = mountOverlay({ open: false })
    expect(closed.find('[data-testid="overlay-root"]').exists()).toBe(false)

    const opened = mountOverlay()
    expect(opened.find('[data-testid="overlay-root"]').exists()).toBe(true)
    for (const seg of ['workflow', 'scheduler', 'canvas']) {
      const tab = opened.find(`[data-testid="overlay-l1-${seg}"]`)
      expect(tab.exists(), `L1 ${seg} 段在场`).toBe(true)
      expect(tab.attributes('role')).toBe('tab')
      expect(tab.attributes('aria-selected')).toBe(seg === 'workflow' ? 'true' : 'false')
      expect(tab.attributes('aria-controls')).toBe(`overlay-view-${seg}`)
    }
    const close = opened.find('[data-testid="overlay-close"]')
    expect(close.exists()).toBe(true)
    expect(close.attributes('aria-label')).toBe('关闭')
    // 关闭钮是 L1 tablist 的兄弟（不在 nav 内——独立可聚焦）
    const nav = opened.find('[data-testid="overlay-l1-tablist"]')
    expect(nav.element.contains(close.element)).toBe(false)
  })

  it('L2 固定列表 tab 恒在场且不可关闭（无关闭钮），roving tabindex 激活位 0 其余 -1', () => {
    const wrapper = mountOverlay()
    const fixed = wrapper.find('[data-testid="overlay-l2-tab-wf\\:list"]')
    expect(fixed.exists()).toBe(true)
    expect(fixed.text()).toContain('工作流列表')
    expect(fixed.attributes('aria-selected')).toBe('true')
    expect(fixed.attributes('tabindex')).toBe('0')
    expect(wrapper.find('[data-testid="overlay-l2-tab-close-wf\\:list"]').exists()).toBe(false)
    // roving：非激活 L1 段的 L1 按钮 tabindex=-1
    expect(wrapper.find('[data-testid="overlay-l1-scheduler"]').attributes('tabindex')).toBe('-1')
  })

  it('点 L1 段切换视角：scheduler 段 → 任务列表视图在场（ViewHost placeholder 空态），workflow 视图卸载', async () => {
    const wrapper = mountOverlay()
    await wrapper.find('[data-testid="overlay-l1-scheduler"]').trigger('click')
    await wrapper.vm.$nextTick()
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="view-host-empty"]').exists()).toBe(true)
    // L2 固定 tab 随段切换：任务列表 tab 激活
    expect(wrapper.find('[data-testid="overlay-l2-tab-sch\\:list"]').attributes('aria-selected')).toBe('true')
  })

  it('关闭通道：关闭钮点击 → close 事件；点遮罩 → close；面板内点击不关', async () => {
    const wrapper = mountOverlay()
    await wrapper.find('[data-testid="overlay-close"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)

    const second = mountOverlay()
    await second.find('[data-testid="overlay-root"]').trigger('click')
    expect(second.emitted('close')).toHaveLength(1)
    await second.find('[data-testid="overlay-panel"]').trigger('click')
    expect(second.emitted('close')).toHaveLength(1)
  })

  it('ESC 不由壳消费（唯一属主 = 栈序编排器，直接关 core 开合态）', async () => {
    const wrapper = mountOverlay()
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(e)
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(e.defaultPrevented).toBe(false)
  })

  it('焦点契约：open → 面板注册陷阱目标并 focus；close → 注销 + 焦点回 composer', async () => {
    const composerBox = document.createElement('div')
    composerBox.setAttribute('data-testid', 'composer-box')
    const input = document.createElement('div')
    input.setAttribute('contenteditable', 'true')
    composerBox.appendChild(input)
    document.body.appendChild(composerBox)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const wrapper = mount(WorkflowVizOverlay, { props: { open: false, sessionId: SID }, attachTo: host })
    try {
      await wrapper.setProps({ open: true })
      await wrapper.vm.$nextTick()
      const panel = wrapper.find('[data-testid="overlay-panel"]').element as HTMLElement
      expect(getOverlayFocusTrapPanel()).toBe(panel)
      expect(document.activeElement).toBe(panel)

      await wrapper.setProps({ open: false })
      await wrapper.vm.$nextTick()
      expect(getOverlayFocusTrapPanel()).toBe(null)
      expect(document.activeElement).toBe(input)
    } finally {
      wrapper.unmount()
      host.remove()
      composerBox.remove()
    }
  })

  it('L1 roving 键盘：ArrowRight 循环切段且焦点跟随（scheduler → artifact 回绕 workflow）', async () => {
    const wrapper = mountOverlay()
    await wrapper.find('[data-testid="overlay-l1-workflow"]').trigger('keydown', { key: 'ArrowRight' })
    await wrapper.vm.$nextTick()
    expect(getWorkspaceState().l1).toBe('scheduler')
    await wrapper.find('[data-testid="overlay-l1-scheduler"]').trigger('keydown', { key: 'End' })
    await wrapper.vm.$nextTick()
    expect(getWorkspaceState().l1).toBe('artifact')
    await wrapper.find('[data-testid="overlay-l1-artifact"]').trigger('keydown', { key: 'Home' })
    await wrapper.vm.$nextTick()
    expect(getWorkspaceState().l1).toBe('workflow')
  })
})

describe('工作区壳 workflow 视图（列表页 / 实例页分派 + L2 run tab）', () => {
  it('无激活 run tab：渲染工作流列表页（行字段与 startedAt 倒序），无实例页', async () => {
    mockGetWorkflows.mockResolvedValue({
      workflows: [
        { runId: 'wf-old', scriptName: 'flow-a', slug: 's1', status: 'done', outcome: 'done', startedAt: '2026-10-01T00:00:00Z', agentCalls: [], stateFilePath: '' },
        { runId: 'wf-new', scriptName: 'flow-b', status: 'running', startedAt: '2026-10-02T00:00:00Z', agentCalls: [{ id: 0 }, { id: 1 }], stateFilePath: '' },
      ],
    })
    const wfStore = useWorkflowStore()
    const wrapper = mountOverlay()
    await flushPromises()

    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workflow-instance-page-stub"]').exists()).toBe(false)
    // startedAt 倒序：wf-new 行在 wf-old 行前（行 = button；排除行内 status/elapsed 子锚）
    const rows = wrapper.findAll('button[data-testid^="workflow-list-row-"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].attributes('data-testid')).toBe('workflow-list-row-wf-new')
    expect(rows[0].text()).toContain('flow-b')
    expect(rows[1].attributes('data-testid')).toBe('workflow-list-row-wf-old')
    expect(wfStore.recordsOf(SID).value).toHaveLength(2)
  })

  it('列表页四态：空态 / 错误态（loadError 分区）互斥分形', async () => {
    // empty：首拉成功且分区空（已加载判据——与 loading 分形）
    mockGetWorkflows.mockResolvedValue({ workflows: [] })
    const emptyWrapper = mountOverlay()
    await flushPromises()
    expect(emptyWrapper.find('[data-testid="workflow-list-empty"]').exists()).toBe(true)
    expect(emptyWrapper.find('[data-testid="workflow-list-loading"]').exists()).toBe(false)
    emptyWrapper.unmount()

    // error：拉取失败写 loadError 分区（执行体不据）——分区空时 error 态非 empty 态
    mockGetWorkflows.mockRejectedValue(new Error('rpc down'))
    const errWrapper = mountOverlay()
    await flushPromises()
    expect(useWorkflowStore().loadErrorOf(SID)).toBe('rpc down')
    expect(errWrapper.find('[data-testid="workflow-list-error"]').exists()).toBe(true)
    expect(errWrapper.find('[data-testid="workflow-list-empty"]').exists()).toBe(false)
    errWrapper.unmount()
  })

  it('点击列表行 → openWorkflowVizOverlay（激活已开 tab）→ 实例页挂载 + L2 run tab 出现', async () => {
    mockGetWorkflows.mockResolvedValue({
      workflows: [{ runId: 'wf-1', scriptName: 'flow-a', slug: 's1', status: 'running', startedAt: '2026-10-02T00:00:00Z', agentCalls: [], stateFilePath: '' }],
    })
    const wrapper = mountOverlay()
    await flushPromises()
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(true)

    await wrapper.find('[data-testid="workflow-list-row-wf-1"]').trigger('click')
    await flushPromises()
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-1' })
    // 实例页挂载（非激活 run 不挂载的分派形态：激活 tab = 唯一挂载）
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(false)
    const stub = wrapper.find('[data-testid="workflow-instance-page-stub"]')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-run-id')).toBe('wf-1')
    expect(stub.attributes('data-session-id')).toBe(SID)
    // L2 run tab：标题 = scriptName · slug，状态点在场，关闭钮独立
    const runTab = wrapper.find('[data-testid="overlay-l2-tab-run\\:wf-1"]')
    expect(runTab.exists()).toBe(true)
    expect(runTab.text()).toContain('flow-a · s1')
    expect(runTab.find('[data-testid="overlay-l2-tab-dot"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-l2-tab-close-run\\:wf-1"]').exists()).toBe(true)
  })

  it('同名脚本不同 slug 标题消歧（scriptName · slug）；slug 同名追加短 runId', async () => {
    mockGetWorkflows.mockResolvedValue({
      workflows: [
        { runId: 'wf-aaaa', scriptName: 'flow-a', slug: 'dup', status: 'done', outcome: 'done', startedAt: '2026-10-01T00:00:00Z', agentCalls: [], stateFilePath: '' },
        { runId: 'wf-bbbb', scriptName: 'flow-a', slug: 'dup', status: 'done', outcome: 'done', startedAt: '2026-10-02T00:00:00Z', agentCalls: [], stateFilePath: '' },
      ],
    })
    const wrapper = mountOverlay()
    await flushPromises()
    openWorkflowVizOverlay(SID, 'wf-aaaa')
    openWorkflowVizOverlay(SID, 'wf-bbbb')
    await flushPromises()

    const tabA = wrapper.find('[data-testid="overlay-l2-tab-run\\:wf-aaaa"]')
    const tabB = wrapper.find('[data-testid="overlay-l2-tab-run\\:wf-bbbb"]')
    expect(tabA.text()).toContain('flow-a · dup · wf-aaaa')
    expect(tabB.text()).toContain('flow-a · dup · wf-bbbb')
  })

  it('关闭激活 run tab → 落固定列表（workflow-list 还原）；关闭非激活 run tab → 激活不变', async () => {
    mockGetWorkflows.mockResolvedValue({
      workflows: [
        { runId: 'wf-1', scriptName: 'flow-a', status: 'done', outcome: 'done', startedAt: '2026-10-01T00:00:00Z', agentCalls: [], stateFilePath: '' },
        { runId: 'wf-2', scriptName: 'flow-a', status: 'running', startedAt: '2026-10-02T00:00:00Z', agentCalls: [], stateFilePath: '' },
      ],
    })
    const wrapper = mountOverlay()
    await flushPromises()
    openWorkflowVizOverlay(SID, 'wf-1')
    openWorkflowVizOverlay(SID, 'wf-2')
    await flushPromises()
    expect(currentRun()?.runId).toBe('wf-2')

    // 关闭非激活（wf-1）：激活不变
    await wrapper.find('[data-testid="overlay-l2-tab-close-run\\:wf-1"]').trigger('click')
    await flushPromises()
    expect(currentRun()?.runId).toBe('wf-2')
    expect(wrapper.find('[data-testid="workflow-instance-page-stub"]').exists()).toBe(true)

    // 关闭激活（wf-2）：无左邻 → 固定列表
    await wrapper.find('[data-testid="overlay-l2-tab-close-run\\:wf-2"]').trigger('click')
    await flushPromises()
    expect(currentRun()).toBeNull()
    expect(getWorkspaceState().l2.workflow.activeKey).toBe('wf:list')
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workflow-instance-page-stub"]').exists()).toBe(false)
  })

  it('run 过期清理：run 从 store 消失 → tab 移除 + 激活回退（watch recordsOf → core removeRunTab）', async () => {
    mockGetWorkflows.mockResolvedValue({
      workflows: [
        { runId: 'wf-1', scriptName: 'flow-a', status: 'running', startedAt: '2026-10-01T00:00:00Z', agentCalls: [], stateFilePath: '' },
        { runId: 'wf-2', scriptName: 'flow-b', status: 'running', startedAt: '2026-10-02T00:00:00Z', agentCalls: [], stateFilePath: '' },
      ],
    })
    const wrapper = mountOverlay()
    await flushPromises()
    openWorkflowVizOverlay(SID, 'wf-1')
    openWorkflowVizOverlay(SID, 'wf-2')
    await flushPromises()
    expect(currentRun()?.runId).toBe('wf-2')

    // wf-2 从 store 消失（被清理）→ tab 移除 + 激活回左邻 wf-1
    mockGetWorkflows.mockResolvedValue({
      workflows: [{ runId: 'wf-1', scriptName: 'flow-a', status: 'running', startedAt: '2026-10-01T00:00:00Z', agentCalls: [], stateFilePath: '' }],
    })
    await useWorkflowStore().loadWorkflows(SID)
    await flushPromises()

    expect(wrapper.find('[data-testid="overlay-l2-tab-run\\:wf-2"]').exists()).toBe(false)
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-1' })
  })
})

describe('工作区壳 scheduler / canvas 视图（L2 画布 tab 生命周期）', () => {
  it('L1=canvas 无激活画布 tab：画布列表页在场（store list 投影 + 阶段/待修复列）；点击行 → canvas-detail 挂载', async () => {
    canvasSyncRefs.list!.value = [
      { canvasId: 'cvs-1', name: '画布甲', statement: '问题陈述', converged: false, openMustFix: 2, reviewStatus: 'in-progress' },
    ]
    switchL1('canvas')
    const wrapper = mountOverlay()
    await flushPromises()

    expect(wrapper.find('[data-testid="canvas-list"]').exists()).toBe(true)
    const row = wrapper.find('[data-testid="canvas-list-row-cvs-1"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('画布甲')
    expect(row.text()).toContain('审查中')
    expect(row.text()).toContain('待修复 2')

    await row.trigger('click')
    await flushPromises()
    // 挂载门控断言面 = 详情容器在场 + workspace 激活画布 tab（CanvasPane 为 defineAsyncComponent
    // 异步组件，其 DOM 呈现的真值断言归真机 T5——全量/单跑运行形态下 async 解析批次不稳定，
    // mock 型层不承接种子化的渲染时序）
    expect(wrapper.find('[data-testid="canvas-detail"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="canvas-list"]').exists()).toBe(false)
    expect(activeCanvasIdOf(getWorkspaceState())).toBe('cvs-1')
  })

  it('L2 画布 tab 关闭钮 → use-canvas-sync closeCanvasTab 包装（closedByUser 打标接线）', async () => {
    openCanvasTab('cvs-1', SID)
    const wrapper = mountOverlay()
    await flushPromises()

    const close = wrapper.find('[data-testid="overlay-l2-tab-close-canvas\\:cvs-1"]')
    expect(close.exists()).toBe(true)
    await close.trigger('click')
    expect(closeCanvasTabMock).toHaveBeenCalledTimes(1)
    expect(closeCanvasTabMock).toHaveBeenCalledWith('cvs-1')
  })

  it('画布 tab 标题占位后补名（openCanvasTab 幂等：无 title 短 id 占位，重复入口不重建）', async () => {
    openCanvasTab('cvs-9', SID)
    const wrapper = mountOverlay()
    await flushPromises()
    expect(wrapper.find('[data-testid="overlay-l2-tab-canvas\\:cvs-9"]').text()).toContain('cvs-9')

    openCanvasTab('cvs-9', SID)
    await flushPromises()
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2) // 固定 tab + 详情 tab（幂等不重复）
  })
})

describe('WorkflowVizOverlayGuard（D10 捕获路径，构建者白盒）', () => {
  const ThrowingChild = defineComponent({
    name: 'ThrowingChild',
    setup() {
      throw new Error('overlay mount boom')
    },
    render() {
      return h('div')
    },
  })

  function mountGuardWithOverlay(errorHandler?: (err: unknown) => void): VueWrapper {
    return mount(WorkflowVizOverlayGuard, {
      slots: {
        default: () => [
          h(WorkflowVizOverlay, { open: true, sessionId: SID }),
          h(ThrowingChild),
        ],
      },
      ...(errorHandler ? { global: { config: { errorHandler } } } : {}),
    })
  }

  function mountGuardOnly(errorHandler?: (err: unknown) => void): VueWrapper {
    return mount(WorkflowVizOverlayGuard, {
      slots: { default: h(ThrowingChild) },
      ...(errorHandler ? { global: { config: { errorHandler } } } : {}),
    })
  }

  it('overlay 树内子组件抛错 → fallback 事件发出（回落动作序列由接线方承接）', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = mountGuardWithOverlay()
    expect(wrapper.emitted('fallback')).toHaveLength(1)
  })

  it('failed 后 overlay 树卸载（回落时 overlay 随之消失，无占位 UI）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = mountGuardWithOverlay()
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(false)
  })

  it('错误被边界拦截：全局 errorHandler 零调用（return false 阻断，不升级全局故障）', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const globalErrors: unknown[] = []
    mountGuardOnly((err) => globalErrors.push(err))
    expect(globalErrors).toHaveLength(0)
  })
})
})

// ═══════════ 来源节：workflow-viz-overlay-host ═══════════

describe('workflow-viz-overlay-host', () => {
/** 当前在场的最后一个 Guard 实例身份（无实例 = undefined）。 */
function lastGuardInstance(): symbol | undefined {
  return guardMounts.instances[guardMounts.instances.length - 1]
}

// ── 测试数据 ──────────────────────────────────────────────────────────────────

const SID = 's-main'

function makeRun(runId: string, slug: string | undefined, overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    runId,
    scriptName: 'flow-a',
    ...(slug !== undefined ? { slug } : {}),
    status: 'running',
    startedAt: '2026-10-02T00:00:00Z',
    agentCalls: [],
    stateFilePath: '',
    ...overrides,
  }
}

/** 当前测试分区键（bindDrawerSessionId 的 renderer 装配等价物） */
let sidRef: Ref<string | null>

async function seedRecords(records: WorkflowRunRecord[], sessionId = SID): Promise<void> {
  mockGetWorkflows.mockResolvedValue({ workflows: records })
  await useWorkflowStore().loadWorkflows(sessionId)
}

function focusPanel(sid: string | null): void {
  const panel = usePanelStore()
  panel.loadSession(panel.layout.id, sid)
}

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  sidRef = ref<string | null>(null)
  bindDrawerSessionId(sidRef)
  _resetDrawerForTest()
  // controller/SSOT 状态复位（overlay 开合态经 core closeOverlay——关浮层同步清空
  // workspace；per-run DAG 缓存随 workspace 归属变化 watch 同步清空）
  closeOverlay()
  shellThrowBox.value = false
  guardMounts.instances.length = 0
  canvasSyncRefs.list!.value = []
  canvasSyncRefs.listError!.value = null
  mockGetDag.mockResolvedValue({ runId: 'x', dag: SAMPLE_DAG_REPLY, skeleton: SAMPLE_SKELETON })
  focusPanel(SID)
})

describe('opener 反查（D1 调用点：托盘 runId 直开 + block (name, slug) 反查）', () => {
  it('托盘路径：runId 精确匹配直开（openWorkflow(runId) 零改动语义）', async () => {
    await seedRecords([makeRun('wf-1', 's1'), makeRun('wf-2', 's2', { scriptName: 'flow-b' })])

    openWorkflow('wf-2')
    await flushPromises()

    expect(isOverlayOpen()).toBe(true)
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-2' })
  })

  it('block 路径：(scriptName, slug) 精确命中（slug 区分并发 run）', async () => {
    await seedRecords([makeRun('wf-1', 's1'), makeRun('wf-2', 's2'), makeRun('wf-3', 's3')])

    openWorkflow('flow-a', { slug: 's2', sessionId: SID })
    await flushPromises()

    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-2' })
  })

  it('block 路径：name 为路径/带扩展名形态时 basename 归一命中（L4 真机缺陷回归）', async () => {
    await seedRecords([makeRun('wf-1', 's1'), makeRun('wf-2', 's2')])

    openWorkflow('/Users/agent/workflows/flow-a.js', { slug: 's1', sessionId: SID })
    await flushPromises()
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-1' })

    closeOverlay()
    openWorkflow('flow-a.mjs', { slug: 's2', sessionId: SID })
    await flushPromises()
    expect(currentRun()?.runId).toBe('wf-2')
  })

  it('slug 缺失回落「name → 最新 run」（记录末条，run-name 归一后取最新）', async () => {
    await seedRecords([makeRun('wf-1', 's1'), makeRun('wf-2', 's2'), makeRun('wf-3', 's3')])

    openWorkflow('flow-a', { sessionId: SID })
    await flushPromises()

    expect(currentRun()?.runId).toBe('wf-3')
  })

  it('slug 碰撞（多条同 slug）取最新一条并照常打开，不阻塞', async () => {
    await seedRecords([makeRun('wf-1', 'dup'), makeRun('wf-2', 'dup'), makeRun('wf-3', 's3')])

    openWorkflow('flow-a', { slug: 'dup', sessionId: SID })
    await flushPromises()

    expect(currentRun()?.runId).toBe('wf-2')
  })

  it('反查未命中 → 兜底 toast（点击不丢反馈）', async () => {
    await seedRecords([makeRun('wf-1', 's1')])

    openWorkflow('gone-flow', { sessionId: SID })
    await flushPromises()

    expect(isOverlayOpen()).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
  })

  it('opener 未传 sessionId 且焦点 pane 无 session → no-op', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    focusPanel(null)

    openWorkflow('wf-1')
    await flushPromises()

    expect(isOverlayOpen()).toBe(false)
    expect(currentRun()).toBeNull()
  })
})

describe('骨架通道（per-run 缓存 + 两路错误归一 + 在途丢弃）', () => {
  it('打开即拉骨架；成功臂写入 per-run 缓存（runDagStateOf ready）', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    mockGetDag.mockResolvedValue({ runId: 'wf-1', dag: SAMPLE_DAG_REPLY, skeleton: SAMPLE_SKELETON })

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    expect(mockGetDag).toHaveBeenCalledWith(SID, 'wf-1')
    expect(runDagStateOf(SID, 'wf-1')).toEqual({ status: 'ready', skeleton: SAMPLE_SKELETON, error: null })
  })

  it('结构化领域回执（record_not_found）→ 缓存 error 态透传 code', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    mockGetDag.mockResolvedValue({ runId: 'wf-1', code: 'record_not_found', message: 'no record' })

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    const state = runDagStateOf(SID, 'wf-1')
    expect(state.status).toBe('error')
    expect(state.error?.code).toBe('record_not_found')
    expect(state.skeleton).toBeNull()
  })

  it('RPC 通道错误（reject）→ 归一为 channel 码', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    mockGetDag.mockRejectedValue(new Error('rpc down'))

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    const state = runDagStateOf(SID, 'wf-1')
    expect(state.error?.code).toBe('channel')
    expect(state.error?.message).toBe('rpc down')
  })

  it('切 run 后旧响应写入各自缓存（两 tab 皆在 tab 集——互不覆盖）', async () => {
    await seedRecords([makeRun('wf-1', 's1'), makeRun('wf-2', 's2')])
    let resolveFirst: (v: { runId: string; dag: unknown }) => void = () => {}
    mockGetDag.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
    mockGetDag.mockResolvedValueOnce({ runId: 'wf-2', dag: SAMPLE_DAG_REPLY, skeleton: SAMPLE_SKELETON })

    openWorkflowVizOverlay(SID, 'wf-1')
    openWorkflowVizOverlay(SID, 'wf-2')
    await flushPromises()
    resolveFirst({ runId: 'wf-1', dag: SAMPLE_DAG_REPLY })
    await flushPromises()

    expect(runDagStateOf(SID, 'wf-2').status).toBe('ready')
    expect(runDagStateOf(SID, 'wf-1').status).toBe('ready')
  })

  it('关 tab 后旧响应在途丢弃（判据 = (sessionId,runId) 不在 workspace tab 集）', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    let resolveFirst: (v: { runId: string; dag: unknown; skeleton?: unknown }) => void = () => {}
    mockGetDag.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))

    openWorkflowVizOverlay(SID, 'wf-1')
    closeTab(runTabKey('wf-1'))
    resolveFirst({ runId: 'wf-1', dag: SAMPLE_DAG_REPLY, skeleton: SAMPLE_SKELETON })
    await flushPromises()

    expect(runDagStateOf(SID, 'wf-1')).toEqual({ status: 'loading', skeleton: null, error: null })
  })

  it('缓存即时显示 + 幂等：已就绪 run 重开（重复入口）不重拉', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(mockGetDag).toHaveBeenCalledTimes(1)

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(mockGetDag).toHaveBeenCalledTimes(1)
    expect(runDagStateOf(SID, 'wf-1').status).toBe('ready')
  })

  it('workspace 归属变化（关浮层清空）→ 缓存清空：重开重新拉取', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(runDagStateOf(SID, 'wf-1').status).toBe('ready')

    closeOverlay()
    expect(runDagStateOf(SID, 'wf-1')).toEqual({ status: 'loading', skeleton: null, error: null })

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(mockGetDag).toHaveBeenCalledTimes(2)
    expect(runDagStateOf(SID, 'wf-1').status).toBe('ready')
  })
})

describe('session 删除关 overlay（D11⑤）', () => {
  it('删除的是发起 session → 关 overlay；其他 session 不关', async () => {
    await seedRecords([makeRun('wf-1', 's1')], SID)
    openWorkflowVizOverlay(SID, 'wf-1')
    expect(isOverlayOpen()).toBe(true)

    closeWorkflowVizOverlayForSession('other-sid')
    expect(isOverlayOpen()).toBe(true)

    closeWorkflowVizOverlayForSession(SID)
    expect(isOverlayOpen()).toBe(false)
  })
})

describe('Host 容器（新壳接线：props 契约 + D10 回落 + 视图分派）', () => {
  it('workflow 直开：overlay-root 在场 + sessionId 透传（payload.sessionId 同源）+ 实例页挂载', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    const wrapper = mount(WorkflowVizOverlayHost)
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(true)
    const shell = wrapper.findComponent({ name: 'PassthroughWorkflowVizOverlay' })
    expect(shell.attributes('data-session-id') ?? shell.vm.$attrs['session-id']).toBe(SID)
    expect(wrapper.find('[data-testid="workflow-instance-page-stub"]').attributes('data-run-id')).toBe('wf-1')
    wrapper.unmount()
  })

  it('关闭态 DOM 零痕迹（v-if 全量挂卸——像素对比层基线安全）', () => {
    const wrapper = mount(WorkflowVizOverlayHost)
    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('D10 fallback：壳树抛错 → 关 overlay（core 同步清空 workspace）；重开即重试（Guard epoch 重挂）', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = mount(WorkflowVizOverlayHost)

    shellThrowBox.value = true
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(isOverlayOpen()).toBe(false)
    expect(getWorkspaceState().sessionId).toBe('')

    shellThrowBox.value = false
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    expect(isOverlayOpen()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(true)
    wrapper.unmount()
    consoleSpy.mockRestore()
  })

  it('scheduler 直开：scheduler-pane 在场（empty=placeholder 空态可见）+ workspace L1 断言；点回 workflow 还原', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    const wrapper = mount(WorkflowVizOverlayHost)

    openSchedulerTab(SID)
    await flushPromises()
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(true)
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(getWorkspaceState().sessionId).toBe(SID)

    await wrapper.find('[data-testid="overlay-l1-workflow"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(true)
    expect(getWorkspaceState().l1).toBe('workflow')
    wrapper.unmount()
  })

  it('canvas 直开：canvas-detail 在场（workspace 激活画布 tab）+ L2 画布 tab 标题；关闭浮层清空 workspace', async () => {
    const wrapper = mount(WorkflowVizOverlayHost)

    openCanvasTab('cvs-1', SID)
    await flushPromises()
    expect(wrapper.find('[data-testid="canvas-detail"]').exists()).toBe(true)
    expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: SID } })
    expect(getWorkspaceState().l2.canvas.tabs.some((t) => 'canvasId' in t && t.canvasId === 'cvs-1')).toBe(true)

    closeWorkflowVizOverlay()
    expect(getWorkspaceState().sessionId).toBe('')
    expect(getWorkspaceState().l1).toBe('workflow')
    wrapper.unmount()
  })

  it('session 删除级联对 scheduler/canvas 内容同判据（workspace.sessionId）', () => {
    openSchedulerTab(SID)
    closeWorkflowVizOverlayForSession('other-sid')
    expect(isOverlayOpen()).toBe(true)
    closeWorkflowVizOverlayForSession(SID)
    expect(isOverlayOpen()).toBe(false)

    openCanvasTab('cvs-1', SID)
    closeWorkflowVizOverlayForSession('s-other')
    expect(isOverlayOpen()).toBe(true)
    closeWorkflowVizOverlayForSession(SID)
    expect(isOverlayOpen()).toBe(false)
  })

  it('plugin 内容走独立浮层位（不进 workspace 壳——三壳互斥）', async () => {
    const { openOverlayContent } = await import('@taiji/core/domain/overlay')
    const wrapper = mount(WorkflowVizOverlayHost)
    openOverlayContent('modal-x', SID)
    await flushPromises()

    expect(wrapper.find('[data-testid="wfvz-overlay-plugin-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('kind 门控（U4 对账）：Guard 重挂只随 workspace 内容开合', () => {
  it('Guard 重挂：workflow 开必重挂（fresh Guard 复位 failed）；browser 开/换入零重挂', async () => {
    await seedRecords([makeRun('wf-1', 's1')])
    const wrapper = mount(WorkflowVizOverlayHost)
    await flushPromises()
    const initial = lastGuardInstance()
    expect(initial).toBeDefined()

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    const afterWorkflowOpen = lastGuardInstance()
    expect(afterWorkflowOpen).not.toBe(initial)

    openBrowser('http://localhost:1420', SID)
    await flushPromises()
    expect(lastGuardInstance()).toBe(afterWorkflowOpen)

    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()
    const afterReopen = lastGuardInstance()
    expect(afterReopen).not.toBe(afterWorkflowOpen)

    closeOverlay()
    openBrowser('http://localhost:1420', SID)
    await flushPromises()
    expect(lastGuardInstance()).toBe(afterReopen)

    wrapper.unmount()
  })
})
})
