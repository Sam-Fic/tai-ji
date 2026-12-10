/**
 * layout-skip-lanes.ts —— C3-② 虚节点行分配（layout.ts 迁出的完整语义族）：
 * assignSkipLanes 编排（申请收集 → 确定性排序 → 逐申请逐列解析横 y）+ 私有子函数
 *（文件内不导出；顺序 = 编排序）。设计语境（skipLanes 表、「横段不穿障碍盒」
 * 构造性成立）见 layout.ts 头注 C3-② 条目。
 */
import type { WorkflowDag } from '@taiji/shared'
import { CLUSTER_PAD_BOTTOM, type DagLayoutCluster, type DagLayoutNode } from './layout-types'
import type { BusEdgeFamily, EdgeLedger } from './layout-topology'

/** 取半除数。 */
const HALF = 2
/** 虚节点行空行带的最小带高（横行与上下障碍盒各留净距）。 */
const SKIP_LANE_BAND_MIN = 8
/** 虚节点行空行带 margin（横行到障碍盒净距，每侧）。 */
const SKIP_LANE_MARGIN = 4
/** 列底扩虚行的行距步进（多条跳列边共扩列底时逐行错开）。 */
const SKIP_LANE_EXTEND_STEP = 24
/** 列底扩虚行首行与既有内容底的间隙。 */
const SKIP_LANE_EXTEND_GAP = 12
/** 同列两条虚行横 y 的最小净距（占道判定步进）。 */
const LANE_STEP = 6
/** 跨列（需虚节点行）的最小列跨度（tc − fc ≥ 2 = 存在中间列）。 */
const SKIP_COLUMN_MIN_DELTA = 2

/**
 * 虚节点行分配（C3-②）：forward-skip 边与跨列 bus 族在每个中间列取横行 y。
 * 空行带 = 中间列相邻障碍盒之间 ≥ SKIP_LANE_BAND_MIN 的间隙（margin 各侧
 * SKIP_LANE_MARGIN，取带中点）；无空行带 → 列底扩虚行（列高增长，其余列不动）
 * ——「横段不穿障碍盒」构造性成立。确定性：边按 (源列, 源行, 目标列, 目标行, id)。
 *
 * 本函数只做编排：申请收集 → 确定性排序 → 逐申请逐列解析横 y，各段见私有子函数。
 */
export function assignSkipLanes(
  dag: WorkflowDag,
  colOfNode: Map<string, number>,
  colNodes: Map<number, DagLayoutNode[]>,
  clusters: DagLayoutCluster[],
  ledger: EdgeLedger,
  busFamilies: BusEdgeFamily[],
): Map<string, number[]> {
  const requests = [
    ...collectSkipEdgeRequests(dag, colOfNode, ledger),
    ...collectBusFamilyRequests(busFamilies, colOfNode),
  ]
  const rowOf = buildRowIndexOf(colNodes)
  requests.sort((a, b) => compareSkipLaneRequests(a, b, colOfNode, rowOf))
  const occupied = createLaneOccupancy()
  const skipLanes = new Map<string, number[]>()
  for (const request of requests) {
    skipLanes.set(request.laneId, resolveLaneYs(request, colNodes, clusters, occupied))
  }
  return skipLanes
}

// ── assignSkipLanes 编排的私有子函数（文件内不导出；顺序 = 编排序）──

/** 虚行申请（跨列横行的中立形态：laneId / 两端锚节点 / 中间列清单）。 */
type SkipLaneRequest = {
  laneId: string
  fromId: string
  toId: string
  cols: number[]
}

/** 空行带区间（lo/hi = 该列可放横行的 y 区间端点，已扣 margin）。 */
type LaneBand = {
  lo: number
  hi: number
}

/** 列内车道占用表（fits = 净距判定 / mark = 占用登记；跨申请共享一张表）。 */
type LaneOccupancy = {
  fits(col: number, y: number): boolean
  mark(col: number, y: number): void
}

/** forward-skip 边 → 虚行申请（laneId = 边 id；中间列 = 源目标列开区间）。 */
function collectSkipEdgeRequests(
  dag: WorkflowDag,
  colOfNode: Map<string, number>,
  ledger: EdgeLedger,
): SkipLaneRequest[] {
  const requests: SkipLaneRequest[] = []
  for (const e of dag.edges) {
    if (ledger.shapeOf.get(e.id) !== 'forward-skip') continue
    const fc = colOfNode.get(e.from)
    const tc = colOfNode.get(e.to)
    if (fc === undefined || tc === undefined) continue
    const cols = intermediateColumns(fc, tc)
    if (cols.length > 0) requests.push({ laneId: e.id, fromId: e.from, toId: e.to, cols })
  }
  return requests
}

/** 跨列 bus 族 → 虚行申请（laneId = bus:<首边 id>；源列取族内最小、目标列取族内最大）。 */
function collectBusFamilyRequests(
  busFamilies: BusEdgeFamily[],
  colOfNode: Map<string, number>,
): SkipLaneRequest[] {
  const requests: SkipLaneRequest[] = []
  for (const family of busFamilies) {
    const fc = minColumnOf(family.sourceIds, colOfNode)
    const tc = maxColumnOf(family.targetIds, colOfNode)
    if (fc === undefined || tc === undefined || tc - fc < SKIP_COLUMN_MIN_DELTA) continue
    requests.push({
      laneId: `bus:${family.edgeIds[0]}`,
      fromId: family.sourceIds[0],
      toId: family.targetIds[0],
      cols: intermediateColumns(fc, tc),
    })
  }
  return requests
}

/** 中间列清单（fc、tc 开区间：fc+1 … tc−1）。 */
function intermediateColumns(fc: number, tc: number): number[] {
  const cols: number[] = []
  for (let c = fc + 1; c < tc; c++) cols.push(c)
  return cols
}

/** 列集合的最小可见列（无可解析节点 → undefined）。 */
function minColumnOf(ids: string[], colOfNode: Map<string, number>): number | undefined {
  const cols = ids.map((id) => colOfNode.get(id)).filter((c) => c !== undefined)
  return cols.length === 0 ? undefined : Math.min(...cols)
}

/** 列集合的最大可见列（无可解析节点 → undefined）。 */
function maxColumnOf(ids: string[], colOfNode: Map<string, number>): number | undefined {
  const cols = ids.map((id) => colOfNode.get(id)).filter((c) => c !== undefined)
  return cols.length === 0 ? undefined : Math.max(...cols)
}

/** 列内行序表（每列按 y 升序编号；排序决胜的「源行/目标行」键）。 */
function buildRowIndexOf(colNodes: Map<number, DagLayoutNode[]>): Map<string, number> {
  const rowOf = new Map<string, number>()
  for (const [, list] of colNodes) {
    ;[...list].sort((a, b) => a.y - b.y).forEach((ln, i) => rowOf.set(ln.node.id, i))
  }
  return rowOf
}

/** 申请的排序键三元组（源列, 源行, 目标列；缺省 0 与决胜链同口径）。 */
function sortKeysOf(
  request: SkipLaneRequest,
  colOfNode: Map<string, number>,
  rowOf: Map<string, number>,
): [number, number, number] {
  return [
    colOfNode.get(request.fromId) ?? 0,
    rowOf.get(request.fromId) ?? 0,
    colOfNode.get(request.toId) ?? 0,
  ]
}

/** 确定性排序决胜链：源列 → 源行 → 目标列 → 目标行 → id。 */
function compareSkipLaneRequests(
  a: SkipLaneRequest,
  b: SkipLaneRequest,
  colOfNode: Map<string, number>,
  rowOf: Map<string, number>,
): number {
  const [fa, ra, ta] = sortKeysOf(a, colOfNode, rowOf)
  const [fb, rb, tb] = sortKeysOf(b, colOfNode, rowOf)
  if (fa !== fb) return fa - fb
  if (ra !== rb) return ra - rb
  if (ta !== tb) return ta - tb
  return a.laneId < b.laneId ? -1 : a.laneId > b.laneId ? 1 : 0
}

/** 列内车道占用表创建（LANE_STEP 净距；每中间列共享一张表，跨申请保持错道）。 */
function createLaneOccupancy(): LaneOccupancy {
  const occupiedByCol = new Map<number, number[]>()
  return {
    fits: (col, y) => (occupiedByCol.get(col) ?? []).every((t) => Math.abs(t - y) >= LANE_STEP),
    mark: (col, y) => {
      const list = occupiedByCol.get(col) ?? []
      list.push(y)
      occupiedByCol.set(col, list)
    },
  }
}

/** 逐申请解析横行 y：每个中间列优先取空行带中点，无带则列底扩虚行。 */
function resolveLaneYs(
  request: SkipLaneRequest,
  colNodes: Map<number, DagLayoutNode[]>,
  clusters: DagLayoutCluster[],
  occupied: LaneOccupancy,
): number[] {
  const ys: number[] = []
  for (const col of request.cols) {
    const scan = scanLaneBands(col, colNodes, clusters)
    const bandY = firstFittingBandY(scan.bands, col, occupied)
    const y = bandY !== null ? bandY : extendLaneBelowContent(col, scan.lastBoxBottom, occupied, clusters)
    occupied.mark(col, y)
    ys.push(y)
  }
  return ys
}

/** 列内空行带扫描：相邻障碍盒间隙 ≥ BAND_MIN 才成带；尾段下探到分区内容底。 */
function scanLaneBands(
  col: number,
  colNodes: Map<number, DagLayoutNode[]>,
  clusters: DagLayoutCluster[],
): { bands: LaneBand[]; lastBoxBottom: number } {
  const boxes = [...(colNodes.get(col) ?? [])]
    .map((ln) => ({ y0: ln.y, y1: ln.y + ln.h + ln.zoneH }))
    .sort((a, b) => a.y0 - b.y0)
  const bands: LaneBand[] = []
  let prev = clusters[col].y
  for (const b of boxes) {
    const lo = prev + SKIP_LANE_MARGIN
    const hi = b.y0 - SKIP_LANE_MARGIN
    if (hi - lo >= SKIP_LANE_BAND_MIN) bands.push({ lo, hi })
    prev = b.y1
  }
  const clusterBottom = clusters[col].height - CLUSTER_PAD_BOTTOM
  const lo = prev + SKIP_LANE_MARGIN
  if (clusterBottom - lo >= SKIP_LANE_BAND_MIN) bands.push({ lo, hi: clusterBottom })
  return { bands, lastBoxBottom: prev }
}

/** 首个与已有车道无冲突的带中点（按扫描序取第一个 fits 的带）；全不 fit → null。 */
function firstFittingBandY(bands: LaneBand[], col: number, occupied: LaneOccupancy): number | null {
  for (const band of bands) {
    const mid = band.lo + (band.hi - band.lo) / HALF
    if (occupied.fits(col, mid)) return mid
  }
  return null
}

/** 列底扩虚行：首行 = 内容底 + GAP，撞已有车道时按 STEP 步进；列高随之增长。 */
function extendLaneBelowContent(
  col: number,
  lastBoxBottom: number,
  occupied: LaneOccupancy,
  clusters: DagLayoutCluster[],
): number {
  const clusterBottom = clusters[col].height - CLUSTER_PAD_BOTTOM
  let y = Math.max(clusterBottom, lastBoxBottom) + SKIP_LANE_EXTEND_GAP
  while (!occupied.fits(col, y)) y += SKIP_LANE_EXTEND_STEP
  clusters[col].height = Math.max(clusters[col].height, y + CLUSTER_PAD_BOTTOM)
  return y
}
