/**
 * B1 轻量探针：core overlay workspace 状态机 + current 判别联合（overlay 重构 core-workspace 枝）。
 *
 * 进程内驱动（无 DOM、无 RPC、无真实 fs——纯内存状态；不写任务仓工作区）：
 *   node --import tsx scripts/overlay-refactor/probe-workspace.mjs
 *
 * 导入约束（D2 I1）：根 node_modules 无 @taiji 链接，探针用相对路径导入 core 纯模块；
 * core 内部 @taiji/shared 自 packages/core/node_modules 解析。场景集合 = acceptance.md B1 行：
 * open / switch L1 / 开 tab / 关闭回退 / 关浮层清空含 reset 钩子 / 跨会话重建 / run 过期清理 /
 * 会话删除级联 / openCanvasTab 幂等 / browser-plugin 既有 current 行为不变。
 * 输出断言子串：workspace-ok（精确含）。
 */
import {
  openOverlay,
  closeOverlay,
  openBrowser,
  openSchedulerOverlay,
  openCanvasOverlay,
  openOverlayWorkspace,
  openOverlayContent,
  closeOverlayForSession,
  _resetOverlayForTest,
  getOverlayControlState,
  getWorkspaceState,
  resetWorkspace,
  switchL1,
  switchL2,
  openRunTab,
  closeTab,
  removeRunTab,
  openCanvasTab,
  openAgentTab,
  beginModelSwitch,
  endModelSwitch,
  activeRunIdOf,
  activeCanvasIdOf,
  runTabKey,
  canvasTabKey,
  WORKFLOW_LIST_TAB_KEY,
  SCHEDULER_LIST_TAB_KEY,
  CANVAS_LIST_TAB_KEY,
} from '../../packages/core/src/domain/overlay/index.ts'

let failures = 0

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`}`)
}

function workflowKeys() {
  return getWorkspaceState().l2.workflow.tabs.map((t) => t.key)
}

function canvasKeys() {
  return getWorkspaceState().l2.canvas.tabs.map((t) => t.key)
}

// ── 场景 0：初始态 ────────────────────────────────────────────────
_resetOverlayForTest()
check('初始态浮层关', { ...getOverlayControlState() }, { isOpen: false, current: null })
check('初始态 workspace 清空', getWorkspaceState().sessionId, '')

// ── 场景 1：openOverlayWorkspace（先写 workspace 再 openOverlay；L1 切换）────
openOverlayWorkspace('sess-a', { kind: 'scheduler' })
check('scheduler target 开层', getOverlayControlState(), {
  isOpen: true,
  current: { kind: 'workspace', payload: { sessionId: 'sess-a' } },
})
check('L1=scheduler + 固定任务列表 tab 激活', [getWorkspaceState().l1, getWorkspaceState().l2.scheduler.activeKey], ['scheduler', SCHEDULER_LIST_TAB_KEY])

// ── 场景 2：开 run tab + 关闭回退（关激活 tab 落左邻→右邻→固定列表）────
openOverlayWorkspace('sess-a', { kind: 'workflow', runId: 'run-1' })
openRunTab('run-2')
openRunTab('run-3')
check('三张 run tab 依序激活最后', [workflowKeys(), getWorkspaceState().l2.workflow.activeKey], [
  [WORKFLOW_LIST_TAB_KEY, runTabKey('run-1'), runTabKey('run-2'), runTabKey('run-3')],
  runTabKey('run-3'),
])
closeTab(runTabKey('run-3'))
check('关激活 tab 落左邻', getWorkspaceState().l2.workflow.activeKey, runTabKey('run-2'))
closeTab(runTabKey('run-1'))
check('关非激活 tab 激活不变', getWorkspaceState().l2.workflow.activeKey, runTabKey('run-2'))
closeTab(runTabKey('run-2'))
check('关最后一张 run tab 回固定列表', getWorkspaceState().l2.workflow.activeKey, WORKFLOW_LIST_TAB_KEY)

// ── 场景 3：switchL1/switchL2 与 detail 视图 ──────────────────────
switchL1('canvas')
openCanvasTab('cvs-1', '画布甲')
switchL1('workflow')
switchL2(WORKFLOW_LIST_TAB_KEY)
check('L2 各段独立记忆（切回 workflow 激活固定 tab）', getWorkspaceState().l1, 'workflow')

// ── 场景 4：run 过期清理（tab + per-run 状态一并清除）──────────────
openRunTab('run-9')
openAgentTab('run-9', 'agent:1')
beginModelSwitch('run-9')
check('过期前 per-run 状态在场', getWorkspaceState().modelSwitchingByRun['run-9'], true)
removeRunTab('run-9')
check('过期清理：tab 移除回固定列表', [workflowKeys(), getWorkspaceState().l2.workflow.activeKey], [[WORKFLOW_LIST_TAB_KEY], WORKFLOW_LIST_TAB_KEY])
check('过期清理：per-run 状态一并清除', ['agentByRun' in getWorkspaceState().agentByRun ? Object.keys(getWorkspaceState().agentByRun).length : 0, getWorkspaceState().modelSwitchingByRun['run-9'] ?? false], [0, false])

// ── 场景 5：openCanvasTab 幂等 + 激活画布读取 ─────────────────────
openCanvasTab('cvs-1', '画布甲')
openCanvasTab('cvs-1', '画布甲改名')
check('画布 tab 幂等（同 id 单 tab + 补名）', [
  canvasKeys().length,
  getWorkspaceState().l2.canvas.tabs.find((t) => 'canvasId' in t && t.canvasId === 'cvs-1')?.title,
  getWorkspaceState().l2.canvas.activeKey,
], [2, '画布甲改名', canvasTabKey('cvs-1')])
check('激活画布 canvasId 读取', activeCanvasIdOf(getWorkspaceState()), 'cvs-1')
check('非 workflow L1 时 activeRunId 恒 null', activeRunIdOf(getWorkspaceState()), null)

// ── 场景 6：跨会话重建（旧 tab 集丢弃）───────────────────────────
openOverlayWorkspace('sess-a', { kind: 'canvas', canvasId: 'cvs-keep' })
openOverlayWorkspace('sess-b', { kind: 'workflow', runId: 'run-new' })
check('跨会话重建：sessionId 换新 + 旧 tab 丢弃 + l1 随 target', [
  getWorkspaceState().sessionId,
  workflowKeys(),
  getWorkspaceState().l1,
], ['sess-b', [WORKFLOW_LIST_TAB_KEY, runTabKey('run-new')], 'workflow'])

// ── 场景 7：会话删除级联（workspace.sessionId 判据）───────────────
closeOverlayForSession('sess-other')
check('删其他会话不关浮层', getOverlayControlState().isOpen, true)
closeOverlayForSession('sess-b')
check('删归属会话关浮层', { isOpen: getOverlayControlState().isOpen, current: getOverlayControlState().current }, { isOpen: false, current: null })

// ── 场景 8：关浮层清空含 reset 钩子（closeOverlay → workspace.sessionId 归零）──
openOverlayWorkspace('sess-c', { kind: 'workflow', runId: 'run-keep' })
closeOverlay()
check('关浮层同步清空 workspace', [getWorkspaceState().sessionId, workflowKeys()], ['', [WORKFLOW_LIST_TAB_KEY]])

// ── 场景 9：browser/plugin 既有 current 行为不变 ──────────────────
openBrowser('http://localhost:1420/', 'sess-d')
check('browser 载荷行为不变', getOverlayControlState().current, { kind: 'browser', payload: { url: 'http://localhost:1420/', sessionId: 'sess-d' } })
closeOverlayForSession('sess-d')
openSchedulerOverlay('sess-e')
check('兼容入口 openSchedulerOverlay 走 workspace', getOverlayControlState().current, { kind: 'workspace', payload: { sessionId: 'sess-e' } })
openOverlayContent('my-plugin.panel', 'sess-e')
check('plugin 载体行为不变', getOverlayControlState().current, { kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-e' } })
closeOverlayForSession('sess-e')
check('plugin 级联判据（payload.sessionId）仍生效', getOverlayControlState().isOpen, false)

// ── 场景 10：legacy canvas 兼容入口（openCanvasOverlay → workspace）──
openCanvasOverlay('cvs-legacy', 'sess-f')
check('canvas 兼容入口写 workspace 画布 tab', [
  getOverlayControlState().current?.kind,
  activeCanvasIdOf(getWorkspaceState()),
], ['workspace', 'cvs-legacy'])
openCanvasTab('cvs-legacy', '补名')
check('画布 tab 幂等重入（补名不新增）', canvasKeys().filter((k) => k === canvasTabKey('cvs-legacy')).length, 1)
closeOverlay()

// ── 收尾：resetWorkspace 直接调用（状态机层清空语义）──────────────
resetWorkspace('sess-g')
check('resetWorkspace 建新会话初始区', [getWorkspaceState().sessionId, getWorkspaceState().detailMode, getWorkspaceState().detailTab], ['sess-g', 'dag', 'trace'])
resetWorkspace('')
check('resetWorkspace 空串 = 清空态', getWorkspaceState().sessionId, '')

if (failures > 0) {
  console.log(`workspace probe: ${failures} check(s) FAILED`)
  process.exit(1)
}
console.log('workspace-ok')
