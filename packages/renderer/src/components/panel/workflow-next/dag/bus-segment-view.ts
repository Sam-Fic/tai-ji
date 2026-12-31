/**
 * 汇流总线渲染视图模型（SVG path `d` 串派生，模板消费）。
 *
 * 抽自 WorkflowNextDag.vue（script setup 行数上限 300 的拆分）：纯函数，输入 = 布局
 * 产物边集 + 高亮边 id 集，输出 = 模板 v-for 直接渲染的段清单。高亮集由调用方注入
 * （组件侧沿静态边 BFS 计算的选中闭包），本模块不持有响应式状态。
 */
import type { WorkflowDagEdgeKind } from '@taiji/shared/workflow-next'
import type { DagLayoutEdge } from './layout-edges'

/** 折线成段的最少点数（两点一线）。 */
const MIN_POLYLINE_POINTS = 2

/** bus 族中性段（源竖总线 + 源支段；不含主干与目标支段）的渲染视图模型。 */
export interface BusNeutralSegmentView { // oe-exempt:20261230:framework:workflow-dag 总线段渲染视图模型（模板消费形状）
  d: string
  highlighted: boolean
}

/** 目标支段渲染视图模型（带箭头组）。 */
export interface BusTargetSegmentView { // oe-exempt:20261230:framework:workflow-dag 总线段渲染视图模型（模板消费形状）
  d: string
  highlighted: boolean
  edgeId: string
  index: number
  kind: WorkflowDagEdgeKind
}

const toPathD = (points: ReadonlyArray<{ x: number; y: number }>): string =>
  points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ')

function isBusEdgeHighlighted(le: DagLayoutEdge, highlightEdgeIds: ReadonlySet<string>): boolean {
  return highlightEdgeIds.has(le.edge.id) || (le.absorbedEdgeIds ?? []).some((id) => highlightEdgeIds.has(id))
}

/** 汇流总线中性段序列（两侧竖总线 + 每源支段；高亮随族边）。 */
export function busNeutralSegments(
  list: readonly DagLayoutEdge[],
  highlightEdgeIds: ReadonlySet<string>,
): BusNeutralSegmentView[] {
  const out: BusNeutralSegmentView[] = []
  for (const le of list) {
    const segs = le.busSegments
    if (segs === undefined) continue
    const highlighted = isBusEdgeHighlighted(le, highlightEdgeIds)
    // 竖总线是多点共线折线（折点 = junction + 各支段接入 y）——≥2 点即成段
    if (segs.sourceBar.length >= MIN_POLYLINE_POINTS) out.push({ d: toPathD(segs.sourceBar), highlighted })
    if (segs.targetBar.length >= MIN_POLYLINE_POINTS) out.push({ d: toPathD(segs.targetBar), highlighted })
    for (const branch of segs.sourceBranches) out.push({ d: toPathD(branch), highlighted })
  }
  return out
}

/** 汇流总线目标支段序列（busXt → 目标左端口，各自带箭头；高亮随族边）。 */
export function busTargetSegments(
  list: readonly DagLayoutEdge[],
  highlightEdgeIds: ReadonlySet<string>,
): BusTargetSegmentView[] {
  const out: BusTargetSegmentView[] = []
  for (const le of list) {
    const segs = le.busSegments
    if (segs === undefined) continue
    const highlighted = isBusEdgeHighlighted(le, highlightEdgeIds)
    segs.targetBranches.forEach((branch, index) => {
      out.push({ d: toPathD(branch), highlighted, edgeId: le.edge.id, index, kind: le.edge.kind })
    })
  }
  return out
}
