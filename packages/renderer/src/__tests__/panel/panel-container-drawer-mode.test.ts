/**
 * PanelContainer 集成测试 —— 单 panel + Drawer 壳路径（W4 drawer-shell-integration）。
 *
 * 迁移自旧 panel-container-drawer-mode.test.ts（SideDrawer stub → DrawerPanel 真实渲染）
 * + 旧 side-drawer.test.ts / SideDrawer.test.ts 的行为断言壳路径版（D6 triage：行为型迁移
 * 改写为壳路径断言，内部断言/mock spy 型删除）。
 *
 * 壳路径（mount PanelContainer，test-strategy 集成章节要求）：
 * - PanelContainer 渲染跨端共享容器 DrawerPanel（@taiji/ui/features/drawer，W3），
 *   断言 drawer-panel + drawer-content DOM 存在（AC9/AC12 壳层载体）；drawer-tab-* 全量
 *   tab 按钮断言收拢在「注册表契约」用例（右抽屉终态 8 成员，其余用例只断言被测 tab）
 * - drawerOpen=true：DrawerPanel 在 drawer-area wrapper 内挂载（feat-chat-flow-width 手写
 *   flex 布局，替换 reka-ui Splitter：无 drawer main 卡撑满、卡内内容列（对话流 + composer）
 *   限宽 2/3 居中（ui-signal-density D10 2026-10-06 修订 + 2026-10-14 用户修订 60%→2/3、
 *   比例分支摘除 720 cap；720px 下限后撑满）、
 *   有 drawer 双侧 width 动画、handle 拖动/键盘调整 + localStorage 持久化，见下方「动态宽度」describe）
 * - drawerOpen=false：DrawerPanel aside 卸载，drawer-area 收缩为 0%（width 动画承载者常驻）
 * - close 按钮关闭 → drawer 卸载（旧 side-drawer.test.ts 行为迁移；ESC 已随
 *   display-containers §6.7 W1 归栈序编排器，壳层 ESC 零动作有专属负向用例 +
 *   关闭后焦点回 composer 的焦点契约用例）
 * - 内容区 fallback：无面板 tab 不注入内容 → DrawerPanel 空态（drawer-widget-empty）
 *   （[P4 s5 drawer-widget-removal] 旧 widget 缓冲通路已删，由 PluginViewContainer 承接；
 *   browser 内容已迁浮层（display-containers §7.4），右抽屉无 browser tab）
 * - unread badge（AC-13）：chatStore 消息数增长 → header-extra slot 内 drawer-unread-badge
 *   出现并显示计数；关 drawer 清零
 *
 * 控制态经 core drawer 域直连（PanelContainer 自持 bindDrawerSessionId，不消费 useSideDrawer
 * 兼容层——C1）：测试同样直连 core（bindDrawerSessionId + openDrawerTab + _resetDrawerForTest）。
 * 静态依赖隔离：重面板（GitPanel/CommandDocPanel/BackgroundTaskDetailPanel/PlanDocsPanel/
 * BtwPanel/ToolCallDetailPanel——清单跟随 useDrawerContentDispatch 内置组件表的静态导入项，
 * 表项扩员须同步补 mock）与壳层组件（Panel/PanelHeader/ToastContainer/TraceInspector/SubagentTab/
 * SubagentTab）vi.mock 占位组件（import 期替换——global.stubs 只在渲染期替换，
 * import 期仍加载原模块触发 PanelContainer 整棵依赖图 transform，四个 PanelContainer 测试
 * 文件的用例时间合计被该 transform 主导；壳层组件零 DOM 断言，占位只保挂载点）。懒加载
 * DetailPane/TerminalView（PanelContainer 动态 import，不在静态图内）保留渲染期 stub。
 * DrawerPanel（@taiji/ui/features/drawer）真实渲染：drawer-panel/tab/空态断言与
 * header-extra slot 承接都在它身上。
 *
 * 容器扩展点统一 U6（抽屉改派生视图）：标签条数据源 = 容器位注册表派生视图（DrawerPanel
 * 经 core domain drawerTabViews()，直读 RIGHT_DRAWER_REGISTRY 已删）；内容分派 = 生效 tab
 * 的 renderer.kind 分派（host 走内置组件表 / view 走 ViewHost）。本文件「抽屉改派生视图」
 * describe 承接 §11.1-1 三条行为断言（新会话默认 = 内置默认项 / A→B→A 回切分区值不变 /
 * 插件卸载后正选中 tab 回退内置默认项——ADR-0049 per-session 分区范式不退化）与 host/view
 * 分派用例；插件声明经注册表单例 loadExternal 注入、afterEach clearForPlugin 清理隔离。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/panel-container-drawer-mode.test.ts（本文件登记在 domain-map.json panel 域，默认档被排除）
 */
import { describe, it, expect, beforeAll, beforeEach, vi, afterEach } from 'vitest'
import { mount, enableAutoUnmount } from '@vue/test-utils'
import { defineComponent, ref, computed, nextTick, reactive, h, provide, inject, type Component } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { usePanelStore, ROOT_PANEL_ID } from '@/stores/panel'
import {
  bindDrawerSessionId,
  openDrawerTab,
  setDrawerTab,
  setBackgroundTaskView,
  _resetDrawerForTest,
  effectiveDrawerTab,
  CONTAINER_REGISTRY,
  RIGHT_DRAWER_REGISTRY,
  BOTTOM_DRAWER_REGISTRY,
  OVERLAY_REGISTRY,
} from '@taiji/core/domain/drawer'
import { contentSlotRegistry, type ContentSlotDeclaration } from '@taiji/core/extension-host'
// drawer-tab 注册表契约：全量 tab 清单收拢在 helpers/drawer-tabs.ts（RightDrawerTab 运行时
// 派生视图，satisfies Record 双向防漂移），本文件的「注册表契约」用例是唯一全量断言处。其余
// 用例只断言被测 tab 自身按钮，不再各留子集循环。
import { L1_DRAWER_TABS } from '../helpers/drawer-tabs'
import { DRAWER_TAB_SWITCH_KEY } from '@/components/panel/model-popover-close'

// ── mock 壳层依赖（PanelContainer setup 阶段执行，避免真实 WS/session 副作用）──
vi.mock('@/composables/features/file-tree/useGitStatus', () => ({
  GIT_STATUS_KEY: Symbol('git-status'),
  provideGitStatus: () => ({ indicator: { value: undefined }, state: { value: 'clean' }, lines: { value: [] } }),
}))
vi.mock('@/composables/features/chat/useSessionDerivations', () => ({
  useSessionDerivations: () => ({ derivedStatus: () => ({ value: 'done' }) }),
}))

// ── 静态重面板 vi.mock（import 期替换：vitest 不再加载原模块，砍掉 PanelContainer 整图
// transform；占位组件与原 global.stubs 等价——同名 testid，接线断言范围不变）。工厂零外部
// 引用（普通 options 对象组件），规避 vi.mock hoisting 对顶层绑定的限制。──
vi.mock('@/components/panel/GitPanel.vue', () => ({
  default: { name: 'GitPanel', template: '<div data-testid="git-panel" />' },
}))
vi.mock('@/components/panel/CommandDocPanel.vue', () => ({
  default: { name: 'CommandDocPanel', template: '<div data-testid="doc-panel" />' },
}))
vi.mock('@/components/extension/BackgroundTaskDetailPanel.vue', () => ({
  default: { name: 'BackgroundTaskDetailPanel', template: '<div data-testid="bash-task-detail-panel" />' },
}))
vi.mock('@/components/panel/plan/PlanDocsPanel.vue', () => ({
  default: { name: 'PlanDocsPanel', template: '<div data-testid="plan-docs-panel" />' },
}))
vi.mock('@/components/panel/BtwPanel.vue', () => ({
  default: { name: 'BtwPanel', template: '<div data-testid="btw-panel" />' },
}))
// ToolCallDetailPanel 在本文件零 DOM 断言（toolCall tab 未选中 → 不注入，走空态 fallback）；
// 不 mock 则其静态图（ToolDetailRenderer/ReadFileCode 等）整棵进 PanelContainer 的 beforeAll
// 动态 import，冷缓存下 hook 耗时随装载成本上涨。
vi.mock('@/components/panel/ToolCallDetailPanel.vue', () => ({
  default: { name: 'ToolCallDetailPanel', template: '<div data-testid="tool-call-detail" />' },
}))

// ── 壳层组件 vi.mock（import 期替换，同上砍整图 transform；七个组件在本文件零 DOM 断言，
// 占位空壳保挂载点即可。Panel 例外：保 testid="panel" + data-panel-id，壳行为用例断言主
// panel 挂载数量。DrawerPanel 不 mock——真实渲染承接全部 drawer 断言与 header-extra slot）──
vi.mock('@/components/panel/Panel.vue', () => ({
  default: {
    name: 'Panel',
    props: { panelId: String, sessionId: { type: String, default: null } },
    template: '<div data-testid="panel" :data-panel-id="panelId" />',
  },
}))
vi.mock('@/components/panel/PanelHeader.vue', () => ({
  default: { name: 'PanelHeader', template: '<div />' },
}))
vi.mock('@/components/ui/ToastContainer.vue', () => ({
  default: { name: 'ToastContainer', template: '<div />' },
}))
vi.mock('@/components/panel/trace/TraceInspector.vue', () => ({
  default: { name: 'TraceInspector', template: '<div />' },
}))
vi.mock('@/components/panel/SubagentTab.vue', () => ({
  default: { name: 'SubagentTab', template: '<div />' },
}))

// ── mock chatStore：unread badge（AC-13）可控消息数 ──
// PanelContainer 用 chatStore.getMessages(sessionId).length 感知 agent 新消息。
// vitest 的 vi.mock 工厂无法引用非 hoisted 顶层 import（reactive），故用 hoisted 容器做转发：
// 响应式 Map（reactiveMessages，模块体创建，vue 已加载）经 registerReader 注册，工厂内 read() 转发。
// 响应式 Map 让 set() 触发 watch 源（panelSessionId + messages.length）重算（普通 Map + 普通数组
// 无响应式依赖，watch 永不触发）。
const chatMock = vi.hoisted(() => {
  let readFn: ((sid: string) => unknown[]) | null = null
  return {
    registerReader(fn: (sid: string) => unknown[]): void {
      readFn = fn
    },
    read(sid: string): unknown[] {
      return readFn ? readFn(sid) : []
    },
  }
})
// 模块级响应式消息表（测试侧 set/clear 的入口；vue 已加载，可安全用 reactive）
const reactiveMessages = reactive(new Map<string, unknown[]>())
vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({
    getMessages: (sid: string) => chatMock.read(sid),
  }),
}))
// 注册 reader：工厂首次执行（PanelContainer 动态 import）时 read() 已能转发到响应式 Map
chatMock.registerReader((sid) => reactiveMessages.get(sid) ?? [])

// ── 渲染期 stub（vi.mock 未覆盖的组件）：懒加载 DetailPane/TerminalView（PanelContainer
// 动态 import 的 v-else-if 互斥分支，不在静态依赖图内，渲染期 stub 即可）──
const DesktopStub = (name: string, testid: string) =>
  defineComponent({
    name,
    template: `<div data-testid="${testid}" />`,
  })

// ── U6 抽屉派生视图用例的插件声明 fixture（注册表单例直接驱动，§6.1 声明形态）──
const PROBE_PLUGIN_ID = 'probe-drawer-plugin'
const PROBE_TAB_ID = `${PROBE_PLUGIN_ID}.sessions`

/** 探针插件抽屉 tab 声明（placement='drawer.tab'；缺省 view 渲染器 = 插件推树）。 */
function probeTabDeclaration(overrides: Partial<ContentSlotDeclaration> = {}): ContentSlotDeclaration {
  return {
    id: PROBE_TAB_ID,
    placement: 'drawer.tab',
    label: '探针面板',
    scope: 'session',
    pluginId: PROBE_PLUGIN_ID,
    renderer: { kind: 'view', viewId: 'probe-view' },
    ...overrides,
  }
}

/** 注入探针声明（loadExternal per-pluginId 覆盖语义，重复调用幂等）；afterEach 清理。 */
function registerProbeTab(declaration: ContentSlotDeclaration = probeTabDeclaration()): void {
  contentSlotRegistry.loadExternal(PROBE_PLUGIN_ID, [declaration])
}


/** drawer resize handle 取样 + 存在性 / role=separator 断言单源（键盘可达入口）。 */
function expectResizeHandleReachable(wrapper: ReturnType<typeof mountContainer>) {
  const handle = wrapper.find('[data-testid="drawer-resize-handle"]')
  expect(handle.exists()).toBe(true)
  expect(handle.attributes('role')).toBe('separator')
  return handle
}

/** open drawer → 点 close → drawer 收起断言单源（返回关闭后的 wrapper 供后续断言）。 */
async function mountOpenAndCloseDrawer(sid: string, stubOverrides: Record<string, Component> = {}) {
  const panel = usePanelStore()
  panel.loadSession(ROOT_PANEL_ID, sid)
  openDrawerTab('git')
  const wrapper = await mountContainer(stubOverrides)
  await nextTick()
  expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(true)
  await wrapper.find('[data-testid="drawer-close"]').trigger('click')
  await nextTick()
  expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(false)
  return wrapper
}

// 模块图文件级预热（vi.mock 工厂经 hoisting 先于本 import 注册，mock 语义不变）：
// PanelContainer 整图 transform 集中在此一次，全部用例只付 mount 成本（此前首个
// 动态 import 落在首个用例内，3.11s 一条的主因）。hook 预算保持 vitest 默认值：装载成本
// 靠上方 import 期 vi.mock 砍图控制，不靠抬预算（判据 = docs/TEST-STRATEGY.md「新写测试判据」）。
let PanelContainer: (typeof import('@/components/workspace/PanelContainer.vue'))['default']

beforeAll(async () => {
  PanelContainer = (await import('@/components/workspace/PanelContainer.vue')).default
})

async function mountContainer(stubOverrides: Record<string, Component> = {}) {
  return mount(PanelContainer, {
    global: {
      stubs: {
        DetailPane: DesktopStub('DetailPane', 'detail-panel'),
        TerminalView: DesktopStub('TerminalView', 'terminal-panel'),
        ...stubOverrides,
      },
    },
  })
}

/** L1 tab 注册断言面（display-containers §7.2）：注册 tab 全在 DOM、迁出位
 *  （terminal 底抽屉 / browser、workflow 浮层）与已合并旧位（doc/detail）不在、总数恰 8。 */
function expectL1DrawerTabsRendered(wrapper: Awaited<ReturnType<typeof mountContainer>>): void {
  for (const key of L1_DRAWER_TABS) {
    expect(wrapper.find(`[data-testid="drawer-tab-${key}"]`).exists(), `drawer-tab-${key} 应存在`).toBe(true)
  }
  expect(wrapper.find('[data-testid="drawer-tab-terminal"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="drawer-tab-browser"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="drawer-tab-workflow"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="drawer-tab-doc"]').exists()).toBe(false)
  expect(wrapper.find('[data-testid="drawer-tab-detail"]').exists()).toBe(false)
  expect(wrapper.findAll('[data-testid^="drawer-tab-"]')).toHaveLength(8)
}

beforeEach(() => {
  setActivePinia(createPinia())
  // 直连 core 控制态：绑定分区键（panel store focusedSessionId）+ 清模块级状态（测试隔离）
  bindDrawerSessionId(computed(() => usePanelStore().focusedSessionId))
  _resetDrawerForTest()
  reactiveMessages.clear()
  localStorage.clear() // 动态宽度持久化隔离（taiji:drawer-width）
})

// U6 注册表单例隔离：抽屉派生用例注入的插件声明 afterEach 清除（注册表是模块级单例，
// 残留分区会让后续用例的 8 tab 断言见 9 tab）。内置项装配是幂等惰性单次，不受影响。
afterEach(() => {
  contentSlotRegistry.clearForPlugin(PROBE_PLUGIN_ID)
})

// [HISTORICAL] 用例间 wrapper 必须自动 unmount：PanelContainer 未卸载时其内部 watch（unread
// watch 源含 panelSessionId → leaf → panel.currentLeaf）在下个用例 reset 的 version bump 时
// 排队重算，求值旧 pinia store 的 getter 触发 pinia 内部 setActivePinia(旧 pinia)，污染全局
// activePinia，导致下个用例 usePanelStore() 解析到旧 pinia、读到旧 sid、drawer 打不开。
enableAutoUnmount(afterEach)

describe('drawer-tab 注册表契约（L1 全量收敛点，display-containers §7.2）', () => {
  // 形状契约 = 纯数据断言（注册表 import 自 core/domain/drawer + helpers 常量，无 mount）：
  // 注册表派生数据本身的机器锚，与渲染断言分离后零渲染成本。
  it('注册表形状：L1 8 成员（terminal/browser/workflow/doc/detail 均不在）；右 8/底 1/浮 5 + 底抽屉首内容 = terminal', () => {
    // terminal 迁出 L1（用户可见：右抽屉不再有终端图标——入口改底抽屉 ⌃` / 顶栏终端开关按钮）；
    // browser 迁出 L1（用户可见：右抽屉不再有浏览器图标——能力在浮层复活，点 localhost 链接进入）；
    // doc/detail 合并且合并为统一 files 面板（旧入口由 core 归一化承接）
    expect(L1_DRAWER_TABS).toHaveLength(8)
    expect(L1_DRAWER_TABS).toContain('files')
    expect(L1_DRAWER_TABS).not.toContain('terminal')
    expect(L1_DRAWER_TABS).not.toContain('browser')
    expect(L1_DRAWER_TABS).not.toContain('workflow')
    expect(L1_DRAWER_TABS).not.toContain('doc')
    expect(L1_DRAWER_TABS).not.toContain('detail')
    // 注册表形状机器锚（§8.2：右 8/底 1/浮 5——doc/detail 合并为 files；workflow 走浮层；
    // [2026-10-25] 浮层补齐 scheduler/canvas；[2026-11-28] toolCall 追加（右抽屉第 8 员）；
    // [2026-12] artifact 浮层追入（artifact trunk，与 BUILTIN_OVERLAY_KINDS 5 成员一致））
    expect(RIGHT_DRAWER_REGISTRY).toHaveLength(8)
    expect(BOTTOM_DRAWER_REGISTRY).toHaveLength(1)
    expect(OVERLAY_REGISTRY).toHaveLength(5)
    expect(CONTAINER_REGISTRY['bottom-drawer'][0]?.content).toBe('terminal')
  })

  it('drawer 打开态渲染注册表派生视图的全部 L1 tab 按钮（8 个，terminal/browser/workflow/doc/detail 按钮不在）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-tab-registry')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()

    expectL1DrawerTabsRendered(wrapper)
  })
})

describe('PanelContainer 单 panel + Drawer 壳路径（AC9/AC12 冒烟载体）', () => {
  it('drawerOpen=true：DOM 含 drawer-panel + drawer-content（W4 换新入口；tab 全量归注册表契约用例）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 'sess-smoke')
    openDrawerTab('git') // 打开 drawer（git tab）

    const wrapper = await mountContainer()
    await nextTick()

    // DrawerPanel 渲染（@taiji/ui/features/drawer）
    expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-content"]').exists()).toBe(true)
    // git tab 内容面板经 slot 注入（C2 v-if chain）
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(true)
  })

  it('drawerOpen=false：无 drawer-panel aside，drawer-area 收缩 0%（内容卸载、宽度承载者常驻）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 'sess-closed')

    const wrapper = await mountContainer()
    await nextTick()

    expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid="panel"]')).toHaveLength(1)
  })

  // R3 抽屉域焦点收敛（MF-1-51）：抽屉挂载层（drawer-area = 右抽屉 FindBar surface）持
  // input 聚焦零框作用域，双属性同压——MF-1-71 后全局 Input 聚焦走 outline 通道，
  // shadow-none（压 ring/box-shadow 通道）单独压不住 outline，漏一即穿。class 存在性断言 =
  // 作用域契约断言（jsdom 不加载 Tailwind CSS；作用域定义面就是挂载元素类串本身）。
  it('R3 抽屉域焦点作用域：drawer-area 根 input 聚焦零边界双属性类在位（outline-none + shadow-none）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 'sess-focus-scope')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()

    const area = wrapper.find('[data-testid="drawer-area"]')
    expect(area.classes()).toContain('[&_input:focus-visible]:outline-none')
    expect(area.classes()).toContain('[&_input:focus-visible]:shadow-none')
  })
})

// 首屏冒烟（TC1）：DrawerPanel 探针 stub 仅本用例覆盖——断言壳派发的 sessionId 落进
// DrawerPanel props 面；其余用例走真实 DrawerPanel（drawer-panel/tab DOM 断言范围）。
const DrawerPanelProbe = defineComponent({
  name: 'DrawerPanel',
  props: {
    isOpen: Boolean,
    activeTab: String,
    sessionId: { type: String, default: null },
  },
  template:
    '<div data-testid="drawer-panel" :data-is-open="isOpen" :data-active-tab="activeTab" :data-session-id="sessionId" />',
})

describe('PanelContainer 首屏冒烟（TC1）', () => {
  it('drawerOpen=true：resize handle（separator）+ main/drawer 双区域挂载 + DrawerPanel 收到壳派发的 sessionId', async () => {
    // 先 loadSession 让 panel store 有 focusedSessionId，再 open（分区键为 null 时 open 写入
    // 的 isOpen 落不到 mount 后 active panel 对应的分区）
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 'sess-tc1')
    openDrawerTab('git') // 打开 drawer（git tab）

    const wrapper = await mountContainer({ DrawerPanel: DrawerPanelProbe })

    // resize handle 存在（drawer 打开时可拖动调宽，role=separator 键盘可达）
    const handle = expectResizeHandleReachable(wrapper)
    // aria 值三件套（demo spec §3.2 键盘微调可达性）：钳制区间 20–60 + 当前值（spec drawers spec（demo） §3.2）
    expect(handle.attributes('aria-valuemin')).toBe('20')
    expect(handle.attributes('aria-valuemax')).toBe('60')
    expect(Number(handle.attributes('aria-valuenow'))).toBeGreaterThanOrEqual(20)
    expect(Number(handle.attributes('aria-valuenow'))).toBeLessThanOrEqual(60)
    // main-area + drawer-area 双区域挂载（手写 flex，宽度拆分）
    expect(wrapper.find('[data-testid="main-area"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-area"]').exists()).toBe(true)
    // 壳层 width 过渡 ease 恒 --ease（demo workbench.css .right-pane 权威；E5 分向缓动只属
    // 显隐层）。classes() 数组元素全等断言：分向 ease-out/ease-in 类回归即红
    expect(wrapper.find('[data-testid="main-area"]').classes()).toContain('ease-[var(--ease)]')
    // DrawerPanel 探针收到壳派发的 sessionId（分区键跟随 panel）
    expect(wrapper.find('[data-testid="drawer-panel"]').attributes('data-session-id')).toBe('sess-tc1')
  })
})

describe('PanelContainer 壳行为迁移（旧 side-drawer.test.ts 行为断言壳路径版）', () => {
  it('ESC 键不再由壳层消费（display-containers §6.7 唯一属主 = 栈序编排器）——drawer 原样保持', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-esc')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()
    expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(true)

    // ESC keydown → 壳层零动作（旧 window keydown 已拆除：Esc 归编排器按层级序/让位路由，
    // 正向行为（Esc 关抽屉）由 key-orchestrator 单测族承载，双监听双触发即回归）
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="panel"]').exists()).toBe(true)
  })

  it('close 按钮点击 → drawer 关闭（DrawerPanel emit close → 壳 closeDrawer）', async () => {
    const wrapper = await mountOpenAndCloseDrawer('s-close-btn')
    // 壳层过渡 ease 不随开合方向变化（恒 --ease；E5 分向缓动只属显隐层）
    expect(wrapper.find('[data-testid="main-area"]').classes()).toContain('ease-[var(--ease)]')
  })

  it('点 drawer-close 关闭后焦点回 composer（§6.7 焦点契约右抽屉鼠标通道，TerminalToggleButton（终端开关）同款）', async () => {
    // focusComposer 按 testid/class 查 document——测试内挂真实 composer 锚
    document.body.innerHTML = '<div class="composer-box" data-testid="composer-box" tabindex="0"></div>'
    const composer = document.querySelector('[data-testid="composer-box"]')
    try {
      const wrapper = await mountOpenAndCloseDrawer('s-close-focus')
      // 用户可见行为：键盘输入有归宿（不流失到 body）
      expect(document.activeElement).toBe(composer)
    } finally {
      document.body.innerHTML = ''
    }
  })

  it('PanelHeader 开关按钮：关闭分支焦点回 composer，打开分支不抢焦点（镜像 TerminalToggleButton）', async () => {
    document.body.innerHTML = '<div class="composer-box" data-testid="composer-box" tabindex="0"></div>'
    const composer = document.querySelector('[data-testid="composer-box"]')
    // PanelHeader 已被 vi.mock 成空壳——经 stub 注入可点击的 toggle 发射器（同名替换）
    const ToggleHeader = defineComponent({
      name: 'PanelHeader',
      emits: ['toggle-drawer'],
      template: '<button data-testid="header-toggle" @click="$emit(\'toggle-drawer\')" />',
    })
    try {
      const panel = usePanelStore()
      panel.loadSession(ROOT_PANEL_ID, 's-toggle-focus')

      const wrapper = await mountContainer({ PanelHeader: ToggleHeader })
      await nextTick()
      expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(false)

      // 打开分支：不调 focusComposer（焦点不迁移）
      await wrapper.find('[data-testid="header-toggle"]').trigger('click')
      await nextTick()
      expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(true)
      expect(document.activeElement).not.toBe(composer)

      // 关闭分支：焦点回 composer（§6.7 任一容器关闭后焦点回 composer）
      await wrapper.find('[data-testid="header-toggle"]').trigger('click')
      await nextTick()
      expect(wrapper.find('[data-testid="drawer-panel"]').exists()).toBe(false)
      expect(document.activeElement).toBe(composer)
    } finally {
      document.body.innerHTML = ''
    }
  })
})

// bashTask tab 接线（background-task-sidebar-view D5③：v-if chain 加分支 + 未选中空态 fallback）
describe('PanelContainer bashTask tab 接线（D5③）', () => {
  it('bashTask + 已选中任务 → 注入 BackgroundTaskDetailPanel（stub 面板渲染）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-bash-selected')
    // 模拟列表 item 点击写入（D5④ 写侧：bashTask 内容域选中态 selection/bash-task.ts）
    setBackgroundTaskView('bt-20260906-a1b2c3')
    openDrawerTab('bashTask')

    const wrapper = await mountContainer()
    await nextTick()

    expect(wrapper.find('[data-testid="bash-task-detail-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(false)
  })

  it('bashTask + 未选中任务（selectedBackgroundTaskId undefined）→ 不注入 → DrawerPanel 空态 fallback', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-bash-empty')
    openDrawerTab('bashTask')

    const wrapper = await mountContainer()
    await nextTick()

    expect(wrapper.find('[data-testid="bash-task-detail-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(true)
    // bashTask tab 按钮随 RightDrawerTab 终态常驻（DrawerPanel D5②）
    expect(wrapper.find('[data-testid="drawer-tab-bashTask"]').exists()).toBe(true)
  })
})

// plan tab 接线（plan 模式重设计 u1-drawer-tab + u1-docs-panel：v-if chain 分支 + 面板常驻注入；
// u1-drawer-tab 阶段断言对象是空骨架 plan-docs-panel-skeleton，u1-docs-panel 起由 PlanDocsPanel
// 真面板替换——testid 随被测对象演进为 plan-docs-panel，无条件注入语义不变）
describe('PanelContainer plan tab 接线（u1-drawer-tab + u1-docs-panel）', () => {
  it('plan tab 激活 → 注入 PlanDocsPanel（常驻容器，不经空态 fallback）；plan tab 按钮常驻', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-plan-skeleton')
    openDrawerTab('plan')

    const wrapper = await mountContainer()
    await nextTick()

    // 面板注入（u1-docs-panel 交付面；内部空态/文档渲染归 PlanDocsPanel 自身单测）
    expect(wrapper.find('[data-testid="plan-docs-panel"]').exists()).toBe(true)
    // 无条件注入语义：面板存在时空态 fallback 不渲染（与 bashTask「未选中不注入」相反）
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(false)
    // plan tab 按钮随右抽屉注册表条目常驻（DrawerPanel TabMeta；全量清单归注册表契约用例）
    expect(wrapper.find('[data-testid="drawer-tab-plan"]').exists()).toBe(true)
  })

  it('切走 tab（git）→ plan 面板卸载（v-if 按 tab 激活切换）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-plan-switch')
    openDrawerTab('plan')

    const wrapper = await mountContainer()
    await nextTick()
    expect(wrapper.find('[data-testid="plan-docs-panel"]').exists()).toBe(true)

    // 切到 git tab → plan 面板卸载、git 面板注入（v-if chain 互斥）
    setDrawerTab('git')
    await nextTick()
    expect(wrapper.find('[data-testid="plan-docs-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(true)
  })
})

describe('PanelContainer unread badge 壳侧补回（AC-13，旧 SideDrawer 逻辑迁移）', () => {
  it('drawer 打开期间 chatStore 消息数增长 → header-extra slot 内 badge 出现并显示计数', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-badge')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()
    // 初始无消息 → 无 badge
    expect(wrapper.find('[data-testid="drawer-unread-badge"]').exists()).toBe(false)

    // 消息数增长（模拟 agent 新消息到达）→ unreadCount 累加 → badge 出现
    reactiveMessages.set('s-badge', [1, 2])
    await nextTick()
    expect(wrapper.find('[data-testid="drawer-unread-badge"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-unread-badge"]').text()).toContain('2')
  })

  it('关 drawer（回对话流）→ unreadCount 清零，badge 消失', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-badge-close')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()
    reactiveMessages.set('s-badge-close', [1, 2])
    await nextTick()
    expect(wrapper.find('[data-testid="drawer-unread-badge"]').exists()).toBe(true)

    // 关 drawer → 清零 → badge 消失
    await wrapper.find('[data-testid="drawer-close"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="drawer-unread-badge"]').exists()).toBe(false)
  })
})

// ── 动态宽度（feat-chat-flow-width）：无 drawer 卡撑满 + 内容列 2/3（720px 下限撑满）/ 有 drawer 拆分 + 拖动/键盘/持久化 ──

/** jsdom 无布局：mock splitArea rect（默认宽 1000px，右缘 x=1000），drawer 宽 = (right - clientX)/width */
function mockSplitAreaRect(wrapper: Awaited<ReturnType<typeof mountContainer>>, width = 1000): void {
  const area = wrapper.find('[data-testid="split-area"]').element
  area.getBoundingClientRect = () =>
    ({ width, right: width, left: 0, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
}

/** mount 前原型级 stub 全部元素 rect 宽度（内容列下限派生的测量输入在挂载期读取，
 *  须先于 mount 就位；返回恢复函数）。height 恒 0：底抽屉显示期 clamp 未测得即回落，与无布局等价 */
function stubAllElementRects(width: number): () => void {
  const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({ width, right: width, left: 0, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  )
  return () => spy.mockRestore()
}

/** 读取区域宽度 style（jsdom 不执行 CSS transition，style.width 即终态） */
function areaWidth(wrapper: Awaited<ReturnType<typeof mountContainer>>, testid: string): string {
  const style = wrapper.find(`[data-testid="${testid}"]`).attributes('style') ?? ''
  return /width:\s*([^;]+);/.exec(style)?.[1] ?? ''
}

/** 读取 style 属性原文（margin / CSS 变量断言用） */
function areaStyle(wrapper: Awaited<ReturnType<typeof mountContainer>>, testid: string): string {
  return wrapper.find(`[data-testid="${testid}"]`).attributes('style') ?? ''
}

describe('PanelContainer 动态宽度（feat-chat-flow-width）', () => {
  it('无 drawer：main-area 撑满 + 内容列 2/3 居中（宽 panel），drawer-area 0%，无 resize handle', async () => {
    // 1600 × 2/3 ≈ 1067 ≥ 720 下限 → 比例分支（挂载期测量读取，rect 须先于 mount 就位）
    const restoreRect = stubAllElementRects(1600)
    try {
      const panel = usePanelStore()
      panel.loadSession(ROOT_PANEL_ID, 's-width-closed')

      const wrapper = await mountContainer()
      await nextTick()

      expect(areaWidth(wrapper, 'main-area')).toBe('100%')
      const mainStyle = areaStyle(wrapper, 'main-area')
      // 撑满语义（D10 2026-10-06 修订）：比例作用对象是卡内内容列（对话流 + composer），
      // 不是卡容器——留白在卡内两侧，卡与 header 横跨全宽
      expect(mainStyle).toContain('margin-left: 0')
      expect(mainStyle).toContain('margin-right: 0')
      // 2/3 纯比例不封顶（2026-10-14 修订：720 cap 曾把宽窗对话流钉在约半宽）
      expect(mainStyle).toContain('--content-max-w: 66.7%')
      expect(areaWidth(wrapper, 'drawer-area')).toBe('0%')
      expect(wrapper.find('[data-testid="drawer-resize-handle"]').exists()).toBe(false)
    } finally {
      restoreRect()
    }
  })

  it('无 drawer 窄 panel：2/3 实算低于 720px 下限 → 内容列撑满封 720（min(720px, 100%)）', async () => {
    // 1000 × 2/3 ≈ 667 < 720 → 下限触发撑满（drawer 挤窄后恒撑满同因）；撑满封 720 cap
    const restoreRect = stubAllElementRects(1000)
    try {
      const panel = usePanelStore()
      panel.loadSession(ROOT_PANEL_ID, 's-width-closed-narrow')

      const wrapper = await mountContainer()
      await nextTick()

      expect(areaWidth(wrapper, 'main-area')).toBe('100%')
      expect(areaStyle(wrapper, 'main-area')).toContain('--content-max-w: min(720px, 100%)')
    } finally {
      restoreRect()
    }
  })

  it('有 drawer（默认）：main = calc(100% - 50% - 4px) + margin 0 贴左 + 内容列恒撑满，drawer = 50%，handle 挂载', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-width-open')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()

    expect(areaWidth(wrapper, 'main-area')).toBe('calc(100% - 50% - 4px)')
    // split：main 贴左（drawer 贴右），margin 0；--content-max-w 恒撑满（panel 被挤窄后不按比例收）
    const mainStyle = areaStyle(wrapper, 'main-area')
    expect(mainStyle).toContain('margin-left: 0')
    expect(mainStyle).toContain('--content-max-w: 100%')
    expect(areaWidth(wrapper, 'drawer-area')).toBe('50%')
    const handle = expectResizeHandleReachable(wrapper)
    expect(handle.attributes('tabindex')).toBe('0')
  })

  it('拖动：pointerdown+move 更新宽度并 clamp 到 [20,60]，pointerup 持久化 localStorage；拖动期间 transition 移除', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-width-drag')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()
    mockSplitAreaRect(wrapper)

    const handle = wrapper.find('[data-testid="drawer-resize-handle"]')
    await handle.trigger('pointerdown', { pointerId: 1 })
    await nextTick()
    // 拖动期间 transition 移除（跟手，不滞后）+ data-state=drag（高亮反馈）
    expect(wrapper.find('[data-testid="main-area"]').classes().join(' ')).not.toContain('transition-[width]')
    expect(handle.attributes('data-state')).toBe('drag')

    // 指针移到 x=700 → drawer 宽 = (1000-700)/1000 = 30%
    await handle.trigger('pointermove', { pointerId: 1, clientX: 700 })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('30%')

    // 越界拖动（x=100 → 名义 90%）→ clamp 到 max 60%；低于 min 同理 clamp
    await handle.trigger('pointermove', { pointerId: 1, clientX: 100 })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('60%')
    await handle.trigger('pointermove', { pointerId: 1, clientX: 950 })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('20%')

    // pointerup → 持久化最后一次拖动值 + transition 恢复
    await handle.trigger('pointerup', { pointerId: 1 })
    await nextTick()
    expect(localStorage.getItem('taiji:drawer-width')).toBe('20')
    expect(wrapper.find('[data-testid="main-area"]').classes().join(' ')).toContain('transition-[width]')
    expect(handle.attributes('data-state')).toBeUndefined()
  })

  it('键盘微调：ArrowLeft/Right ±2% 并 clamp，同步持久化', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-width-key')
    openDrawerTab('git')

    const wrapper = await mountContainer()
    await nextTick()

    const handle = wrapper.find('[data-testid="drawer-resize-handle"]')
    await handle.trigger('keydown', { key: 'ArrowLeft' })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('48%')

    // 连续 ArrowRight 越界 → clamp 60
    for (let i = 0; i < 8; i++) await handle.trigger('keydown', { key: 'ArrowRight' })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('60%')
    expect(localStorage.getItem('taiji:drawer-width')).toBe('60')

    // 非方向键不处理（宽度不变）
    await handle.trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('60%')
  })

  it('持久化恢复：localStorage 预置 35 → mount 后 drawer 35%；非法值回退 50；越界值 clamp', async () => {
    localStorage.setItem('taiji:drawer-width', '35')
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-width-restore')
    openDrawerTab('git')

    let wrapper = await mountContainer()
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('35%')
    expect(areaWidth(wrapper, 'main-area')).toBe('calc(100% - 35% - 4px)')
    wrapper.unmount()

    // 非法（NaN）→ 默认 50
    localStorage.setItem('taiji:drawer-width', 'abc')
    _resetDrawerForTest()
    const panel2 = usePanelStore()
    panel2.loadSession(ROOT_PANEL_ID, 's-width-restore2')
    openDrawerTab('git')
    wrapper = await mountContainer()
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('50%')
    wrapper.unmount()

    // 越界（95）→ clamp 60
    localStorage.setItem('taiji:drawer-width', '95')
    _resetDrawerForTest()
    const panel3 = usePanelStore()
    panel3.loadSession(ROOT_PANEL_ID, 's-width-restore3')
    openDrawerTab('git')
    wrapper = await mountContainer()
    await nextTick()
    expect(areaWidth(wrapper, 'drawer-area')).toBe('60%')
  })

  it('开合切换：drawer 打开后 main 从撑满（内容列 2/3）动画到拆分比例（内容列恒撑满），断言终态', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-width-toggle')

    const wrapper = await mountContainer()
    await nextTick()
    // standalone：卡撑满（未 stub rect → 宽度未测得，内容列走纯比例分支 2/3）
    expect(areaWidth(wrapper, 'main-area')).toBe('100%')
    expect(areaStyle(wrapper, 'main-area')).toContain('margin-left: 0')
    expect(areaStyle(wrapper, 'main-area')).toContain('--content-max-w: 66.7%')

    // 打开 drawer：main 收缩到拆分比例（margin 恒 0 贴左），内容列改撑满
    // [HISTORICAL] 用例原名含「+ layout 事件派发」：taiji:splitter-layout 已随消费方
    // useBrowserRectSync 迁浮层删除而整体退役（终态同步 2026-10-03，§7.3 不造无人读的事件），
    // 派发断言随行为删除——全仓零监听方后保留派发断言等于锁死死事件。
    openDrawerTab('git')
    await nextTick()
    expect(areaWidth(wrapper, 'main-area')).toBe('calc(100% - 50% - 4px)')
    expect(areaStyle(wrapper, 'main-area')).toContain('margin-left: 0')
    expect(areaStyle(wrapper, 'main-area')).toContain('--content-max-w: 100%')
    expect(areaWidth(wrapper, 'drawer-area')).toBe('50%')
  })
})

// btw tab 接线（btw-question D7，M3-a）：v-if chain 加分支 + 面板常驻注入（与 plan 同款
// ——tab 激活即渲染，面板自渲染线列表空态，不经 DrawerPanel 空态 fallback）
describe('PanelContainer btw tab 接线（btw-question D7 M3-a）', () => {
  it('btw tab 激活 → 注入 BtwPanel（常驻容器）；btw tab 按钮常驻（第 10 员）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-btw-wire')
    openDrawerTab('btw')

    const wrapper = await mountContainer()
    await nextTick()

    // 面板注入（内部线列表/空态/fork pill 归 BtwPanel 自身单测）
    expect(wrapper.find('[data-testid="btw-panel"]').exists()).toBe(true)
    // 常驻注入语义：面板存在时空态 fallback 不渲染（与 plan 同款）
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(false)
    // btw tab 按钮随右抽屉终态 8 员常驻（DrawerPanel TabMeta；全量清单归注册表契约用例）
    expect(wrapper.find('[data-testid="drawer-tab-btw"]').exists()).toBe(true)
  })

  it('切走 tab（git）→ btw 面板卸载（v-if chain 互斥）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-btw-switch')
    openDrawerTab('btw')

    const wrapper = await mountContainer()
    await nextTick()
    expect(wrapper.find('[data-testid="btw-panel"]').exists()).toBe(true)

    setDrawerTab('git')
    await nextTick()
    expect(wrapper.find('[data-testid="btw-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(true)
  })
})

// 一级 tab 切换 → 收起已打开的模型弹层（drawer-restyle F7/E27）：单入口事件驱动（无时间窗）。
describe('drawer tab 切换收起模型弹层（drawer-restyle F7）', () => {
  it('切 tab 时抽屉切换信号版本递增（PanelContainer provide 单一入口）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-model-close')
    openDrawerTab('git')
    const TickProbe = defineComponent({
      name: 'Panel',
      props: { panelId: String, sessionId: { type: String, default: null } },
      setup() {
        const tick = inject(DRAWER_TAB_SWITCH_KEY, null)
        return () => h('div', { 'data-testid': 'panel', 'data-tick': tick ? String(tick.value) : 'missing' })
      },
    })
    const wrapper = await mountContainer({ Panel: TickProbe })
    await nextTick()
    expect(wrapper.find('[data-testid="panel"]').attributes('data-tick')).toBe('0')
    setDrawerTab('files')
    await nextTick()
    expect(wrapper.find('[data-testid="panel"]').attributes('data-tick')).toBe('1')
  })
})

// ── 抽屉改派生视图（容器扩展点统一 U6）─────────────────────────────────────
// 标签条数据源 = 注册表派生视图（drawerTabViews）；内容分派 = 生效 tab 的 renderer.kind
//（host 内置组件表 / view ViewHost）；§11.1-1 三条行为断言（ADR-0049 per-session 分区范式
// 不退化——选中态纯渲染侧派生，不进 runtime、无新增实例级变量）。
describe('抽屉改派生视图（容器扩展点统一 U6）', () => {
  /** 生效 tab = 内置默认项的用户可见断言单源：git 内容面板在场 + git tab 高亮 + 探针 tab 未高亮 */
  function expectGitTabActive(wrapper: Awaited<ReturnType<typeof mountContainer>>): void {
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-tab-git"]').classes()).toContain('bg-surface-hover')
    const probeTab = wrapper.find(`[data-testid="drawer-tab-${PROBE_TAB_ID}"]`)
    if (probeTab.exists()) expect(probeTab.classes()).not.toContain('bg-surface-hover')
  }

  it('插件声明 drawer.tab → 标签条派生出新 tab（排内置 8 项之后，§6.16 未声明 order 排后）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-derive')
    openDrawerTab('git')
    registerProbeTab()

    const wrapper = await mountContainer()
    await nextTick()

    const tabIds = wrapper.findAll('[data-testid^="drawer-tab-"]').map((w) => w.attributes('data-testid'))
    expect(tabIds).toHaveLength(9)
    // 未声明 order 的插件项排内置项之后（§6.16②）：末位 = 探针 tab
    expect(tabIds[8]).toBe(`drawer-tab-${PROBE_TAB_ID}`)
    // 插件项文案 = 声明原文 label（§6.16④ 有 label 用原文）
    expect(wrapper.find(`[data-testid="drawer-tab-${PROBE_TAB_ID}"]`).attributes('title')).toBe('探针面板')
  })

  it('clearForPlugin（卸载清理链）→ 插件 tab 从标签条消失', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-clear')
    openDrawerTab('git')
    registerProbeTab()

    const wrapper = await mountContainer()
    await nextTick()
    expect(wrapper.find(`[data-testid="drawer-tab-${PROBE_TAB_ID}"]`).exists()).toBe(true)

    contentSlotRegistry.clearForPlugin(PROBE_PLUGIN_ID)
    await nextTick()
    expect(wrapper.find(`[data-testid="drawer-tab-${PROBE_TAB_ID}"]`).exists()).toBe(false)
    expect(wrapper.findAll('[data-testid^="drawer-tab-"]')).toHaveLength(8)
  })

  it('renderer.kind=\'view\' → 内容走 ViewHost（插件推树），内置面板不渲染', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-view')
    registerProbeTab()
    openDrawerTab(PROBE_TAB_ID)

    const wrapper = await mountContainer({ ViewHost: DesktopStub('ViewHost', 'plugin-view-host') })
    await nextTick()

    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(false)
  })

  it('renderer.kind=\'host\'（白名单内置组件）→ 内容走内置组件表（声明项命中 GitPanel）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-host')
    registerProbeTab(probeTabDeclaration({ renderer: { kind: 'host', component: 'GitPanel' } }))
    openDrawerTab(PROBE_TAB_ID)

    const wrapper = await mountContainer()
    await nextTick()

    // host 声明经内置组件表分派（GitPanel 表项），与内置 git tab 同一组件出口
    expect(wrapper.find('[data-testid="git-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-widget-empty"]').exists()).toBe(false)
  })

  it('§11.1-1 断言一：新会话默认 = 内置默认项（插件 tab 在场不改变默认；open 不带 tab 走分区缺省）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-default')
    registerProbeTab()
    // 不带 tab 参数打开（openDrawerTab() 不写 activeTab）→ 分区缺省值 = 内置默认 'git'
    openDrawerTab()

    const wrapper = await mountContainer()
    await nextTick()

    // 用户可见：内容面板与高亮都是内置默认项，插件 tab 在场但不选中
    expectGitTabActive(wrapper)
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(false)
  })

  it('§11.1-1 断言二：A→B→A 回切后 A 的分区值不变（选中态 per-session 分区）', async () => {
    const panel = usePanelStore()
    registerProbeTab()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-ssa')
    openDrawerTab(PROBE_TAB_ID) // A：选中插件 tab（分区 s-u6-ssa）

    const wrapper = await mountContainer({ ViewHost: DesktopStub('ViewHost', 'plugin-view-host') })
    await nextTick()
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(true)

    // A→B：B 分区独立（经旧 doc 入口打开命令文档），A 的分区不动
    // 旧 doc 归一化为 files → FilesPanel 按瞬态 commandName 渲染 CommandDocPanel（stub doc-panel）
    panel.loadSession(ROOT_PANEL_ID, 's-u6-ssb')
    openDrawerTab('doc', { commandName: '/commit' })
    await nextTick()
    expect(wrapper.find('[data-testid="doc-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(false)

    // B→A：A 分区值原样恢复（插件 tab 选中态不变）
    panel.loadSession(ROOT_PANEL_ID, 's-u6-ssa')
    await nextTick()
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="doc-panel"]').exists()).toBe(false)
  })

  it('§11.1-1 断言三：插件卸载后正被选中的 tab 回退内置默认项（高亮/内容/派生值一致）', async () => {
    const panel = usePanelStore()
    panel.loadSession(ROOT_PANEL_ID, 's-u6-uninstall')
    registerProbeTab()
    openDrawerTab(PROBE_TAB_ID)

    const wrapper = await mountContainer({ ViewHost: DesktopStub('ViewHost', 'plugin-view-host') })
    await nextTick()
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(true)

    // 卸载清理链动作（§5.4 判定表「插件卸载」行）：正被选中的插件 tab → 回退内置默认项
    contentSlotRegistry.clearForPlugin(PROBE_PLUGIN_ID)
    await nextTick()
    expect(wrapper.find(`[data-testid="drawer-tab-${PROBE_TAB_ID}"]`).exists()).toBe(false)
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(false)
    expectGitTabActive(wrapper)

    // 域级同值断言：失效分区值经生效值派生回退内置默认（读侧派生，分区不回写）
    expect(effectiveDrawerTab(PROBE_TAB_ID)).toBe('git')
    // 分区值保留：同 id 声明重放（禁用再启用 S8 前置）→ 选中自然恢复，不残留已删态
    registerProbeTab()
    await nextTick()
    expect(effectiveDrawerTab(PROBE_TAB_ID)).toBe(PROBE_TAB_ID)
    expect(wrapper.find('[data-testid="plugin-view-host"]').exists()).toBe(true)
  })
})
