/**
 * 双层画布派生（workflow-redesign branch-host-projection，api.md「画布派生契约」C 节）。
 *
 * 两个纯函数的 renderer 侧消费面：
 * - 静态骨架 = 首帧 scriptSource 经共享 parseCallSiteSkeleton（runtime readDag2 执行，
 *   零否决权——parsed:false 随骨架透出 parseError）的 wire 形态，本文件 `isVizSkeleton`
 *   形状守卫窄化（unknown → VizSkeleton，禁 as）；
 * - `deriveRuntimeCanvas(runView, skeleton)` = 确定性合成：列 = PhaseOccurrence（每次
 *   phase.entered 独立实例，re-encounter 切 Cycle 泳道），卡 = 静态调用点（跨阶段调用点
 *   在每个真实执行的阶段各一张、各挂本阶段实例），实例 = agentCalls 按时间窗归属列 ×
 *   callSite 坐标挂卡，无静态对应的实例进「未归属」显式分组（永不伪造 rt-* 节点）。
 *
 * 列内序 = 静态源码序 × 实例 stepIndex（替代旧词法排序）；扇出组 = 同卡时间重叠的连续
 * 实例（组头并发数/汇总状态/组 token）。全部派生零副作用零网络。
 */
import type { WorkflowAgentCall, WorkflowRunRecord, WorkflowRunPhaseFoldEntry } from '@taiji/shared'

// ── 静态骨架（wire 形态 = runtime readDag2 的 additive skeleton 字段，结构对齐 core
//    CallSiteSkeleton；renderer 不 import acorn 依赖的 core 模块，独立最小视图类型）──

export interface VizCallSite { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	callSiteId: number
	kind: 'agent' | 'phase' | 'log'
	line: number
	column: number
	/** 名字实参源码原文（字面量带引号 / 模板串保留 ${} / 变量名原样）。 */
	nameExpr: string
	helperOf?: string
	phase: string | null
	loopNest: number
	dynamicName: boolean
}

export interface VizSkeleton { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	callSites: VizCallSite[]
	phases: string[]
	declaredPhases: string[]
	parsed: boolean
	parseError?: string
}

/**
 * wire unknown → VizSkeleton 形状守卫（结构性判定，禁 as）。
 */
export function isVizSkeleton(value: unknown): value is VizSkeleton {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as { parsed?: unknown; callSites?: unknown; phases?: unknown; declaredPhases?: unknown; parseError?: unknown }
  if (typeof rec.parsed !== 'boolean' || !Array.isArray(rec.callSites) || !Array.isArray(rec.phases) || !Array.isArray(rec.declaredPhases)) {
    return false
  }
  for (const site of rec.callSites) {
    if (typeof site !== 'object' || site === null) return false
    const s = site as { callSiteId?: unknown; kind?: unknown; line?: unknown; column?: unknown; nameExpr?: unknown; phase?: unknown; loopNest?: unknown; dynamicName?: unknown }
    if (
      typeof s.callSiteId !== 'number' ||
			(s.kind !== 'agent' && s.kind !== 'phase' && s.kind !== 'log') ||
			typeof s.line !== 'number' ||
			typeof s.column !== 'number' ||
			typeof s.nameExpr !== 'string' ||
			(typeof s.phase !== 'string' && s.phase !== null) ||
			typeof s.loopNest !== 'number' ||
			typeof s.dynamicName !== 'boolean'
    ) {
      return false
    }
  }
  return true
}

// ── 运行实例视图（WorkflowRunRecord 的画布消费投影输入）────────────────────

/** 画布输入的 run 视图（WorkflowRunRecord 的结构子集；测试可手捏最小形态）。 */
export type CanvasRunView = Pick<WorkflowRunRecord, 'status' | 'agentCalls' | 'usedTokens'> & {
	/** 每实例一行的 phase 折叠（B11① 投影产出——多轮不再 last-wins）。 */
	phases?: WorkflowRunPhaseFoldEntry[]
	outcome?: WorkflowRunRecord['outcome']
	scriptOutcomeReason?: string
}

// ── 画布派生输出 ────────────────────────────────────────────────────────────

/** 实例卡（静态卡内一行实例；卡归属本阶段的实例集合）。 */
export interface CanvasInstance { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	call: WorkflowAgentCall
	/** 全局 stepIndex（= call.id，列内排序决胜键）。 */
	stepIndex: number
	/** 归属的 cycle 序（1-based；未归属列 = undefined）。 */
	cycle: number
}

/** 静态调用点卡（一列内一张；跨阶段调用点在多个列各有一张独立卡）。 */
export interface CanvasCard { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	/** 静态调用点（骨架查表产物；line/column 仅内部对齐，不进任何 DOM 可见文本）。 */
	site: VizCallSite
	/** 人类可读卡名（命名降级规则见 cardTitleOf——零 * / 零 L:col / 零裸表达式原文）。 */
	title: string
	/** 本阶段挂接的实例（stepIndex 升序）。 */
	instances: CanvasInstance[]
	/** 并行扇出组（instances 内时间重叠的连续段；单实例/无重叠 = 空数组——实例直接平铺）。 */
	fanoutGroups: CanvasFanoutGroup[]
	/** 待触发（零实例的静态点）。 */
	pending: boolean
}

/** 并行扇出组（同卡时间重叠的连续实例段）。 */
export interface CanvasFanoutGroup { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	instances: CanvasInstance[]
	/** 并发数（组内实例数）。 */
	concurrency: number
	/** 组汇总状态：任一 running → running；否则有 failed → failed；否则 done。 */
	status: 'running' | 'done' | 'failed' | 'mixed'
	/** 组 token 合计（input+output）。 */
	totalTokens: number
}

/** 一列 = 一个 PhaseOccurrence（Cycle 泳道内的分段）。 */
export interface CanvasColumn { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	phase: string
	/** 全局 occurrence 序（run.phases 数组序）。 */
	occurrenceIndex: number
	/** Cycle 序（1-based；phase 名 re-encounter 即新一轮）。 */
	cycle: number
	/** 本列静态卡（源码序；跨阶段调用点卡按真实执行插入）。 */
	cards: CanvasCard[]
	/** 本列实例 token 合计。 */
	tokens: number
}

/** Cycle 泳道（同 cycle 的列集合）。 */
export interface CanvasCycle { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	/** Cycle 序（1-based）。 */
	index: number
	columns: CanvasColumn[]
	/** 本轮全部实例 token 合计。 */
	tokens: number
}

/** 画布派生产物（双层合成的唯一形态）。 */
export interface RuntimeCanvas { // oe-exempt:20261213:framework:wire 形状契约（派生纯函数 × 渲染组件 × 测试三方共享的类型面，单实现常态）
	/** 骨架可用（parsed === true）。false 时画布显示「骨架不可用」+ 纯运行态列。 */
	skeletonParsed: boolean
	skeletonError?: string
	/** Cycle 泳道序。 */
	cycles: CanvasCycle[]
	/** 未归属实例分组（无静态对应；永不伪造节点）。 */
	unattributed: CanvasInstance[]
	/** 静态阶段序（declaredPhases ∪ skeleton.phases——开跑前列划分）。 */
	staticPhases: string[]
	/** token 三级统计：单步见卡内实例、本轮见 cycle.tokens、整 Run 见 totalTokens。 */
	totalTokens: number
	/** 实例总数（绑定的 + 未归属）。 */
	instanceCount: number
}

// ── 人类可读卡名（T013：卡上零 * / 零 L:col / 零裸表达式原文）────────────────

/** 引号对最小长度（`"x"` = 2：首尾引号 + 至少 1 字符）。 */
const MIN_QUOTED_LENGTH = 2
/** 操作数短名上限（超出按 … 降级——防长表达式挤爆卡面）。 */
const MAX_OPERAND_LENGTH = 40

/** 去字符串字面量引号壳（raw 切片首尾同引号即去；内部转义序列原样保留）。 */
function unquoteLiteral(raw: string): string {
  if (raw.length >= MIN_QUOTED_LENGTH) {
    const q = raw[0]
    if ((q === '"' || q === "'") && raw[raw.length - 1] === q) return raw.slice(1, -1)
  }
  return raw
}

/** 操作数短名：标识符/成员链原样；过长或复杂表达式 → …。 */
function shortOperandOf(expr: string): string {
  const t = expr.trim()
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(t) && t.length <= MAX_OPERAND_LENGTH ? t : '…'
}

/** 模板串结构可读化：去反引号 + `${x}` 换 `{x}`（如 `${slug}-task-${index}` → {slug}-task-{index}）。 */
function readableTemplate(t: string): string {
  return t.slice(1, -1).replace(/\$\{([^}]*)\}/g, (_, inner: string) => `{${shortOperandOf(inner)}}`)
}

/**
 * 表达式名字可读化（demo 命名降级契约）：标识符 → 原名；模板串 → 结构化；
 * 字符串拼接链 → 字面量片段 + {操作数} 重建；其余复杂表达式 → undefined
 * （上层降级「调用点 #N」——宁编号不打不可读原文）。
 */
function readableExprName(nameExpr: string): string | undefined {
  const t = nameExpr.trim()
  if (t === '') return undefined
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t)) return t
  if (t.length >= MIN_QUOTED_LENGTH && t[0] === '`' && t[t.length - 1] === '`') return readableTemplate(t)
  // 纯 + 拼接链（项 = 字符串字面量 | 模板串 | 标识符/成员链）：全项可读才重建。
  const parts = t.split('+').map((p) => p.trim())
  if (parts.length >= MIN_QUOTED_LENGTH && parts.every((p) => p !== '')) {
    const out: string[] = []
    for (const p of parts) {
      if (/^("|').*$/.test(p) && p[p.length - 1] === p[0] && !p.includes('\\')) {
        out.push(unquoteLiteral(p))
      } else if (p.length >= MIN_QUOTED_LENGTH && p[0] === '`' && p[p.length - 1] === '`') {
        out.push(readableTemplate(p))
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(p) && p.length <= MAX_OPERAND_LENGTH) {
        out.push(`{${p}}`)
      } else {
        return undefined
      }
    }
    return out.join('')
  }
  return undefined
}

/**
 * 卡显示名（人类可读命名降级）：helper 转发点 → `<helper> · 转发`；字面量名 → 去引号
 * 值；可读表达式 → 结构化形态（模板/拼接链）；其余 → `调用点 #<callSiteId>`（源码序
 * 编号降级）。永不产出 `*` / L:col / 裸模板串原文。
 */
function cardTitleOf(site: VizCallSite): string {
  if (site.helperOf !== undefined) return `${site.helperOf} · 转发`
  if (site.dynamicName === false) return unquoteLiteral(site.nameExpr)
  return readableExprName(site.nameExpr) ?? `调用点 #${site.callSiteId}`
}

/** 单实例 token 合计（usage 缺席按 0）。 */
function instanceTokens(call: WorkflowAgentCall): number {
  return (call.inputTokens ?? 0) + (call.outputTokens ?? 0)
}

/** 实例启动时刻（不可解析 = Number.NaN → 归属判定走 phase 名兜底）。 */
function callStartMs(call: WorkflowAgentCall): number {
  const parsed = call.startedAt !== undefined ? Date.parse(call.startedAt) : Number.NaN
  return Number.isNaN(parsed) ? Number.NaN : parsed
}

/** 时间重叠判定（闭区间相交；缺时间戳 = 不参与重叠）。 */
function overlaps(a: WorkflowAgentCall, b: WorkflowAgentCall): boolean {
  const aStart = callStartMs(a)
  const bStart = callStartMs(b)
  if (Number.isNaN(aStart) || Number.isNaN(bStart)) return false
  const aEnd = a.completedAt !== undefined ? Date.parse(a.completedAt) : Number.POSITIVE_INFINITY
  const bEnd = b.completedAt !== undefined ? Date.parse(b.completedAt) : Number.POSITIVE_INFINITY
  return aStart <= bEnd && bStart <= aEnd
}

/** 组汇总状态（任一 running → running；有 failed → failed；有 cancelled → mixed；否则 done）。 */
function groupStatusOf(instances: readonly CanvasInstance[]): CanvasFanoutGroup['status'] {
  let failed = false
  let cancelled = false
  for (const item of instances) {
    if (item.call.status === 'running') return 'running'
    if (item.call.status === 'failed') failed = true
    if (item.call.status === 'cancelled') cancelled = true
  }
  if (failed) return 'failed'
  if (cancelled) return 'mixed'
  return 'done'
}

/** 同卡连续实例的扇出分段（时间重叠相邻段合并——单实例段不成组）。 */
/** 扇出组最小实例数（单实例不成组——单实例直接落常规列卡）。 */
const MIN_FANOUT_INSTANCES = 2

function fanoutGroupsOf(instances: readonly CanvasInstance[]): CanvasFanoutGroup[] {
  const groups: CanvasFanoutGroup[] = []
  let bucket: CanvasInstance[] = []
  const flush = (): void => {
    if (bucket.length >= MIN_FANOUT_INSTANCES) {
      groups.push({
        instances: [...bucket],
        concurrency: bucket.length,
        status: groupStatusOf(bucket),
        totalTokens: bucket.reduce((sum, item) => sum + instanceTokens(item.call), 0),
      })
    }
    bucket = []
  }
  for (const item of instances) {
    if (bucket.length === 0) {
      bucket.push(item)
      continue
    }
    const prev = bucket[bucket.length - 1]
    if (overlaps(prev.call, item.call)) {
      bucket.push(item)
    } else {
      flush()
      bucket.push(item)
    }
  }
  flush()
  return groups
}

/**
 * 双层合成（api.md C 节的 renderer 落地）。skeleton 缺省/不可解析时退化为纯运行态视图
 * （列 = 出现过的 phase；卡 = 每列一张聚合卡挂本列实例——零伪造静态点）。
 */
export function deriveRuntimeCanvas(runView: CanvasRunView, skeleton?: VizSkeleton): RuntimeCanvas {
  const skeletonParsed = skeleton?.parsed === true
  const agentSites = skeletonParsed ? (skeleton?.callSites ?? []).filter((s) => s.kind === 'agent') : []

  // ── Cycle 切分：phase 名 re-encounter 即新一轮（api.md 轮次切分规则）──────────
  const phaseRows = runView.phases ?? []
  const seenPhases = new Set<string>()
  let cycleCounter = 0
  const cycleOfOccurrence: number[] = []
  for (const row of phaseRows) {
    if (!seenPhases.has(row.phase)) {
      seenPhases.add(row.phase)
    } else {
      // re-encounter：此后全部 occurrence 归新一轮（单遍线性；同 phase 三轮= 3 cycles）
      cycleCounter += 1
      seenPhases.clear()
      seenPhases.add(row.phase)
    }
    cycleOfOccurrence.push(cycleCounter + 1)
  }
  const cycleCount = Math.max(1, cycleCounter + 1)

  // ── 实例 → occurrence 归属：时间窗（[occ.startedAt, nextOcc.startedAt)）为主，
  //    phase 名相等为兜底（startedAt 缺失形态）；多 occurrence 同名时时间窗消歧。 ──
  const occurrenceStartMs = phaseRows.map((row) => {
    const parsed = Date.parse(new Date(row.startedAt).toISOString())
    return Number.isNaN(parsed) ? row.startedAt : parsed
  })
  const bindOccurrence = (call: WorkflowAgentCall): number => {
    const start = callStartMs(call)
    if (!Number.isNaN(start) && phaseRows.length > 0) {
      for (let i = 0; i < phaseRows.length; i++) {
        const occStart = occurrenceStartMs[i] ?? 0
        const nextStart = i + 1 < phaseRows.length ? (occurrenceStartMs[i + 1] ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY
        if (start >= occStart && start < nextStart) return i
      }
      return phaseRows.length - 1
    }
    // 兜底：第一个同名 phase 的 occurrence
    if (call.phase !== undefined) {
      const idx = phaseRows.findIndex((row) => row.phase === call.phase)
      if (idx >= 0) return idx
    }
    return -1
  }

  // 坐标 → 静态点查表（line:column 唯一——callSiteId 绑定的 wire 形态就是坐标）。
  const siteByCoord = new Map<string, VizCallSite>()
  for (const site of agentSites) siteByCoord.set(`${site.line}:${site.column}`, site)

  // ── 列装配 ────────────────────────────────────────────────────────────────
  const unattributed: CanvasInstance[] = []
  const cycles: CanvasCycle[] = Array.from({ length: cycleCount }, (_, i) => ({
    index: i + 1,
    columns: [],
    tokens: 0,
  }))

  const sortedCalls = [...runView.agentCalls].sort((a, b) => a.id - b.id)
  for (let occIdx = 0; occIdx < phaseRows.length; occIdx++) {
    const row = phaseRows[occIdx]
    const cycle = cycles[cycleOfOccurrence[occIdx] - 1]
    if (cycle === undefined) continue
    const column: CanvasColumn = {
      phase: row.phase,
      occurrenceIndex: occIdx,
      cycle: cycleOfOccurrence[occIdx],
      cards: [],
      tokens: 0,
    }

    // 本列实例（时间窗归属 + phase 兜底）
    const columnInstances: CanvasInstance[] = []
    for (const call of sortedCalls) {
      const bound = bindOccurrence(call)
      if (bound === occIdx) columnInstances.push({ call, stepIndex: call.id, cycle: cycleOfOccurrence[occIdx] })
    }

    if (skeletonParsed) {
      // 静态卡装配：本段 phase 的专属点（源码序；loopNest 只做 ↻ 标注不影响归属）+
      // 跨阶段点（phase===null，如 helper 转发）按本列真实执行的实例插入（零实例不渲染——
      // 「每列只显示真实执行过的跨阶段点」）。
      const phaseSites = agentSites.filter((s) => s.phase === row.phase)
      const crossSites = agentSites.filter((s) => s.phase === null)
      const usedSites = new Set<number>()
      for (const site of [...phaseSites, ...crossSites]) {
        const siteInstances = columnInstances.filter((item) => {
          const coord = item.call.callSite
          if (coord !== undefined) return coord.line === site.line && coord.column === site.column
          return false
        })
        const isCross = site.phase === null
        if (isCross && siteInstances.length === 0) continue // 跨阶段点：零执行不渲染
        usedSites.add(site.callSiteId)
        const cards: CanvasCard = {
          site,
          title: cardTitleOf(site),
          instances: siteInstances,
          fanoutGroups: fanoutGroupsOf(siteInstances),
          pending: siteInstances.length === 0,
        }
        column.cards.push(cards)
        for (const item of siteInstances) column.tokens += instanceTokens(item.call)
      }
      // 本列实例中无静态对应的 → 未归属（含无坐标形态）
      for (const item of columnInstances) {
        const coord = item.call.callSite
        const matched = coord !== undefined && siteByCoord.has(`${coord.line}:${coord.column}`)
        if (!matched) unattributed.push(item)
      }
    } else {
      // 纯运行态退化：每列一张聚合卡挂本列全部实例（零伪造静态点）
      if (columnInstances.length > 0) {
        column.cards.push({
          site: {
            callSiteId: -1,
            kind: 'agent',
            line: 0,
            column: 0,
            nameExpr: '',
            phase: row.phase,
            loopNest: 0,
            dynamicName: false,
          },
          title: row.phase,
          instances: columnInstances,
          fanoutGroups: fanoutGroupsOf(columnInstances),
          pending: false,
        })
        for (const item of columnInstances) column.tokens += instanceTokens(item.call)
      }
    }

    cycle.columns.push(column)
    cycle.tokens += column.tokens
  }

  // 开跑前（零 occurrence）：静态骨架照画（declaredPhases ∪ skeleton.phases 列 + 待触发卡）
  const staticPhases = mergeStaticPhases(skeleton)
  if (phaseRows.length === 0 && skeletonParsed) {
    const cycle = cycles[0]
    for (const phase of staticPhases) {
      const column: CanvasColumn = { phase, occurrenceIndex: -1, cycle: 1, cards: [], tokens: 0 }
      for (const site of agentSites.filter((s) => s.phase === phase)) {
        column.cards.push({
          site,
          title: cardTitleOf(site),
          instances: [],
          fanoutGroups: [],
          pending: true,
        })
      }
      cycle.columns.push(column)
    }
  }

  return {
    skeletonParsed,
    ...(skeleton?.parseError !== undefined ? { skeletonError: skeleton.parseError } : {}),
    cycles,
    unattributed,
    staticPhases,
    totalTokens: runView.usedTokens ?? 0,
    instanceCount: runView.agentCalls.length,
  }
}

/** 静态阶段序 = declaredPhases ∪ skeleton.phases（去重保序；骨架缺席用 declaredPhases）。 */
function mergeStaticPhases(skeleton?: VizSkeleton): string[] {
  const out: string[] = []
  for (const phase of skeleton?.declaredPhases ?? []) {
    if (!out.includes(phase)) out.push(phase)
  }
  for (const phase of skeleton?.phases ?? []) {
    if (!out.includes(phase)) out.push(phase)
  }
  return out
}
