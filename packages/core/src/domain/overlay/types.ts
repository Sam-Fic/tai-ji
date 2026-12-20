/**
 * overlay（浮层统一壳）域类型 —— display-containers §7.1/§6.5 开合态契约
 * （u-foundation：类型契约不实装行为，实装归 u-w1-core 的 state/coordination）。
 *
 * 语义（§7.1/§6.5）：统一壳挂 AppShell 层，开关态放 core（本域），单例 `{ kind, payload }` 换内容
 * （开新内容替换旧内容；多实例 tab 条 W4 才加维度）。**SSOT 迁移**：renderer 既有
 * workflow-viz-overlay.ts 的 overlayOpen / overlayCurrent 模块级 ref 随 u-w1-core 同 PR 退役
 * （DAG 缓存留 renderer）——开合态只保留 core 一份，禁止 core/renderer 双权威并存。
 * workflow 浮层载荷与迁移前 overlayCurrent `{ sessionId, runId }` 同构（SSOT 迁移对账锚）。
 */
import type { OverlayContentKind } from '@taiji/shared'
import type { ArtifactKey } from '@zhushanwen/extension-protocol'

/** 浮层内容类型（§7.2 浮层条目 + scheduler 整合（2026-10-06 用户裁决）+ canvas 画布
 * tab（problem-solve-canvas §3.1(3)，对齐 scheduler 双入口先例）+ plugin 插件内容载体
 *（容器扩展点统一 §6.8））：browser（网页）/ workflow（工作流图）/ scheduler（定时任务面板）
 * / canvas（问题解决画布）/ plugin（插件声明内容）。
 * 词表单源 = @taiji/shared OverlayContentKind（browser:overlay-state IPC payload
 * 契约四方共用），本域派生别名保持既有导出名与消费方不变。 */
export type OverlayKind = OverlayContentKind

/** browser 浮层载荷（openBrowser(url, sessionId) URL 注入链重建，W2 接线）。
 * sessionId = 发起会话（链接所在会话）：view 池按 session 键控（BrowserPane 订阅标识）、
 * 会话删除级联判定（closeBrowserOverlayForSession「仅发起会话被删才关」）、主进程
 * 显示收尾谓词事实源（browser:overlay-state 的 sessionId）三处消费——故载荷必须携带
 * （u-foundation 契约 {url} 扩展，D1 下游消费方按 §7.4 发起会话语义补全）。 */
export interface BrowserOverlayPayload { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  url: string
  /** 发起会话 id（点击链接所在会话；BrowserPane 的 view 键 + 级联/谓词判定锚） */
  sessionId: string
}

/** workflow 浮层载荷（[只读兼容] overlay 重构后入口不再写入本载荷——入口统一写 workspace
 * 载荷（openOverlayWorkspace），条目数据迁 core workspace 状态机；本分支仅供段派生与既有
 * 判据依赖字面量的只读兼容，直开兼容保留） */
export interface WorkflowOverlayPayload { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  sessionId: string
  runId: string
}

/** scheduler 浮层载荷（[只读兼容] 定时任务面板整合进 workflow 浮层成一级 tab 的历史载荷；
 * overlay 重构后入口不再写入——入口统一写 workspace 载荷；仅供段派生与既有判据依赖
 * 字面量的只读兼容） */
export interface SchedulerOverlayPayload { // oe-exempt:20261006:framework:类型契约先行——容器契约层声明，overlay 一级 tab UI 即为消费方
  sessionId: string
}

/** canvas 浮层载荷（[只读兼容] 问题解决画布整合进 workflow 浮层成一级 tab 的历史载荷；
 * overlay 重构后入口不再写入——入口统一写 workspace 载荷；仅供段派生与既有判据依赖
 * 字面量的只读兼容） */
export interface CanvasOverlayPayload { // oe-exempt:20261014:framework:类型契约先行——容器契约层声明，overlay 一级 tab UI 即为消费面
  canvasId: string
  /** 画布归属会话 id（创建会话；级联判定 + 消费侧 per-session 数据分区的键）。 */
  sessionId: string
}

/** plugin 浮层载荷（容器扩展点统一 §6.8 插件内容载体）：contentId = 插件声明 id
 *（overlay.content 位声明，ContentSlotRegistry 派生）；sessionId = 会话归属——由宿主在
 * 执行打开时注入当前会话（插件不传，避免自报不一致），同时是会话删除级联的唯一判据
 *（级联锚 payload.sessionId，kind 不参与；scope:'global' 的插件内容不参与级联）。 */
export interface PluginOverlayPayload { // oe-exempt:20261025:framework:容器契约层声明——U7 openOverlayContent 协调函数即为消费方
  contentId: string
  sessionId: string
}

/** workspace 浮层载荷（overlay 重构：会话工作区壳——承载 workflow/scheduler/canvas 三类
 * 视角的两层 tab 内容；payload.sessionId = workspace.sessionId，内容数据归属键（per-session
 * 分区 + 会话删除级联判据）与 tab/明细/per-run 状态全在 workspace 状态机（domain/overlay/workspace）。） */
export interface WorkspaceOverlayPayload { // oe-exempt:20261217:framework:类型契约先行——容器契约层声明，openOverlayWorkspace 协调函数即为消费方
  sessionId: string
}

/** artifact 浮层载荷（首挂 overlay 的评审台承载位；payload = ArtifactKey）。 */
export type ArtifactOverlayPayload = ArtifactKey

/** 浮层当前内容（判别联合，kind/payload 换内容）：workspace（三类视角两层 tab 壳）+
 * browser + 插件载体为现行写入面；legacy workflow/scheduler/canvas 只读兼容（入口不再写入，
 * 词表单源 = @taiji/shared OverlayContentKind） */
export type OverlayContent =
  | { kind: 'workspace'; payload: WorkspaceOverlayPayload }
  | { kind: 'browser'; payload: BrowserOverlayPayload }
  | { kind: 'workflow'; payload: WorkflowOverlayPayload }
  | { kind: 'scheduler'; payload: SchedulerOverlayPayload }
  | { kind: 'canvas'; payload: CanvasOverlayPayload }
  | { kind: 'plugin'; payload: PluginOverlayPayload }
  | { kind: 'artifact'; payload: ArtifactOverlayPayload }

/** 浮层开合态（单例）：isOpen=false 时 current 置 null（关浮层复位，§7.4 发起会话删除级联同语义） */
export interface OverlayControlState { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  isOpen: boolean
  current: OverlayContent | null
}

// ── 模态表面聚合旗标组（§6.7 登记表列）──
// 类型契约归属本域（u-w1-agg「编译依赖：旗标类型」经此消费；聚合模块实装落 renderer
// composables/features/app/modal-surface-registry/，本 core 域只持类型，保持 headless）。
// 命名注记：§6.7 原记 'yields⌘W'——⌘（U+2318）非 JS 标识符合法字符，字段名 ASCII 化 yieldsCmdW。

/** shieldsView 判定分档（§6.7 [MANDATORY] 分档）：
 * - 'unconditional'：全屏阻塞遮罩（遮罩盖满视口）= 无条件隐藏 view；
 * - 'intersecting'：非全屏遮罩（横幅/弹出层，锚定局部）= 与 view 显示矩形几何相交才隐藏；
 * - 'none'：不参与 view 遮蔽。 */
export type ShieldsViewMode = 'none' | 'unconditional' | 'intersecting'

/** 模态表面聚合成员旗标组（§6.7 登记表：yieldsEsc / 'yields⌘W' / shieldsView——双键让位族 R4 拆分） */
export interface ModalSurfaceFlags { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  /** Esc 让位族：成员打开 → 栈序编排器 Esc 不动作（Esc 先服务视觉最外层的模态） */
  yieldsEsc: boolean
  /** ⌘W 让位族（§6.7 记作 'yields⌘W'）：模态族 ✓（有未提交输入）/ 弹出层族 ✗（弹层瞬态、reka 不以 ⌘W dismiss，让位即死键） */
  yieldsCmdW: boolean
  /** view 遮蔽族（§5.1 规则 6② 读同一旗标，判定分档见 ShieldsViewMode） */
  shieldsView: ShieldsViewMode
}
