/**
 * workflow-viz overlay 控制器（overlay 重构：workspace 口径薄控制器）。
 *
 * 职责（api.md「消费者替代落点」/「per-run 骨架缓存与活跃 run」节契约）：
 * - overlay 开关：开合态 SSOT 与 workspace（L1/L2 tab）状态机都在 core/domain/overlay
 *   （单一权威）；本模块**不再持有** overlayTab ref 与关闭复位 watch（tab 维度随 workspace
 *   迁 core，双权威形态退役）——入口函数改委托 core openOverlayWorkspace（先写 workspace
 *   目标 tab 再开层），关闭语义（closeOverlay 同步清空 workspace）由 core 构造性保证。
 * - 入口改向桥接（D1）：core coordination.openWorkflow 改向为开 overlay——core headless
 *   不感知 renderer，经 bindWorkflowOverlayOpener/bindWorkflowRunLookup 注入（本模块
 *   顶层装配；绑定动作在模块加载时执行，函数体首次执行在用户交互时刻，pinia 已 active）。
 *   反查动作（先 runId 精确匹配、后 (scriptName, slug) 匹配取最新）在 findRun 单处执行。
 * - per-run DAG 缓存（[seam-D] 实例页容器 run/WorkflowInstancePage 的控制器接缝）：
 *   Map 键含 sessionId（跨会话重建零串味），条目态 = types.ts WorkflowRunDagState；
 *   loadRunDag 幂等（条目在场即显示缓存，不重拉——含在途去重）；loadDag settle 写入的
 *   在途丢弃判据 = 该 (sessionId, runId) 仍在 workspace workflow tab 集（tab 已关 =
 *   陈旧响应整体丢弃）；workspace 归属会话变化（关浮层清空 / 跨会话重建）→ 缓存清空
 *   （对齐「浮层关闭即清空、不做跨开关持久化」，design.md F2/F27）。
 * - session 删除关 overlay（D11⑤）：closeWorkflowVizOverlayForSession 供
 *   useSidebar.deleteSession 编排链经 SessionCleanupHooks.closeWorkflowOverlay 调用
 *   （级联判据归 core closeOverlayForSession：workspace 按 workspace.sessionId、
 *   browser/plugin 按 payload.sessionId）。
 */
import { reactive, watch } from 'vue'
import type { WorkflowRunRecord } from '@taiji/shared'
import {
  bindWorkflowOverlayOpener,
  bindWorkflowRunLookup,
} from '@taiji/core/domain/drawer'
import {
  closeOverlay,
  closeOverlayForSession,
  getWorkspaceState,
  isRunTab,
  openOverlayWorkspace,
} from '@taiji/core/domain/overlay'
import { session as sessionApi } from '@/api'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import { usePanelStore } from '@/stores/panel'
import { useWorkflowStore } from '@/stores/workflow'
import { normalizeWorkflowScriptName } from '../run-name'
import { isVizSkeleton } from '../canvas2/derive-runtime-canvas'
import type { WorkflowRunDagState } from './types'

// ── per-run DAG 缓存（缓存本体；条目态契约在 overlay/types.ts）──────────────────────

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，已登记 §4 ⑧）：overlay per-run
// DAG 骨架缓存（overlay 骨架槽的 per-run 化形态——键含 sessionId，workspace 归属会话变化
// 即清空，生命周期随浮层不做跨开关持久化）
const runDagCache = reactive(new Map<string, WorkflowRunDagState>())

/** 缓存键（sessionId 在键内——跨会话重建后旧键不可达，双 runId 跨会话不串）。 */
function runDagCacheKey(sessionId: string, runId: string): string {
  return `${sessionId}\n${runId}`
}

/**
 * 读 per-run DAG 缓存条目态（[seam-D] 实例页容器响应式读；Host 激活 run 透传壳同源）。
 * 无条目 = 加载态（loading + null 骨架）——缺省视图不产空态/错误误判。
 */
export function runDagStateOf(sessionId: string, runId: string): WorkflowRunDagState {
  const hit = runDagCache.get(runDagCacheKey(sessionId, runId))
  if (hit !== undefined) return hit
  return { status: 'loading', skeleton: null, error: null }
}

/**
 * 触发 per-run DAG 骨架拉取（幂等）：条目在场（loading 在途 / ready / error）即不重拉
 * ——缓存命中即显示；拉取触发点 = 实例页容器挂载/切 run 与本模块入口函数（双入口去重
 * 收敛在本单点）。
 */
export function loadRunDag(sessionId: string, runId: string): void {
  if (!sessionId || !runId) return
  if (runDagCache.has(runDagCacheKey(sessionId, runId))) return
  // 创建的 loading 条目对象随拉取下传（P-B2 条目身份）：settle 判据锚定对象身份而非仅
  // tab 在场——关浮层清缓存后立刻重开同 run（ABA）时旧在途响应不得覆盖新条目。
  // 条目创建即 reactive 化：runDagCache 是 reactive Map，get 返回响应式代理——创建时
  // 代理化使 get 身份恒等（Vue 代理幂等），身份比较不被 Map 包装层破坏。
  const entry = reactive<WorkflowRunDagState>({ status: 'loading', skeleton: null, error: null })
  runDagCache.set(runDagCacheKey(sessionId, runId), entry)
  void loadDag(sessionId, runId, entry)
}

/** 在途丢弃判据：该 (sessionId, runId) 仍在 workspace workflow tab 集（跨会话重建后
 *  workspace.sessionId 已换 → false；run tab 已关 → false——两路都是陈旧响应）。 */
function runTabStillOpen(sessionId: string, runId: string): boolean {
  const ws = getWorkspaceState()
  if (ws.sessionId !== sessionId) return false
  return ws.l2.workflow.tabs.some((tab) => isRunTab(tab) && tab.runId === runId)
}

/**
 * DAG 拉取执行体。错误二分归一（overlay/types.ts WorkflowVizDagLoadError）：
 * 结构化领域回执 code 透传（legacy_format_unsupported/no_script_source/record_not_found/
 * path_rejected）；RPC 通道错误（reject）归一为 'channel'。settle 写入前双判据：
 * ① 条目身份（runDagCache.get(key) !== entry = 迟到——关浮层清缓存后重开同 run 的 ABA
 *   旧响应、条目被撤/换后的残余 settle；直接 return，不写不删——不覆盖新数据、不误删
 *   新条目）；② 在途丢弃（runTabStillOpen——写缓存而非单槽，切走后返回的旧结果只进
 *   缓存、不污染当前视图）；丢弃路同步撤 loading 占位条目（discardStaleLoad，同样锚定
 *   条目身份）——残留会让重开同 run 时 loadRunDag 误判「条目在场」跳过重拉，骨架永久
 *   停在 loading（store 事件流侧 discardStaleRunEvents 的对称机制）。
 */
function discardStaleLoad(key: string, entry: WorkflowRunDagState): void {
  if (runDagCache.get(key) !== entry) return
  if (entry.status === 'loading') runDagCache.delete(key)
}

async function loadDag(sessionId: string, runId: string, entry: WorkflowRunDagState): Promise<void> {
  const key = runDagCacheKey(sessionId, runId)
  try {
    const reply = await sessionApi.getWorkflowDag(sessionId, runId)
    if (runDagCache.get(key) !== entry) return
    if (!runTabStillOpen(sessionId, runId)) {
      discardStaleLoad(key, entry)
      return
    }
    if ('dag' in reply) {
      // workflow2 reply 的附加骨架字段经形状守卫窄化（unknown → VizSkeleton，禁 as）。
      const raw: unknown = reply
      const rawSkeleton = (raw as { skeleton?: unknown }).skeleton
      runDagCache.set(key, { status: 'ready', skeleton: isVizSkeleton(rawSkeleton) ? rawSkeleton : null, error: null })
    } else {
      runDagCache.set(key, { status: 'error', skeleton: null, error: { code: reply.code, message: reply.message } })
    }
  } catch (e) {
    if (runDagCache.get(key) !== entry) return
    if (!runTabStillOpen(sessionId, runId)) {
      discardStaleLoad(key, entry)
      return
    }
    const msg = e instanceof Error ? e.message : String(e)
    runDagCache.set(key, { status: 'error', skeleton: null, error: { code: 'channel', message: msg } })
  }
}

// workspace 归属会话变化（关浮层清空 sessionId 归 '' / 跨会话入口重建换新 sid）→ 缓存
// 清空：浮层生命周期与缓存生命周期对齐（F2 关闭卸载清空；F27 关闭后不保留 tab 集），
// 无条目残留增长面。flush sync：清空锚在「归属变化」时刻而非渲染 tick，防同 tick 内
// 旧条目被读作命中（状态级不变量，无渲染顺序依赖）。
watch(
  () => getWorkspaceState().sessionId,
  () => {
    runDagCache.clear()
  },
  { flush: 'sync' },
)

// ── run 反查（opener 与 chips lookup 共用的单处实现）──────────────────────────

/**
 * run 反查（D1 配套小改的执行体）：
 * ① nameOrRunId 先按 runId 精确匹配（托盘行路径，零改动直开）；
 * ② 否则按 scriptName 匹配——slug 有值时要求 record.slug 等值（区分并发 run，slug 的
 *    设计本职 shared/workflow.ts:160），slug 缺失/空串回落「name → 最新 run」现状语义；
 * ③ 命中多条（slug 碰撞极端形态）取记录末条（= 最新），照常打开不阻塞。
 */
function findRun(sessionId: string, nameOrRunId: string, slug?: string): WorkflowRunRecord | undefined {
  if (!sessionId || !nameOrRunId) return undefined
  const records = useWorkflowStore().getRecordsBySession(sessionId)
  const byRunId = records.find((w) => w.runId === nameOrRunId)
  if (byRunId) return byRunId
  // 名字形态归一（L4 走查发现）：主 agent 调 workflow 工具常传脚本路径（/abs/path/x.js），
  // record.scriptName 存 basename（x）——严格等值恒 miss。归一单源在 run-name.ts；slug 判据不变。
  const want = normalizeWorkflowScriptName(nameOrRunId)
  const byName = records.filter(
    (w) => normalizeWorkflowScriptName(w.scriptName) === want && (slug === undefined || slug === '' || w.slug === slug),
  )
  return byName.length > 0 ? byName[byName.length - 1] : undefined
}

// ── 入口（委托 core openOverlayWorkspace——先写 workspace 目标 tab 再开层）────────────

/** 打开工作流实例 tab（入口改向与编程打开的唯一入口）：core 写 workspace run 实例 tab
 *  （已存在则激活，跨会话重建 workspace）+ 开 workspace 浮层；骨架经 loadRunDag 幂等
 *  触发（实例页容器挂载同样触发，双入口去重收敛在本单点；缓存命中即显示）。 */
export function openWorkflowVizOverlay(sessionId: string, runId: string): void {
  if (!sessionId || !runId) return
  openOverlayWorkspace(sessionId, { kind: 'workflow', runId })
  loadRunDag(sessionId, runId)
}

/** 打开浮层定时任务 L1（scheduler 直达入口）：core 写 workspace（L1=scheduler，固定
 *  「任务列表」tab）+ 开 workspace 浮层。换入的会话可无 run 数据（列表页形态，空数据可开）。 */
export function openSchedulerTab(sessionId: string): void {
  if (!sessionId) return
  openOverlayWorkspace(sessionId, { kind: 'scheduler' })
}

/**
 * 打开浮层画布详情 tab（canvas 直达入口，problem-solve-canvas §3.1(3)）：core 写
 * workspace（L1=canvas，画布详情 tab，已存在则激活/不存在新建——两参幂等）+ 开浮层。
 * 画布按归属会话隔离（session-store-layout-inversion D4）：消费方 = 托盘列表行点击
 * （u-tray-entry 接线）、overlay 列表行点击与创建后自动唤起（use-canvas-sync，仅归属
 * 会话唤起）。title 可选（design F16 占位后补名）：列表行点击传实名，自动唤起广播无
 * name 省略 → 短 id 占位，清单到达后经 use-canvas-sync 的 syncCanvasTabTitles 补名收敛。
 */
export function openCanvasTab(canvasId: string, sessionId: string, title?: string): void {
  if (!canvasId || !sessionId) return
  openOverlayWorkspace(sessionId, { kind: 'canvas', canvasId, title })
}

/** 关闭 overlay（三通道统一出口）：core closeOverlay 同步清空 workspace（关闭卸载清空
 *  ——tab 集/per-run 状态/DAG 缓存（归属 watch）一并归零）。 */
export function closeWorkflowVizOverlay(): void {
  closeOverlay()
}

/** session 删除编排（SessionCleanupHooks.closeWorkflowOverlay）：删除的是浮层当前内容的
 *  归属 session 时关（级联判据归 core closeOverlayForSession：workspace 按
 *  workspace.sessionId，browser/plugin 按 payload.sessionId——编排入口收敛至 core，
 *  本函数保留既有 hook 名）。 */
export function closeWorkflowVizOverlayForSession(sessionId: string): void {
  closeOverlayForSession(sessionId)
}

// ── core 桥接装配（模块顶层，bindDrawerSessionId 同款先例）────────────────────

bindWorkflowOverlayOpener((nameOrRunId, slug, sessionId) => {
  // 发起 pane 的 session：block 场景精确传（D11⑤）；缺省回落焦点 pane。
  const sid = sessionId || usePanelStore().focusedSessionId
  if (!sid) return
  const run = findRun(sid, nameOrRunId, slug)
  if (run) {
    openWorkflowVizOverlay(sid, run.runId)
    return
  }
  // [B11① 托盘点击 miss 补拉] 反查未命中先补拉一次列表再重试（分区为空的窗口——
  // 刚发起 run 的注册信号尚在途 / 托盘先于首拉被点）：零误报——补拉后命中即开，
  // 仍 miss 才 toast（点击反馈不丢）。
  void (async () => {
    try {
      await useWorkflowStore().loadWorkflows(sid)
    } catch (err) {
      // 失败落 miss 分支（分区保留旧数据，findRun 二次判定）——debug 留痕不吞错。
      console.debug('[workflow-viz-overlay] opener miss 补拉失败（落 toast 兜底）:', err instanceof Error ? err.message : String(err))
    }
    const retried = findRun(sid, nameOrRunId, slug)
    if (retried) {
      openWorkflowVizOverlay(sid, retried.runId)
      return
    }
    const { error: toastError } = useToast()
    const t = i18n.global.t as (key: string, params?: Record<string, unknown>) => string
    toastError(t('panel.workflowViz.workflowNotFound', { name: nameOrRunId }))
  })()
})

bindWorkflowRunLookup((sessionId, scriptName, slug) => findRun(sessionId, scriptName, slug))
