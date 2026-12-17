/**
 * 画布连线派生（canvas2 SVG 连线几何层的数据侧）——纯派生唯一实现下沉在
 * @zhushanwen/extension-protocol/workflow-canvas（E31 共享模型，GUI/TUI 同源）；本文件
 * 只保留 renderer 侧 re-export（消费面不变：WorkflowVizCanvas / WorkflowVizEdges / 测试）。
 * 边语义与判据详见共享包 edges.ts 头注。
 */
export {
  deriveCanvasEdges,
  nodeKey,
  CONVERGED_EXIT_LABEL,
  UNATTRIBUTED_SPAN_THRESHOLD,
  SKIP_SPAN_THRESHOLD,
  type EdgeRouteKind,
  type DerivedEdge,
  type CanvasEdgeDerivation,
} from '@zhushanwen/extension-protocol/workflow-canvas'
