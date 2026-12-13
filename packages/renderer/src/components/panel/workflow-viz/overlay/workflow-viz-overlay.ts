/**
 * workflow-viz overlay 控制器（workflow-visualization U6）——模块级单例状态 + 数据接线。
 *
 * 职责（设计 §3.3-D1/D10/D11）：
 * - overlay 开关：**开合态 SSOT 已迁 core/domain/overlay（u-w1-core，唯一权威）**——
 * 本模块不再持有 overlayOpen / overlayCurrent 模块级 ref（已退役），开关/当前内容经
 * core 的 openOverlay / closeOverlay / getOverlayControlState 读写；本模块保留 DAG 缓存
 * （overlayDag / overlayDagError，设计 §7.1「DAG 缓存留 renderer」）。全局单例语义不变
 * （开新 run 切换内容，SearchModal 范式；split mode 下盖全屏、绑定发起 pane 的 session
 * ——D11⑤）。关闭只切 open 标志：事件流缓存归 workflowStore（D11② overlay 关闭不清）、
 * DAG 侧 runtime 按 runId 缓存（仅成功），本模块不持第二份数缓存（open 时无条件重新拉取，
 * 代价 = 一次 RPC ack 延迟）。
 * - 入口改向桥接（D1）：core coordination.openWorkflow 改向为开 overlay——core headless
 *   不感知 renderer，经 bindWorkflowOverlayOpener/bindWorkflowRunLookup 注入（本模块
 *   顶层装配；绑定动作在模块加载时执行，函数体首次执行在用户交互时刻，pinia 已 active）。
 *   托盘行传 runId（零改动）、对话流 block 传 (scriptName, slug, sessionId)——反查动作
 *   （先 runId 精确匹配、后 (scriptName, slug) 匹配取最新；slug 缺失回落 name → 最新）
 *   在 findRun 单处执行（记录末条 = 最新）。
 * - DAG 通道接线（§3.1-5）：session.getWorkflowDag 拉取 + 两通道错误归一（结构化领域
 *   回执 code 透传 / RPC 通道错误 → 'channel'）+ 在途丢弃（settle 时活跃组合已切走则
 *   丢弃，对齐 store D11①）+ parse_failed 重试（失败不缓存故可重试）。
 * - session 删除关 overlay（D11⑤）：closeWorkflowVizOverlayForSession 供
 *   useSidebar.deleteSession 编排链经 SessionCleanupHooks.closeWorkflowOverlay 调用。
 * - overlay 一级 tab（scheduler 整合，2026-10-06 用户裁决；canvas 画布 tab，
 *   problem-solve-canvas §3.1(3)）：overlayTab 展示态（开合态/内容 SSOT 在 core，tab 是
 *   本模块的展示维度）+ openSchedulerTab / openCanvasTab / setOverlayTab 写入口
 *   + 关闭任意通道复位 watch + SCHEDULER_MODAL_VIEW_ID 单源（ViewHost 分区键）。
 */
import { ref, watch } from 'vue'
import type { WorkflowAgentCall, WorkflowDag, WorkflowRunRecord } from '@taiji/shared'
import {
  bindWorkflowOverlayOpener,
  bindWorkflowRunLookup,
} from '@taiji/core/domain/drawer'
import {
  closeOverlay,
  closeOverlayForSession,
  getOverlayControlState,
  openCanvasOverlay,
  openOverlay,
  openSchedulerOverlay,
} from '@taiji/core/domain/overlay'
import { contributionIconComponent } from '@taiji/ui'
import { HOST_PLUGIN_ID } from '@taiji/core/extension-host'
import { session as sessionApi } from '@/api'
import type { LucideIcon } from '@lucide/vue'
import { type OverlayTabSegment } from '@taiji/core/domain/overlay'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import { usePanelStore } from '@/stores/panel'
import { useWorkflowStore } from '@/stores/workflow'
import { normalizeWorkflowScriptName } from '../run-name'
import { isVizSkeleton, type VizSkeleton } from '../canvas2/derive-runtime-canvas'
import type { WorkflowVizDagLoadError } from './types'

// ── 模块级状态（DAG 缓存留 renderer；overlay 开合态 SSOT 在 core/domain/overlay）──────

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，已登记 §4 ⑧ 2026-10-02）：overlay DAG 态槽
/** DAG 蓝图（成功臂；null + dagError=null = 解析中）。 */
export const overlayDag = ref<WorkflowDag | null>(null)
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，已登记 §4 ⑧ 2026-10-02）：overlay DAG 错误槽
/** DAG 不可得归一错误（null = 通道正常）。 */
export const overlayDagError = ref<WorkflowVizDagLoadError | null>(null)
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，补登 2026-12-12）：overlay 骨架槽
/**
 * 静态骨架（[B12] 双层画布静态层数据源）：workflow2 run 的 getWorkflowDag reply
 * 附带字段（runtime readDag2 经共享 parseCallSiteSkeleton 解析——零否决权，parsed:false
 * 随骨架透出 parseError）；legacy record 路径的 reply 无该字段 = null（旧 DAG 渲染路径
 * 接管，清理枝删除）。
 */
export const overlaySkeleton = ref<VizSkeleton | null>(null)

// ── overlay 一级 tab（scheduler 整合进浮层，2026-10-06 用户裁决）─────────────────────

/** 浮层一级 tab 位（容器扩展点统一 §7.2「容器类型去枚举」）：从编译期联合降为开放字符串，
 * 与 core RightDrawerTab 去枚举同批（容器 tab 位一律开放——派生视图可产出非内置 tab 位）。
 * 内置三员已知值 = OVERLAY_TAB_IDS：'runs' = DAG + 实况 dock（现状 body）；'scheduler' =
 * 定时任务面板（ViewHost 消费插件树）；'canvas' = 问题解决画布（problem-solve-canvas
 * §3.1(3)，tab body 挂载分支归 u-canvas-pane）。workflow 壳内标签条保持宿主实现
 *（§6.8：切标签不改内容 kind 的不对称保留，插件内容不进本标签条）。 */
export type OverlayTab = string

/** 浮层一级 tab 内置已知值（成员序 = tabSegments 呈现序；运行时校验入口）。 */
export const OVERLAY_TAB_IDS = ['runs', 'scheduler', 'canvas'] as const

/** tab 位是否为浮层内置已知值（去枚举后的成员校验承接）。 */
export function isKnownOverlayTab(tab: string): tab is OverlayTab {
  return (OVERLAY_TAB_IDS as readonly string[]).includes(tab)
}

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态，补登 §4 ⑧ 2026-10-06）：overlay 一级 tab 槽
/** 浮层一级 tab 展示态（开合态/内容 SSOT 在 core，tab 是 renderer 展示维度——壳经 Host 受控透传）。 */
export const overlayTab = ref<OverlayTab>('runs')

/**
 * 定时任务面板 viewId：单源 = extension-protocol SCHEDULER_MODAL_VIEW_ID（插件
 * views.update 推树与本 tab ViewHost 消费跨包共用，历史命名 modal-<pluginId>-<modalId>
 * 原值保留）；此处 re-export 保持既有导入路径（壳/测试）不变。
 */
export { SCHEDULER_MODAL_VIEW_ID } from '@zhushanwen/extension-protocol'

// overlay 关闭（任意通道：Esc 编排器直关 core 开合态 / 壳 close / 会话删除级联）→ tab 复位
// 'runs'；下次打开由入口显式置位（openWorkflowVizOverlay→'runs' / openSchedulerTab→'scheduler'
// / openCanvasTab→'canvas'）。
// flush sync：复位锚在「关闭发生」时刻而非渲染 tick——状态级不变量（关 = tab 归位），无渲染顺序依赖。
watch(
  () => getOverlayControlState().isOpen,
  (open) => {
    if (!open) overlayTab.value = 'runs'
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

// ── 开关 + DAG 拉取 ──────────────────────────────────────────────────────────

/** 打开 overlay（入口改向与编程打开的唯一入口）：换内容当前 run + tab 归位 runs + 重置 DAG 态 + 拉取。 */
export function openWorkflowVizOverlay(sessionId: string, runId: string): void {
  if (!sessionId || !runId) return
  openOverlay({ kind: 'workflow', payload: { sessionId, runId } })
  overlayTab.value = 'runs'
  overlayDag.value = null
  overlayDagError.value = null
  overlaySkeleton.value = null
  void loadDag(sessionId, runId)
}

/**
 * 打开浮层定时任务 tab（scheduler 直达入口）：core 换内容 scheduler kind + tab 置 scheduler。
 * 换入的会话可能无 run 数据（shell 侧「运行」tab 按 run 缺省禁用）。
 */
export function openSchedulerTab(sessionId: string): void {
  if (!sessionId) return
  openSchedulerOverlay(sessionId)
  overlayTab.value = 'scheduler'
}

/**
 * 打开浮层问题解决画布 tab（canvas 直达入口，problem-solve-canvas §3.1(3)，对齐
 * openSchedulerTab 先例）：core 换内容 canvas kind + tab 置 canvas。画布按归属会话隔离
 * （session-store-layout-inversion D4）：载荷带归属 sessionId（对齐 workflow/scheduler
 * 载荷形态）——消费方 = 托盘列表行点击（u-tray-entry 接线）与创建后自动唤起
 * （use-canvas-sync，仅归属会话唤起）。
 */
export function openCanvasTab(canvasId: string, sessionId: string): void {
  if (!canvasId || !sessionId) return
  openCanvasOverlay(canvasId, sessionId)
  overlayTab.value = 'canvas'
}

/** tab 切换（壳 tab 条点击接线）：只写 renderer tab 展示维度，不改 core 开合态/内容。 */
export function setOverlayTab(tab: OverlayTab): void {
  overlayTab.value = tab
}

/** 关闭 overlay（三通道统一出口）：仅切标志——缓存清理由 store 生命周期承担（D11②）。 */
export function closeWorkflowVizOverlay(): void {
  closeOverlay()
}

/** session 删除编排（SessionCleanupHooks.closeWorkflowOverlay）：删除的是浮层当前内容的
 *  归属 session 时关（级联判据统一 = payload.sessionId，kind 不参与——workflow/scheduler/
 *  canvas/browser/plugin 五类内容同判据，容器扩展点统一 §6.8/§11.1-2；编排入口收敛至
 *  core closeOverlayForSession，本函数保留既有 hook 名）。 */
export function closeWorkflowVizOverlayForSession(sessionId: string): void {
  closeOverlayForSession(sessionId)
}

/**
 * DAG 拉取执行体。错误二分归一（overlay/types.ts WorkflowVizDagLoadError）：
 * 结构化领域回执 code 透传（parse_failed/no_script_source/record_not_found/path_rejected）；
 * RPC 通道错误（reject）归一为 'channel'。在途丢弃：settle 时活跃组合已切走/关闭 → 丢弃
 * 写入（对齐 workflowStore D11①；本模块关闭不清 dag 态，重开同 run 会被 open 的重置覆盖）。
 */
async function loadDag(sessionId: string, runId: string): Promise<void> {
  try {
    const reply = await sessionApi.getWorkflowDag(sessionId, runId)
    if (!isActive(sessionId, runId)) return
    if ('dag' in reply) {
      overlayDag.value = reply.dag
      overlayDagError.value = null
      // [B12] workflow2 reply 的附加骨架字段经形状守卫窄化（unknown → VizSkeleton，
      // 禁 as；legacy reply 无该字段 = null → 旧 DAG 渲染路径接管）。
      const raw: unknown = reply
      const rawSkeleton = (raw as { skeleton?: unknown }).skeleton
      overlaySkeleton.value = isVizSkeleton(rawSkeleton) ? rawSkeleton : null
    } else {
      // findings 仅 unsupported 臂携带（方言 lint 摘要），其余码不造键
      const findings = 'findings' in reply ? reply.findings : undefined
      overlayDagError.value = { code: reply.code, message: reply.message, findings }
      overlaySkeleton.value = null
    }
  } catch (e) {
    if (!isActive(sessionId, runId)) return
    const msg = e instanceof Error ? e.message : String(e)
    overlayDagError.value = { code: 'channel', message: msg }
    overlaySkeleton.value = null
  }
}

/** 在途丢弃判据（当前活跃组合 = 本拉取的组合）。 */
function isActive(sessionId: string, runId: string): boolean {
  const cur = getOverlayControlState().current
  return cur !== null && cur.kind === 'workflow'
    && cur.payload.sessionId === sessionId && cur.payload.runId === runId
}

/** parse_failed 重试（失败不缓存故可重试；重新拉取当前 run）。 */
export function retryDagParse(): void {
  const cur = getOverlayControlState().current
  if (cur === null || cur.kind !== 'workflow') return
  overlayDag.value = null
  overlayDagError.value = null
  overlaySkeleton.value = null
  void loadDag(cur.payload.sessionId, cur.payload.runId)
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

// ── 展示工具（自 WorkflowVizOverlay.vue 拆出——max-lines 上限；纯映射零组件态）──

export function segmentIconComponent(seg: OverlayTabSegment): LucideIcon {
  return contributionIconComponent({ pluginId: HOST_PLUGIN_ID, contributionId: seg.value, icon: seg.icon })
}

/** ms → 耗时（无小时档口径；换算单点在 lib/duration-format）。 */
export function formatDuration(ms: number): string {
  return formatCompactDuration(Math.floor(ms / MS_PER_SECOND), { hours: false })
}

/** 实例行 dot 状态色（四态 + 未知档空）。 */
export function callDotClass(status: WorkflowAgentCall['status']): string {
  switch (status) {
    case 'done': return 'bg-success'
    case 'failed': return 'bg-danger'
    case 'running': return 'bg-accent'
    case 'pending': return 'bg-neutral-dim opacity-40'
    default: return ''
  }
}
