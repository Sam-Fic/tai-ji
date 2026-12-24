/**
 * useExtensionHostBridge 壳层装配族单测合并产物（容器导航执行器接线 + 宿主薄命令分叉）。
 *
 * 机械合并产物（同目录合并；源文件见各节横幅「← 原路径」）。同被测对象 initExtensionHostBridge，
 * happy-dom 环境同档；mock 面合并规则：
 * - useCommandStore 桩三处（两源文件）逐字同款 → 单工厂；
 * - '@/api' 两源工厂均为 spread actual 局部覆写且键不相交（workflowNextList /
 *   subagentAction / workflowAction）→ 合并为单工厂，覆写键并集；
 * - ws-client 为转发型部分 mock（send 观测后透传，真 connect/getState 保留），随
 *   host-commands 节生效于全文件——透传语义对 container-navigation 节行为零改变。
 * 重名顶层标识符（FOCUS_SESSION/seedRunningRecord）因外层 describe 作用域隔离；
 * 各源文件的模块级 beforeEach/afterEach 随节下沉（作用域不变）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-extension-host-bridge-bundle.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import type { GuiComponent, GuiComponentProps } from '@zhushanwen/extension-protocol'
import { ACTION_EXECUTOR_KEY, CONTAINER_NAVIGATION_KEY, GuiComponentRenderer, type ActionExecutor } from '@taiji/ui/rendering-protocol'
import { ViewHost, VIEW_HOST_SOURCE_KEY, type ViewHostSource } from '@taiji/ui/extension-host'
import { ContainerNavigationExecutor } from '@taiji/core'
import { bindDrawerSessionId, bindSubagentLookup, getDrawerControlState, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import { getOverlayControlState, getWorkspaceState, _resetOverlayForTest } from '@taiji/core/domain/overlay'
import type { Subagent } from '@taiji/shared'
import { getExtensionBus, initExtensionHostBridge, HEADER_ACTIONS_SOURCE_KEY, __testing } from '@/composables/shell/useExtensionHostBridge'
import { useToast } from '@/composables/useToast'
import { useSubagentStore } from '@/stores/subagent'
import { useWorkflowNextStore } from '@/stores/workflow-next'

// ── mock 区（产物文件顶，工厂与引用变量同作用域）─────────────────────────────

// ws-client：spread actual 仅覆写 send（provider 链帧观测；真 connect/getState 保留——
// connected watcher 依赖真实状态机，测试态恒 disconnected、重放器不触发）
const transportSendSpy = vi.fn()
vi.mock('@taiji/core/transport/ws-client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    send: (...args: unknown[]) => transportSendSpy(...args),
  }
})

// @/api：spread actual 仅覆写 session 域三成员——workflow-next store 拉取面
// workflowNextList（导航 hasData 夹具供数，缺省恒空列表）+ 薄命令分叉直调的
// subagentAction/workflowAction 两个生命周期 RPC。测试 env VITE_MOCK=true →
// actual.session 即 core mock 域；spread 保留其余成员，stores 经门面对它的消费不受截断。
const { workflowNextListMock, subagentActionSpy, workflowActionSpy } = vi.hoisted(() => ({
  workflowNextListMock: vi.fn(),
  subagentActionSpy: vi.fn(),
  workflowActionSpy: vi.fn(),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  return {
    ...actual,
    session: { ...actual.session, workflowNextList: workflowNextListMock, subagentAction: subagentActionSpy, workflowAction: workflowActionSpy },
  }
})

// commandStore：bridge 装配即调 useCommandStore()（依赖 getPlatform().storage），stub 判定输入
// （两源文件同款 mock）
vi.mock('@/composables/features/command/useCommandStore', () => ({
  useCommandStore: () => ({ getCommands: () => [] as Array<{ name: string }> }),
}))

// ======================================================================
// ← src/__tests__/composables/useExtensionHostBridge-container-navigation.test.ts
// ======================================================================

describe('useExtensionHostBridge-container-navigation', () => {
/**
 * useExtensionHostBridge-container-navigation.test.ts —— 容器导航执行器壳层接线单测
 * （容器扩展点统一 §6.4；bridge 的 CONTAINER_NAVIGATION_KEY 装配段）。
 *
 * 被测行为（initExtensionHostBridge 装配的生产 lookup/sink）：
 * - lookup.resolveTargets：内置抽屉声明命中（contentSlotRegistry 声明分支）/
 *   浮层内置 OVERLAY_REGISTRY 投影补解析 / 双未命中 → []（unknown-target）；
 * - lookup.hasData：workflow 唯一 openableWithoutData=false 成员的数据事实判据
 *   （焦点会话 workflow runs 分区非空才放行）；
 * - sink.openDrawerTab：剥内置前缀 + params 透传（subagentId → subagent 记录反查）；
 * - sink.openOverlayContent：scheduler 直开 / workflow 凭 runId 参数化通道；
 * - bindSubagentLookup：openDrawerTab('subagent') 的 subagentId 反查读 renderer
 *   subagent store 分区。
 *
 * 校验逻辑本体（全局 id 解析/族匹配/会话优先级）归 core 执行器，container-navigation.test.ts
 * 已承载；本文件断言「壳层装配的端口接到了真实数据源与真实写入端」——效果断言消费
 * core drawer/overlay 域控制态真值（非 mock 回放）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/useExtensionHostBridge-container-navigation.test.ts
 */

// ── 夹具 ─────────────────────────────────────────────────────────────────

/** drawer 域绑定的焦点会话（导航执行器 getBoundSessionId 消费焦点会话）。 */
const FOCUS_SESSION = 'session-focus-1'

/** 壳层装配的生产导航执行器（initExtensionHostBridge provide 的 CONTAINER_NAVIGATION_KEY）。
 *  断言消费 core 执行器的结构化结果（ui 注入接口的 navigate 返回 void，生产实例是 core
 *  类——结构型适配零包装，结果类型经 core 类取回）。 */
function initBridgeNavigator(): InstanceType<typeof ContainerNavigationExecutor> {
  const provided: Array<{ key: unknown; value: unknown }> = []
  const app = {
    provide(key: unknown, value: unknown) {
      provided.push({ key, value })
      return app
    },
  }
  initExtensionHostBridge(app as never)
  const executor = provided.find((p) => p.key === CONTAINER_NAVIGATION_KEY)?.value
  if (!executor) throw new Error('CONTAINER_NAVIGATION_KEY 未 provide')
  return executor as InstanceType<typeof ContainerNavigationExecutor>
}

/** running 态 subagent 记录种子（记录反查判据：subagentId 命中分区）。 */
function seedRunningRecord(subagentId: string): void {
  const record: Subagent = {
    subagentId,
    sessionFile: null,
    agent: 'reviewer',
    slug: 'reviewer',
    task: '审一遍 PR #123',
    status: 'running',
    startedAt: 1,
  }
  useSubagentStore().applyRecords(FOCUS_SESSION, [record])
}

/** workflow run 视图种子（hasData 判据：焦点会话 runs 分区非空）。经 store 唯一写权威
 *  入口 refresh 拉取（@/api mock 供夹具——生产同链写入，不直写私有分区）。 */
function seedWorkflowRun(runId: string): void {
  workflowNextListMock.mockResolvedValue({
    runs: [{
      runId,
      mainSessionId: FOCUS_SESSION,
      workflowName: 'build',
      spec: { args: {}, workspace: '/tmp' },
      artifactsDir: `/tmp/wf-test/${runId}/artifacts`,
      runLogPath: `/tmp/wf-test/runs/${runId}.jsonl`,
      status: 'running',
      owner: { pid: 1 },
      ownerAlive: true,
      steps: [],
      seq: 1,
      createdAt: 0,
      lastEventTs: 0,
      elapsed: 0,
      terminal: false,
      resumable: { resumable: false, code: 'already_terminal' },
      ops: { stop: { allowed: true }, discard: { allowed: true }, resume: { allowed: false }, setModel: { allowed: false } },
      usageTotal: { input: 0, output: 0 },
    }],
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  bindDrawerSessionId(ref<string | null>(FOCUS_SESSION))
  _resetDrawerForTest()
  _resetOverlayForTest()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  __testing.lastInitHandles?.dispose()
  __testing.lastInitHandles = null
  // 解绑 subagent 记录反查（core 域模块级绑定，防跨用例残留——测试隔离用）
  bindSubagentLookup(null)
  bindDrawerSessionId(ref<string | null>(null))
  workflowNextListMock.mockReset()
  vi.restoreAllMocks()
})

// ── lookup.resolveTargets 三分支 ──────────────────────────────────────────

describe('lookup.resolveTargets：内置抽屉声明 → 浮层注册表投影 → 双未命中', () => {
  it('ui.subagent 命中内置抽屉声明：放行至 drawer sink，记录反查命中后开 subagent tab', () => {
    seedRunningRecord('sub-42')
    const navigator = initBridgeNavigator()

    const result = navigator.navigate({
      kind: 'drawer',
      tabId: 'ui.subagent',
      params: { subagentId: 'sub-42' },
    })

    expect(result.ok).toBe(true)
    // sink.openDrawerTab → core openDrawerTab('subagent', {subagentId}) → 反查命中 →
    // openSubagent 编排写选中态 + 开抽屉（core 控制态真值断言）
    const drawer = getDrawerControlState()
    expect(drawer.isOpen).toBe(true)
    expect(drawer.activeTab).toBe('subagent')
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('ui.scheduler 不经声明通道：OVERLAY_REGISTRY 投影补解析 → overlay sink 直开 scheduler（workspace 载荷）', () => {
    const navigator = initBridgeNavigator()

    const result = navigator.navigate({ kind: 'overlay', tabId: 'ui.scheduler' })

    expect(result.ok).toBe(true)
    // sink.openOverlayContent → core openOverlayContent('scheduler') → openOverlayWorkspace
    // （overlay 重构：scheduler 分支写 workspace 固定任务列表 tab + 开 workspace 载荷浮层）
    const overlay = getOverlayControlState()
    expect(overlay.isOpen).toBe(true)
    expect(overlay.current).toEqual({ kind: 'workspace', payload: { sessionId: FOCUS_SESSION } })
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('声明与浮层注册表双未命中 → unknown-target 一行 warning，零容器状态写入', () => {
    const navigator = initBridgeNavigator()

    const result = navigator.navigate({ kind: 'overlay', tabId: 'ui.does-not-exist' })

    expect(result).toMatchObject({ ok: false, reason: 'unknown-target' })
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("'ui.does-not-exist' 不存在"))
    expect(getDrawerControlState().isOpen).toBe(false)
    expect(getOverlayControlState().isOpen).toBe(false)
  })
})

// ── lookup.hasData：overlay 重构后内置段 openableWithoutData 全 true（workflow 有列表页）
// 端口不再被内置段消费，形状保留供声明侧 false 成员；workflow 无数据也放行（列表页）──

describe('lookup.hasData：workflow 空数据也放行（列表页形态，openableWithoutData=true）', () => {
  it('焦点会话无 runs → 不走数据事实门，直接放行开 workspace 浮层（工作流列表页空数据可进）', () => {
    const navigator = initBridgeNavigator()

    const result = navigator.navigate({
      kind: 'overlay',
      tabId: 'ui.workflow',
      params: { runId: 'run-7' },
    })

    expect(result.ok).toBe(true)
    // openOverlayContent workflow 分支 → openOverlayWorkspace：先写 workspace run 实例 tab
    // 再开 workspace 载荷浮层（骨架由实例页挂载加载，core 不经注入桥直写）
    const overlay = getOverlayControlState()
    expect(overlay.isOpen).toBe(true)
    expect(overlay.current).toEqual({ kind: 'workspace', payload: { sessionId: FOCUS_SESSION } })
    expect(getWorkspaceState().l2.workflow.tabs.some((t) => 'runId' in t && t.runId === 'run-7')).toBe(true)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('焦点会话有 runs → 放行（workflow 凭 runId 走参数化通道——数据事实不再门禁）', async () => {
    seedWorkflowRun('run-7')
    await useWorkflowNextStore().refresh(FOCUS_SESSION)
    const navigator = initBridgeNavigator()

    const result = navigator.navigate({
      kind: 'overlay',
      tabId: 'ui.workflow',
      params: { runId: 'run-7' },
    })

    expect(result.ok).toBe(true)
    // workflow 打开直写 workspace（openOverlayWorkspace）；本用例断言校验链放行 + 未误报 not-openable
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('非 workflow 目标不走数据事实判据（hasData 仅 openableWithoutData=false 成员可达）', () => {
    seedRunningRecord('sub-42')
    const navigator = initBridgeNavigator()

    // ui.subagent 声明 openableWithoutData=true：无 runs 也不查数据事实，直接放行
    const result = navigator.navigate({ kind: 'drawer', tabId: 'ui.subagent' })

    expect(result.ok).toBe(true)
    expect(getDrawerControlState().isOpen).toBe(true)
  })
})
})

// ======================================================================
// ← src/__tests__/composables/useExtensionHostBridge-host-commands.test.ts
// ======================================================================

describe('useExtensionHostBridge-host-commands', () => {
/**
 * useExtensionHostBridge-host-commands.test.ts —— 宿主薄命令分叉单测
 * （tray-panel-interact §3.3 D4 / U3 段 2；RL6 + RL2 落点）。
 *
 * 被测行为（commandExecutor 分叉 + 四条 taiji.* 薄命令登记）：
 * - RL6-A（四条逐一）：action-bar commandId 命中薄命令表 → 直调 session 域 RPC
 *   （session.subagentAction / session.workflowAction），参数映射 subagentId→subagentId /
 *   slug+task / runId；不经 plugin.executeCommand（provider 链零帧）；成功后 info toast
 *   回执（目标 id 回显——终态交互样例 / V3/V4「toast 回执出现」）；
 * - 未命中：provider 插件命令照旧发 plugin.executeCommand 帧（scheduler-manager 形态，
 *   既有链零变化）；
 * - RL6-B：execute reject → 错误 toast 通道触发（失败原因 + 恢复指引 + 目标会话定位），
 *   且无行状态写入（不乐观翻转）；
 * - RL2：未注册 commandId 点击后 ERR6 error 事件出声（不静默失效）、不泄漏进 provider 链；
 *   且按钮本地置灰渲染禁用（E3 同款——impl-plan u-lifecycle-main 验收②「渲染禁用断言」），
 *   置灰后再击被 guard 拦下（零重复分派）。
 *
 * 渲染路径与生产同链：guiTree action-bar 条目 → GuiComponentRenderer（TrayWidgetPanel
 * 同款渲染器）→ Actionbar 原语 → 壳层 provide 的 ACTION_EXECUTOR_KEY（initExtensionHostBridge
 * 装配时捕获）→ commandRegistry.execute → commandExecutor 分叉。每条用例以用户可见 DOM
 * 断言（按钮存在 / 可点 / 文案）托底（三视角之使用者 + 观察者）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/useExtensionHostBridge-host-commands.test.ts
 */

// ── 夹具 ─────────────────────────────────────────────────────────────────

/** drawer 域绑定的焦点会话（托盘面板分区恒等于焦点会话——设计 D4）。 */
const FOCUS_SESSION = 'session-focus-1'

type ActionItems = GuiComponentProps['action-bar']['items']

/** 确定性微任务排空：execute 链（ensureActivated → executor → RPC）跨多轮 await，
 *  macrotask 边界保证全部微任务已 drain（禁 vi.waitFor 轮询——TEST-STRATEGY
 *  「异步等待写法」第 1 条：有完成信号即直接 await，微任务清空是事件循环构造性保证）。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** provider 链帧（plugin.executeCommand）观测：薄命令路径必须零帧。 */
const providerFrames = (): Array<{ type: string; payload: { pluginId: string; commandId: string; args?: unknown } }> =>
  transportSendSpy.mock.calls
    .map((call) => call[0] as { type: string; payload: { pluginId: string; commandId: string; args?: unknown } })
    .filter((frame) => frame.type === 'plugin.executeCommand')

/** 装配桥并捕获 app.provide 键值对，取壳层真实命令执行器（action-bar 点击的生产入口）。 */
function initBridge(): ActionExecutor {
  const provided: Array<{ key: unknown; value: unknown }> = []
  const app = {
    provide(key: unknown, value: unknown) {
      provided.push({ key, value })
      return app
    },
  }
  initExtensionHostBridge(app as never)
  const executor = provided.find((p) => p.key === ACTION_EXECUTOR_KEY)?.value as ActionExecutor | undefined
  if (!executor) throw new Error('ACTION_EXECUTOR_KEY 未 provide')
  return executor
}

/** 装配桥并捕获 HEADER_ACTIONS_SOURCE_KEY（headerAction 点击的生产入口，E3 端口）。 */
function initHeaderActionsSource(): { executeCommand: (commandId: string) => boolean } {
  const provided: Array<{ key: unknown; value: unknown }> = []
  const app = {
    provide(key: unknown, value: unknown) {
      provided.push({ key, value })
      return app
    },
  }
  initExtensionHostBridge(app as never)
  const source = provided.find((p) => p.key === HEADER_ACTIONS_SOURCE_KEY)?.value as
    | { executeCommand: (commandId: string) => boolean }
    | undefined
  if (!source) throw new Error('HEADER_ACTIONS_SOURCE_KEY 未 provide')
  return source
}

/** 生产同链渲染：guiTree action-bar → GuiComponentRenderer → Actionbar（壳层执行器注入）。 */
function mountActionBar(items: ActionItems, executor: ActionExecutor) {
  return mount(GuiComponentRenderer, {
    props: {
      component: { type: 'action-bar', props: { items } } satisfies GuiComponent<'action-bar'>,
    },
    global: { provide: { [ACTION_EXECUTOR_KEY as symbol]: executor } },
  })
}

/** 末条 toast（模块单例跨用例共享，beforeEach 已清空在列）。 */
function lastToast(): { type: string; message: string; sessionId?: string } {
  const { toasts } = useToast()
  const last = toasts.value[toasts.value.length - 1]
  if (!last) throw new Error('无 toast 入列')
  return { type: last.type, message: last.message, ...(last.sessionId !== undefined ? { sessionId: last.sessionId } : {}) }
}

/** running 态 subagent 记录种子（断言失败路径不乐观翻转）。 */
function seedRunningRecord(subagentId: string): Subagent {
  const record: Subagent = {
    subagentId,
    sessionFile: null,
    agent: 'reviewer',
    slug: 'reviewer',
    task: '审一遍 PR #123',
    status: 'running',
    startedAt: 1,
  }
  useSubagentStore().applyRecords(FOCUS_SESSION, [record])
  return record
}

beforeEach(() => {
  setActivePinia(createPinia())
  bindDrawerSessionId(ref<string | null>(FOCUS_SESSION))
  const { toasts, remove } = useToast()
  while (toasts.value.length > 0) remove(toasts.value[0].id)
})

afterEach(() => {
  __testing.lastInitHandles?.dispose()
  __testing.lastInitHandles = null
  subagentActionSpy.mockReset()
  workflowActionSpy.mockReset()
  transportSendSpy.mockReset()
  // 解绑焦点会话（防跨用例残留）
  bindDrawerSessionId(ref<string | null>(null))
})

// ── RL6-A：taiji.* 命中直转 session 域 RPC（四条逐一）────────────────────

describe('RL6-A 宿主薄命令分叉：taiji.* 命中直转 session 域 RPC（四条逐一）', () => {
  it('taiji.subagentCancel：args.subagentId → subagentId 映射，cancel RPC 直达、provider 链零帧', async () => {
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{ id: 'cancel-1', label: '取消', commandId: 'taiji.subagentCancel', args: { subagentId: 'sub-42' } }],
      executor,
    )
    // 用户可见 DOM：按钮在、可点（无 disabled 属性）、文案可见
    const btn = wrapper.find('[data-testid="gui-action-bar-item-cancel-1"]')
    expect(btn.exists()).toBe(true)
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(btn.text()).toContain('取消')

    await btn.trigger('click')
    await flush()

    expect(subagentActionSpy).toHaveBeenCalledTimes(1)
    expect(subagentActionSpy).toHaveBeenCalledWith(FOCUS_SESSION, 'cancel', { subagentId: 'sub-42' })
    expect(workflowActionSpy).not.toHaveBeenCalled()
    expect(providerFrames()).toHaveLength(0)
    // 成功回执（终态交互样例 / V3「toast 回执出现」）：info 档 + 目标 id 回显 + 会话定位
    expect(lastToast()).toEqual({ type: 'info', message: '已取消 sub-42', sessionId: FOCUS_SESSION })
    wrapper.unmount()
  })

  it('taiji.subagentRetry：slug+task 原样透传，start RPC 直达（同任务重派发新记录）', async () => {
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{
        id: 'retry-1',
        label: '重试',
        commandId: 'taiji.subagentRetry',
        args: { slug: 'reviewer', task: '审一遍 PR #123' },
      }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-retry-1"]')
    expect(btn.exists()).toBe(true)
    expect(btn.text()).toContain('重试')

    await btn.trigger('click')
    await flush()

    expect(subagentActionSpy).toHaveBeenCalledTimes(1)
    expect(subagentActionSpy).toHaveBeenCalledWith(FOCUS_SESSION, 'start', {
      slug: 'reviewer',
      task: '审一遍 PR #123',
    })
    expect(workflowActionSpy).not.toHaveBeenCalled()
    expect(providerFrames()).toHaveLength(0)
    expect(lastToast()).toEqual({ type: 'info', message: '已重新派发 reviewer', sessionId: FOCUS_SESSION })
    wrapper.unmount()
  })

  it('taiji.workflowAbort：args.runId 直达 stop RPC（B6 G6-2b 动词收敛），provider 链零帧', async () => {
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{ id: 'abort-1', label: '中止', commandId: 'taiji.workflowAbort', args: { runId: 'run-7' } }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    expect(btn.exists()).toBe(true)
    expect(btn.text()).toContain('中止')

    await btn.trigger('click')
    await flush()

    expect(workflowActionSpy).toHaveBeenCalledTimes(1)
    expect(workflowActionSpy).toHaveBeenCalledWith(FOCUS_SESSION, 'stop', 'run-7')
    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(providerFrames()).toHaveLength(0)
    expect(lastToast()).toEqual({ type: 'info', message: '已中止 run-7', sessionId: FOCUS_SESSION })
    wrapper.unmount()
  })

  it('taiji.workflowResume：args.runId 直达 resume RPC（interrupted 续跑）', async () => {
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{ id: 'resume-1', label: '续跑', commandId: 'taiji.workflowResume', args: { runId: 'run-7' } }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-resume-1"]')
    expect(btn.exists()).toBe(true)
    expect(btn.text()).toContain('续跑')

    await btn.trigger('click')
    await flush()

    expect(workflowActionSpy).toHaveBeenCalledTimes(1)
    expect(workflowActionSpy).toHaveBeenCalledWith(FOCUS_SESSION, 'resume', 'run-7')
    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(providerFrames()).toHaveLength(0)
    expect(lastToast()).toEqual({ type: 'info', message: '已续跑 run-7', sessionId: FOCUS_SESSION })
    wrapper.unmount()
  })
})

// ── 未命中：既有 provider 链零变化 ────────────────────────────────────────

// ── 命令声明的视图会话注入（overlay 重构「定时任务挂点」声明驱动）──────────

/**
 * 注册一条带视图会话注入声明的命令（既有通路：贡献记录 + status-change active 重放）。
 * viewSessionArg 是 command 贡献声明字段（声明侧自带插件自己的参数名），宿主按声明注入。
 */
function registerSchedulerCommand(): void {
  const handles = __testing.lastInitHandles
  if (!handles) throw new Error('initExtensionHostBridge 未写入 __testing.lastInitHandles')
  handles.contributions.registerContribution({
    pluginId: 'scheduler-manager',
    contributionId: 'scheduler-manager.toggle',
    type: 'command',
    placement: 'panel.header',
    available: false,
    command: { title: '暂停/恢复定时任务', viewSessionArg: 'sessionId' },
  })
  getExtensionBus().emit({ kind: 'plugin-status-change', pluginId: 'scheduler-manager', status: 'active' })
}

describe('ActionExecutor ctx 注入：按命令声明的 viewSessionArg 合入 ctx.viewSessionId', () => {
  it('声明 viewSessionArg 的命令 + ctx.viewSessionId → args 构造新对象（原 args 浅拷贝 + args[viewSessionArg]），帧带归属会话', async () => {
    const executor = initBridge()
    registerSchedulerCommand()

    const args = { id: 'job-9', enabled: false }
    await executor.execute('scheduler-manager.toggle', args, { viewSessionId: FOCUS_SESSION })
    await flush()

    expect(providerFrames()).toEqual([
      {
        type: 'plugin.executeCommand',
        payload: { pluginId: 'scheduler-manager', commandId: 'scheduler-manager.toggle', args: { id: 'job-9', enabled: false, sessionId: FOCUS_SESSION } },
      },
    ])
    // 原 args 对象不被改写（构造新对象，非原地合入）
    expect(args).toEqual({ id: 'job-9', enabled: false })
  })

  it('未声明 viewSessionArg 的命令带 ctx → args 逐字节不变（注入按声明，不按插件归属）', async () => {
    const executor = initBridge()
    registerSchedulerCommand()
    const handles = __testing.lastInitHandles
    if (!handles) throw new Error('initExtensionHostBridge 未写入 __testing.lastInitHandles')
    handles.contributions.registerContribution({
      pluginId: 'other-plugin',
      contributionId: 'other-plugin.do',
      type: 'command',
      placement: 'panel.header',
      available: false,
      command: { title: '其它插件命令' },
    })
    getExtensionBus().emit({ kind: 'plugin-status-change', pluginId: 'other-plugin', status: 'active' })

    await executor.execute('other-plugin.do', { id: 'x-1' }, { viewSessionId: FOCUS_SESSION })
    await flush()

    expect(providerFrames()).toEqual([
      {
        type: 'plugin.executeCommand',
        payload: { pluginId: 'other-plugin', commandId: 'other-plugin.do', args: { id: 'x-1' } },
      },
    ])
  })

  it('非 scheduler-manager 插件的命令只要声明 viewSessionArg 也按声明注入（宿主零插件 id 知识，参数名由声明自带）', async () => {
    const executor = initBridge()
    const handles = __testing.lastInitHandles
    if (!handles) throw new Error('initExtensionHostBridge 未写入 __testing.lastInitHandles')
    handles.contributions.registerContribution({
      pluginId: 'other-plugin',
      contributionId: 'other-plugin.do',
      type: 'command',
      placement: 'panel.header',
      available: false,
      command: { title: '其它插件命令', viewSessionArg: 'ownerSession' },
    })
    getExtensionBus().emit({ kind: 'plugin-status-change', pluginId: 'other-plugin', status: 'active' })

    await executor.execute('other-plugin.do', { id: 'x-1' }, { viewSessionId: FOCUS_SESSION })
    await flush()

    expect(providerFrames()).toEqual([
      {
        type: 'plugin.executeCommand',
        payload: { pluginId: 'other-plugin', commandId: 'other-plugin.do', args: { id: 'x-1', ownerSession: FOCUS_SESSION } },
      },
    ])
  })

  it('声明 viewSessionArg 的命令无 ctx（ctx 未传/viewSessionId 空）→ args 不变（含 args 仍 undefined）', async () => {
    const executor = initBridge()
    registerSchedulerCommand()

    await executor.execute('scheduler-manager.toggle', { id: 'job-9' })
    await executor.execute('scheduler-manager.toggle', { id: 'job-10' }, { viewSessionId: '' })
    await flush()

    expect(providerFrames().map((f) => f.payload.args)).toEqual([{ id: 'job-9' }, { id: 'job-10' }])
  })
})

describe('ViewHost 视图会话响应式源：切会话不重挂，树内写命令 args.sessionId 跟随新会话', () => {
  /** 挂载真实 ViewHost（生产壳同链：ViewHost → GuiComponentRenderer → action-bar → ACTION_EXECUTOR_KEY）。
   *  切会话通过 setProps 换 scope（模拟快捷面板 / HeaderActionsHost / Composer 工具栏 / SchedulerPane
   *  等跨会话复用挂载位：scope 变、组件不重挂）。 */
  function mountViewHost(executor: ActionExecutor) {
    const store: ViewHostSource = {
      getView: (_sessionId, viewId) =>
        viewId === 'scheduler.modal'
          ? {
              viewId,
              pluginId: 'scheduler-manager',
              guiTree: [
                {
                  type: 'action-bar',
                  props: {
                    items: [
                      { id: 'toggle-1', label: '暂停', commandId: 'scheduler-manager.toggle', args: { id: 'job-9', enabled: false } },
                    ],
                  },
                },
              ],
              updatedAt: 1,
            }
          : undefined,
      getViewIds: () => [],
    }
    return mount(ViewHost, {
      props: { viewId: 'scheduler.modal', scope: { kind: 'session', sessionId: 'sess-a' } },
      global: {
        provide: {
          [VIEW_HOST_SOURCE_KEY as symbol]: store,
          [ACTION_EXECUTOR_KEY as symbol]: executor,
        },
      },
    })
  }

  it('scope 换会话 → 不重挂且 toggle 命令 args.sessionId = 新会话（旧会话不残留）', async () => {
    const executor = initBridge()
    registerSchedulerCommand()
    const wrapper = mountViewHost(executor)
    await flush()

    const btn = wrapper.find('[data-testid="gui-action-bar-item-toggle-1"]')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    await flush()
    expect(providerFrames().at(-1)?.payload).toEqual({
      pluginId: 'scheduler-manager',
      commandId: 'scheduler-manager.toggle',
      args: { id: 'job-9', enabled: false, sessionId: 'sess-a' },
    })

    // 切会话（跨会话重建 workspace）：scope 变化、组件实例不重建
    await wrapper.setProps({ scope: { kind: 'session', sessionId: 'sess-b' } })
    await flush()
    await wrapper.find('[data-testid="gui-action-bar-item-toggle-1"]').trigger('click')
    await flush()
    expect(providerFrames().at(-1)?.payload).toEqual({
      pluginId: 'scheduler-manager',
      commandId: 'scheduler-manager.toggle',
      args: { id: 'job-9', enabled: false, sessionId: 'sess-b' },
    })
    wrapper.unmount()
  })
})

describe('未命中走既有 provider 链（scheduler-manager 形态零变化）', () => {
  it('provider 插件命令点击照旧发 plugin.executeCommand 帧，零 session RPC', async () => {
    const executor = initBridge()
    const handles = __testing.lastInitHandles
    if (!handles) throw new Error('initExtensionHostBridge 未写入 __testing.lastInitHandles')
    // 经 external 声明 + plugin-status-change active 重放注册进 CommandRegistry（既有通路）
    handles.contributions.registerContribution({
      pluginId: 'scheduler-manager',
      contributionId: 'scheduler-manager.toggle',
      type: 'command',
      placement: 'panel.header',
      available: false,
      command: { title: '暂停/恢复定时任务' },
    })
    getExtensionBus().emit({ kind: 'plugin-status-change', pluginId: 'scheduler-manager', status: 'active' })

    const wrapper = mountActionBar(
      [{ id: 'toggle-1', label: '暂停', commandId: 'scheduler-manager.toggle', args: { id: 'job-9' } }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-toggle-1"]')
    expect(btn.exists()).toBe(true)
    expect(btn.attributes('disabled')).toBeUndefined()

    await btn.trigger('click')
    await flush()

    expect(providerFrames()).toEqual([
      {
        type: 'plugin.executeCommand',
        payload: { pluginId: 'scheduler-manager', commandId: 'scheduler-manager.toggle', args: { id: 'job-9' } },
      },
    ])
    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(workflowActionSpy).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})

// ── RL2：未注册 commandId 不静默失效 ──────────────────────────────────────

describe('RL2 未注册 commandId 不静默失效', () => {
  it('点击未注册 commandId → ERR6 出声 + 按钮本地置灰渲染禁用（E3 同款）+ 不泄漏进 provider 链', async () => {
    const executor = initBridge()
    const errors: Array<{ source: string; message: string }> = []
    const off = getExtensionBus().on('error', (e) => errors.push({ source: e.source, message: e.message }))

    const wrapper = mountActionBar(
      [{ id: 'ghost-1', label: '幽灵按钮', commandId: 'taiji.notRegistered' }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-ghost-1"]')
    expect(btn.exists()).toBe(true)
    // 首击放行（置灰发生在命令回执之后）：点击前按钮为可点形态
    expect(btn.attributes('disabled')).toBeUndefined()

    await btn.trigger('click')
    await flush()

    // ERR6 出声（command-registry.ts execute 未命中分支）：误指/未注册不静默 no-op
    expect(errors).toEqual([
      { source: 'CommandRegistry', message: 'command not found: taiji.notRegistered' },
    ])
    // E3 同款本地置灰（RL2 渲染禁用断言，impl-plan u-lifecycle-main 验收②）：执行器回报
    // 命令缺失 → 按钮渲染禁用；零 RPC、零 provider 帧（误指 id 不泄漏进任何执行链）
    expect(wrapper.find('[data-testid="gui-action-bar-item-ghost-1"]').attributes('disabled')).toBeDefined()
    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(workflowActionSpy).not.toHaveBeenCalled()
    expect(providerFrames()).toHaveLength(0)

    // 置灰后再击：组件内 guard 拦截（与 disabled 属性双重一致），无重复分派、无重复 ERR6
    await wrapper.find('[data-testid="gui-action-bar-item-ghost-1"]').trigger('click')
    await flush()
    expect(errors).toHaveLength(1)
    expect(providerFrames()).toHaveLength(0)
    off()
    wrapper.unmount()
  })
})

// ── RL6-B：失败回执与无乐观翻转 ──────────────────────────────────────────

describe('RL6-B 失败回执：execute reject → 错误 toast，无行状态写入', () => {
  it('cancel RPC reject → 错误 toast（失败原因 + 恢复指引 + 会话定位），记录保持 running 不翻转', async () => {
    const executor = initBridge()
    seedRunningRecord('sub-42')
    subagentActionSpy.mockRejectedValue(new Error('runtime unavailable (ws not open)'))

    const wrapper = mountActionBar(
      [{ id: 'cancel-1', label: '取消', commandId: 'taiji.subagentCancel', args: { subagentId: 'sub-42' } }],
      executor,
    )
    await wrapper.find('[data-testid="gui-action-bar-item-cancel-1"]').trigger('click')
    await flush()

    // 错误 toast 通道：失败原因 + 恢复指引 + 目标会话定位（定位行点击可跳转）
    expect(lastToast()).toEqual({
      type: 'error',
      message: '取消失败：runtime unavailable (ws not open)。请在该子代理所属的会话中重试',
      sessionId: FOCUS_SESSION,
    })
    // 无行状态写入：种子记录原样保持（不乐观翻转——事实源是扩展 SubagentStore 重推）
    const records = useSubagentStore().getRecordsBySession(FOCUS_SESSION)
    expect(records).toHaveLength(1)
    expect(records[0].status).toBe('running')
    expect(records[0].subagentId).toBe('sub-42')
    // provider 链同样零帧（失败不回落重试）
    expect(providerFrames()).toHaveLength(0)
    wrapper.unmount()
  })

  it('abort RPC reject → 错误 toast（工作流专属恢复指引），workflow 记录零写入', async () => {
    const executor = initBridge()
    workflowActionSpy.mockRejectedValue(new Error('run not found'))

    const wrapper = mountActionBar(
      [{ id: 'abort-1', label: '中止', commandId: 'taiji.workflowAbort', args: { runId: 'run-7' } }],
      executor,
    )
    await wrapper.find('[data-testid="gui-action-bar-item-abort-1"]').trigger('click')
    await flush()

    expect(lastToast()).toEqual({
      type: 'error',
      message: '中止失败：run not found。请在该工作流所属的会话中重试',
      sessionId: FOCUS_SESSION,
    })
    expect(useWorkflowNextStore().runsOf(FOCUS_SESSION).value).toEqual([])
    expect(providerFrames()).toHaveLength(0)
    wrapper.unmount()
  })

  it('按钮未声明参数 → fail-fast 出声（toast 指明缺失参数），不发空 RPC', async () => {
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{ id: 'cancel-1', label: '取消', commandId: 'taiji.subagentCancel' }],
      executor,
    )
    await wrapper.find('[data-testid="gui-action-bar-item-cancel-1"]').trigger('click')
    await flush()

    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(lastToast().message).toContain('按钮未提供 subagentId 参数（扩展声明缺失）')
    expect(lastToast().type).toBe('error')
    wrapper.unmount()
  })

  it('无焦点会话 → 操作未执行 toast（结构态失败自带恢复指引），不发 RPC', async () => {
    bindDrawerSessionId(ref<string | null>(null))
    const executor = initBridge()
    const wrapper = mountActionBar(
      [{ id: 'cancel-1', label: '取消', commandId: 'taiji.subagentCancel', args: { subagentId: 'sub-42' } }],
      executor,
    )
    await wrapper.find('[data-testid="gui-action-bar-item-cancel-1"]').trigger('click')
    await flush()

    expect(subagentActionSpy).not.toHaveBeenCalled()
    expect(workflowActionSpy).not.toHaveBeenCalled()
    expect(lastToast()).toEqual({
      type: 'error',
      message: '操作未执行：未定位到目标会话，请先打开一个会话再试',
    })
    wrapper.unmount()
  })

  it('confirm 项再击后 RPC reject → 在途态复位 idle（转圈消失）不置灰可重试，错误 toast 照旧', async () => {
    // reject 属执行失败（业务拒绝如 lock_held 或 WS 传输失败），非命令缺失：只复位在途相位，
    // 不进 commandMissing 置灰（命令缺失 false 置灰由上方 ghost-1 用例锁定）。失败后无重推也
    // 必须可重试，不能永久灰禁。
    const executor = initBridge()
    seedRunningRecord('sub-42')
    subagentActionSpy.mockRejectedValueOnce(new Error('lock_held: another operation in progress'))

    const wrapper = mountActionBar(
      [{
        id: 'cancel-1',
        label: '取消',
        commandId: 'taiji.subagentCancel',
        args: { subagentId: 'sub-42' },
        confirm: '确认取消？',
      }],
      executor,
    )
    const btn = wrapper.find('[data-testid="gui-action-bar-item-cancel-1"]')
    await btn.trigger('click') // 首击 → 确认态
    expect(btn.attributes('data-confirm-phase')).toBe('confirming')
    await btn.trigger('click') // 再击 → 在途态 + 分派
    expect(btn.attributes('data-confirm-phase')).toBe('in-flight')
    await flush()

    // settle 失败 → 相位回 idle 且不置灰：转圈消失、可重试；错误 toast 照旧
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(lastToast().type).toBe('error')
    expect(providerFrames()).toHaveLength(0)

    // 恢复成功后立即重试（无重推 items）：confirm 两击重新发起第二次 RPC，settle 后回 idle
    subagentActionSpy.mockResolvedValueOnce({ ok: true })
    await btn.trigger('click')
    await btn.trigger('click')
    await flush()
    expect(subagentActionSpy).toHaveBeenCalledTimes(2)
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(lastToast().type).toBe('info')
    wrapper.unmount()
  })

  it('headerAction 端口（E3）执行薄命令失败 → 拒绝在端口内收口，同步可用性回执不变', async () => {
    // 薄命令 RPC/参数失败时 commandRegistry.execute 以 reject 落地（失败信号双通道）；
    // 本端口只消费同步可用性回执、无在途态——拒绝必须在此 catch 收口，逸出即成未处理
    // 拒绝（vitest 红灯）
    const source = initHeaderActionsSource()
    await source.executeCommand('taiji.workflowAbort')
    await flush()

    // 可用性回执（已注册 → true）与失败 toast 照旧；provider 链零帧（薄命令不回落）
    expect(providerFrames()).toHaveLength(0)
    expect(lastToast().type).toBe('error')
  })
})
})
