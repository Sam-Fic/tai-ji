/**
 * 画布连线拓扑派生（api.md「画布派生契约 D」三层的第一层：拓扑数据侧——纯函数零 DOM
 * 零测量；几何路由归 GUI 侧 edge-geometry，文本渲染归连线组件）。
 *
 * 拓扑来源 = WorkflowCanvasResult 的列/卡模型（deriveWorkflowCanvas 产物）：泳道内列按
 * occurrence 序、列内卡按静态源码序，链式展开后相邻卡两两成边（静态调用链的确定性
 * 投影——开跑前零实例即产出结构边，满足 T011/T012「开跑前可画图」）。边语义：
 * - 同列相邻 → 右缘细道（case 33）；跨 1 列 → 相邻列走廊（case 34）；跨 ≥2 列
 *   （空列夹层 / 无调用点 phase）→ 虚节点行（case 35/51，判据写死 spanCols ≥ 2）；
 * - 任一端卡挂 ≥2 实例（扇出组/循环同点多实例）→ 收编汇流总线（case 40/60）；
 * - 同一调用点（跨阶段点）在相邻链位成边 → 弱化虚线（case 45：顺序关系非数据流）；
 * - 两端全待触发（开跑前骨架期）→ 结构边（case 57：muted 静态顺序，区别于运行实线）；
 * - 回边：非末轮泳道「末卡 → 首卡」底部通道（case 36/49；末轮收敛不画，泳道标注
 *   「收敛退出」）；单卡泳道的回环退化为自环（case 39 路径）。
 * - branch 声明拓扑（E32 方案 iii）：BranchRegion 内以声明分叉/汇聚候选边替换线性段
 *   （fork 入口→臂首、臂内链、join 臂末→汇合点），候选边灰色虚线、已走臂实线；body
 *   臂只给原线性段加标签不制造分叉；零声明输入回退既有线性结果（不运行 frontier、
 *   不生成运行推断边）。
 */

import type { WorkflowCanvasRegionView } from './types.js';

/** 跨列虚节点行判据（列序跨度 ≥ 2 才走虚行——画布边界裁决「判据写死」）。 */
export const SKIP_SPAN_THRESHOLD = 2;

/** 未归属占比 > 该阈值 → 分组框横跨底行整行（case 58；否则右下角）。 */
export const UNATTRIBUTED_SPAN_THRESHOLD = 0.5;

/** 末轮泳道标注（画布边界裁决：最后一轮不画回边，泳道标签注明收敛退出）。 */
export const CONVERGED_EXIT_LABEL = '收敛退出';

/** 汇流总线收编判据：任一端卡挂 ≥ 此数实例（扇出组/循环同点）。 */
const BUS_ENDPOINT_MIN_INSTANCES = 2;
/** 回边仅在多轮（≥ 2 泳道）时存在；末轮收敛不画。 */
const MULTI_CYCLE_MIN = 2;

/** 边路由形态（拓扑词表；几何层按形态路由——共享包只产词表不做测量）。 */
export type EdgeRouteKind = 'forward' | 'bus' | 'back' | 'self';

/** 声明边端口词表（几何层 upper/mid/lower 三档端点的共享单源）。 */
export type DerivedEdgePort = 'upper' | 'mid' | 'lower';

/** 声明拓扑 provenance（branch region 派生边；undefined = 非声明边）。 */
export interface DerivedEdgeDeclaration { // oe-exempt:20261216:framework:wire 形状契约（派生层 × 路由层 × 渲染层三方共享，单实现常态）
  branchId: string;
  regionLabel: string;
  armId: string;
  role: 'fork' | 'arm' | 'join';
  /** 该边所属臂在本泳道有已绑定实例（实线）；false = 纯声明候选（灰色虚线）。 */
  taken: boolean;
}

/** 几何节点键（测量层与派生层共享的查表键）。 */
export function nodeKey(cycleIndex: number, occurrenceIndex: number, callSiteId: number): string {
  return `${cycleIndex}:${occurrenceIndex}:${callSiteId}`;
}

export interface DerivedEdge { // oe-exempt:20261216:framework:wire 形状契约（派生层 × 路由层 × 测试三方共享，单实现常态）
  id: string;
  kind: EdgeRouteKind;
  from: string;
  to: string;
  spanCols: number;
  /** 归属 cycle 泳道（回边通道分组/标注）。 */
  lane: number;
  dashed: boolean;
  structure: boolean;
  loopNest: number;
  /** 声明分叉/汇聚边的端口提示（fork 入口出边与 join 入边按臂序上/下交替，消交叠）。 */
  fromPort?: DerivedEdgePort;
  toPort?: DerivedEdgePort;
  /** 声明拓扑 provenance（undefined = 非声明边）。 */
  declaration?: DerivedEdgeDeclaration;
}

export interface CanvasEdgeDerivation { // oe-exempt:20261216:framework:wire 形状契约（派生产物 × 宿主组件 × 测试三方共享，单实现常态）
  edges: DerivedEdge[];
  /** cycle 泳道序 → 回边条数（宿主按 laneReservedBottom 换算泳道底部预留）。 */
  backLanesByCycle: Record<number, number>;
  /** 末轮泳道序（收敛退出标注；单泳道 = null——无回边即无标注）。 */
  convergedCycleIndex: number | null;
  hasSkipLanes: boolean;
  /** 未归属占比（分母 = 绑定 + 未归属实例总数）。 */
  unattributedRatio: number;
}

/** 单列链式展开条目（卡 + 所在列序与列引用）。 */
interface ChainEntry { // oe-exempt:20261216:framework:派生内部产物形状（chainOf × 边构造共享，单实现常态）
  card: CanvasEdgeInput['cycles'][number]['columns'][number]['cards'][number];
  colIdx: number;
  col: CanvasEdgeInput['cycles'][number]['columns'][number];
}

/** 泳道内列/卡链式展开（列 occurrence 序 × 卡源码序）。 */
function chainOf(cycle: CanvasEdgeInput['cycles'][number]): ChainEntry[] {
  const entries: ChainEntry[] = [];
  cycle.columns.forEach((col, colIdx: number) => {
    for (const card of col.cards) entries.push({ card, colIdx, col });
  });
  return entries;
}

/** 拓扑派生的最小输入形状（渲染侧富化形态按结构兼容直接传入——线派生只消费卡身份、
 * 实例数与待触发标记，不感知站点其余字段；branchRegions 为声明 region 视图（可选——
 * 旧形态无声明零字段即回退线性结果）。 */
export interface CanvasEdgeInput { // oe-exempt:20261216:framework:wire 形状契约（拓扑派生最小输入形状，单实现常态）
  cycles: readonly {
    index: number;
    columns: readonly {
      occurrenceIndex: number;
      cards: readonly {
        site: { callSiteId: number; loopNest: number };
        instances: readonly unknown[];
        pending: boolean;
      }[];
    }[];
  }[];
  unattributed: readonly unknown[];
  instanceCount: number;
  /** branch 声明 region 视图（deriveWorkflowCanvas 产物回传；缺省 = 零声明线性回退）。 */
  branchRegions?: readonly WorkflowCanvasRegionView[];
}

/**
 * 全量连线派生（确定性：给定画布模型恒产出同一组边；零实例开跑前同样成立）。
 */
export function deriveCanvasEdges(canvas: CanvasEdgeInput): CanvasEdgeDerivation {
  const edges: DerivedEdge[] = [];
  const backLanesByCycle: Record<number, number> = {};
  let seq = 0;

  const cycles = canvas.cycles;
  cycles.forEach((cycle, cycleIdx) => {
    const entries = chainOf(cycle);
    // ── 链式前向边：相邻卡两两成边 ──
    for (let i = 1; i < entries.length; i++) {
      const src = entries[i - 1] as ChainEntry;
      const dst = entries[i] as ChainEntry;
      const spanCols = dst.colIdx - src.colIdx;
      // 汇流总线：任一端挂 ≥ BUS_ENDPOINT_MIN_INSTANCES 实例（跨列才收编——同列右细道容量内直达）
      const bus = spanCols >= 1 && (src.card.instances.length >= BUS_ENDPOINT_MIN_INSTANCES || dst.card.instances.length >= BUS_ENDPOINT_MIN_INSTANCES);
      // 同调用点跨列链位（case 45）：顺序弱化虚线，非数据流（退化聚合卡 callSiteId=-1 不参与）
      const sameSite = src.card.site.callSiteId >= 0 && src.card.site.callSiteId === dst.card.site.callSiteId;
      const dashed = !bus && sameSite;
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
      });
    }
    // ── 回边：非末轮泳道「末卡 → 首卡」；单卡泳道退化为自环 ──
    if (cycles.length >= MULTI_CYCLE_MIN && cycleIdx < cycles.length - 1 && entries.length >= 1) {
      const first = entries[0] as ChainEntry;
      const last = entries[entries.length - 1] as ChainEntry;
      const self = entries.length === 1;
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
      });
      backLanesByCycle[cycle.index] = 1;
    }
  });

  const finalEdges = applyBranchRegions(edges, canvas, () => `e${seq++}`);
  return {
    edges: finalEdges,
    backLanesByCycle,
    convergedCycleIndex: cycles.length >= MULTI_CYCLE_MIN ? cycles.length : null,
    hasSkipLanes: finalEdges.some((e) => e.kind === 'forward' && e.spanCols >= SKIP_SPAN_THRESHOLD),
    unattributedRatio: canvas.instanceCount > 0 ? canvas.unattributed.length / canvas.instanceCount : 0,
  };
}

// ── branch 声明拓扑替换（E32 方案 iii：声明分叉/汇聚候选边替换线性段）──────────

/** 臂序 → 端口交替（第 1 臂 upper、第 2 臂 lower、其余 mid——消交叠，与 demo 分叉形态同源）。 */
const UPPER_PORT_RANK = 1;
const LOWER_PORT_RANK = 2;

function portOfRank(rank: number): DerivedEdgePort {
  if (rank === UPPER_PORT_RANK) return 'upper';
  if (rank === LOWER_PORT_RANK) return 'lower';
  return 'mid';
}

type ResolvedCard = { key: string; colIdx: number; loopNest: number };
type EdgeCycle = CanvasEdgeInput['cycles'][number];
type EdgeRegion = WorkflowCanvasRegionView;
type EdgeArm = WorkflowCanvasRegionView['arms'][number];

/** 泳道内卡解析（callSiteId → 节点键 + 列序 + loopNest；该泳道无此卡 = undefined）。 */
function resolveInCycle(cycle: EdgeCycle, siteId: number): ResolvedCard | undefined {
  for (let colIdx = 0; colIdx < cycle.columns.length; colIdx++) {
    const col = cycle.columns[colIdx]!;
    const card = col.cards.find((c) => c.site.callSiteId === siteId);
    if (card !== undefined) return { key: nodeKey(cycle.index, col.occurrenceIndex, siteId), colIdx, loopNest: card.site.loopNest };
  }
  return undefined;
}

/** 声明拓扑 provenance 装配（branchId/label/armId/role/taken）。 */
function declOf(region: EdgeRegion, arm: EdgeArm, taken: boolean, role: 'fork' | 'arm' | 'join'): DerivedEdgeDeclaration {
  return { branchId: region.branchId, regionLabel: region.label, armId: arm.armId, role, taken };
}

/** 空臂候选边：入口→汇合点单条（声明拓扑语义，不造空卡）。 */
function emptyArmEdge(entry: ResolvedCard, join: ResolvedCard, port: DerivedEdgePort, decl: DerivedEdgeDeclaration, cycle: EdgeCycle, nextSeq: () => string): DerivedEdge {
  return {
    id: nextSeq(),
    kind: 'forward',
    from: entry.key,
    to: join.key,
    spanCols: Math.abs(join.colIdx - entry.colIdx),
    lane: cycle.index,
    dashed: !decl.taken,
    structure: false,
    loopNest: Math.max(entry.loopNest, join.loopNest),
    fromPort: port,
    toPort: port,
    declaration: decl,
  };
}

/** fork 入口→臂首（入口出边按臂序端口）。 */
function forkEdge(entry: ResolvedCard, first: ResolvedCard, port: DerivedEdgePort, decl: DerivedEdgeDeclaration, cycle: EdgeCycle, nextSeq: () => string): DerivedEdge {
  return {
    id: nextSeq(),
    kind: 'forward',
    from: entry.key,
    to: first.key,
    spanCols: Math.abs(first.colIdx - entry.colIdx),
    lane: cycle.index,
    dashed: !decl.taken,
    structure: false,
    loopNest: Math.max(entry.loopNest, first.loopNest),
    fromPort: port,
    toPort: 'mid',
    declaration: decl,
  };
}

/** 臂内链边（相邻成员两两）。 */
function armChainEdge(prev: ResolvedCard, cur: ResolvedCard, decl: DerivedEdgeDeclaration, cycle: EdgeCycle, nextSeq: () => string): DerivedEdge {
  return {
    id: nextSeq(),
    kind: 'forward',
    from: prev.key,
    to: cur.key,
    spanCols: Math.abs(cur.colIdx - prev.colIdx),
    lane: cycle.index,
    dashed: !decl.taken,
    structure: false,
    loopNest: Math.max(prev.loopNest, cur.loopNest),
    toPort: 'mid',
    declaration: decl,
  };
}

/** join 臂末→汇合点（汇合入边按臂序端口）。 */
function joinEdge(last: ResolvedCard, join: ResolvedCard, port: DerivedEdgePort, decl: DerivedEdgeDeclaration, cycle: EdgeCycle, nextSeq: () => string): DerivedEdge {
  return {
    id: nextSeq(),
    kind: 'forward',
    from: last.key,
    to: join.key,
    spanCols: Math.abs(join.colIdx - last.colIdx),
    lane: cycle.index,
    dashed: !decl.taken,
    structure: false,
    loopNest: Math.max(last.loopNest, join.loopNest),
    fromPort: 'mid',
    toPort: port,
    declaration: decl,
  };
}

/** linearBody region：只给区域内线性边挂声明标签，不移除不新增（原线性段加标签）。 */
function labelLinearBodyEdges(edges: DerivedEdge[], region: EdgeRegion, cycle: EdgeCycle, resolve: (siteId: number) => ResolvedCard | undefined): void {
  const arm = region.arms[0];
  if (arm === undefined) return;
  const memberKeys = new Set(arm.callSiteIds.map((id) => resolve(id)).filter((c): c is ResolvedCard => c !== undefined).map((c) => c.key));
  const taken = arm.takenCycles.includes(cycle.index);
  for (const e of edges) {
    if (e.declaration !== undefined) continue;
    if (memberKeys.has(e.from) && memberKeys.has(e.to)) {
      e.declaration = { branchId: region.branchId, regionLabel: region.label, armId: arm.armId, role: 'arm', taken };
    }
  }
}

/** 单臂声明边装配（fork 入口→臂首 + 臂内链 + join 臂末→汇合点；空臂画入口→汇合点
 *  单条候选边）。成员键同步登记进 span（线性段替换判定域）。 */
function armEdges(
  region: EdgeRegion,
  arm: EdgeArm,
  cycle: EdgeCycle,
  portRank: number,
  entry: ResolvedCard | undefined,
  join: ResolvedCard | undefined,
  resolve: (siteId: number) => ResolvedCard | undefined,
  span: Set<string>,
  nextSeq: () => string,
): DerivedEdge[] {
  const additions: DerivedEdge[] = [];
  const members = arm.callSiteIds.map((id) => resolve(id)).filter((c): c is ResolvedCard => c !== undefined);
  for (const m of members) span.add(m.key);
  const taken = arm.takenCycles.includes(cycle.index);
  const port = portOfRank(portRank);
  if (members.length === 0) {
    // 空臂：入口→汇合点单条候选边（声明拓扑语义，不造空卡）。
    if (entry !== undefined && join !== undefined) {
      additions.push(emptyArmEdge(entry, join, port, declOf(region, arm, taken, 'fork'), cycle, nextSeq));
    }
    return additions;
  }
  if (entry !== undefined) {
    additions.push(forkEdge(entry, members[0]!, port, declOf(region, arm, taken, 'fork'), cycle, nextSeq));
  }
  for (let i = 1; i < members.length; i++) {
    additions.push(armChainEdge(members[i - 1]!, members[i]!, declOf(region, arm, taken, 'arm'), cycle, nextSeq));
  }
  if (join !== undefined) {
    additions.push(joinEdge(members[members.length - 1]!, join, port, declOf(region, arm, taken, 'join'), cycle, nextSeq));
  }
  return additions;
}

/** 单 region × 单泳道：linearBody 标签臂或声明边装配 + 线性段替换（不可替换保持现状）。 */
function applyRegionToCycle(edges: DerivedEdge[], region: EdgeRegion, cycle: EdgeCycle, removals: Set<string>, nextSeq: () => string): void {
  const resolve = (siteId: number): ResolvedCard | undefined => resolveInCycle(cycle, siteId);
  const entry = region.entrySiteId !== undefined ? resolve(region.entrySiteId) : undefined;
  const join = region.joinSiteId !== undefined ? resolve(region.joinSiteId) : undefined;
  if (region.linearBody) {
    labelLinearBodyEdges(edges, region, cycle, resolve);
    return;
  }
  const additions: DerivedEdge[] = [];
  const span = new Set<string>();
  if (entry !== undefined) span.add(entry.key);
  if (join !== undefined) span.add(join.key);
  for (let armIdx = 0; armIdx < region.arms.length; armIdx++) {
    additions.push(...armEdges(region, region.arms[armIdx]!, cycle, armIdx + 1, entry, join, resolve, span, nextSeq));
  }
  // 替换：只有本 region 本泳道产出了声明边才移除被替换的线性段（不可替换保持现状）。
  if (additions.length > 0) {
    for (const e of edges) {
      if (e.declaration !== undefined) continue;
      if (span.has(e.from) && span.has(e.to)) removals.add(e.id);
    }
    edges.push(...additions);
  }
}

/**
 * 声明拓扑替换：每个泳道内逐 region 解析臂成员卡，产出声明边（fork 入口→臂首、臂内链、
 * join 臂末→汇合点）并移除被替换的线性段（两端都在 region 跨度内、且有声明边替换的
 * 线性边才移除——不可替换的泳道保持现状连接）。确定性边界：
 * - 端口按臂序上/下交替（1→upper、2→lower、其余 mid）；
 * - 空臂（bypass/else 零成员）画入口→汇合点单条候选边，不造空 Agent 卡；
 * - 已走臂实线（dashed:false），未走臂灰色候选（dashed:true）；开跑前（零实例泳道）
 *   全部候选；
 * - linearBody region 只给区域内线性边挂 body 标签，不移除不新增（原线性段加标签）；
 * - entry/join/成员卡在本泳道缺卡时不产对应边（不跨泳道造节点——声明跨泳道汇聚的
 *   完整证据由 region 视图的 joinSiteId/arm 归属承载）。
 */
function applyBranchRegions(
  edges: DerivedEdge[],
  canvas: CanvasEdgeInput,
  nextSeq: () => string,
): DerivedEdge[] {
  const regions = canvas.branchRegions ?? [];
  if (regions.length === 0) return edges;
  const removals = new Set<string>();
  for (const cycle of canvas.cycles) {
    for (const region of regions) {
      applyRegionToCycle(edges, region, cycle, removals, nextSeq);
    }
  }
  if (removals.size === 0) return edges;
  return edges.filter((e) => !removals.has(e.id));
}
