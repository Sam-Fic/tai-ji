/**
 * Sidebar 整体 mount 测试共享 helper（sidebar-assign-project-wiring / sidebar-import-entry，
 * 范式同 sidebar-mount-bundle.test.ts：Sidebar.vue 依赖 10+ store/composable，完整真实
 * mount 成本过高，shallowMount + store/composable mock）。
 *
 * 收敛两测试文件逐字重复的 mock 段（fallow duplication 告警）：mock 模块工厂 /
 * sidebar 动作 mock 单例收敛到本 helper 单源；vi.mock 注册留在测试文件（mock 是文件
 * 作用域，工厂经顶层 import 转发本 helper 导出——同 system-page-mount.ts 先例）。
 *
 * focusedSessionId / focusedSession 必须是真实 Vue ref（非裸 { value } 对象），否则
 * Sidebar 模板 `:active-id="focusedSessionId"` 传对象给 String|Null 子组件触发
 * "Invalid prop" 警告——真实 ref 模板自动解包为 null。
 *
 * vitest 按测试文件隔离模块图：sidebarActionMocks / toastErrorMock 单例在每个测试
 * 文件内是独立实例（文件内 mock 工厂与断言共享同一批 vi.fn）。
 */
import { ref } from 'vue'
import { expect, vi } from 'vitest'

/** sidebar 动作 mock 集（超集：assign-project 用基础面，import-entry 走 restore/fork/handoff 扩展范围）。 */
export const sidebarActionMocks = {
  selectSession: vi.fn(),
  deleteSession: vi.fn(),
  deleteFolder: vi.fn(),
  renameSession: vi.fn(),
  newSession: vi.fn(),
  loadSessions: vi.fn(() => Promise.resolve()),
  syncSessionToPanel: vi.fn(),
  assignSessionToProject: vi.fn(),
  restoreSession: vi.fn(),
  forkFromLastAssistant: vi.fn(),
  enterForkModeFromLastAssistant: vi.fn(),
  handoffFromLastAssistant: vi.fn(),
}

/** toast error 捕获（assign-project 失败分支断言用）。 */
export const toastErrorMock = vi.fn()

/** '@/composables/useToast' mock 工厂（error 引单例可断言，info/warning 隔离副作用）。 */
export function toastModule() {
  return {
    useToast: () => ({ error: toastErrorMock, info: vi.fn(), warning: vi.fn() }),
  }
}

/** '@/composables/features/sidebar/useSidebar' mock 工厂（真实 Vue ref，见文件头注释）。 */
export function useSidebarModule() {
  return {
    useSidebar: () => ({
      ...sidebarActionMocks,
      focusedSessionId: ref<string | null>(null),
      focusedSession: ref(null),
    }),
  }
}

/** '@/stores/sidebar' mock 工厂（U8 终态：tab 值域 = 注册表 id 'ui.*'；三常量供
 * Sidebar.vue VIEW_ORDER 消费——mock 缺导出让组件 setup 即抛，整文件用例连带红）。 */
export function sidebarStoreModule() {
  return {
    SIDEBAR_TAB_SESSIONS: 'ui.sessions',
    SIDEBAR_TAB_FILES: 'ui.files',
    SIDEBAR_TAB_PLUGINS: 'ui.plugins',
    useSidebarStore: () => ({ collapsed: false, activeTab: 'ui.sessions', toggleCollapsed: vi.fn() }),
  }
}

/** '@/stores/session' mock 工厂。includeSetListLoadError：import-entry 走列表加载错误范围。 */
export function sessionStoreModule(options: { includeSetListLoadError?: boolean } = {}) {
  return {
    useSessionStore: () => ({
      groups: [],
      list: [],
      activeId: null,
      applySnapshot: vi.fn(),
      listLoadError: null,
      ...(options.includeSetListLoadError ? { setListLoadError: vi.fn() } : {}),
    }),
  }
}

/** '@/stores/fileTree' mock 工厂。 */
export function fileTreeStoreModule() {
  return {
    useFileTreeStore: () => ({ fileCount: 0, getTree: () => null }),
  }
}

/** '@/stores/panel' mock 工厂（ref 暴露响应式属性）。 */
export function panelStoreModule() {
  return {
    usePanelStore: () => ({
      currentLeaf: { id: 'panel-root', sessionId: null },
      activePanelId: 'panel-root',
      focusedSessionId: ref<string | null>(null),
      findPanelBySession: () => null,
      loadSession: vi.fn(),
    }),
  }
}

/** '@/stores/subagent' mock 工厂。 */
export function subagentStoreModule() {
  return {
    useSubagentStore: () => ({
      recordsOf: () => ({ value: [] }),
      getRecordsBySession: () => [],
      isLoading: false,
      loadError: null,
    }),
  }
}

/** '@/stores/workflow' mock 工厂。 */
export function workflowStoreModule() {
  return {
    useWorkflowStore: () => ({
      recordsOf: () => ({ value: [] }),
      getRecordsBySession: () => [],
      isLoading: false,
      loadError: null,
      loadWorkflows: vi.fn(() => Promise.resolve()),
    }),
  }
}

/** '@/stores/navigation' mock 工厂。 */
export function navigationStoreModule() {
  return {
    useNavigationStore: () => ({ push: vi.fn(), current: { value: { view: 'chat' } }, stack: [] }),
  }
}

/** '@/composables/features/command/useCommandStore' mock 工厂。 */
export function commandStoreModule() {
  return {
    useCommandStore: () => ({
      appCommands: { value: [] },
      shortcutOverrides: { value: {} },
      pendingSlash: { value: null },
      clearPendingSlash: vi.fn(),
    }),
  }
}

/** '@/composables/features/chat/useChat' mock 工厂。 */
export function chatComposableModule() {
  return {
    useChat: () => ({ abort: vi.fn() }),
  }
}

/** '@/composables/features/chat/useSessionDerivations' mock 工厂。 */
export function sessionDerivationsModule() {
  return {
    useSessionDerivations: () => ({ derivedStatus: () => ({ value: 'done' }) }),
  }
}

/** '@/composables/usePlatformShortcut' mock 工厂。 */
export function platformShortcutModule() {
  return {
    usePlatformShortcut: () => ({ formatKbd: () => '⌘K' }),
  }
}

/** '@taiji/core/transport/api' mock 工厂（onMounted 的 loadSessions / app.info 订阅）。 */
export function coreTransportApiModule() {
  return {
    onGlobalType: vi.fn(() => () => {}),
    dispatchSession: vi.fn(),
    dispatchGlobal: vi.fn(),
    // crossSession 通道（abe7b1708 摘要帧消费：useArchiveCountBroadcast 的 session.summary 订阅）
    onCrossSession: vi.fn(() => () => {}),
  }
}

/** toast 三键 spy 单例（sidebar 会话动作文件的 error/success/info 消费方，可断言）。 */
export const sidebarToastTripleMocks = { error: vi.fn(), success: vi.fn(), info: vi.fn() }

/** '@/composables/useToast' mock 工厂（三键单例形态）。 */
export function sidebarToastTripleModule() {
  return { useToast: () => sidebarToastTripleMocks }
}

/** 文字 tab 形态断言单源：按钮无 icon svg、首两钮无 count 数字（demo .vtab 契约）。 */
export function expectTextOnlyTabs(
  buttons: Array<{ find: (s: string) => { exists: () => boolean }; text: () => string }>,
  counts: [string, string],
) {
  // 无 icon（demo 文字 tab）
  for (const btn of buttons) {
    expect(btn.find('svg').exists()).toBe(false)
  }
  // 无 count 数字（count props 传入但不渲染）
  expect(buttons[0].text()).not.toContain(counts[0])
  expect(buttons[1].text()).not.toContain(counts[1])
}

/**
 * 项目组展开翻转单源：点组头 toggle 并断言展开态翻转为 true（默认收起语义下初始
 * 收起），返回 toggle 再取器供二次翻转/锚定断言（project-filter / project-groups
 * 两文件的组头交互共用）。
 */
export async function flipProjectGroupToggle(
  findGroup: (projectId: string) => {
    find: (sel: string) => { trigger: (e: string) => Promise<void>; attributes: (a: string) => string | undefined }
  },
  projectId: string,
) {
  const toggle = () => findGroup(projectId).find('[data-testid="project-group-toggle"]')
  await toggle().trigger('click')
  expect(toggle().attributes('aria-expanded')).toBe('true')
  return toggle
}
