/**
 * 双层画布派生（workflow-redesign branch-host-projection，api.md「画布派生契约」C 节）。
 *
 * 纯派生唯一实现下沉在 @zhushanwen/extension-protocol/workflow-canvas（E31 共享模型，
 * GUI/TUI 双呈现面同源）；本文件只保留 renderer 侧的 **输入适配 / 输出回联 / re-export**：
 * - 静态骨架 = 首帧 scriptSource 经共享 parseCallSiteSkeleton（runtime readDag2 执行，
 *   零否决权——parsed:false 随骨架透出 parseError）的 wire 形态，`isVizSkeleton` 形状
 *   守卫窄化（unknown → VizSkeleton，禁 as）后映射为中立输入（坐标 → callSiteId 的
 *   查表在本适配层完成——line/column 永不进共享模型，也永不进可见文本）；
 * - `deriveRuntimeCanvas(runView, skeleton)` = 确定性合成：列 = PhaseOccurrence（每次
 *   phase.entered 独立实例，re-encounter 切 Cycle 泳道），卡 = 静态调用点（转发点在每个
 *   caller phase 列各一张待触发卡、零实例不静默消失），实例 = agentCalls 按 occurrence
 *   归属列 × callSiteId 挂卡，无静态对应的实例进「未归属」显式分组（永不伪造 rt-* 节点）；
 * - 实例行回联 WorkflowAgentCall（stepIndex = call.id），渲染组件的消费面不变。
 *
 * 全部派生零副作用零网络；line/column 仅内部对齐，不进任何 DOM 可见文本。
 */
import type { WorkflowAgentCall, WorkflowRunRecord, WorkflowRunPhaseFoldEntry } from '@taiji/shared'
import {
  deriveWorkflowCanvas,
  type WorkflowCanvasBranchRegionInput,
  type WorkflowCanvasCallSiteInput,
  type WorkflowCanvasCard,
  type WorkflowCanvasColumn,
  type WorkflowCanvasCycle as WorkflowCanvasCycleShared,
  type WorkflowCanvasDerivationInput,
  type WorkflowCanvasInstance,
  type WorkflowCanvasResult,
} from '@zhushanwen/extension-protocol/workflow-canvas'

// ── 静态骨架（wire 形态 = runtime readDag2 的 additive skeleton 字段，结构对齐 core
//    CallSiteSkeleton；renderer 不 import acorn 依赖的 core 模块，独立最小视图类型）──

export interface VizCallSite { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	callSiteId: number
	kind: 'agent' | 'phase' | 'log'
	line: number
	column: number
	/** 名字实参源码原文（字面量带引号 / 模板串保留 ${} / 变量名原样）。 */
	nameExpr: string
	/** 形态三档（literal > pattern > wildcard；缺失时适配层按 nameExpr/dynamicName 兜底推导）。 */
	matchKind?: 'literal' | 'pattern' | 'wildcard'
	literalValue?: string
	patternSegments?: string[]
	helperOf?: string
	/** 调用方 phase 集合（helper 转发链可达闭包；开跑前归列依据；缺失按空集兜底）。 */
	callerPhases?: string[]
	phase: string | null
	loopNest: number
	dynamicName: boolean
}

export interface VizSkeleton { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	callSites: VizCallSite[]
	/** branch 声明 region（E32 方案 iii wire 附加字段；旧 wire 形态缺省 = 无声明）。 */
	branchRegions?: VizBranchRegion[]
	phases: string[]
	declaredPhases: string[]
	parsed: boolean
	parseError?: string
}

/** wire branch region（runtime readDag2 skeleton 的 branchRegions 附加字段形态；与 core
 * BranchRegion JSON 同形——armId 稳定词表 + 臂序 + 调用点清单，零源码坐标）。 */
export interface VizBranchRegion { // oe-exempt:20261216:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	branchId: string
	label: string
	phase: string | null
	parentBranchId?: string
	loopNest: number
	entrySiteId?: number
	arms: Array<{ armId: 'then' | 'else' | 'bypass' | 'body' | `arm-${number}`; armSeq: number; callSiteIds: number[] }>
	joinSiteId?: number
	unsupportedReason?: string
}

/**
 * wire unknown → VizSkeleton 形状守卫（结构性判定，禁 as）。新增骨架字段（matchKind /
 * literalValue / patternSegments / callerPhases）均为可选——旧 wire 形态仍然通过。
 *
 * 结构：顶层骨架字段守卫（本函数）+ 逐调用点字段守卫（isCallSiteShape）。
 */
export function isVizSkeleton(value: unknown): value is VizSkeleton {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as { parsed?: unknown; callSites?: unknown; phases?: unknown; declaredPhases?: unknown; parseError?: unknown }
  if (typeof rec.parsed !== 'boolean' || !Array.isArray(rec.callSites) || !Array.isArray(rec.phases) || !Array.isArray(rec.declaredPhases)) {
    return false
  }
  for (const site of rec.callSites) {
    if (typeof site !== 'object' || site === null) return false
    if (!isCallSiteShape(site as { callSiteId?: unknown; kind?: unknown; line?: unknown; column?: unknown; nameExpr?: unknown; phase?: unknown; loopNest?: unknown; dynamicName?: unknown; matchKind?: unknown; callerPhases?: unknown })) return false
  }
  return true
}

/** 调用点必填字段守卫（类型 + kind 枚举；否定链的肯定形，逐字对应原判定）。 */
function callSiteRequiredFieldsOk(s: {
  callSiteId?: unknown
  kind?: unknown
  line?: unknown
  column?: unknown
  nameExpr?: unknown
  phase?: unknown
  loopNest?: unknown
  dynamicName?: unknown
}): boolean {
  return (
    typeof s.callSiteId === 'number' &&
    (s.kind === 'agent' || s.kind === 'phase' || s.kind === 'log') &&
    typeof s.line === 'number' &&
    typeof s.column === 'number' &&
    typeof s.nameExpr === 'string' &&
    (typeof s.phase === 'string' || s.phase === null) &&
    typeof s.loopNest === 'number' &&
    typeof s.dynamicName === 'boolean'
  )
}

/** 调用点可选字段守卫（matchKind 枚举词表 + callerPhases 数组形态）。 */
function callSiteOptionalFieldsOk(s: { matchKind?: unknown; callerPhases?: unknown }): boolean {
  return (
    (s.matchKind === undefined || s.matchKind === 'literal' || s.matchKind === 'pattern' || s.matchKind === 'wildcard') &&
    (s.callerPhases === undefined || Array.isArray(s.callerPhases))
  )
}

/** 调用点字段守卫（必填 + 可选两段守卫的合取）。 */
function isCallSiteShape(s: {
  callSiteId?: unknown
  kind?: unknown
  line?: unknown
  column?: unknown
  nameExpr?: unknown
  phase?: unknown
  loopNest?: unknown
  dynamicName?: unknown
  matchKind?: unknown
  callerPhases?: unknown
}): boolean {
  return callSiteRequiredFieldsOk(s) && callSiteOptionalFieldsOk(s)
}

// ── 运行实例视图（WorkflowRunRecord 的画布消费投影输入）────────────────────

/** 画布输入的 run 视图（WorkflowRunRecord 的结构子集；测试可手捏最小形态）。 */
export type CanvasRunView = Pick<WorkflowRunRecord, 'status' | 'agentCalls' | 'usedTokens'> & {
	/** 每实例一行的 phase 折叠（B11① 投影产出——多轮不再 last-wins）。 */
	phases?: WorkflowRunPhaseFoldEntry[]
	outcome?: WorkflowRunRecord['outcome']
	scriptOutcomeReason?: string
}

// ── 渲染侧派生输出（共享模型 + WorkflowAgentCall 回联）────────────────────

/** 实例卡（静态卡内一行实例；step = 中立投影，call = wire 富实例回联）。 */
export interface CanvasInstance extends WorkflowCanvasInstance { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	/** wire 富实例（抽屉键 / 状态 dot / agent 名 / token 分项的消费面；stepIndex = call.id）。 */
	call: WorkflowAgentCall
}

/** 静态调用点卡（一列内一张；转发点在每个 caller phase 列各有一张独立卡）。 */
export interface CanvasCard extends Omit<WorkflowCanvasCard, 'site' | 'instances'> { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	/** 静态调用点（wire 形态；line/column 仅内部对齐，不进任何 DOM 可见文本）。 */
	site: VizCallSite
	instances: CanvasInstance[]
}

/** 一列 = 一个 PhaseOccurrence（Cycle 泳道内的分段）。 */
export interface CanvasColumn extends Omit<WorkflowCanvasColumn, 'cards'> { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	cards: CanvasCard[]
}

/** Cycle 泳道（同 cycle 的列集合）。 */
export interface CanvasCycle extends Omit<WorkflowCanvasCycleShared, 'columns'> { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	columns: CanvasColumn[]
}

/** 画布派生产物（双层合成的唯一形态；token 三级 = 单步/本轮/整 Run）。 */
export interface RuntimeCanvas extends Omit<WorkflowCanvasResult, 'cycles' | 'unattributed'> { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	cycles: CanvasCycle[]
	/** 未归属实例分组（已回联 wire 富实例）。 */
	unattributed: CanvasInstance[]
}

// ── wire → 中立输入适配 ─────────────────────────────────────────────────────

/** 形态三档兜底推导（旧 wire 无 matchKind 时按解析器同形规则推导）。 */
function matchKindOf(site: VizCallSite): 'literal' | 'pattern' | 'wildcard' {
  if (site.matchKind !== undefined) return site.matchKind
  if (site.dynamicName === false) return 'literal'
  return site.nameExpr.includes('${') ? 'pattern' : 'wildcard'
}

/** wire 调用点 → 中立输入（坐标不进共享模型；callerPhases 缺失按空集）。 */
function callSiteInputOf(site: VizCallSite): WorkflowCanvasCallSiteInput {
  return {
    callSiteId: site.callSiteId,
    nameExpr: site.nameExpr,
    matchKind: matchKindOf(site),
    ...(site.literalValue !== undefined ? { literalValue: site.literalValue } : {}),
    ...(site.patternSegments !== undefined ? { patternSegments: site.patternSegments } : {}),
    ...(site.helperOf !== undefined ? { helperOf: site.helperOf } : {}),
    phase: site.phase,
    callerPhases: site.callerPhases ?? [],
    loopNest: site.loopNest,
  }
}

/** region 结构守卫：branchId/label 非空串 + arms 数组合法（坏 region 丢弃不伪造声明）。 */
function isBranchRegionUsable(region: VizBranchRegion | undefined): boolean {
  return (
    typeof region?.branchId === 'string' && region.branchId !== '' &&
    typeof region?.label === 'string' && region.label !== '' &&
    Array.isArray(region?.arms)
  )
}

/** 臂列表守卫窄化 + id 过滤（坏臂 / 坏 id 丢弃）。 */
function branchRegionArmsOf(arms: VizBranchRegion['arms']) {
  return arms
    .filter((arm): arm is VizBranchRegion['arms'][number] => typeof arm?.armSeq === 'number' && Array.isArray(arm?.callSiteIds))
    .map((arm) => ({
      armId: arm.armId,
      armSeq: arm.armSeq,
      callSiteIds: arm.callSiteIds.filter((id): id is number => typeof id === 'number'),
    }))
}

/**
 * wire branch region → 中立输入（结构性守卫窄化：region 级由 isBranchRegionUsable，
 * 臂级由 branchRegionArmsOf；坏形态丢弃不伪造声明——region 是拓扑加法，零否决权）。
 */
function branchRegionInputOf(regions: readonly VizBranchRegion[]): WorkflowCanvasBranchRegionInput[] {
  const out: WorkflowCanvasBranchRegionInput[] = []
  for (const region of regions) {
    if (!isBranchRegionUsable(region)) continue
    const arms = branchRegionArmsOf(region.arms)
    out.push({
      branchId: region.branchId,
      label: region.label,
      phase: region.phase ?? null,
      ...(region.parentBranchId !== undefined ? { parentBranchId: region.parentBranchId } : {}),
      loopNest: typeof region.loopNest === 'number' ? region.loopNest : 0,
      ...(region.entrySiteId !== undefined ? { entrySiteId: region.entrySiteId } : {}),
      arms,
      ...(region.joinSiteId !== undefined ? { joinSiteId: region.joinSiteId } : {}),
      ...(region.unsupportedReason !== undefined ? { unsupportedReason: region.unsupportedReason } : {}),
    })
  }
  return out
}

/** ISO 时间 → epoch ms（不可解析 = undefined）。 */
function epochMsOf(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? undefined : parsed
}

// ── 双层合成（适配 + 共享派生 + 富实例回联）────────────────────────────────

/**
 * renderer 消费入口：CanvasRunView + VizSkeleton → 共享派生 → 实例行回联
 * WorkflowAgentCall。骨架缺席/不可解析时共享派生自带纯运行态退化（列 = 出现过的
 * phase；卡 = 每列一张聚合卡挂本列实例——零伪造静态点）。
 */
export function deriveRuntimeCanvas(runView: CanvasRunView, skeleton?: VizSkeleton): RuntimeCanvas {
  const skeletonParsed = skeleton?.parsed === true
  const wireSites = skeletonParsed ? (skeleton?.callSites ?? []).filter((s) => s.kind === 'agent') : []
  const siteById = new Map<number, VizCallSite>()
  for (const site of wireSites) siteById.set(site.callSiteId, site)

  // 坐标 → callSiteId 查表（wire 唯一挂接键；未命中不造键——实例落未归属）。
  const callSiteIdOf = (call: WorkflowAgentCall): number | undefined => {
    const coord = call.callSite
    if (coord === undefined) return undefined
    const site = wireSites.find((s) => s.line === coord.line && s.column === coord.column)
    return site?.callSiteId
  }

  const derivation: WorkflowCanvasDerivationInput = {
    // 骨架不可解析（parsed:false）也要透传 parseError——零否决权，画布展示「骨架不可用：原因」。
    skeleton:
      skeleton !== undefined
        ? {
          parsed: skeleton.parsed,
          ...(skeleton.parseError !== undefined ? { parseError: skeleton.parseError } : {}),
          phases: skeleton.phases,
          declaredPhases: skeleton.declaredPhases,
          callSites: skeletonParsed ? wireSites.map(callSiteInputOf) : [],
          branchRegions:
            skeletonParsed && skeleton.branchRegions !== undefined ? branchRegionInputOf(skeleton.branchRegions) : [],
        }
        : null,
    phaseOccurrences: (runView.phases ?? []).map((row, index) => ({
      phase: row.phase,
      occurrenceIndex: index,
      startedSeq: index + 1,
      startedAtMs: typeof row.startedAt === 'number' && !Number.isNaN(row.startedAt) ? row.startedAt : undefined,
    })),
    steps: runView.agentCalls.map((call) => ({
      stepIndex: call.id,
      stepName: call.agent ?? '',
      status: call.status,
      ...(call.phase !== undefined ? { phase: call.phase } : {}),
      callSiteId: callSiteIdOf(call),
      tokens: (call.inputTokens ?? 0) + (call.outputTokens ?? 0),
      ...(call.memberSubagentId !== undefined ? { memberSubagentId: call.memberSubagentId } : {}),
      startedAtMs: epochMsOf(call.startedAt),
      ...(call.completedAt !== undefined ? { settledAtMs: epochMsOf(call.completedAt) } : {}),
    })),
    totalTokens: runView.usedTokens ?? 0,
  }

  const result = deriveWorkflowCanvas(derivation)
  const callsById = new Map<number, WorkflowAgentCall>()
  for (const call of runView.agentCalls) callsById.set(call.id, call)
  const joinInstance = (instance: WorkflowCanvasInstance): CanvasInstance => {
    const call = callsById.get(instance.stepIndex)
    if (call === undefined) throw new Error(`canvas derivation lost call for stepIndex ${instance.stepIndex}`)
    return { ...instance, call }
  }
  const joinCard = (card: WorkflowCanvasCard): CanvasCard => ({
    ...card,
    site: siteById.get(card.site.callSiteId) ?? wireSiteOfDegenerate(card.site),
    instances: card.instances.map(joinInstance),
    fanoutGroups: card.fanoutGroups.map((group) => ({ ...group, instances: group.instances.map(joinInstance) })),
  })
  const joinColumn = (column: WorkflowCanvasColumn): CanvasColumn => ({
    ...column,
    cards: column.cards.map(joinCard),
  })
  return {
    ...result,
    cycles: result.cycles.map((cycle) => ({ ...cycle, columns: cycle.columns.map(joinColumn) })),
    unattributed: result.unattributed.map(joinInstance),
  }
}

/** 纯运行态退化聚合卡的合成站点回填 wire 形态（callSiteId = -1，零伪造静态点）。 */
function wireSiteOfDegenerate(site: WorkflowCanvasCallSiteInput): VizCallSite {
  return {
    callSiteId: site.callSiteId,
    kind: 'agent',
    line: 0,
    column: 0,
    nameExpr: site.nameExpr,
    phase: site.phase,
    loopNest: site.loopNest,
    dynamicName: site.matchKind !== 'literal',
  }
}
