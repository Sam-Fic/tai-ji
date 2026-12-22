/**
 * workflow-viz overlay 派生视图测试（容器扩展点统一 §6.8/§7.3/§11.1-2，U7——三视角）。
 *
 * - 构建者（白盒）：标签条分段派生（tab 位映射 / 序 / openableWithoutData / browser 排除 /
 *   插件不进条）与壳承载 kind 集（core/domain/overlay content-slots 单点；派生源 =
 *   builtinOverlayTypeViews(OVERLAY_REGISTRY)，§6.1 内置项不经声明通道）；
 * - 使用者（黑盒 DOM）：标签条分段渲染、§6.15 openableWithoutData 数据驱动禁用（runs 无
 *   run 灰置不上抛 / scheduler·canvas 恒可进）、段集外 tab 值零渲染（无 v-else 兜底）、
 *   §11.1-2 级联判据经 renderer 编排对插件内容同样生效（删归属关 / 删其他不关）；
 * - 观察者（形态）：Host 插件内容承载位（§6.8 独立浮层内容——不进 workflow 壳标签条，
 *   独立 OverlayShell + plugin pane 在场）。
 *
 * mock 策略比照 workflow-viz-overlay-host.test.ts（RPC 域 / i18n / 面板与托盘组件边界）。
 *
 * 本文件同时承载 run-model-thinking 派生函数族测试（自 model/__tests__/run-model-thinking.test.ts
 * 并簇——非挂载型逻辑测试留守默认档，并入既有 junit 文件控制默认档文件数）：
 * authoritativeCallOf / memberRunIdOf / runModelDisplayOf 四分支 / runThinkingStateOf /
 * thinkingLevelMapOf / getDisplayLabel on-off 体系 / thinkingLevelForModelSwitch 档位同步 /n * selectModel·selectThinking 载荷与单飞锁。该段 getDisplayLabel 需真实 zh-CN 文案（非 key
 * 直通），经 ZH_CN_LOCALE_KEY 注入词典自建 t（与 vitest-i18n-setup 同源语义）；@/api 在
 * 既有 actual-spread 工厂上扩 subagent.setModel spy 与 config 中性桩。
 *
 * 文件第二并簇段 = RunModelControls mock 型组件测试（自 model/__tests__/run-model-controls.test.ts
 * 并簇——挂载型呈现契约随既有文件走，控制默认档 junit 文件数）：模型触发器四态 / 模型弹层
 * ModelPickerPanel 全 props 复用与 click 载荷转发 / 思考触发器与档位弹层呈现。该段经 hoisted
 * 钩子只把 useRunModelThinking 换成 mock 编排（其余导出保持 actual——派生段真实消费不受影响，
 * afterEach 复位），弹层 Content 以常显 stub 渲染（弹层开合互斥属编排层，不在此测）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/panel/workflow-viz-overlay-derivation.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi, inject } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, defineComponent, h, ref, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { bindDrawerSessionId, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import { OVERLAY_REGISTRY } from '@taiji/core/domain/drawer'
import { openOverlayContent, closeOverlay, getOverlayControlState, openOverlayWorkspace, getWorkspaceState, beginModelSwitch, beginThinkingSwitch, resetWorkspace } from '@taiji/core/domain/overlay'
import WorkflowVizOverlay from '../../components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue'
import WorkflowVizOverlayHost from '../../components/panel/workflow-viz/overlay/WorkflowVizOverlayHost.vue'
import {
  deriveOverlayHostedKinds,
  deriveOverlayTabSegments,
} from '@taiji/core/domain/overlay'
import { closeWorkflowVizOverlayForSession } from '../../components/panel/workflow-viz/overlay/workflow-viz-overlay'
import { useWorkflowStore } from '@/stores/workflow'
import { usePanelStore } from '@/stores/panel'
import type { ModelInfo, ProviderId, ProviderInfo, WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import type { SubagentModelDisplayState } from '@/composables/features/subagent/useSubagentModel'
import { __testing as subagentModelTesting } from '@/composables/features/subagent/useSubagentModel'
import {
  authoritativeCallOf,
  memberRunIdOf,
  runModelDisplayOf,
  runThinkingStateOf,
  thinkingLevelForModelSwitch,
  thinkingLevelMapOf,
  useRunModelThinking,
} from '../../components/panel/workflow-viz/overlay/model/run-model-thinking'
import { availableThinkingLevelOptions, getDisplayLabel, THINKING_LEVELS, type ThinkingLevelOption } from '@/components/panel/thinking-levels'
import RunModelControls from '../../components/panel/workflow-viz/overlay/model/RunModelControls.vue'
import ModelPickerPanel, { type ModelPickerGroup } from '@/components/panel/ModelPickerPanel.vue'
import { ZH_CN_LOCALE_KEY } from '../locale-inject-key'
import * as sessionApi from '@taiji/core/transport/api/domains/session'

// ── mock：RPC 域 + @/api 门面回指（host 测试同款——setupFiles 真连 ws 防线）─────────

// run-model-thinking 段共享面（vi.hoisted——@/api mock 工厂内引用）：
// setModelMock = selectModel/selectThinking 载荷断言 + 手动挂起控制；sessionWorkflows =
// loadWorkflows 写分区的注入点（该段 beforeEach 换 mockResolvedValue 指向）。
const setModelMock = vi.hoisted(() => vi.fn())
const sessionWorkflows = vi.hoisted(
  () => [] as import('@taiji/shared').WorkflowRunRecord[],
)
// run-model-controls 段的编排层替换钩子（null = 真实 composable，派生段默认态）。
// vi.mock 工厂按此开关分流——mock 型组件测试置入桩值，afterEach 复位保证互不渗漏。
const orchControls = vi.hoisted(() => ({
  useRunModelThinking: null as null | ((args: { runId: () => string; sessionId: () => string }) => unknown),
}))
vi.mock('../../components/panel/workflow-viz/overlay/model/run-model-thinking', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/panel/workflow-viz/overlay/model/run-model-thinking')>()
  return {
    ...actual,
    useRunModelThinking: (args: Parameters<typeof actual.useRunModelThinking>[0]) =>
      orchControls.useRunModelThinking ? orchControls.useRunModelThinking(args) : actual.useRunModelThinking(args),
  }
})

vi.mock('@taiji/core/transport/api/domains/session', () => ({
  getWorkflows: vi.fn(),
  getWorkflowRunEvents: vi.fn(),
  getWorkflowDag: vi.fn(),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  // subagent.setModel / config 为 run-model-thinking 段需求：setModel 换 spy（载荷断言），
  // config 换中性桩（model-picker-data 的 ensureRouteViewWired 依赖）；其余消费方拿 actual。
  return {
    ...actual,
    session,
    subagent: { setModel: setModelMock },
    config: { getRouteView: async () => ({ cards: [] }), onRouteView: () => {} },
  }
})

// ── mock：i18n（Host/壳消费 useI18n；key 直通形态断言）───────────────────────────

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string) => key,
      locale: { value: 'zh-CN' },
    }),
  }
})

// ── mock：组件边界（壳/Host 的 slot 与旁挂件——本文件只观测派生消费形态）──────────

vi.mock('@/components/panel/ModelSelectPopover.vue', () => ({
  default: defineComponent({
    name: 'ModelSelectPopoverStub',
    props: { selected: { type: String, default: '' }, switching: { type: Boolean, default: false } },
    emits: ['select'],
    setup(_, { emit, slots }) {
      return () => h('div', { 'data-testid': 'model-select-stub', onClick: () => emit('select', {}) }, slots.trigger?.())
    },
  }),
}))
vi.mock('@/components/ui/popover', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Popover: defineComponent({
      name: 'PopoverStub',
      setup(_, { slots }) {
        return () => h('div', slots.default?.())
      },
    }),
    PopoverTrigger: defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h('button', attrs, slots.default?.())
      },
    }),
    // Content 常显（run-model-controls 段弹层呈现契约需要；开合互斥属编排层不在此测）
    PopoverContent: defineComponent({
      name: 'PopoverContentStub',
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h('div', attrs, slots.default?.())
      },
    }),
  }
})
vi.mock('@/components/panel/BrowserOverlay.vue', () => ({
  default: { name: 'BrowserOverlayStub', template: '<div />' },
}))
vi.mock('../../components/panel/workflow-viz/overlay/run/WorkflowInstancePage.vue', () => ({
  default: { name: 'WorkflowInstancePageStub', props: ['sessionId', 'runId'], template: '<div data-testid="workflow-instance-page-stub" />' },
}))
// useSubagentModel 不 mock（真实实现）：selectModel/selectThinking 的 RPC 目标 =
// api.subagent.setModel（@/api mock 的 setModelMock 承接载荷断言）；memberDisplayOf 读
// 本地 registry（无 RPC）。派生段与 run-model-thinking 段共享同一真实实例。

// ── 测试数据 ──────────────────────────────────────────────────────────────────

const SID = 's-main'

function makeRun(runId: string, overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    runId,
    scriptName: 'flow-a',
    slug: 'flow-a-7f3a',
    status: 'running',
    startedAt: '2026-10-02T00:00:00Z',
    agentCalls: [],
    stateFilePath: '',
    ...overrides,
  }
}

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  const sidRef = ref<string | null>(SID)
  bindDrawerSessionId(sidRef)
  _resetDrawerForTest()
  closeOverlay()
  const panel = usePanelStore()
  panel.loadSession(panel.layout.id, SID)
})

// ── 构建者（白盒）：派生函数 ─────────────────────────────────────────────────

describe('标签条分段派生（§7.3 浮层标签条行：内置内容视图 → 段集）', () => {
  it('四段齐备且 tab 位映射正确：workflow→runs、scheduler、canvas、artifact；序 = OVERLAY_REGISTRY 派生序', () => {
    const segments = deriveOverlayTabSegments()
    expect(segments.map((s) => s.value)).toEqual(['runs', 'scheduler', 'canvas', 'artifact'])
    expect(segments.map((s) => s.kind)).toEqual(['workflow', 'scheduler', 'canvas', 'artifact'])
  })

  it('browser 段不派生（BrowserOverlay 专属壳承载，§7.4 两壳互斥）；元数据来自注册表条目（labelKey/icon 直投）', () => {
    const segments = deriveOverlayTabSegments()
    expect(segments.map((s) => s.value)).not.toContain('browser')
    // 元数据直投自 builtinOverlayTypeViews 产出（workflow 条目 icon='workflow'，registry 单测对账）
    const runs = segments.find((s) => s.value === 'runs')
    expect(runs?.icon).toBe('workflow')
    expect(runs?.labelKey).toBe('panel.workflowViz.overlayTitle')
  })

  it('§6.15 openableWithoutData（overlay 重构）：workflow 段改 true（有列表页，空数据可开），scheduler/canvas 为 true', () => {
    const segments = deriveOverlayTabSegments()
    expect(segments.find((s) => s.value === 'runs')?.openableWithoutData).toBe(true)
    expect(segments.find((s) => s.value === 'scheduler')?.openableWithoutData).toBe(true)
    expect(segments.find((s) => s.value === 'canvas')?.openableWithoutData).toBe(true)
  })

  it('派生段数与 OVERLAY_REGISTRY 内置条目数对账（浮层条目 5 员——4 段 + browser 专属壳排除）', () => {
    expect(OVERLAY_REGISTRY).toHaveLength(5)
    expect(deriveOverlayTabSegments()).toHaveLength(4)
  })

  it('壳承载 kind 集合（Host「是否打开」判定派生源）：内置四类在场，browser 与 plugin 排除', () => {
    const hosted = deriveOverlayHostedKinds()
    expect([...hosted].sort()).toEqual(['artifact', 'canvas', 'scheduler', 'workflow'])
  })
})

// ── 使用者（黑盒 DOM）：壳消费派生 ────────────────────────────────────────────

describe('壳标签条渲染消费派生段（黑盒 DOM）', () => {
  function mountOverlay() {
    return mount(WorkflowVizOverlay, { props: { open: true, sessionId: SID } })
  }

  it('标签条三段由派生段集渲染：workflow 选中、scheduler/canvas 未选中（aria-selected 形态）', () => {
    const wrapper = mountOverlay()
    expect(wrapper.find('[data-testid="overlay-l1-tablist"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-l1-workflow"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.find('[data-testid="overlay-l1-scheduler"]').attributes('aria-selected')).toBe('false')
    expect(wrapper.find('[data-testid="overlay-l1-canvas"]').attributes('aria-selected')).toBe('false')
    wrapper.unmount()
  })

  it('§6.15 数据驱动放行（overlay 重构）：无 run 时 workflow 段不灰置（列表页形态），点击切换 L1（core workspace 转移）', async () => {
    const wrapper = mountOverlay()
    const workflowTab = wrapper.find('[data-testid="overlay-l1-workflow"]')
    expect(workflowTab.attributes('disabled')).toBeUndefined()
    await workflowTab.trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="overlay-l1-workflow"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.find('[data-testid="workflow-list"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('§6.15 数据驱动放行：run 在场 → runs 可点上抛（数据就绪即开，判据来自派生字段非硬编码段名）', async () => {
    const sessionApi = await import('@taiji/core/transport/api/domains/session')
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: [makeRun('wf-1')] })
    await useWorkflowStore().loadWorkflows(SID)
    const wrapper = mountOverlay()
    expect(wrapper.find('[data-testid="overlay-l1-workflow"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('§6.15 openableWithoutData=true 段恒可进：无 run 时 scheduler/canvas 点击切换 L1', async () => {
    const wrapper = mountOverlay()
    await wrapper.find('[data-testid="overlay-l1-scheduler"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="overlay-l1-scheduler"]').attributes('aria-selected')).toBe('true')
    await wrapper.find('[data-testid="overlay-l1-canvas"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="overlay-l1-canvas"]').attributes('aria-selected')).toBe('true')
    wrapper.unmount()
  })

  it('段集外 tab 值零渲染（§7.3 无 v-else 兜底）：标题段与内容 pane 的段外值结构性零渲染——L1 aria-controls 指向存在的视图容器', () => {
    const wrapper = mountOverlay()
    for (const seg of ['workflow', 'scheduler', 'canvas']) {
      expect(wrapper.find(`[data-testid="overlay-l1-${seg}"]`).attributes('aria-controls')).toBe(`overlay-view-${seg}`)
      expect(wrapper.find(`#overlay-view-${seg}`).exists()).toBe(true)
    }
    wrapper.unmount()
  })

  it('派生段标题与内容 pane 的 testid 锚点保持（scheduler/canvas 段——e2e 与既有单测共享锚点）', async () => {
    const wrapper = mountOverlay()
    await wrapper.find('[data-testid="overlay-l1-scheduler"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="scheduler-pane-title"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(true)

    await wrapper.find('[data-testid="overlay-l1-canvas"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="canvas-list"]').exists()).toBe(true)
    wrapper.unmount()
  })
})

// ── §11.1-2 级联（renderer 编排消费统一判据）+ Host 插件承载位（观察者形态）────────

describe('级联判据统一 payload.sessionId（renderer 编排 closeWorkflowVizOverlayForSession）', () => {
  it('§11.1-2 插件内容：删归属会话 → 浮层关闭；删其他会话 → 不关闭（kind 不参与）', () => {
    openOverlayContent('my-plugin.panel', SID)
    expect(getOverlayControlState().isOpen).toBe(true)

    closeWorkflowVizOverlayForSession('s-other')
    expect(getOverlayControlState().isOpen, '删其他会话浮层不动').toBe(true)
    expect(getOverlayControlState().current).toEqual({ kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: SID } })

    closeWorkflowVizOverlayForSession(SID)
    expect(getOverlayControlState().isOpen, '删归属会话浮层关闭').toBe(false)
    expect(getOverlayControlState().current).toBeNull()
  })

  it('workspace 内容（overlay 重构现行写入面）：删归属会话 → 关闭且 workspace 清空；删其他会话 → 不关闭（workspace.sessionId 判据）', () => {
    openOverlayWorkspace(SID, { kind: 'workflow', runId: 'wf-1' })
    expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: SID } })

    closeWorkflowVizOverlayForSession('s-other')
    expect(getOverlayControlState().isOpen, '删其他会话浮层不动').toBe(true)
    expect(getWorkspaceState().sessionId, 'workspace 归属不变').toBe(SID)

    closeWorkflowVizOverlayForSession(SID)
    expect(getOverlayControlState().isOpen, '删归属会话浮层关闭').toBe(false)
    expect(getWorkspaceState().sessionId, 'workspace 随关闭清空').toBe('')
  })
})

describe('Host 插件内容承载位（§6.8 独立浮层内容，观察者形态）', () => {
  it('plugin 内容打开：独立 OverlayShell 在场（plugin pane）——workflow 壳（runs body）不同时在场', async () => {
    const wrapper = mount(WorkflowVizOverlayHost)
    openOverlayContent('my-plugin.panel', SID)
    await flushPromises()

    expect(wrapper.find('[data-testid="wfvz-overlay-plugin-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="overlay-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="scheduler-pane"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('plugin 内容关闭：承载位 DOM 零痕迹（壳 v-if 全量挂卸——像素对比层基线安全）', async () => {
    const wrapper = mount(WorkflowVizOverlayHost)
    openOverlayContent('my-plugin.panel', SID)
    await flushPromises()
    expect(wrapper.find('[data-testid="wfvz-overlay-plugin-pane"]').exists()).toBe(true)

    closeOverlay()
    await flushPromises()
    expect(wrapper.find('[data-testid="wfvz-overlay-plugin-pane"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="wfvz-overlay"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('workflow 内容打开：plugin 承载位不在场（两壳互斥——kind 判定互斥）', async () => {
    const sessionApi = await import('@taiji/core/transport/api/domains/session')
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: [makeRun('wf-1')] })
    await useWorkflowStore().loadWorkflows(SID)

    const wrapper = mount(WorkflowVizOverlayHost)
    const { openWorkflowVizOverlay } = await import('../../components/panel/workflow-viz/overlay/workflow-viz-overlay')
    openWorkflowVizOverlay(SID, 'wf-1')
    await flushPromises()

    expect(wrapper.find('[data-testid="overlay-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wfvz-overlay-plugin-pane"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

// ── run-model-thinking 派生函数族（自 model/__tests__/run-model-thinking.test.ts 并簇）──
//
// 覆盖（spec-v2 §4.7/§4.8 显示态语义）：
// - authoritativeCallOf：首个非 pending 权威成员 / 全 pending 取首个 / 无成员 undefined；
// - memberRunIdOf：memberSubagentId > sessionId > call 序号串 优先序；
// - runModelDisplayOf：四分支 + canonicalizeModelRef 清单行归一；
// - runThinkingStateOf：档位回执优先 / 覆盖意图兜底 / 无事实不虚构 + 选项集归一；
// - thinkingLevelMapOf：provider/models 能力表直查；
// - getDisplayLabel on/off 体系（真实 zh-CN 文案——词典 t，见上方 mock 区说明）；
// - thinkingLevelForModelSwitch：切模型档位同步裁决（G8/F11 / 验收 B10 真源）；
// - selectModel / selectThinking 载荷与单飞锁（P-B3）。

// ── 测试素材 ─────────────────────────────────────────────────────────────

/** 最小 run 记录（仅本段消费的字段实装，其余字段与本段无关）。 */
function runOf(
  agentCalls: Partial<WorkflowAgentCall>[],
  status: WorkflowRunRecord['status'] = 'running',
): WorkflowRunRecord {
  return {
    runId: 'wf-1',
    scriptName: 'demo-script',
    status,
    agentCalls: agentCalls as WorkflowAgentCall[],
    stateFilePath: '',
  } as WorkflowRunRecord
}

/** 成员回执态注册表 stub（键格式与 useSubagentModel.subagentMemberDisplayKey 对齐）。 */
function memberRegistryOf(
  entries: Array<[memberRunId: string, state: SubagentModelDisplayState]>,
): (runId: string, memberRunId: string) => SubagentModelDisplayState | undefined {
  const map = new Map(entries)
  return (_runId, memberRunId) => map.get(memberRunId)
}

// getDisplayLabel 段需真实 zh-CN 文案：文件级 vue-i18n mock 是 key 直通（派生段形态
// 断言依赖），经 ZH_CN_LOCALE_KEY 注入词典自建 t（与 vitest-i18n-setup 同源语义，
// 未命中 key 直通；注入缺失时直通退化会让文案断言红——fail-visible，不假绿）。
const zhCNLocale = inject(ZH_CN_LOCALE_KEY)
const localeT = (key: string): string => {
  let obj: unknown = zhCNLocale
  for (const p of key.split('.')) {
    if (obj == null || typeof obj !== 'object') return key
    obj = (obj as Record<string, unknown>)[p]
  }
  return typeof obj === 'string' ? obj.replace(/\{\s*'@'\s*\}/g, '@') : key
}

// ── 权威成员与成员键 ─────────────────────────────────────────────────────

describe('authoritativeCallOf / memberRunIdOf', () => {
  it('首个非 pending 成员为权威（首 pending 被跳过）', () => {
    const run = runOf([
      { id: 0, agent: 'a', status: 'pending', model: 'p/pending' },
      { id: 1, agent: 'b', status: 'running', model: 'p/second' },
      { id: 2, agent: 'c', status: 'done', model: 'p/third' },
    ])
    expect(authoritativeCallOf(run)?.model).toBe('p/second')
  })

  it('全 pending 取首个成员（run 刚创建态）', () => {
    const run = runOf([
      { id: 0, agent: 'a', status: 'pending', model: 'p/first' },
      { id: 1, agent: 'b', status: 'pending', model: 'p/second' },
    ])
    expect(authoritativeCallOf(run)?.model).toBe('p/first')
  })

  it('无成员 = undefined（label 未就绪态）', () => {
    expect(authoritativeCallOf(runOf([]))).toBeUndefined()
  })

  it('memberRunIdOf 优先序：memberSubagentId > sessionId > String(id)', () => {
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running', memberSubagentId: 'rec-1', sessionId: 'sid-9' } as WorkflowAgentCall)).toBe('rec-1')
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running', sessionId: 'sid-9' } as WorkflowAgentCall)).toBe('sid-9')
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running' } as WorkflowAgentCall)).toBe('3')
  })
})

// ── 模型显示态四分支 ─────────────────────────────────────────────────────

describe('runModelDisplayOf 四分支', () => {
  it('run 未就绪 → label undefined + 无 badge', () => {
    expect(runModelDisplayOf(null, () => undefined, [])).toEqual({ label: undefined, overridden: false })
  })

  it('① 回执生效值在场 → 显示生效值（同族替换时 ≠ 覆盖意图，如实显示）', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'p/stamped', memberSubagentId: 'm-0' }])
    const members = memberRegistryOf([['m-0', { effectiveModel: 'pi/effective', overrideIntent: 'other/intent' }]])
    const display = runModelDisplayOf(run, members, [])
    expect(display.label).toBe('pi/effective')
    expect(display.overridden).toBe(true)
  })

  it('② 已记账型回执 → 显示覆盖意图 + badge', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'pending', model: 'p/stamped', memberSubagentId: 'm-0' }])
    const members = memberRegistryOf([['m-0', { overrideIntent: 'ov/intent' }]])
    const display = runModelDisplayOf(run, members, [])
    expect(display.label).toBe('ov/intent')
    expect(display.overridden).toBe(true)
  })

  it('④ 分叉态重载（回执缺席 + running + recentEffectiveModel）→ 最近生效值承接', () => {
    const run = runOf([
      {
        id: 0,
        agent: 'a',
        status: 'running',
        model: 'p/stamped',
        recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
      },
    ])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('pi/recent')
    expect(display.overridden).toBe(false)
  })

  it('④ 门控：非 running 成员不吃 recentEffectiveModel → 落覆盖状态载荷（②\'）', () => {
    const run = runOf([
      {
        id: 0,
        agent: 'a',
        status: 'done',
        model: 'p/stamped',
        modelOverride: { model: 'ov/from-payload' },
        recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
      },
    ])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('ov/from-payload')
    expect(display.overridden).toBe(true)
  })

  it('兜底盖章值（从未切换 → 现状语义）', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'p/stamped' }])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('p/stamped')
    expect(display.overridden).toBe(false)
  })

  it('canonicalizeModelRef：引擎目录拼写按清单行归一到 pi 行原生 id', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'provider/GLM-5.3-Flash' }])
    const models = [
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', providerId: 'provider', providerName: 'Provider A' },
    ] as ModelInfo[]
    const display = runModelDisplayOf(run, () => undefined, models)
    expect(display.label).toBe('provider/glm-5.3-flash')
  })

  it('无成员 run → label 未就绪（undefined，无 badge）', () => {
    expect(runModelDisplayOf(runOf([]), () => undefined, [])).toEqual({ label: undefined, overridden: false })
  })
})

// ── 思考显示态 ───────────────────────────────────────────────────────

describe('runThinkingStateOf', () => {
  it('回执生效档位优先，value 经 map 反查出 UI key（xhigh → max）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'running' } as WorkflowAgentCall,
      { effectiveModel: 'p/m', overrideIntent: 'p/m', thinkingLevel: 'xhigh' },
      { off: 'off', max: 'xhigh' },
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    )
    expect(state.value).toBe('xhigh')
    expect(state.key).toBe('max')
  })

  it('回执缺档位 → 覆盖意图档位兜底（modelOverride.thinkingLevel）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'done', modelOverride: { model: 'p/m', thinkingLevel: 'high' } } as WorkflowAgentCall,
      { overrideIntent: 'p/m' },
      undefined,
      undefined,
    )
    expect(state.value).toBe('high')
    expect(state.key).toBe('high')
  })

  it('无任何事实 → value/key 双 undefined（UI 显示 placeholder，不虚构档位）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'running' } as WorkflowAgentCall,
      undefined,
      undefined,
      undefined,
    )
    expect(state.value).toBeUndefined()
    expect(state.key).toBeUndefined()
  })

  it('选项集归一：supportedLevels 缺失 → 默认五档 off..high', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, undefined)
    expect(state.options.map((o) => o.level)).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
  })

  it('选项集归一：非法值过滤 + 恒含 off + 按 pi 全序', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, ['max', 'bogus', 'high', 'off'])
    expect(state.options.map((o) => o.level)).toEqual(['off', 'high', 'max'])
  })

  it('选项集归一：7 档全序（off..max，勿改序）', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, [
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(state.options.map((o) => o.level)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })
})

describe('thinkingLevelMapOf', () => {
  const providers = [
    {
      id: 'provider-a',
      models: [{ id: 'model-a', thinkingLevelMap: { off: 'off', max: 'xhigh' } }, { id: 'model-b' }],
    },
    { id: 'provider-b', models: [] },
  ] as unknown as ProviderInfo[]

  it('provider/model 直查命中 thinkingLevelMap', () => {
    expect(thinkingLevelMapOf('provider-a/model-a', providers)).toEqual({ off: 'off', max: 'xhigh' })
  })

  it('模型无 map / provider 不在表 / 裸 id（无 /）→ undefined', () => {
    expect(thinkingLevelMapOf('provider-a/model-b', providers)).toBeUndefined()
    expect(thinkingLevelMapOf('provider-z/model-a', providers)).toBeUndefined()
    expect(thinkingLevelMapOf('bare-model-id', providers)).toBeUndefined()
    expect(thinkingLevelMapOf(undefined, providers)).toBeUndefined()
  })
})

// ── on/off 体系显示（getDisplayLabel 单点） ──────────────────────────

describe('getDisplayLabel on/off 体系', () => {
  it('on/off 体系（map 仅 off+high）high 显示「开」', () => {
    expect(getDisplayLabel('high', { off: 'off', high: 'xhigh' }, localeT)).toBe('开')
  })

  it('非 on/off 体系 high 显示「高」', () => {
    expect(getDisplayLabel('high', { off: 'off', low: 'low', high: 'xhigh' }, localeT)).toBe('高')
    expect(getDisplayLabel('high', undefined, localeT)).toBe('高')
  })
})

// ── 切模型档位同步裁决（thinkingLevelForModelSwitch，G8/F11 / 验收 B10 真源）───

describe('thinkingLevelForModelSwitch', () => {
  const FIVE = ['off', 'minimal', 'low', 'medium', 'high']
  const SEVEN = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

  it('同体系保留当前档', () => {
    expect(thinkingLevelForModelSwitch(FIVE, 'medium', FIVE)).toBe('medium')
  })

  it('同体系（归一后等集的异序输入）保留', () => {
    expect(thinkingLevelForModelSwitch(['high', 'off', 'low', 'medium', 'minimal'], 'low', FIVE)).toBe('low')
  })

  it('同体系但当前档不在目标可用集 → 回落最高可用档', () => {
    // 当前档 'max' 不在归一五档（与目标等集）——显示态漂移自愈路径
    expect(thinkingLevelForModelSwitch(FIVE, 'max', FIVE)).toBe('high')
  })

  it('跨体系重置最高可用档（7→5 取 high、5→7 取 max）', () => {
    expect(thinkingLevelForModelSwitch(SEVEN, 'max', FIVE)).toBe('high')
    expect(thinkingLevelForModelSwitch(FIVE, 'high', SEVEN)).toBe('max')
  })

  it('当前档无事实（undefined）→ 目标最高可用档', () => {
    expect(thinkingLevelForModelSwitch(FIVE, undefined, FIVE)).toBe('high')
  })

  it('目标 supportedLevels 缺失 → 归一默认五档参与判定', () => {
    // 同体系（默认五档等集）保留可用档
    expect(thinkingLevelForModelSwitch(FIVE, 'medium', undefined)).toBe('medium')
    // 7 档 → 缺省（默认五档）跨体系重置
    expect(thinkingLevelForModelSwitch(SEVEN, 'max', undefined)).toBe('high')
  })
})

// ── composable 编排（selectModel / selectThinking 载荷与单飞锁）──────────────

/** providers fixture：model-a/b 7 档体系（max→xhigh 映射）、model-c 5 档、model-d 无能力表。 */
const SEVEN_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const FIVE_LEVELS = ['off', 'minimal', 'low', 'medium', 'high']
const SEVEN_MAP = {
  off: 'off',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
}
const FIVE_MAP = { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }

const providersFixture = [
  {
    id: 'provider-a',
    name: 'Provider A',
    enabled: true,
    models: [
      { id: 'model-a', supportedLevels: SEVEN_LEVELS, thinkingLevelMap: SEVEN_MAP },
      { id: 'model-b', supportedLevels: SEVEN_LEVELS, thinkingLevelMap: SEVEN_MAP },
      { id: 'model-c', supportedLevels: FIVE_LEVELS, thinkingLevelMap: FIVE_MAP },
      { id: 'model-d', thinkingLevelMap: undefined },
    ],
  },
] as unknown as ProviderInfo[]

const modelsFixture = [
  { id: 'model-a', name: 'Model A', providerId: 'provider-a' },
  { id: 'model-b', name: 'Model B', providerId: 'provider-a' },
  { id: 'model-c', name: 'Model C', providerId: 'provider-a' },
  { id: 'model-d', name: 'Model D', providerId: 'provider-a' },
] as ModelInfo[]

/** 手动挂起门（selectModel/selectThinking 的 await 控制点）。 */
function deferred(): { promise: Promise<unknown>; resolve: (v: unknown) => void } {
  let resolve!: (v: unknown) => void
  const promise = new Promise<unknown>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** composable 级用例装配：pinia + 独立 settingsStore + providers/models 注入 + 锁清场。 */
function setupHarness(): void {
  setActivePinia(createPinia())
  provideSettingsStore(createSettingsStore())
  const settings = getSettingsStore()
  settings.providers.value = providersFixture
  settings.models.value = modelsFixture
  resetWorkspace('')
  subagentModelTesting.resetSubagentModelDisplayForTests()
  setModelMock.mockReset()
  setModelMock.mockResolvedValue({ members: [], failures: [] })
}

describe('selectModel 载荷（G8/F11 档位同步随载荷下发）', () => {
  beforeEach(setupHarness)

  function runWithOverride(model: string, thinkingLevel: string): WorkflowRunRecord {
    return runOf([{ id: 0, agent: 'a', status: 'running', model, modelOverride: { model, thinkingLevel } }])
  }

  it('同体系切模型保留当前档并随载荷映射（max → xhigh）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    // 权威成员盖章档 max（当前 7 档体系）——同 model-b（同 7 档体系）应保留 max 档
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: sessionWorkflows, found: true })
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-b', providerId: 'provider-a' as ProviderId })

    expect(setModelMock).toHaveBeenCalledTimes(1)
    expect(setModelMock.mock.calls[0]?.[0]).toEqual({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-b',
      thinkingLevel: 'xhigh',
    })
  })

  it('跨体系切模型重置目标最高可用档（7 档 max → 5 档 high）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: sessionWorkflows, found: true })
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-c', providerId: 'provider-a' as ProviderId })

    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-c',
      thinkingLevel: 'high',
    })
  })

  it('能力表缺失的目标模型按默认五档裁决（跨体系 → high）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: sessionWorkflows, found: true })
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-d', providerId: 'provider-a' as ProviderId })

    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      modelId: 'model-d',
      thinkingLevel: 'high',
    })
  })
})

describe('单飞锁 runId 捕获（P-B3：await 期间切 run 不串锁）', () => {
  beforeEach(setupHarness)

  it('selectModel：run-1 挂起时切 run-2 再发切换，run-1 回执只解 run-1 锁', async () => {
    const currentRunId = ref('wf-1')
    const ctrl = useRunModelThinking({ runId: () => currentRunId.value, sessionId: () => 'sess-1' })
    const gate = deferred()
    setModelMock.mockImplementationOnce(() => gate.promise)

    const switching = ctrl.selectModel({ id: 'model-b', providerId: 'provider-a' as ProviderId })
    await nextTick()

    // 挂起中用户切到 run-2 tab（组件实例复用，getter 跟随新 props）并在 run-2 发起切换
    currentRunId.value = 'wf-2'
    beginModelSwitch('wf-2')
    expect(getWorkspaceState().modelSwitchingByRun['wf-1']).toBe(true)

    gate.resolve({ members: [], failures: [] })
    await switching

    // run-1 的 finally 只解 run-1；run-2 的在途锁不被误解（旧实现重读 getter 会解错锁，
    // 同时 run-1 永久锁死）
    expect(getWorkspaceState().modelSwitchingByRun['wf-1']).toBe(false)
    expect(getWorkspaceState().modelSwitchingByRun['wf-2']).toBe(true)
    // RPC 目标 runId 也是入口捕获值，不随 props 漂移
    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({ runId: 'wf-1' })
  })

  it('selectThinking：同场景锁与载荷钉在原 run', async () => {
    sessionWorkflows.length = 0
    sessionWorkflows.push(runOf([{ id: 0, agent: 'a', status: 'running', model: 'provider-a/model-a' }]))
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: sessionWorkflows, found: true })
    await useWorkflowStore().loadWorkflows('sess-1')

    const currentRunId = ref('wf-1')
    const ctrl = useRunModelThinking({ runId: () => currentRunId.value, sessionId: () => 'sess-1' })
    const gate = deferred()
    setModelMock.mockImplementationOnce(() => gate.promise)
    const opt = availableThinkingLevelOptions(SEVEN_LEVELS).find((o) => o.level === 'medium')
    if (opt === undefined) throw new Error('fixture 缺 medium 档')

    const switching = ctrl.selectThinking(opt)
    await nextTick()

    currentRunId.value = 'wf-2'
    beginThinkingSwitch('wf-2')
    expect(getWorkspaceState().thinkingSwitchingByRun['wf-1']).toBe(true)

    gate.resolve({ members: [], failures: [] })
    await switching

    expect(getWorkspaceState().thinkingSwitchingByRun['wf-1']).toBe(false)
    expect(getWorkspaceState().thinkingSwitchingByRun['wf-2']).toBe(true)
    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-a',
      thinkingLevel: 'medium',
    })
  })
})

// ── RunModelControls mock 型组件测试（自 model/__tests__/run-model-controls.test.ts 并簇）──
// 组件定位 = 触发器/弹层呈现（显示态派生与切换编排全部在 useRunModelThinking——上方派生段
// 已覆盖）；本段 mock 编排层驱动组件，只测呈现契约与回调转发。mock 策略：编排返回值 =
// hoisted 可变状态（每用例 reset 重置）；弹层 Content 常显 stub（文件级 popover mock）；
// vue-i18n key 直通（文件级）；@lucide/vue 真实渲染（svg class lucide-<name-kebab>）。零 fs/进程/网络。

const orch = vi.hoisted(() => {
  return {
    modelDisplay: { label: undefined as string | undefined, overridden: false },
    thinking: {
      value: undefined as string | undefined,
      key: undefined as string | undefined,
      options: [] as Array<{ level: string; label: string; labelKey: string; en: string; available: boolean }>,
    },
    levelMap: undefined as Record<string, string | null> | undefined,
    modelSwitching: false,
    thinkingSwitching: false,
    terminal: false,
    modelOpen: false,
    thinkingOpen: false,
    hasAnyModel: true,
    pickerGroups: [] as ModelPickerGroup[],
    defaultModel: undefined as string | undefined,
    selectModel: vi.fn(),
    selectThinking: vi.fn(),
  }
})

function resetOrch(): void {
  orch.modelDisplay = { label: 'prov-a/model-x', overridden: false }
  orch.thinking = { value: 'high', key: 'high', options: defaultThinkingOptions() }
  orch.levelMap = { low: 'low', medium: 'medium', high: 'xhigh' }
  orch.modelSwitching = false
  orch.thinkingSwitching = false
  orch.terminal = false
  orch.modelOpen = false
  orch.thinkingOpen = false
  orch.hasAnyModel = true
  orch.pickerGroups = defaultPickerGroups()
  orch.defaultModel = undefined
  orch.selectModel = vi.fn()
  orch.selectThinking = vi.fn()
}

function defaultThinkingOptions(): ThinkingLevelOption[] {
  return THINKING_LEVELS.filter((o) => ['off', 'medium', 'high'].includes(o.level)).map((o) => ({ ...o }))
}

function defaultPickerGroups(): ModelPickerGroup[] {
  return [
    {
      provider: 'Provider A',
      providerId: 'prov-a' as ProviderId,
      models: [{ id: 'model-x', name: 'Model X' }, { id: 'model-z' }],
    },
    {
      provider: 'Provider B',
      providerId: 'prov-b' as ProviderId,
      models: [{ id: 'model-b', name: 'Model B' }],
    },
  ]
}

function mountControls() {
  return mount(RunModelControls, { props: { runId: 'wf-1', sessionId: 'sid-1' } })
}

describe('RunModelControls 呈现契约（mock 编排层驱动）', () => {
  beforeEach(() => {
    resetOrch()
    // 编排层换 mock（仅本 describe 生效；afterEach 复位保护上方真实 composable 用例）
    orchControls.useRunModelThinking = () => ({
      modelDisplay: computed(() => orch.modelDisplay),
      thinking: computed(() => orch.thinking),
      levelMap: computed(() => orch.levelMap),
      modelSwitching: computed(() => orch.modelSwitching),
      thinkingSwitching: computed(() => orch.thinkingSwitching),
      terminal: computed(() => orch.terminal),
      modelOpen: computed({
        get: () => orch.modelOpen,
        set: (v: boolean) => {
          orch.modelOpen = v
        },
      }),
      thinkingOpen: computed({
        get: () => orch.thinkingOpen,
        set: (v: boolean) => {
          orch.thinkingOpen = v
        },
      }),
      hasAnyModel: computed(() => orch.hasAnyModel),
      pickerGroups: computed(() => orch.pickerGroups),
      defaultModel: computed(() => orch.defaultModel),
      selectModel: orch.selectModel,
      selectThinking: orch.selectThinking,
    })
  })

  afterEach(() => {
    orchControls.useRunModelThinking = null
  })

  describe('模型触发器四态（spec §4.7）', () => {
    it('正常态：label 渲染 + 可点 + title=切换文案；无 badge / 无 spinner', () => {
      const wrapper = mountControls()
      const trigger = wrapper.find('[data-testid="model-trigger"]')
      expect(trigger.exists()).toBe(true)
      expect(trigger.attributes('disabled')).toBeUndefined()
      expect(trigger.attributes('title')).toBe('panel.modelSelect.switchModel')
      expect(trigger.text()).toContain('prov-a/model-x')
      expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(false)
      expect(wrapper.find('[data-testid="model-trigger-badge"]').exists()).toBe(false)
    })

    it('覆盖态：「用户覆盖中」badge 呈现（覆盖意图已受理）', () => {
      orch.modelDisplay = { label: 'prov-a/model-x', overridden: true }
      const wrapper = mountControls()
      const badge = wrapper.find('[data-testid="model-trigger-badge"]')
      expect(badge.exists()).toBe(true)
      expect(badge.text()).toBe('panel.sideDrawer.subagentOverrideBadge')
    })

    it('label 未就绪：placeholder 文案 + 面板选中态清空（selectedBare=\'\' / providerId undefined）', () => {
      orch.modelDisplay = { label: undefined, overridden: false }
      const wrapper = mountControls()
      const trigger = wrapper.find('[data-testid="model-trigger"]')
      expect(trigger.text()).toContain('panel.modelSelect.placeholder')

      const panel = wrapper.findComponent(ModelPickerPanel)
      expect(panel.props('modelValue')).toBe('')
      expect(panel.props('modelValueProviderId')).toBeUndefined()
    })

    it('switching 态：spinner 替代 label（per-run 单飞锁）+ 触发器 disabled', () => {
      orch.modelSwitching = true
      const wrapper = mountControls()
      const trigger = wrapper.find('[data-testid="model-trigger"]')
      expect(trigger.attributes('disabled')).toBeDefined()
      expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(true)
      expect(trigger.find('span.font-mono').exists()).toBe(false)
    })

    it('终局 run（done）：两触发器 disabled + title 注明终局（interrupted 非终局不落此态）', () => {
      orch.terminal = true
      const wrapper = mountControls()
      const modelTrigger = wrapper.find('[data-testid="model-trigger"]')
      expect(modelTrigger.attributes('disabled')).toBeDefined()
      expect(modelTrigger.attributes('title')).toBe('panel.workflowViz.modelTerminalTitle')
      const thinkingTrigger = wrapper.find('[data-testid="thinking-trigger"]')
      expect(thinkingTrigger.attributes('disabled')).toBeDefined()
      expect(thinkingTrigger.attributes('title')).toBe('panel.workflowViz.thinkingTerminalTitle')
    })
  })

  describe('模型弹层：ModelPickerPanel 全 props 复用 + click 选择转发', () => {
    it('props 复用契约：groups/选中双匹配/defaultModel/hasCandidates 直传；hoverSelect 显式 false（run 级 click 选择）', () => {
      orch.defaultModel = 'prov-b/model-b'
      const wrapper = mountControls()
      const panel = wrapper.findComponent(ModelPickerPanel)
      expect(panel.props('groups')).toEqual(defaultPickerGroups())
      expect(panel.props('modelValue')).toBe('model-x')
      expect(panel.props('modelValueProviderId')).toBe('prov-a')
      expect(panel.props('defaultModel')).toBe('prov-b/model-b')
      expect(panel.props('hasCandidates')).toBe(true)
      expect(panel.props('hoverSelect')).toBe(false)
    })

    it('点击面板模型行：selectModel 收到 { id, providerId } 载荷（provider 归属随组上行）', async () => {
      const wrapper = mountControls()
      await wrapper.find('[data-testid="model-picker-item-model-b"]').trigger('click')
      expect(orch.selectModel).toHaveBeenCalledTimes(1)
      expect(orch.selectModel).toHaveBeenCalledWith({ id: 'model-b', providerId: 'prov-b' })
    })

    it('hasAnyModel=false：hasCandidates 透传 false（面板自行呈现无候选空态）', () => {
      orch.hasAnyModel = false
      const wrapper = mountControls()
      expect(wrapper.findComponent(ModelPickerPanel).props('hasCandidates')).toBe(false)
    })
  })

  describe('思考触发器（spec §4.8）', () => {
    it('有档位事实：档位文案走 getDisplayLabel（普通体系 = labelKey 翻译）', () => {
      orch.thinking = { value: 'high', key: 'medium', options: defaultThinkingOptions() }
      const wrapper = mountControls()
      const mediumKey = THINKING_LEVELS.find((o) => o.level === 'medium')!.labelKey
      expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain(mediumKey)
    })

    it('on/off 体系：key=high 显示「开」（composable.thinkingLevel.on）', () => {
      orch.levelMap = { high: 'xhigh', off: 'off' }
      const wrapper = mountControls()
      expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain('composable.thinkingLevel.on')
    })

    it('无档位事实：placeholder 文案（UI 跟随事实，不虚构档位）', () => {
      orch.thinking = { value: undefined, key: undefined, options: defaultThinkingOptions() }
      const wrapper = mountControls()
      expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain('panel.thinkingLevel.placeholder')
    })

    it('switching 态：spinner 替代 brain 图标 + 触发器 disabled', () => {
      orch.thinkingSwitching = true
      const wrapper = mountControls()
      const trigger = wrapper.find('[data-testid="thinking-trigger"]')
      expect(trigger.attributes('disabled')).toBeDefined()
      expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(true)
      expect(trigger.find('svg.lucide-brain').exists()).toBe(false)
    })

    it('非 switching：brain 图标在场（--reasoning 色）', () => {
      const wrapper = mountControls()
      expect(wrapper.find('[data-testid="thinking-trigger"] svg.lucide-brain').exists()).toBe(true)
    })
  })

  describe('思考弹层：档位列表 + 选中对勾 + 生效时机脚注', () => {
    it('档位列表按 options 渲染；当前档行对勾可见（opacity-100）、他行隐藏（opacity-0）', () => {
      const wrapper = mountControls()
      const popover = wrapper.find('[data-testid="thinking-popover"]')
      const rows = popover.findAll('button')
      expect(rows.length).toBe(3)
      expect(popover.text()).toContain('composable.thinkingLevel.off')
      expect(popover.text()).toContain('composable.thinkingLevel.high')

      const checkOf = (row: ReturnType<typeof wrapper.find>) => row.find('svg.lucide-check')
      expect(checkOf(rows[2]).classes()).toContain('opacity-100') // key='high' → 第 3 行（off/medium/high 序）
      expect(checkOf(rows[0]).classes()).toContain('opacity-0')
      expect(checkOf(rows[1]).classes()).toContain('opacity-0')
    })

    it('点击档位行：selectThinking 收到该 option（click 选择，同档去重在编排层）', async () => {
      const wrapper = mountControls()
      const rows = wrapper.find('[data-testid="thinking-popover"]').findAll('button')
      await rows[0].trigger('click')
      expect(orch.selectThinking).toHaveBeenCalledTimes(1)
      const arg = orch.selectThinking.mock.calls[0][0] as ThinkingLevelOption
      expect(arg.level).toBe('off')
    })

    it('生效时机脚注呈现：run 级只进 override，不向在跑成员转发（spec §4.8 必须写明）', () => {
      const wrapper = mountControls()
      const note = wrapper.find('[data-testid="thinking-next-dispatch-note"]')
      expect(note.exists()).toBe(true)
      expect(note.text()).toBe('panel.workflowViz.thinkingNextDispatchNote')
    })
  })
})
