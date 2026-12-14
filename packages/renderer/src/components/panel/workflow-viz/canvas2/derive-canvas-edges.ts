/**
 * 画布连线派生（canvas2 SVG 连线几何层的数据侧——纯函数零 DOM 零测量）。
 *
 * 拓扑来源 = RuntimeCanvas 的列/卡模型（derive-runtime-canvas 产物）：泳道内列按
 * occurrence 序、列内卡按静态源码序，链式展开后相邻卡两两成边（静态调用链的确定性
 * 投影——开跑前零实例即产出结构边，满足 T011/T012「开跑前可画图」）。边语义：
 * - 同列相邻 → 右缘细道（case 33）；跨 1 列 → 相邻列走廊（case 34）；跨 ≥2 列
 *   （空列夹层 / 无调用点 phase）→ 虚节点行（case 35/51，判据写死 spanCols ≥ 2）；
 * - 任一端卡挂 ≥2 实例（扇出组/循环同点多实例）→ 收编汇流总线（case 40/60，
 *   N→N / N→1 / 1→N 全连接逐边展开会在列间织网，总线收编为「桩-干线-主干-桩」）；
 * - 同一调用点（跨阶段点）在相邻链位成边 → 弱化虚线（case 45：顺序关系非数据流）；
 * - 两端全待触发（开跑前骨架期）→ 结构边（case 57：muted 静态顺序，区别于运行实线）；
 * - 回边：非末轮泳道「末卡 → 首卡」底部通道（case 36/49；末轮收敛不画，泳道标注
 *   「收敛退出」——画布边界裁决）；单卡泳道的回环退化为自环（case 39 路径）。
 *
 * 分叉/汇聚端口分配（case 37/38/42/43/50）在 edge-geometry 的路由层支持，但列/卡
 * 模型的链式展开是单前驱单后继线性链，分叉/汇聚拓扑在当前派生数据下不产生（骨架
 * 无分支语义，if/else 摊平为源码序）——见验收汇报的 case 对应表。
 */
import type { CanvasCard, CanvasColumn, RuntimeCanvas } from './derive-runtime-canvas'
import { SKIP_SPAN_THRESHOLD, type EdgeRouteKind } from './edge-geometry'

/** 未归属占比 > 该阈值 → 分组框横跨底行整行（case 58；否则右下角）。 */
export const UNATTRIBUTED_SPAN_THRESHOLD = 0.5

/** 末轮泳道标注（画布边界裁决：最后一轮不画回边，泳道标签注明收敛退出）。 */
export const CONVERGED_EXIT_LABEL = '收敛退出'

/** 汇流总线收编判据：任一端卡挂 ≥ 此数实例（扇出组/循环同点）。 */
const BUS_ENDPOINT_MIN_INSTANCES = 2
/** 回边仅在多轮（≥ 2 泳道）时存在；末轮收敛不画。 */
const MULTI_CYCLE_MIN = 2

/** 几何节点键（测量层与派生层共享的查表键）。 */
export function nodeKey(cycleIndex: number, occurrenceIndex: number, callSiteId: number): string {
  return `${cycleIndex}:${occurrenceIndex}:${callSiteId}`
}

export interface DerivedEdge { // oe-exempt:20261216:framework:wire 形状契约（派生层 × 路由层 × 测试三方共享，单实现常态）
  id: string
  kind: EdgeRouteKind
  from: string
  to: string
  spanCols: number
  /** 归属 cycle 泳道（回边通道分组/标注）。 */
  lane: number
  dashed: boolean
  structure: boolean
  loopNest: number
}

export interface CanvasEdgeDerivation { // oe-exempt:20261216:framework:wire 形状契约（派生产物 × 宿主组件 × 测试三方共享，单实现常态）
  edges: DerivedEdge[]
  /** cycle 泳道序 → 回边条数（宿主按 laneReservedBottom 换算泳道底部预留）。 */
  backLanesByCycle: Record<number, number>
  /** 末轮泳道序（收敛退出标注；单泳道 = null——无回边即无标注）。 */
  convergedCycleIndex: number | null
  hasSkipLanes: boolean
  /** 未归属占比（分母 = 绑定 + 未归属实例总数）。 */
  unattributedRatio: number
}

/** 单列链式展开条目（卡 + 所在列序与列引用）。 */
interface ChainEntry { // oe-exempt:20261216:framework:派生内部产物形状（chainOf × 边构造共享，单实现常态）
  card: CanvasCard
  colIdx: number
  col: CanvasColumn
}

/** 泳道内列/卡链式展开（列 occurrence 序 × 卡源码序）。 */
function chainOf(cycle: RuntimeCanvas['cycles'][number]): ChainEntry[] {
  const entries: ChainEntry[] = []
  cycle.columns.forEach((col: CanvasColumn, colIdx: number) => {
    for (const card of col.cards) entries.push({ card, colIdx, col })
  })
  return entries
}

/**
 * 全量连线派生（确定性：给定 RuntimeCanvas 恒产出同一组边；零实例开跑前同样成立）。
 */
export function deriveCanvasEdges(canvas: RuntimeCanvas): CanvasEdgeDerivation {
  const edges: DerivedEdge[] = []
  const backLanesByCycle: Record<number, number> = {}
  let seq = 0

  const cycles = canvas.cycles
  cycles.forEach((cycle, cycleIdx) => {
    const entries = chainOf(cycle)
    // ── 链式前向边：相邻卡两两成边 ──
    for (let i = 1; i < entries.length; i++) {
      const src = entries[i - 1]
      const dst = entries[i]
      const spanCols = dst.colIdx - src.colIdx
      // 汇流总线：任一端挂 ≥ BUS_ENDPOINT_MIN_INSTANCES 实例（跨列才收编——同列右细道容量内直达）
      const bus = spanCols >= 1 && (src.card.instances.length >= BUS_ENDPOINT_MIN_INSTANCES || dst.card.instances.length >= BUS_ENDPOINT_MIN_INSTANCES)
      // 同调用点跨列链位（case 45）：顺序弱化虚线，非数据流（退化聚合卡 callSiteId=-1 不参与）
      const sameSite = src.card.site.callSiteId >= 0 && src.card.site.callSiteId === dst.card.site.callSiteId
      const dashed = !bus && sameSite
      edges.push({
        id: `e${seq++}`,
        kind: bus ? 'bus' : 'forward',
        from: nodeKey(cycle.index, src.col.occurrenceIndex, src.card.site.callSiteId),
        to: nodeKey(cycle.index, dst.col.occurrenceIndex, dst.card.site.callSiteId),
        spanCols,
        lane: cycle.index,
        dashed,
        structure: src.card.pending && dst.card.pending,
        loopNest: Math.max(src.card.site.loopNest, dst.card.site.loopNest),
      })
    }
    // ── 回边：非末轮泳道「末卡 → 首卡」；单卡泳道退化为自环 ──
    if (cycles.length >= MULTI_CYCLE_MIN && cycleIdx < cycles.length - 1 && entries.length >= 1) {
      const first = entries[0]
      const last = entries[entries.length - 1]
      const self = entries.length === 1
      edges.push({
        id: `e${seq++}`,
        kind: self ? 'self' : 'back',
        from: nodeKey(cycle.index, last.col.occurrenceIndex, last.card.site.callSiteId),
        to: nodeKey(cycle.index, first.col.occurrenceIndex, first.card.site.callSiteId),
        spanCols: last.colIdx - first.colIdx,
        lane: cycle.index,
        dashed: false,
        structure: false,
        loopNest: Math.max(last.card.site.loopNest, first.card.site.loopNest),
      })
      backLanesByCycle[cycle.index] = 1
    }
  })

  return {
    edges,
    backLanesByCycle,
    convergedCycleIndex: cycles.length >= MULTI_CYCLE_MIN ? cycles.length : null,
    hasSkipLanes: edges.some((e) => e.kind === 'forward' && e.spanCols >= SKIP_SPAN_THRESHOLD),
    unattributedRatio: canvas.instanceCount > 0 ? canvas.unattributed.length / canvas.instanceCount : 0,
  }
}
