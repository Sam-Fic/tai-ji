/**
 * workflow-next pane 组件族测试（列表 / 详情 DAG + 半屏对话流 / 操作条）。
 *
 * 覆盖（渲染 + 交互，'@/api' 门面 mock；文案断言走 zh-CN locale）：
 * - 列表 pane（WorkflowNextRunList）：四态（loading / error+重试 / empty / 行）与行点击
 *   → core overlay workspace openRunTab（run 锚单一事实源 = workspace L2 run tab）
 * - 详情 pane（WorkflowNextRunDetail）：视图事实 + 返回 → switchL2 回固定列表 tab +
 *   蓝图 DAG（静态调用点卡 × 实例小卡 × 边）+ 点击 agent 实例小卡打开半屏对话流
 *   （effect 实例只高亮不开对话）+ 关闭 + 空 steps 列表空态 + inline error；
 *   run 级模型控件按 ops.setModel.allowed 渲染按钮
 *   （wf-next-op-setModel）或非交互 span（wf-next-run-model）
 * - 操作交互：resume 派发走 workflowAction 冻结动词 + 成功后重取；失败 inline 留痕；
 *   点击 setModel 打开全局改模型浮卡 store（openForRun），不直发 RPC
 * - per-session 隔离：列表/详情分区互不串（同 pinia 单例）
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import {
  __clearSessionCleanupRegistryForTest,
  triggerSessionCleanups,
} from '@taiji/core/foundation/use-session-scoped-state'
import { getSettingsStore } from '@taiji/core'
import {
  activeRunIdOf,
  getWorkspaceState,
  openRunTab,
  resetWorkspace,
  WORKFLOW_LIST_TAB_KEY,
} from '@taiji/core/domain/overlay'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import WorkflowNextRunList from '../WorkflowNextRunList.vue'
import WorkflowNextRunDetail from '../WorkflowNextRunDetail.vue'
import WorkflowNextActionBar from '../WorkflowNextActionBar.vue'
import { makeRunView, makeStaticDag, makeDagSteps, OPS_OWNER_UNKNOWN, OPS_RUNNING } from './workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { useWorkflowSetModelStore } from '@/stores/workflow-set-model'

// 半屏对话流内部 MessageStream 以 stub 替代（本文件只验证 pane 接线与 meta 展示，不测渲染树）
vi.mock('@/components/panel/MessageStream.vue', () => ({
  default: { name: 'MessageStream', template: '<div data-testid="message-stream-stub" />' },
}))

const api = vi.hoisted(() => {
  const session = {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
    getSubagentHistory: vi.fn(),
  }
  const config = {
    listProviders: vi.fn(),
  }
  return { session, config }
})

vi.mock('@/api', () => ({ session: api.session, config: api.config }))

const SID = 'sess-1'
let pinia: Pinia

function makeReply(runs: WorkflowRunView[]): { runs: WorkflowRunView[] } {
  return { runs }
}

function testEl(wrapper: VueWrapper, testid: string): ReturnType<VueWrapper['find']> {
  return wrapper.find(`[data-testid="${testid}"]`)
}

/** 拉取分区数据（直接走 store.refresh，不经壳的挂载刷新点）。 */
async function seed(sid: string, runs: WorkflowRunView[]): Promise<void> {
  api.session.workflowNextList.mockResolvedValueOnce(makeReply(runs))
  await useWorkflowNextStore().refresh(sid)
}

async function mountList(): Promise<VueWrapper> {
  const wrapper = mount(WorkflowNextRunList, {
    props: { sessionId: SID },
    global: { plugins: [pinia] },
  })
  await flushPromises()
  return wrapper
}

async function mountDetail(runId: string): Promise<VueWrapper> {
  const wrapper = mount(WorkflowNextRunDetail, {
    props: { sessionId: SID, runId },
    global: { plugins: [pinia] },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  resetWorkspace('')
  vi.clearAllMocks()
  api.session.workflowNextList.mockResolvedValue(makeReply([]))
  api.session.workflowAction.mockResolvedValue(undefined)
  api.session.getSubagentHistory.mockResolvedValue([])
  api.config.listProviders.mockResolvedValue({
    providers: [
      {
        id: 'acme',
        name: 'Acme',
        apiKeySet: true,
        status: 'connected',
        enabled: true,
        models: [
          { id: 'm1', name: 'M1', enabled: true },
          { id: 'm2', name: 'M2', enabled: true },
        ],
      },
    ],
    scopedModels: undefined as string[] | undefined,
  })
  // 模型目录缺省（测试内按需覆写）：思考等级缺省时走「默认」回落
  getSettingsStore().providers.value = []
})

afterEach(() => {
  __clearSessionCleanupRegistryForTest()
})

describe('workflow-next 列表 pane：四态 + 行点击走 workspace 锚', () => {
  it('首拉在途 → loading 占位；拉取完成后渲染行字段（名称 / 状态 pill / 步骤数 / runId）', async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted', workflowName: 'review-fix-loop' })
    let resolveList!: (reply: { runs: WorkflowRunView[] }) => void
    api.session.workflowNextList.mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    )
    const inFlight = useWorkflowNextStore().refresh(SID)
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-loading').exists()).toBe(true)

    resolveList(makeReply([view]))
    await inFlight
    await flushPromises()
    const row = testEl(wrapper, 'wf-next-row-run-i1')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-row-status').text()).toBe('已中断')
    expect(row.text()).toContain('1 步')
    expect(row.text()).toContain('run-i1')
  })

  it('展示顺序：进行中（running）在前，组内按 createdAt 降序（新在前），非 running 同序在后', async () => {
    await seed(SID, [
      makeRunView({ runId: 'r-term', status: 'completed', createdAt: 4000 }),
      makeRunView({ runId: 'r-int', status: 'interrupted', createdAt: 3000 }),
      makeRunView({ runId: 'r-run-old', status: 'running', createdAt: 1000 }),
      makeRunView({ runId: 'r-run-new', status: 'running', createdAt: 2000 }),
      makeRunView({ runId: 'r-term2', status: 'failed', createdAt: 5000 }),
    ])
    const wrapper = await mountList()
    const rowsBox = testEl(wrapper, 'wf-next-list-rows')
    const order = rowsBox.findAll('[data-testid]')
      .filter((node) => node.attributes('data-status') !== undefined)
      .map((node) => node.attributes('data-testid'))
    expect(order).toEqual([
      'wf-next-row-r-run-new',
      'wf-next-row-r-run-old',
      'wf-next-row-r-term2',
      'wf-next-row-r-term',
      'wf-next-row-r-int',
    ])
  })

  it('空态：已加载且分区空 → listEmpty（empty ≠ 未加载）', async () => {
    await seed(SID, [])
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-list-empty').text()).toContain('暂无工作流运行')
    expect(testEl(wrapper, 'wf-next-list-loading').exists()).toBe(false)
  })

  it('错误态 + 显式重试：拉取失败显示 loadError，点重试重新拉取', async () => {
    api.session.workflowNextList.mockRejectedValueOnce(new Error('rpc down'))
    await useWorkflowNextStore().refresh(SID)
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('工作流列表加载失败')
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('rpc down')

    api.session.workflowNextList.mockResolvedValue(makeReply([]))
    await testEl(wrapper, 'wf-next-list-retry').trigger('click')
    await flushPromises()
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
  })

  it('行点击 → core workspace openRunTab（L2 run tab 激活，activeRunIdOf 返回该 run）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    const wrapper = await mountList()

    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')
    expect(activeRunIdOf(getWorkspaceState())).toBe('run-i1')
    expect(getWorkspaceState().l2.workflow.tabs.some((t) => 'runId' in t && t.runId === 'run-i1')).toBe(true)
  })

  it('会话删除 cleanup 后分区清空（不残留已删会话数据）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(true)

    triggerSessionCleanups(SID)
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(false)
  })
})

describe('workflow-next 详情 pane：DAG / 模型思考 / 半屏对话流 / ops', () => {
  it('详情渲染视图事实 + 蓝图 DAG（调用点卡 × 实例小卡 × 边）+ 头部模型控件（override badge）', async () => {
    const view = makeRunView({
      runId: 'run-i1',
      status: 'interrupted',
      modelOverride: { provider: 'acme', modelId: 'm9', thinkingLevel: 'high' },
      dag: makeStaticDag(),
      steps: makeDagSteps().map((s) =>
        s.stepIndex === 0
          ? { ...s, model: { provider: 'acme', modelId: 'm1', thinkingLevel: 'high' as const }, durationMs: 1000, totalTokens: 15 }
          : s,
      ),
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-i1')

    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-name').text()).toBe('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-detail-status').text()).toBe('已中断')
    expect(testEl(wrapper, 'wf-next-interrupted-reason').text()).toContain('用户停止')
    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('已退出')
    // facts 行不再有 modelOverride 行（模型控件已承载 override badge）
    expect(testEl(wrapper, 'wf-next-model-override').exists()).toBe(false)

    // 头部 run 级模型控件：生效模型（override）+ 思考等级 + 覆盖 badge
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-run-model').text()).toBe('acme/m9 · 高 (high)')
    expect(testEl(wrapper, 'wf-next-run-model-override').text()).toBe('用户覆盖中')

    // 蓝图 DAG：静态调用点卡按解析 id 渲染 + 实例小卡按 dispatchChain 挂接 + 序列边。
    // 画布实例卡不显示模型名、节点卡不挂 role/tabindex（选中态 = data-selected + 闭包高亮，
    // workflow-next-dag.test.ts 覆盖）；思考文本归头部控件（上方断言）与对话 pane meta
    // （下方用例 wf-next-conv-model）。
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(true)
    const node0 = testEl(wrapper, 'wf-next-dag-node-agent-L1-C1')
    const node1 = testEl(wrapper, 'wf-next-dag-node-effect-L3-C1')
    expect(node0.exists()).toBe(true)
    expect(node0.find('[data-kind="agent"]').exists()).toBe(true)
    expect(node0.text()).toContain('子代理')
    expect(node1.exists()).toBe(true)
    expect(node1.find('[data-kind="effect"]').exists()).toBe(true)
    expect(node1.text()).toContain('副作用')
    expect(testEl(wrapper, 'wf-next-dag-edge-edge-0').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-dag-instance-0').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-dag-instance-1').exists()).toBe(true)
    // 默认视图 = DAG（有蓝图拓扑），列表分支不渲染
    expect(testEl(wrapper, 'wf-next-detail-view-dag').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(false)
  })

  it('点击 agent 实例小卡打开半屏对话流（名称/模型思考/状态），effect 实例点击不开对话；关闭钮关闭', async () => {
    const view = makeRunView({
      runId: 'run-conv',
      status: 'running',
      dag: makeStaticDag(),
      steps: makeDagSteps().map((s) =>
        s.stepIndex === 0
          ? { ...s, model: { provider: 'acme', modelId: 'm1', thinkingLevel: 'high' as const } }
          : s,
      ),
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-conv')
    expect(testEl(wrapper, 'wf-next-conv-pane').exists()).toBe(false)

    // effect 实例点击不开对话流（选中仅闭包高亮，conversationStep 门控 agent）
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerup')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-conv-pane').exists()).toBe(false)

    // agent 实例小卡点击打开半屏对话流：meta 展示名称 + 模型/思考 + 状态；MessageStream 挂载
    await testEl(wrapper, 'wf-dag-instance-0').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-0').trigger('pointerup')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-conv-pane').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-conv-name').text()).toBe('reviewer')
    expect(testEl(wrapper, 'wf-next-conv-model').text()).toBe('acme/m1 · 高 (high)')
    expect(testEl(wrapper, 'wf-next-conv-status').text()).toBe('已完成')
    expect(testEl(wrapper, 'message-stream-stub').exists()).toBe(true)

    // 关闭钮关闭 pane
    await testEl(wrapper, 'wf-next-conv-close').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-conv-pane').exists()).toBe(false)
  })

  it('agent 实例 subagentId 未绑定 → 半屏对话流显示等待态（conversationWaiting）', async () => {
    const view = makeRunView({
      runId: 'run-wait',
      status: 'running',
      dag: makeStaticDag(),
      steps: makeDagSteps().map((s) =>
        s.stepIndex === 0 ? { ...s, subagentId: undefined } : s,
      ),
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-wait')
    await testEl(wrapper, 'wf-dag-instance-0').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-0').trigger('pointerup')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-conv-pane').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-conv-waiting').text()).toContain('等待子代理会话绑定')
    expect(testEl(wrapper, 'wf-next-conv-name').text()).toBe('reviewer')
  })

  it('空 steps（无蓝图 / 零调用点蓝图）→ 段控隐藏恒列表，列表空态 EmptyState（文案 emptySteps）；DAG 不渲染', async () => {
    // 变体一：无静态蓝图（view.dag 缺席）
    await seed(SID, [makeRunView({ runId: 'run-empty', status: 'completed', steps: [] })])
    const wrapper = await mountDetail('run-empty')
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-steps-empty').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-steps-empty').text()).toContain('暂无步骤')
    wrapper.unmount()

    // 变体二：零调用点蓝图（纯门禁脚本）→ hasDagTopology false，同样回落列表空态。
    // [映射] 原 dev 断言 wf-next-dag-empty：蓝图书下该 testid 只在 WorkflowNextDag 被挂载
    // 且拓扑为零节点时出现（组件级空态，workflow-next-dag.test.ts 覆盖）；详情 pane 对
    // 零调用点 run 段控隐藏恒列表，空态落 wf-next-detail-steps-empty。
    await seed(SID, [makeRunView({
      runId: 'run-empty-gate',
      status: 'completed',
      steps: [],
      dag: { nodes: [], edges: [], phases: [], parallelGroups: [] },
    })])
    const wrapper2 = await mountDetail('run-empty-gate')
    expect(testEl(wrapper2, 'wf-next-dag').exists()).toBe(false)
    expect(testEl(wrapper2, 'wf-next-detail-steps-empty').exists()).toBe(true)
    expect(testEl(wrapper2, 'wf-next-detail-view-mode').exists()).toBe(false)
  })

  it('view.error 与终局结果/溢出指针可读；interruptedReason 仅 interrupted 状态显示', async () => {
    await seed(SID, [
      makeRunView({ runId: 'run-err', status: 'failed', error: '真实 run 失败原文 BOOM_RUN' }),
      makeRunView({
        runId: 'run-res',
        status: 'completed',
        result: { ok: true, files: ['a.ts'] },
        resultSpill: { ref: 'spill-1.txt', sha256: 'abc' },
      }),
      makeRunView({ runId: 'run-int', status: 'interrupted', interruptedReason: 'user_stop' }),
      makeRunView({ runId: 'run-run', status: 'running', interruptedReason: 'user_stop' }),
    ])

    const errWrapper = await mountDetail('run-err')
    expect(testEl(errWrapper, 'wf-next-detail-error').text()).toContain('BOOM_RUN')
    expect(testEl(errWrapper, 'wf-next-detail-result').exists()).toBe(false)
    expect(testEl(errWrapper, 'wf-next-detail-spill').exists()).toBe(false)
    expect(testEl(errWrapper, 'wf-next-interrupted-reason').exists()).toBe(false)

    const resWrapper = await mountDetail('run-res')
    expect(testEl(resWrapper, 'wf-next-detail-result').text()).toContain('"files"')
    expect(testEl(resWrapper, 'wf-next-detail-spill').text()).toContain('/tmp/wf-test/artifacts/spill-1.txt')

    const intWrapper = await mountDetail('run-int')
    expect(testEl(intWrapper, 'wf-next-interrupted-reason').text()).toContain('用户停止')

    const runWrapper = await mountDetail('run-run')
    expect(testEl(runWrapper, 'wf-next-interrupted-reason').exists()).toBe(false)
  })

  it('view 缺失且 loadError 非空 → 显示错误与重试钮而非无限 loading；点重试成功加载出详情', async () => {
    api.session.workflowNextList.mockRejectedValueOnce(new Error('detail rpc down'))
    await useWorkflowNextStore().refresh(SID)
    const view = makeRunView({ runId: 'run-recover', status: 'interrupted', workflowName: 'recover-flow' })

    const wrapper = await mountDetail('run-recover')
    expect(testEl(wrapper, 'wf-next-detail-loading').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-load-error').text()).toContain('detail rpc down')

    api.session.workflowNextList.mockResolvedValueOnce(makeReply([view]))
    await testEl(wrapper, 'wf-next-detail-retry').trigger('click')
    await flushPromises()

    expect(testEl(wrapper, 'wf-next-detail-load-error').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-name').text()).toBe('recover-flow')
  })

  it('view 未拉到 → 加载态（不猜测状态）', async () => {
    const wrapper = await mountDetail('run-missing')
    expect(testEl(wrapper, 'wf-next-detail-loading').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-name').exists()).toBe(false)
  })

  it('返回钮 → switchL2 回 workflow 固定列表 tab（run tab 保留，activeRunIdOf 归 null）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    openRunTab('run-i1')
    expect(activeRunIdOf(getWorkspaceState())).toBe('run-i1')

    const wrapper = await mountDetail('run-i1')
    await testEl(wrapper, 'wf-next-detail-back').trigger('click')

    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    expect(activeRunIdOf(getWorkspaceState())).toBeNull()
    expect(getWorkspaceState().l2.workflow.tabs.some((t) => 'runId' in t && t.runId === 'run-i1')).toBe(true)
  })

  it('interrupted run → resume / discard / setModel 三钮，无 stop 钮', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1', status: 'interrupted' })])
    const wrapper = await mountDetail('run-i1')

    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').text()).toBe('续跑')
    expect(testEl(wrapper, 'wf-next-op-discard').text()).toBe('废弃')
  })

  it('running run：本进程 ownerIsSelf 有 stop / discard / setModel 无 resume；ops 覆写 setModel disallowed 时退回 span', async () => {
    await seed(SID, [makeRunView({ runId: 'run-r1', status: 'running' })])
    const wrapper = await mountDetail('run-r1')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)

    const foreignOps = {
      ...OPS_RUNNING,
      stop: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
      discard: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
      setModel: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
    }
    await seed(SID, [makeRunView({ runId: 'run-r2', status: 'running', ops: foreignOps })])
    const foreignWrapper = await mountDetail('run-r2')
    expect(testEl(foreignWrapper, 'wf-next-op-setModel').exists()).toBe(false)
    expect(testEl(foreignWrapper, 'wf-next-run-model').exists()).toBe(true)
    expect(testEl(foreignWrapper, 'wf-next-op-stop').exists()).toBe(false)
  })

  it('terminal run → 无操作钮（含 setModel）；模型控件渲染非交互 wf-next-run-model', async () => {
    await seed(SID, [makeRunView({ runId: 'run-t1', status: 'completed' })])
    const wrapper = await mountDetail('run-t1')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-run-model').text()).toBe('acme/m1 · 默认')
  })

  it('ownerAlive unknown run（全 disallowed）→ 无操作钮 + unknown 显式标注', async () => {
    await seed(SID, [
      makeRunView({ runId: 'run-u1', status: 'running', ownerAlive: 'unknown', ops: OPS_OWNER_UNKNOWN }),
    ])
    const wrapper = await mountDetail('run-u1')

    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('未知')
    expect(testEl(wrapper, 'wf-next-owner-unknown').text()).toContain('owner 活性未知')
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
  })

  it('无模型可显示（override / initialModel / steps 全缺）→ 模型控件显示 noModel 文案', async () => {
    await seed(SID, [
      makeRunView({
        runId: 'run-nomodel',
        status: 'completed',
        modelOverride: undefined,
        spec: { args: {}, workspace: '/tmp/workspace' },
        steps: [],
      }),
    ])
    const wrapper = await mountDetail('run-nomodel')
    expect(testEl(wrapper, 'wf-next-run-model').text()).toBe('未指定')
  })
})

describe('workflow-next 详情 pane：操作交互', () => {
  beforeEach(async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    await seed(SID, [view])
  })

  it('点 resume → workflowAction 冻结动词透传 + 成功后重取', async () => {
    const wrapper = await mountDetail('run-i1')
    api.session.workflowNextList.mockClear()
    await testEl(wrapper, 'wf-next-op-resume').trigger('click')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'resume', 'run-i1', undefined)
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(1)
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)
  })

  it('派发失败 → inline 错误留痕（不出 toast 不翻状态）', async () => {
    const wrapper = await mountDetail('run-i1')
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()

    const errorEl = testEl(wrapper, 'wf-next-op-error')
    expect(errorEl.exists()).toBe(true)
    expect(errorEl.text()).toContain('操作失败')
    expect(errorEl.text()).toContain('lock_held')
  })

  it('点 setModel → 打开全局改模型浮卡 store（openForRun），不直发 RPC', async () => {
    const wrapper = await mountDetail('run-i1')
    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()

    expect(api.session.workflowAction).not.toHaveBeenCalled()
    const popover = useWorkflowSetModelStore()
    expect(popover.isOpen).toBe(true)
    expect(popover.sessionId).toBe(SID)
    expect(popover.runId).toBe('run-i1')
  })
})

describe('workflow-next panes：per-session 分区隔离（同 pinia 单例）', () => {
  it('双 session 分区互不串：sess-2 的列表不显示 sess-1 的 run；详情按 (sid, runId) 定位', async () => {
    const sharedPinia = createPinia()
    setActivePinia(sharedPinia)
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    api.session.workflowNextList.mockImplementation((sid: string) =>
      Promise.resolve(makeReply(sid === SID ? [view] : [])),
    )
    await Promise.all([
      useWorkflowNextStore().refresh(SID),
      useWorkflowNextStore().refresh('sess-2'),
    ])

    const listA = await mount(WorkflowNextRunList, {
      props: { sessionId: SID },
      global: { plugins: [sharedPinia] },
    })
    const listB = await mount(WorkflowNextRunList, {
      props: { sessionId: 'sess-2' },
      global: { plugins: [sharedPinia] },
    })
    await flushPromises()
    expect(testEl(listA, 'wf-next-row-run-i1').exists()).toBe(true)
    expect(testEl(listB, 'wf-next-list-empty').exists()).toBe(true)

    const detailB = await mount(WorkflowNextRunDetail, {
      props: { sessionId: 'sess-2', runId: 'run-i1' },
      global: { plugins: [sharedPinia] },
    })
    await flushPromises()
    expect(testEl(detailB, 'wf-next-detail-loading').exists()).toBe(true)
  })
})

describe('WorkflowNextActionBar 隔离与并发 guard（setModel 已迁出操作条）', () => {
  function mountBar(run: WorkflowRunView): VueWrapper {
    return mount(WorkflowNextActionBar, {
      props: { sessionId: SID, run },
      global: { plugins: [pinia] },
    })
  }

  it('操作条只渲染 stop/discard/resume（即使 ops.setModel.allowed=true 也不渲染 setModel 按钮）', () => {
    const run = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    const wrapper = mountBar(run)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
  })

  it('setProps 切换 run 不残留 A 的 actionError 与在途 pendingOp（迟到的 A settle 也不污染 B）', async () => {
    const runA = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000101', status: 'interrupted' })
    const runB = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000102', status: 'interrupted' })
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    const wrapper = mountBar(runA)

    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-error').text()).toContain('lock_held')

    await wrapper.setProps({ run: runB })
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)

    // 在途 pendingOp 也随切 run 清空，切到 B 后按钮立即可点
    let resolveA!: () => void
    api.session.workflowAction.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveA = resolve }),
    )
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-resume').attributes('disabled')).toBeDefined()

    await wrapper.setProps({ run: runA })
    expect(testEl(wrapper, 'wf-next-op-resume').attributes('disabled')).toBeUndefined()

    resolveA()
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)
    wrapper.unmount()
  })

  it('操作在途单飞锁：重复点击不发起第二次 workflowAction，settle 后恢复可点', async () => {
    const run = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    const wrapper = mountBar(run)

    let resolveAction!: () => void
    api.session.workflowAction.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAction = resolve }),
    )
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(testEl(wrapper, 'wf-next-op-discard').attributes('disabled')).toBeDefined()

    await testEl(wrapper, 'wf-next-op-resume').trigger('click')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)

    resolveAction()
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-resume').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })
})
