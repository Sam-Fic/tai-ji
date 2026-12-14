/**
 * workflow-canvas 子出口（E31 共享派生模型——GUI 浮层与 TUI 面板共用的唯一纯派生实现）。
 *
 * 只 re-export `workflow-canvas/` 的纯函数与 plain type；不进主 index 桶出口（浏览器
 * /TUI 消费方按需付载）。零 @taiji/shared / subagent-core / renderer 依赖。
 */
export type {
  WorkflowCanvasDerivationInput,
  WorkflowCanvasSkeletonInput,
  WorkflowCanvasCallSiteInput,
  WorkflowCanvasBranchRegionInput,
  WorkflowCanvasPhaseOccurrenceInput,
  WorkflowCanvasStepInput,
  WorkflowCanvasInstance,
  WorkflowCanvasCard,
  WorkflowCanvasFanoutGroup,
  WorkflowCanvasColumn,
  WorkflowCanvasCycle,
  WorkflowCanvasRegionArmView,
  WorkflowCanvasRegionView,
  WorkflowCanvasResult,
} from './workflow-canvas/types.js';
export { deriveWorkflowCanvas } from './workflow-canvas/derive.js';
export {
  deriveCanvasEdges,
  nodeKey,
  SKIP_SPAN_THRESHOLD,
  UNATTRIBUTED_SPAN_THRESHOLD,
  CONVERGED_EXIT_LABEL,
  type EdgeRouteKind,
  type DerivedEdgePort,
  type DerivedEdgeDeclaration,
  type DerivedEdge,
  type CanvasEdgeDerivation,
} from './workflow-canvas/edges.js';
