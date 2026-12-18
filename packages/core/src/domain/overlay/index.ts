/**
 * overlay 域 barrel —— u-w1-core 实装（state/coordination）落地。
 *
 * SSOT 声明（§7.1）：浮层开合态唯一权威在本域（state.ts 的 overlayState 单例）——
 * Esc 编排器（u-w1-keys）、AppShell 宿主、view 联动（W2）统一经
 * useOverlayControl / getOverlayControlState 读取；写入只经 openOverlay / closeOverlay。
 * renderer workflow-viz-overlay.ts 的 overlayOpen / overlayCurrent 模块级 ref 已退役。
 *
 * W2 已落位（u-w2-browser-mount）：coordination.ts 增 openBrowser(url, sessionId) +
 * closeBrowserOverlayForSession（会话删除级联 UI 关闭编排）。
 * 容器扩展点统一（§6.4/§6.8）：openOverlayWorkspace（overlay 重构统一入口：先写 workspace
 * 目标 tab 再开层）+ openOverlayContent（通用寻址入口）+ closeOverlayForSession（级联判据）；
 * content-slots = workflow 壳标签条分段 / 壳承载 kind 集的注册表派生视图消费侧（与 drawer 域
 * content-slots 同构，renderer 壳只消费不派生）；workspace = 会话工作区状态机（两层 tab
 * / per-run 状态单一权威，overlay 重构新增）。
 */
export * from './types'
export * from './workspace'
export * from './content-slots'
export {
  getOverlayControlState,
  useOverlayControl,
  overlayControl,
  _resetOverlayControlForTest,
} from './state'
export {
  openOverlay,
  closeOverlay,
  openBrowser,
  openOverlayWorkspace,
  openSchedulerOverlay,
  openCanvasOverlay,
  openArtifactOverlay,
  openOverlayContent,
  closeOverlayForSession,
  closeBrowserOverlayForSession,
  _resetOverlayForTest,
} from './coordination'
export type { OverlayWorkspaceTarget } from './coordination'
