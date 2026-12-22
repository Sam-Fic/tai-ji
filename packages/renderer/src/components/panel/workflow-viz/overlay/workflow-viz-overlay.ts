/**
 * workflow-viz overlay 控制器（overlay 重构：workspace 口径薄控制器）。
 *
 * 职责（api.md「消费者替代落点」/「per-run 骨架缓存与活跃 run」节契约）：
 * - overlay 开关：开合态 SSOT 与 workspace（L1/L2 tab）状态机都在 core/domain/overlay
 *   （单一权威）；本模块**不持有**任何 tab 副本——入口函数委托 core openOverlayWorkspace
 *   （先写 workspace 目标 tab 再开层），关闭语义（closeOverlay 同步清空 workspace）由
 *   core 构造性保证。
 * - 入口改向桥接（D1）：core coordination.openWorkflow 改向为开 overlay——core headless
 *   不感知 renderer，经 bindWorkflowOverlayOpener 注入（本模块顶层装配；绑定动作在模块
 *   加载时执行，函数体首次执行在用户交互时刻，pinia 已 active）。反查动作（先 runId
 *   精确匹配、后 workflowName / 脚本路径归一匹配取最新）在 findRun 单处执行，数据源 =
 *   workflow-next store 分区（runsOf(sessionId)）。
 * - session 删除关 overlay（D11⑤）：closeWorkflowVizOverlayForSession 供
 *   useSidebar.deleteSession 编排链经 SessionCleanupHooks.closeWorkflowOverlay 调用
 *   （级联判据归 core closeOverlayForSession：workspace 按 workspace.sessionId、
 *   browser/plugin 按 payload.sessionId）。
 *
 * [B6 G6-2b 删旧] 旧 per-run DAG 骨架缓存（loadRunDag / runDagStateOf）与旧
 * bindWorkflowRunLookup 桥接随 workflow-viz 旧实例页/事件流删除（新域视图数据来自
 * workflow-next store 的 workflowNextList 投影，无独立骨架拉取通道）。
 */
import {
  bindWorkflowOverlayOpener,
} from '@taiji/core/domain/drawer'
import {
  closeOverlay,
  closeOverlayForSession,
  openOverlayWorkspace,
} from '@taiji/core/domain/overlay'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import { usePanelStore } from '@/stores/panel'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { normalizeWorkflowScriptName } from '../run-name'

// ── run 反查（opener 共用的单处实现）──────────────────────────────────────────

/** 脚本路径归一（basename 去扩展名）——spec.scriptSource 为绝对路径，与 name 形参同域比较。 */
function scriptSourceNameOf(scriptSource: string): string {
  return normalizeWorkflowScriptName(scriptSource)
}

/**
 * run 反查（D1 配套小改的执行体）：
 * ① nameOrRunId 先按 runId 精确匹配（托盘行路径，零改动直开）；
 * ② 否则按 workflowName 或 spec.scriptSource 文件名归一匹配——命中多条取末条（= 最新），
 *    照常打开不阻塞。新域视图无 slug 字段（旧域概念），slug 形参保留签名兼容但不再参与判据。
 */
function findRun(sessionId: string, nameOrRunId: string, slug?: string): WorkflowRunView | undefined {
  void slug
  if (!sessionId || !nameOrRunId) return undefined
  const views = useWorkflowNextStore().runsOf(sessionId).value
  const byRunId = views.find((v) => v.runId === nameOrRunId)
  if (byRunId) return byRunId
  // 名字形态归一（L4 走查发现）：主 agent 调 workflow 工具常传脚本路径（/abs/path/x.js），
  // workflowName 是 @pi-meta 解析名（可能与文件名不同），spec.scriptSource 是绝对路径——
  // 两者都经 run-name 归一后比较，路径 / 带扩展名 / bare 三形态互通。
  const want = normalizeWorkflowScriptName(nameOrRunId)
  const byName = views.filter(
    (v) =>
      normalizeWorkflowScriptName(v.workflowName) === want ||
      scriptSourceNameOf(v.spec.scriptSource) === want,
  )
  return byName.length > 0 ? byName[byName.length - 1] : undefined
}

// ── 入口（委托 core openOverlayWorkspace——先写 workspace 目标 tab 再开层）────────────

/** 打开工作流实例 tab（入口改向与编程打开的唯一入口）：core 写 workspace run 实例 tab
 *  （已存在则激活，跨会话重建 workspace）+ 开 workspace 浮层。视图数据由新壳挂载后经
 *  workflow-next store 拉取（shell 的 workflow L1 挂载刷新点）。 */
export function openWorkflowVizOverlay(sessionId: string, runId: string): void {
  if (!sessionId || !runId) return
  openOverlayWorkspace(sessionId, { kind: 'workflow', runId })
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
 *  ——tab 集/per-run 状态一并归零）。 */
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
      await useWorkflowNextStore().refresh(sid)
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
