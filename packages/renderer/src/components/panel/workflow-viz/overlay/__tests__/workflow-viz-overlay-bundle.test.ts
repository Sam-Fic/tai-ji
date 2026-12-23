/**
 * workflow-viz overlay 域合并产物（overlay 重构两层面板壳接线版 · B6 G6-2b 新域接线后）。
 *
 * 并入来源（基名）：
 *  - overlay-shell（壳层 focus trap + 遮罩，9 例；零 mock，真实 key-orchestrator）
 *  - workflow-viz-overlay（工作区壳 L1/L2 + Guard，两层面板契约；workflow L1 段 =
 *    workflow-next 新域 pane：WorkflowNextRunList / WorkflowNextRunDetail）
 *  - workflow-viz-overlay-host（宿主编排 + opener 反查 + workspace 级联）
 *
 * mock 注册与互斥核查（三源归一）：
 *  - '@/components/canvas/CanvasPane.vue' + pages/canvas-pane-async：两级 stub（画布
 *    主体拉 canvas RPC，bundle 只关心 CanvasDetailHost 挂载位与 :key 重挂契约；中间模块
 *    断开 VTU 对模块 proxy 的探测链，本体 re-export 源拦死动态 import 竞速窗口）。
 *  - '@/composables/use-canvas-sync'：useCanvasSync stub store + closeCanvasTab spy
 *    （L2 canvas tab 关闭打标包装的接线断言；列表行为经 B14 静态 + 真机 e2e）。
 *  - '@/api'：session.workflowNextList / workflowAction mock（新域 store 拉取与控制面；
 *    帧失效经 store.onWorkflowNextFrame 归 store 单测）。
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
} from '../workflow-viz-overlay'
import { getOverlayFocusTrapPanel, registerOverlayFocusTrapPanel } from '@/composables/features/app/key-orchestrator'
import { bindDrawerSessionId, openWorkflow, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import {
  activeCanvasIdOf,
  activeRunIdOf,
  closeOverlay,
  getOverlayControlState,
  getWorkspaceState,
  openBrowser,
  resetWorkspace,
  switchL1,
} from '@taiji/core/domain/overlay'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { usePanelStore } from '@/stores/panel'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { makeRunView } from '@/components/panel/workflow-next/__tests__/workflow-next-fixtures'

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

const api = vi.hoisted(() => ({
  session: {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
  },
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  return { ...actual, session: api.session }
})
const mockList = api.session.workflowNextList

function makeReply(runs: WorkflowRunView[]): { runs: WorkflowRunView[] } {
  return { runs }
}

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

/** 工作区壳挂载（新 props 契约 { open, sessionId }；workspace 态由 core 转移函数驱动）。 */
function mountOverlay(props: Record<string, unknown> = {}): VueWrapper {
  return mount(WorkflowVizOverlay, {
    props: { open: true, sessionId: SID, ...props },
    global: { stubs: false },
  })
}

beforeEach(() => {
  // 新壳触 store（workflow-next/canvas）——本节自备 pinia；closeOverlay 同步清空 workspace
  // 后重置为 SID 归属（直接挂壳的测试形态 = workspace 已由 opener 打开，同 Host 链路）
  setActivePinia(createPinia())
  closeOverlay()
  resetWorkspace(SID)
  mockList.mockResolvedValue(makeReply([]))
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
    await flushPromises()
    await wrapper.find('[data-testid="overlay-l1-scheduler"]').trigger('click')
    await wrapper.vm.$nextTick()
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(false)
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

describe('工作区壳 workflow 视图（新域 pane：列表 / 详情分派 + L2 run tab）', () => {
  it('打开即拉新域列表；无激活 run tab：渲染 WorkflowNextRunList（行字段来自 runtime 视图）', async () => {
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-old', workflowName: 'flow-a', status: 'completed' }),
      makeRunView({ runId: 'run-new', workflowName: 'flow-b', status: 'running' }),
    ]))
    const wrapper = mountOverlay()
    await flushPromises()

    expect(mockList).toHaveBeenCalledWith(SID)
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(false)
    const rows = wrapper.findAll('[data-testid^="wf-next-row-"]')
    // 行 testid 前缀同时命中状态/耗时子锚；按行容器筛选
    const runRows = rows.filter((r) => r.attributes('data-status') !== undefined)
    expect(runRows).toHaveLength(2)
    // 列表排序契约：running 在前（flow-b），非 running 在后（flow-a）
    expect(runRows[0].text()).toContain('flow-b')
    expect(runRows[1].text()).toContain('flow-a')
  })

  it('列表页四态：空态 / 错误态（loadError 分区）互斥分形', async () => {
    // empty：首拉成功且分区空（已加载判据——与 loading 分形）
    mockList.mockResolvedValue(makeReply([]))
    const emptyWrapper = mountOverlay()
    await flushPromises()
    expect(emptyWrapper.find('[data-testid="wf-next-list-empty"]').exists()).toBe(true)
    expect(emptyWrapper.find('[data-testid="wf-next-list-loading"]').exists()).toBe(false)
    emptyWrapper.unmount()

    // error：拉取失败写 loadError 分区——分区空时 error 态非 empty 态
    mockList.mockRejectedValue(new Error('rpc down'))
    const errWrapper = mountOverlay()
    await flushPromises()
    expect(useWorkflowNextStore().loadErrorOf(SID).value).toBe('rpc down')
    expect(errWrapper.find('[data-testid="wf-next-list-error"]').exists()).toBe(true)
    expect(errWrapper.find('[data-testid="wf-next-list-empty"]').exists()).toBe(false)
    errWrapper.unmount()
  })

  it('点击列表行 → core workspace openRunTab → 详情 pane 挂载 + L2 run tab 出现（标题 = workflowName，状态点 + 关闭钮）', async () => {
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-1', workflowName: 'flow-a', status: 'running' }),
    ]))
    const wrapper = mountOverlay()
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(true)

    await wrapper.find('[data-testid="wf-next-row-run-1"]').trigger('click')
    await flushPromises()
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'run-1' })
    // 详情 pane 挂载（非激活 run 不挂载的分派形态：激活 tab = 唯一挂载）
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(false)
    const detail = wrapper.find('[data-testid="wf-next-detail"]')
    expect(detail.exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-detail-name"]').text()).toBe('flow-a')
    // L2 run tab：标题 = workflowName，状态点在场，关闭钮独立
    const runTab = wrapper.find('[data-testid="overlay-l2-tab-run\\:run-1"]')
    expect(runTab.exists()).toBe(true)
    expect(runTab.text()).toContain('flow-a')
    expect(runTab.find('[data-testid="overlay-l2-tab-dot"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-l2-tab-close-run\\:run-1"]').exists()).toBe(true)
  })

  it('关闭激活 run tab → 落固定列表（wf-next-list 还原）；关闭非激活 run tab → 激活不变', async () => {
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-1', workflowName: 'flow-a', status: 'completed' }),
      makeRunView({ runId: 'run-2', workflowName: 'flow-a', status: 'running' }),
    ]))
    const wrapper = mountOverlay()
    await flushPromises()
    openWorkflowVizOverlay(SID, 'run-1')
    openWorkflowVizOverlay(SID, 'run-2')
    await flushPromises()
    expect(currentRun()?.runId).toBe('run-2')

    // 关闭非激活（run-1）：激活不变
    await wrapper.find('[data-testid="overlay-l2-tab-close-run\\:run-1"]').trigger('click')
    await flushPromises()
    expect(currentRun()?.runId).toBe('run-2')
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(true)

    // 关闭激活（run-2）：无左邻 run tab（run-1 已关）→ 固定列表
    await wrapper.find('[data-testid="overlay-l2-tab-close-run\\:run-2"]').trigger('click')
    await flushPromises()
    expect(currentRun()).toBeNull()
    expect(getWorkspaceState().l2.workflow.activeKey).toBe('wf:list')
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(false)
  })

  it('详情返回钮 → switchL2 回固定列表（run tab 保留）；L2 点击 run tab 可再进详情', async () => {
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-1', workflowName: 'flow-a', status: 'interrupted' }),
    ]))
    const wrapper = mountOverlay()
    await flushPromises()
    await wrapper.find('[data-testid="wf-next-row-run-1"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(true)

    await wrapper.find('[data-testid="wf-next-detail-back"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="overlay-l2-tab-run\\:run-1"]').exists()).toBe(true)

    await wrapper.find('[data-testid="overlay-l2-tab-run\\:run-1"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(true)
  })

  it('切激活 run tab → WorkflowNextRunDetail 按 (sessionId, activeRunId) :key 重建，不残留上一 run 的 inline 操作错误', async () => {
    const runA = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000201', workflowName: 'flow-a', status: 'interrupted' })
    const runB = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000202', workflowName: 'flow-b', status: 'interrupted' })
    mockList.mockResolvedValue(makeReply([runA, runB]))
    const wrapper = mountOverlay()
    await flushPromises()

    await wrapper.find(`[data-testid="wf-next-row-${runA.runId}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-detail-name"]').text()).toBe('flow-a')

    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held_A'))
    await wrapper.find('[data-testid="wf-next-op-discard"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-op-error"]').text()).toContain('lock_held_A')

    openWorkflowVizOverlay(SID, runB.runId)
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-detail-name"]').text()).toBe('flow-b')
    expect(wrapper.find('[data-testid="wf-next-op-error"]').exists()).toBe(false)
  })

  it('run 过期清理：run 从 store 消失 → tab 移除 + 激活回退（watch runsOf → core removeRunTab）', async () => {
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-1', workflowName: 'flow-a', status: 'running' }),
      makeRunView({ runId: 'run-2', workflowName: 'flow-b', status: 'running' }),
    ]))
    const wrapper = mountOverlay()
    await flushPromises()
    openWorkflowVizOverlay(SID, 'run-1')
    openWorkflowVizOverlay(SID, 'run-2')
    await flushPromises()
    expect(currentRun()?.runId).toBe('run-2')

    // run-2 从 store 消失（被清理）→ tab 移除 + 激活回左邻 run-1
    mockList.mockResolvedValue(makeReply([
      makeRunView({ runId: 'run-1', workflowName: 'flow-a', status: 'running' }),
    ]))
    await useWorkflowNextStore().refresh(SID)
    await flushPromises()

    expect(wrapper.find('[data-testid="overlay-l2-tab-run\\:run-2"]').exists()).toBe(false)
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'run-1' })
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
    // 异步组件，其 DOM 呈现的真值断言归真机 T5）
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

/** 当前测试分区键（bindDrawerSessionId 的 renderer 装配等价物） */
let sidRef: Ref<string | null>

async function seedRecords(views: WorkflowRunView[], sessionId = SID): Promise<void> {
  mockList.mockResolvedValue(makeReply(views))
  await useWorkflowNextStore().refresh(sessionId)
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
  // controller/SSOT 状态复位（overlay 开合态经 core closeOverlay——关浮层同步清空 workspace）
  closeOverlay()
  shellThrowBox.value = false
  guardMounts.instances.length = 0
  canvasSyncRefs.list!.value = []
  canvasSyncRefs.listError!.value = null
  mockList.mockResolvedValue(makeReply([]))
  focusPanel(SID)
})

describe('opener 反查（D1 调用点：托盘 runId 直开 + block name 反查）', () => {
  it('托盘路径：runId 精确匹配直开（openWorkflow(runId) 零改动语义）', async () => {
    await seedRecords([
      makeRunView({ runId: 'wf-1', workflowName: 'flow-a' }),
      makeRunView({ runId: 'wf-2', workflowName: 'flow-b' }),
    ])

    openWorkflow('wf-2')
    await flushPromises()

    expect(isOverlayOpen()).toBe(true)
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-2' })
  })

  it('block 路径：workflowName 归一命中（同名多条取最新一条）', async () => {
    await seedRecords([
      makeRunView({ runId: 'wf-1', workflowName: 'flow-a' }),
      makeRunView({ runId: 'wf-2', workflowName: 'flow-a' }),
      makeRunView({ runId: 'wf-3', workflowName: 'flow-b' }),
    ])

    openWorkflow('flow-a', { sessionId: SID })
    await flushPromises()

    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-2' })
  })

  it('block 路径：name 为路径/带扩展名形态时 basename 归一 workflowName 命中', async () => {
    await seedRecords([
      makeRunView({ runId: 'wf-1', workflowName: 'flow-a' }),
      makeRunView({ runId: 'wf-2', workflowName: 'flow-b' }),
    ])

    openWorkflow('/Users/agent/workflows/flow-a.js', { sessionId: SID })
    await flushPromises()
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-1' })

    closeOverlay()
    openWorkflow('flow-b.mjs', { sessionId: SID })
    await flushPromises()
    expect(currentRun()?.runId).toBe('wf-2')
  })

  it('匹配只看 workflowName：非 workflowName 的路径片段不误命中，也不误拒按 workflowName 打开', async () => {
    await seedRecords([
      makeRunView({
        runId: 'wf-decoy',
        workflowName: 'actual-decoy-name',
      }),
    ])

    // 1) 与 workflowName 不符的 basename 'flow-a' 不得误命中（miss → 补拉后仍 miss → 不开 overlay + toast）
    openWorkflow('flow-a', { sessionId: SID })
    await flushPromises()
    expect(isOverlayOpen()).toBe(false)
    expect(currentRun()).toBeNull()

    // 2) 同一条 run 按真实 workflowName（bare 或带路径形态）照常打开
    openWorkflow('actual-decoy-name', { sessionId: SID })
    await flushPromises()
    expect(isOverlayOpen()).toBe(true)
    expect(currentRun()).toEqual({ sessionId: SID, runId: 'wf-decoy' })
  })

  it('反查未命中 → 补拉一次后仍 miss → 兜底 toast（点击不丢反馈）', async () => {
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])

    openWorkflow('gone-flow', { sessionId: SID })
    await flushPromises()

    expect(isOverlayOpen()).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
  })

  it('opener 未传 sessionId 且焦点 pane 无 session → no-op', async () => {
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])
    focusPanel(null)

    openWorkflow('wf-1')
    await flushPromises()

    expect(isOverlayOpen()).toBe(false)
    expect(currentRun()).toBeNull()
  })
})

describe('session 删除关 overlay（D11⑤）', () => {
  it('删除的是发起 session → 关 overlay；其他 session 不关', async () => {
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })], SID)
    openWorkflowVizOverlay(SID, 'wf-1')
    expect(isOverlayOpen()).toBe(true)

    closeWorkflowVizOverlayForSession('other-sid')
    expect(isOverlayOpen()).toBe(true)

    closeWorkflowVizOverlayForSession(SID)
    expect(isOverlayOpen()).toBe(false)
  })
})

describe('Host 容器（新壳接线：props 契约 + D10 回落 + 视图分派）', () => {
  it('workflow 直开：overlay-root 在场 + sessionId 透传（payload.sessionId 同源）+ 新域详情 pane 挂载', async () => {
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])
    const wrapper = mount(WorkflowVizOverlayHost)
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(true)
    const shell = wrapper.findComponent({ name: 'PassthroughWorkflowVizOverlay' })
    expect(shell.attributes('data-session-id') ?? shell.vm.$attrs['session-id']).toBe(SID)
    expect(wrapper.find('[data-testid="wf-next-detail"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-detail-name"]').text()).toBe('flow-a')
    wrapper.unmount()
  })

  it('关闭态 DOM 零痕迹（v-if 全量挂卸——像素对比层基线安全）', () => {
    const wrapper = mount(WorkflowVizOverlayHost)
    expect(wrapper.find('[data-testid="overlay-root"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('D10 fallback：壳树抛错 → 关 overlay（core 同步清空 workspace）；重开即重试（Guard epoch 重挂）', async () => {
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])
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
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])
    const wrapper = mount(WorkflowVizOverlayHost)

    openSchedulerTab(SID)
    await flushPromises()
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(true)
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(getWorkspaceState().sessionId).toBe(SID)

    await wrapper.find('[data-testid="overlay-l1-workflow"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-next-list"]').exists()).toBe(true)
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
    await seedRecords([makeRunView({ runId: 'wf-1', workflowName: 'flow-a' })])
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
