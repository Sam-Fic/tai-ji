/**
 * B3 轻量探针：per-run 骨架缓存 + 活跃 run 登记/释放 + 信号纪元（overlay 重构 core-workspace 枝）。
 *
 * 进程内驱动（无 DOM、无 RPC、无真实 fs、不占端口、不联网、不触 ~/.taiji——stub 全走
 * data: URL，脚本零文件写入）：
 *   node --import tsx scripts/overlay-refactor/probe-skeleton-cache.mjs
 *
 * 输出断言子串：skeleton-cache-ok（精确含）；失败逐条列出期望/实际并 exit 1。
 *
 * 被测实现（真实源码，不 mock 其内部）：
 * - packages/renderer/src/components/panel/workflow-viz/overlay/workflow-viz-overlay.ts
 *   （runDagStateOf / loadRunDag = per-run DAG 缓存本体；openWorkflowVizOverlay 入口；
 *   在途丢弃判据 runTabStillOpen 读 core workspace tab 集；workspace 归属会话变化清缓存锚）
 * - packages/renderer/src/stores/workflow.ts（setActiveWorkflowRun / releaseActiveWorkflowRun /
 *   loadWorkflowRunEvents / triggerWorkflowReload / activeRunSignalEpoch）
 * - packages/core/src/domain/overlay（workspace 状态机：tab 集 / sessionId 锚，相对导入直连）
 *
 * 断言读对外可观察状态：runDagStateOf 返回值、store 的 runEventsOf 分区与 activeRunSignalEpoch、
 * getWorkspaceState 的 tab 集、api 调用计数（getWorkflowDag / getWorkflowRunEvents 触发次数）。
 *
 * 边界 stub（module registerHooks，data: URL，仅替换渲染端边界依赖——控制器与 store 全走真实源码）：
 * - '@/api'：session.getWorkflowDag / getWorkflows / getWorkflowRunEvents 转发到
 *   globalThis.__overlayProbeApi 的可编程 Promise（探针内编排在途/回执时序 + 调用计数；
 *   globalThis 垫片是 data: URL stub 与探针主模块之间的唯一通道，非规避 import 副作用）。
 * - '@/composables/useToast'、'@/i18n'、'@/stores/panel'：no-op（托盘 opener 反查 miss 分支
 *   在探针内不可达，toast / i18n / 焦点会话不被消费）。
 * - '@/stores/workflow' 不 stub：重映射回真实源码文件，保证探针与控制器共享同一 store 模块实例。
 * vue / pinia / @taiji/* 走真实模块（@taiji 经 packages/renderer/node_modules symlink 的
 * exports → src 解析；pinia 需 setActivePinia(createPinia()) 后再 useWorkflowStore）。
 * 控制器模块顶层的 watch(workspace.sessionId)（flush sync）与 core 桥接装配在导入时生效，
 * 无 window / electronAPI 访问，无需宿主垫片。
 *
 * 活跃 run 编排按生产容器（run/WorkflowInstancePage）的调用模式驱动：挂载/切 run =
 * release 旧锚（条件释放）→ set 新锚 → loadWorkflowRunEvents；关 tab（卸载）= release 尾锚。
 * 生产接线本身由 B7 静态扫描（check-run-detail-static.mjs 第 5 节）承保，本探针驱动行为语义。
 */
import { registerHooks } from 'node:module'

// ── 边界 stub（先于任何被测模块导入注册）────────────────────────────────────

const RENDERER_SRC_URL = new URL('../../packages/renderer/src/', import.meta.url)
/** 不 stub 的渲染端别名 → 真实源码（@/stores/workflow 必须与探针直连导入同一模块实例）。 */
const REAL_ALIAS = {
  '@/stores/workflow': new URL('stores/workflow.ts', RENDERER_SRC_URL).href,
}

const STUB_SOURCES = {
  // workflow store 与 DAG 控制器的 transport 门面：转发到可编程注册表（调用计数 + 受控回执）
  '@/api': [
    'export const session = {',
    '  getWorkflowDag: (sessionId, runId) => globalThis.__overlayProbeApi.getWorkflowDag(sessionId, runId),',
    '  getWorkflows: (sessionId) => globalThis.__overlayProbeApi.getWorkflows(sessionId),',
    '  getWorkflowRunEvents: (sessionId, runId) => globalThis.__overlayProbeApi.getWorkflowRunEvents(sessionId, runId),',
    '}',
  ].join('\n'),
  // DAG 控制器 toast（反查 miss 分支在探针内不可达）
  '@/composables/useToast': 'export function useToast() { return { error() {}, info() {}, success() {} } }',
  // DAG 控制器 i18n 实例（同上，t 不被消费）
  '@/i18n': 'export default { global: { t: (key) => key } };',
  // 托盘 opener 焦点会话回落（opener 不被触发）
  '@/stores/panel': 'export function usePanelStore() { return { focusedSessionId: null } }',
}

registerHooks({
  resolve(spec, context, next) {
    if (spec in STUB_SOURCES) {
      return {
        url: 'data:text/javascript;base64,' + Buffer.from(STUB_SOURCES[spec]).toString('base64'),
        format: 'module',
        shortCircuit: true,
      }
    }
    if (spec in REAL_ALIAS) return next(REAL_ALIAS[spec], context)
    return next(spec, context)
  },
})

// ── 可编程 api 注册表（探针主模块侧）────────────────────────────────────────

const apiLog = { dag: [], events: [], workflows: [] }
/** FIFO 受控回执：每次调用 shift 一个 thunk（返回 Promise）；缺省立即回成功 reply。 */
let dagThunks = []
let eventsThunks = []

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSkeleton(phases) {
  return { parsed: true, callSites: [], phases, declaredPhases: phases }
}

function makeRun(runId, status) {
  return { runId, scriptName: 'demo', status, startedAt: '2026-12-17T00:00:00.000Z', agentCalls: [], stateFilePath: '' }
}

function dagReply(sessionId, runId, phases) {
  return { sessionId, runId, dag: { phases: [] }, skeleton: makeSkeleton(phases) }
}

globalThis.__overlayProbeApi = {
  getWorkflowDag(sessionId, runId) {
    apiLog.dag.push({ sessionId, runId })
    const thunk = dagThunks.shift()
    if (thunk) return thunk()
    return Promise.resolve(dagReply(sessionId, runId, []))
  },
  getWorkflows(sessionId) {
    apiLog.workflows.push({ sessionId })
    // 回 running record：避免 triggerWorkflowReload 的「running 信号后列表为空」诊断 warn 通路
    return Promise.resolve({ workflows: [makeRun('run-1', 'running')], found: true })
  },
  getWorkflowRunEvents(sessionId, runId) {
    apiLog.events.push({ sessionId, runId })
    const thunk = eventsThunks.shift()
    if (thunk) return thunk()
    return Promise.resolve({ events: [{ ts: 1 }] })
  },
}

const dagCallsOf = (sessionId, runId) => apiLog.dag.filter((c) => c.sessionId === sessionId && c.runId === runId).length
const eventsCallsOf = (sessionId, runId) => apiLog.events.filter((c) => c.sessionId === sessionId && c.runId === runId).length
const queueDag = (thunk) => dagThunks.push(thunk)
const queueEvents = (thunk) => eventsThunks.push(thunk)

// ── 被测模块导入（真实源码）────────────────────────────────────────────────

const { createPinia, setActivePinia } = await import('pinia')
const overlay = await import('../../packages/core/src/domain/overlay/index.ts')
const { runDagStateOf, loadRunDag, openWorkflowVizOverlay } = await import(
  '../../packages/renderer/src/components/panel/workflow-viz/overlay/workflow-viz-overlay.ts'
)
const { useWorkflowStore } = await import('../../packages/renderer/src/stores/workflow.ts')

const { resetWorkspace, getWorkspaceState, openRunTab, closeTab, runTabKey, WORKFLOW_LIST_TAB_KEY, _resetOverlayForTest } = overlay

let failures = 0

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`}`,
  )
}

/** 事件循环排空（确定性 promise 链收尾；非盲等——每处都锚定前一个受控回执的 resolve/reject）。 */
const tick = () => new Promise((r) => setTimeout(r, 0))

/** 场景隔离：清浮层 + workspace 双跳归零（保证控制器缓存清空锚必触发）+ 换新 pinia store。 */
function freshScenario(sid) {
  _resetOverlayForTest()
  resetWorkspace('')
  resetWorkspace(sid)
  dagThunks = []
  eventsThunks = []
  apiLog.dag = []
  apiLog.events = []
  apiLog.workflows = []
  setActivePinia(createPinia())
  return useWorkflowStore()
}

const dagStateOf = (sessionId, runId) => JSON.parse(JSON.stringify(runDagStateOf(sessionId, runId)))

// ── 场景 ①：per-run 缓存按 (sessionId, runId) 键控（跨会话同 runId 不串）────────

console.log('[①] per-run 骨架缓存 (sessionId, runId) 键控')
{
  freshScenario('sess-a')
  const d1 = deferred()
  queueDag(() => d1.promise)
  openWorkflowVizOverlay('sess-a', 'run-1') // 入口：写 run tab + 开浮层 + 触发首拉
  check('① 入口触发首拉（在途加载态）', dagStateOf('sess-a', 'run-1'), { status: 'loading', skeleton: null, error: null })

  // 同 runId 不同会话：独立键、独立条目、互不覆盖（不换 workspace 归属，直接走单点 loadRunDag）
  const d2 = deferred()
  queueDag(() => d2.promise)
  loadRunDag('sess-b', 'run-1')
  check('① 双键共存（sess-b 独立加载态）', dagStateOf('sess-b', 'run-1').status, 'loading')
  check('① 双键共存（sess-a 条目未被碰）', dagStateOf('sess-a', 'run-1').status, 'loading')

  d1.resolve(dagReply('sess-a', 'run-1', ['alpha']))
  await tick()
  check('① sess-a 键 ready 骨架 alpha', [dagStateOf('sess-a', 'run-1').status, dagStateOf('sess-a', 'run-1').skeleton.phases], ['ready', ['alpha']])
  check('① sess-b 键不受 sess-a 回执影响', dagStateOf('sess-b', 'run-1').status, 'loading')

  // 跨会话重建：workspace 归属换新 → 缓存清空（旧键不可达）→ sess-b 键各自拉取
  const d3 = deferred()
  queueDag(() => d3.promise)
  openWorkflowVizOverlay('sess-b', 'run-1')
  check('① 跨会话重建旧键不可达', dagStateOf('sess-a', 'run-1'), { status: 'loading', skeleton: null, error: null })
  check('① 跨会话重建触发 sess-b 各自拉取', dagCallsOf('sess-b', 'run-1'), 2)
  d3.resolve(dagReply('sess-b', 'run-1', ['beta']))
  await tick()
  check('① sess-b 键骨架 beta（同 runId 不串）', [dagStateOf('sess-b', 'run-1').status, dagStateOf('sess-b', 'run-1').skeleton.phases], ['ready', ['beta']])
}

// ── 场景 ②：切 run（tab 关）后 settle 的 loadDag 写入被丢弃 ─────────────────────

console.log('[②] 切 run 后旧响应丢弃（runTabStillOpen 判据）')
{
  freshScenario('sess-a')
  openRunTab('run-1')
  openRunTab('run-2')
  const d1 = deferred()
  queueDag(() => d1.promise)
  loadRunDag('sess-a', 'run-1')
  check('② 在途加载态', dagStateOf('sess-a', 'run-1').status, 'loading')
  closeTab(runTabKey('run-1')) // 切 run = 旧 run tab 关闭（tab 集移除）
  d1.resolve(dagReply('sess-a', 'run-1', ['late']))
  await tick()
  check('② tab 关后 settle 不写 ready', dagStateOf('sess-a', 'run-1').status, 'loading')
  check('② 丢弃响应骨架不落地', dagStateOf('sess-a', 'run-1').skeleton, null)

  const d2 = deferred()
  queueDag(() => d2.promise)
  loadRunDag('sess-a', 'run-2')
  closeTab(runTabKey('run-2'))
  d2.reject(new Error('late channel error'))
  await tick()
  await tick() // 拒绝路径多一拍微任务（loadDag catch）
  check('② tab 关后 reject 不写错误', dagStateOf('sess-a', 'run-2'), { status: 'loading', skeleton: null, error: null })

  // 对照：tab 在场时 settle 正常写回（丢弃是 per-tab 判据，非全局抑制）
  const d3 = deferred()
  queueDag(() => d3.promise)
  openRunTab('run-3')
  loadRunDag('sess-a', 'run-3')
  d3.resolve(dagReply('sess-a', 'run-3', ['kept']))
  await tick()
  check('② 对照 tab 在场写回 ready', [dagStateOf('sess-a', 'run-3').status, dagStateOf('sess-a', 'run-3').skeleton.phases], ['ready', ['kept']])
}

// ── 场景 ③：缓存即时显示（条目在场不重拉）────────────────────────────────────

console.log('[③] 缓存即时显示（幂等单点 loadRunDag）')
{
  freshScenario('sess-a')
  const d1 = deferred()
  queueDag(() => d1.promise)
  openWorkflowVizOverlay('sess-a', 'run-1')
  d1.resolve(dagReply('sess-a', 'run-1', ['alpha']))
  await tick()
  check('③ 首拉 ready', dagStateOf('sess-a', 'run-1').status, 'ready')

  openWorkflowVizOverlay('sess-a', 'run-1') // 入口再入（tab 已在场 + 缓存命中）
  loadRunDag('sess-a', 'run-1') // 容器挂载路径同键命中
  await tick()
  check('③ 缓存命中不重拉（入口 + 容器双入口）', dagCallsOf('sess-a', 'run-1'), 1)
  check('③ 即时显示 ready 骨架不变', [dagStateOf('sess-a', 'run-1').status, dagStateOf('sess-a', 'run-1').skeleton.phases], ['ready', ['alpha']])
  check('③ 无条目缺省加载态', dagStateOf('sess-a', 'no-such-run'), { status: 'loading', skeleton: null, error: null })
  check('③ workspace tab 键集精确（幂等激活不重复建 tab）', getWorkspaceState().l2.workflow.tabs.map((t) => t.key), [
    WORKFLOW_LIST_TAB_KEY,
    runTabKey('run-1'),
  ])
}

// ── 场景 ④：活跃 run 登记/释放（容器调用模式）+ loadWorkflowRunEvents 触发与释放 ──

console.log('[④] 活跃 run 登记/释放与事件流分区（容器调用模式）')
{
  const store = freshScenario('sess-a')
  // 挂载（容器 watch 首拍）：set 锚 + loadWorkflowRunEvents
  store.setActiveWorkflowRun('sess-a', 'run-1')
  const ev1 = deferred()
  queueEvents(() => ev1.promise)
  const loadP1 = store.loadWorkflowRunEvents('sess-a', 'run-1')
  check('④ 容器触发 events 拉取（在途 loading）', store.runEventsOf('run-1')?.status, 'loading')
  ev1.resolve({ events: [{ ts: 1 }, { ts: 2 }] })
  await loadP1
  check('④ ready 事件落分区', [store.runEventsOf('run-1').status, store.runEventsOf('run-1').events.length], ['ready', 2])

  // 切 run（容器 watch：先条件释放旧锚再登记新锚）；旧 run 迟到响应被在途丢弃
  store.releaseActiveWorkflowRun('sess-a', 'run-1')
  store.setActiveWorkflowRun('sess-a', 'run-2')
  const ev2 = deferred()
  queueEvents(() => ev2.promise)
  const loadP2 = store.loadWorkflowRunEvents('sess-a', 'run-2')
  check('④ 切 run 登记 run-2 锚（新拉取在途）', store.runEventsOf('run-2')?.status, 'loading')
  store.releaseActiveWorkflowRun('sess-a', 'run-2') // 关 tab（容器卸载路径释放尾锚）
  ev2.resolve({ events: [{ ts: 3 }] })
  await loadP2
  check('④ 关 tab 后 settle 丢弃 + loading 占位撤除', store.runEventsOf('run-2'), undefined)
  check('④ 旧锚已释放（run-1 缓存不受影响）', [store.runEventsOf('run-1').status, eventsCallsOf('sess-a', 'run-1')], ['ready', 1])

  // 容器重挂同 run：ready 缓存复用不重拉
  store.setActiveWorkflowRun('sess-a', 'run-1')
  await store.loadWorkflowRunEvents('sess-a', 'run-1')
  check('④ ready 缓存复用不重拉', eventsCallsOf('sess-a', 'run-1'), 1)
}

// ── 场景 ⑤：triggerWorkflowReload 仅在 anchor.sessionId 匹配时递增 activeRunSignalEpoch ──

console.log('[⑤] 信号纪元（anchor.sessionId 匹配门控）')
{
  const store = freshScenario('sess-a')
  store.setActiveWorkflowRun('sess-a', 'run-1')
  const epoch0 = store.activeRunSignalEpoch
  store.triggerWorkflowReload('sess-a', 'running')
  check('⑤ 匹配锚 epoch +1', store.activeRunSignalEpoch, epoch0 + 1)
  await tick()
  check('⑤ 匹配锚 events force 重拉（ready 缓存在场仍重拉）', eventsCallsOf('sess-a', 'run-1'), 1)

  store.triggerWorkflowReload('sess-b', 'running') // 非归属会话信号
  check('⑤ 非匹配会话 epoch 不变', store.activeRunSignalEpoch, epoch0 + 1)
  await tick()
  check('⑤ 非匹配会话无 events RPC', eventsCallsOf('sess-b', 'run-1'), 0)

  store.triggerWorkflowReload('sess-a', 'running')
  check('⑤ 匹配锚再次递增', store.activeRunSignalEpoch, epoch0 + 2)
  await tick()

  store.releaseActiveWorkflowRun('sess-a', 'run-1') // 关 tab 释放尾锚
  store.triggerWorkflowReload('sess-a', 'running')
  check('⑤ 锚已释放 epoch 不变', store.activeRunSignalEpoch, epoch0 + 2)
  await tick()
  check('⑤ 锚已释放无 events force 重拉', eventsCallsOf('sess-a', 'run-1'), 2)
}

// ── 结果收敛 ─────────────────────────────────────────────────────────────────

if (failures > 0) {
  console.error(`\n[B3] ${failures} 项断言未过（骨架缓存 / 活跃 run / 信号纪元）`)
  process.exit(1)
}
console.log('skeleton-cache-ok')
