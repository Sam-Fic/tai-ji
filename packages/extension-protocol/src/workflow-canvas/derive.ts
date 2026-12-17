/**
 * workflow-canvas 纯派生（api.md「画布派生契约 C」唯一实现；renderer 与 TUI 共同消费）。
 *
 * 双层合成：列 = PhaseOccurrence（每次 phase.entered 独立实例，phase 名 re-encounter 切
 * Cycle 泳道），卡 = 静态调用点（本段专属点 + callerPhases 含本列的转发点逐列各一张待
 * 触发卡 + 本列有真实执行的其他跨阶段点），实例 = steps 按 occurrence 归属列 × callSiteId
 * 挂卡；无静态对应的实例进「未归属」显式分组（永不伪造节点）。
 *
 * 列内序 = 静态源码序 × stepIndex；扇出组 = 同卡时间重叠的连续实例段。全部派生零副作用
 * 零网络零 DOM——宿主只喂 plain JSON 输入（api.md §4.C 的中立接口）。
 */
import type {
  WorkflowCanvasCallSiteInput,
  WorkflowCanvasCard,
  WorkflowCanvasColumn,
  WorkflowCanvasCycle,
  WorkflowCanvasDerivationInput,
  WorkflowCanvasFanoutGroup,
  WorkflowCanvasInstance,
  WorkflowCanvasRegionArmView,
  WorkflowCanvasRegionView,
  WorkflowCanvasResult,
  WorkflowCanvasSkeletonInput,
  WorkflowCanvasStepInput,
} from './types.js';

// ── 人类可读卡名（T013：卡上零 * / 零 L:col / 零裸表达式原文）────────────────

/** 引号对最小长度（`"x"` = 2：首尾引号 + 至少 1 字符）。 */
const MIN_QUOTED_LENGTH = 2;
/** 操作数短名上限（超出按 … 降级——防长表达式挤爆卡面）。 */
const MAX_OPERAND_LENGTH = 40;

/** 去字符串字面量引号壳（raw 切片首尾同引号即去；内部转义序列原样保留）。 */
function unquoteLiteral(raw: string): string {
  if (raw.length >= MIN_QUOTED_LENGTH) {
    const q = raw[0];
    if ((q === '"' || q === "'") && raw[raw.length - 1] === q) return raw.slice(1, -1);
  }
  return raw;
}

/** 标识符/成员链形态（`a.b.c`；长度 ≤ MAX_OPERAND_LENGTH）。 */
function isPlainOperand(expr: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(expr) && expr.length <= MAX_OPERAND_LENGTH;
}

/** 模板串形态（首尾反引号，长度 ≥ 引号对最小值）。 */
function isTemplateLiteral(expr: string): boolean {
  return expr.length >= MIN_QUOTED_LENGTH && expr[0] === '`' && expr[expr.length - 1] === '`';
}

/** 字符串字面量形态（引号对壳 + 无转义序列——带转义的原文不可安全拆片段）。 */
function isQuotedString(expr: string): boolean {
  return /^("|').*$/.test(expr) && expr[expr.length - 1] === expr[0] && !expr.includes('\\');
}

/** 操作数短名：标识符/成员链原样；过长或复杂表达式 → …。 */
function shortOperandOf(expr: string): string {
  const t = expr.trim();
  return isPlainOperand(t) ? t : '…';
}

/** 模板串结构可读化：去反引号 + `${x}` 换 `{x}`（如 `${slug}-task-${index}` → {slug}-task-{index}）。 */
function readableTemplate(t: string): string {
  return t.slice(1, -1).replace(/\$\{([^}]*)\}/g, (_, inner: string) => `{${shortOperandOf(inner)}}`);
}

/**
 * 表达式名字可读化（命名降级契约）：标识符 → 原名；模板串 → 结构化；字符串拼接链 →
 * 字面量片段 + {操作数} 重建；其余复杂表达式 → undefined（上层降级「调用点 #N」——
 * 宁编号不打不可读原文）。
 */
function readableExprName(nameExpr: string): string | undefined {
  const t = nameExpr.trim();
  if (t === '') return undefined;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t)) return t;
  if (isTemplateLiteral(t)) return readableTemplate(t);
  return concatChainNameOf(t);
}

/** 拼接链单段 → 可读片段（字面量片段 / 模板串结构化 / {操作数}）；不可读段 = undefined。 */
function concatPartNameOf(part: string): string | undefined {
  if (isQuotedString(part)) return unquoteLiteral(part);
  if (isTemplateLiteral(part)) return readableTemplate(part);
  if (isPlainOperand(part)) return `{${part}}`;
  return undefined;
}

/** 纯 + 拼接链（段 = 字符串字面量 | 模板串 | 标识符/成员链）：全段可读才重建。 */
function concatChainNameOf(t: string): string | undefined {
  const parts = t.split('+').map((p) => p.trim());
  if (parts.length < MIN_QUOTED_LENGTH || parts.some((p) => p === '')) return undefined;
  const out: string[] = [];
  for (const p of parts) {
    const name = concatPartNameOf(p);
    if (name === undefined) return undefined;
    out.push(name);
  }
  return out.join('');
}

/**
 * 卡显示名（命名降级优先级）：① literal → 字面值；② pattern → 结构化形态；③ wildcard
 * 且 helperOf → `<helper> · 转发`（仅不透明转发——字面量/结构名优先于转发名，消灭
 * `main · 转发`/`runCrFixOnce · 转发` 塌缩）；④ wildcard 单标识符 → 原短名；⑤ 其余 →
 * `调用点 #<callSiteId>`。永不产出 `*` / L:col / 裸模板串原文。
 */
function cardTitleOf(site: WorkflowCanvasCallSiteInput): string {
  if (site.matchKind === 'literal') return site.literalValue ?? unquoteLiteral(site.nameExpr);
  const readable = readableExprName(site.nameExpr);
  if (site.matchKind === 'pattern') return readable ?? `调用点 #${site.callSiteId}`;
  if (site.helperOf !== undefined) return `${site.helperOf} · 转发`;
  return readable ?? `调用点 #${site.callSiteId}`;
}

// ── 扇出组（同卡时间重叠连续段）────────────────────────────────────────────

/** 扇出组最小实例数（单实例不成组——单实例直接落常规列卡）。 */
const MIN_FANOUT_INSTANCES = 2;

/** 单实例 token 合计（tokens 缺席按 0）。 */
function instanceTokens(step: WorkflowCanvasStepInput): number {
  return step.tokens ?? 0;
}

/** 实例启动时刻（缺席 = undefined → 不参与重叠）。 */
function startMsOf(step: WorkflowCanvasStepInput): number | undefined {
  return step.startedAtMs;
}

/** 时间重叠判定（闭区间相交；缺 startedAtMs = 不参与重叠；缺 settledAtMs = 仍在途 +∞）。 */
function stepsOverlap(a: WorkflowCanvasStepInput, b: WorkflowCanvasStepInput): boolean {
  const aStart = startMsOf(a);
  const bStart = startMsOf(b);
  if (aStart === undefined || bStart === undefined) return false;
  const aEnd = a.settledAtMs ?? Number.POSITIVE_INFINITY;
  const bEnd = b.settledAtMs ?? Number.POSITIVE_INFINITY;
  return aStart <= bEnd && bStart <= aEnd;
}

/** 组汇总状态（任一 running → running；有 failed → failed；有 cancelled → mixed；否则 done）。 */
function groupStatusOf(instances: readonly WorkflowCanvasInstance[]): WorkflowCanvasFanoutGroup['status'] {
  let failed = false;
  let cancelled = false;
  for (const item of instances) {
    if (item.step.status === 'running') return 'running';
    if (item.step.status === 'failed') failed = true;
    if (item.step.status === 'cancelled') cancelled = true;
  }
  if (failed) return 'failed';
  if (cancelled) return 'mixed';
  return 'done';
}

/** 同卡连续实例的扇出分段（时间重叠相邻段合并；stepIndex 升序由调用方保证）。 */
function fanoutGroupsOf(instances: readonly WorkflowCanvasInstance[]): WorkflowCanvasFanoutGroup[] {
  const groups: WorkflowCanvasFanoutGroup[] = [];
  let bucket: WorkflowCanvasInstance[] = [];
  const flush = (): void => {
    if (bucket.length >= MIN_FANOUT_INSTANCES) {
      groups.push({
        instances: [...bucket],
        concurrency: bucket.length,
        status: groupStatusOf(bucket),
        totalTokens: bucket.reduce((sum, item) => sum + instanceTokens(item.step), 0),
      });
    }
    bucket = [];
  };
  for (const item of instances) {
    if (bucket.length === 0) {
      bucket.push(item);
      continue;
    }
    const prev = bucket[bucket.length - 1] as WorkflowCanvasInstance;
    if (stepsOverlap(prev.step, item.step)) {
      bucket.push(item);
    } else {
      flush();
      bucket.push(item);
    }
  }
  flush();
  return groups;
}

// ── Cycle 切分与 occurrence 归属 ────────────────────────────────────────────

/** Cycle 切分：phase 名 re-encounter 即新一轮（单遍线性；同 phase 三轮 = 3 cycles）。 */
function cycleAssignments(occurrences: readonly WorkflowCanvasDerivationInput['phaseOccurrences'][number][]): number[] {
  const seenPhases = new Set<string>();
  let cycleCounter = 0;
  const assignments: number[] = [];
  for (const row of occurrences) {
    if (!seenPhases.has(row.phase)) {
      seenPhases.add(row.phase);
    } else {
      cycleCounter += 1;
      seenPhases.clear();
      seenPhases.add(row.phase);
    }
    assignments.push(cycleCounter + 1);
  }
  return assignments;
}

/**
 * 实例 → occurrence 归属（状态判定来源严格递减）：① step.phaseOccurrenceIndex（I5 强
 * 归属，journal 折叠产物直接携带）→ ② startedAtMs 时间窗（[occ.startedAtMs, next.startedAtMs)）
 * → ③ phase 名首配 → -1（未归属）。
 */
function occurrenceIndexOf(step: WorkflowCanvasStepInput, occurrences: readonly WorkflowCanvasDerivationInput['phaseOccurrences'][number][]): number {
  if (occurrences.length === 0) return -1;
  if (step.phaseOccurrenceIndex !== undefined) {
    const hit = occurrences.findIndex((row) => row.occurrenceIndex === step.phaseOccurrenceIndex);
    if (hit >= 0) return hit;
  }
  if (step.startedAtMs !== undefined) {
    for (let i = 0; i < occurrences.length; i++) {
      const row = occurrences[i] as WorkflowCanvasDerivationInput['phaseOccurrences'][number];
      const occStart = row.startedAtMs;
      const nextStart = i + 1 < occurrences.length ? (occurrences[i + 1] as WorkflowCanvasDerivationInput['phaseOccurrences'][number]).startedAtMs : undefined;
      if (occStart === undefined) continue;
      if (step.startedAtMs >= occStart && (nextStart === undefined || step.startedAtMs < nextStart)) return i;
    }
  }
  if (step.phase !== undefined) {
    const idx = occurrences.findIndex((row) => row.phase === step.phase);
    if (idx >= 0) return idx;
  }
  return -1;
}

/** 静态阶段序 = declaredPhases ∪ skeleton.phases（去重保序；骨架缺席用 declaredPhases）。 */
function mergeStaticPhases(skeleton: WorkflowCanvasSkeletonInput | null | undefined): string[] {
  const out: string[] = [];
  for (const phase of skeleton?.declaredPhases ?? []) {
    if (!out.includes(phase)) out.push(phase);
  }
  for (const phase of skeleton?.phases ?? []) {
    if (!out.includes(phase)) out.push(phase);
  }
  return out;
}

// ── branch 声明 region 视图（E32 方案 iii：声明拓扑 + I10 绑定证据合成）──────────────

/**
 * 骨架 branchRegions → region 视图：静态声明原样透传（armId/armSeq 稳定 id 不改写），
 * 运行证据按静态 callSiteId→region/arm 映射挂接——臂内存在已绑定实例即 taken，
 * takenCycles 记录证据所在 cycle（升序去重）；绝不反向改写绑定、不复制实例。
 * region 归属与 callerPhases 列归属正交（callerPhases/phase 不被 region 覆盖）。
 */
function branchRegionViewsOf(
  skeleton: WorkflowCanvasSkeletonInput,
  steps: readonly WorkflowCanvasStepInput[],
  cycleOfStep: ReadonlyMap<number, number>,
): WorkflowCanvasRegionView[] {
  const regions = skeleton.branchRegions ?? [];
  if (regions.length === 0) return [];
  const views: WorkflowCanvasRegionView[] = [];
  for (const region of regions) {
    const arms: WorkflowCanvasRegionArmView[] = [...region.arms]
      .sort((a, b) => a.armSeq - b.armSeq)
      .map((arm) => {
        const bound = steps.filter((s) => s.callSiteId !== undefined && arm.callSiteIds.includes(s.callSiteId));
        const cycles = [...new Set(bound.map((s) => cycleOfStep.get(s.stepIndex)).filter((c): c is number => c !== undefined))].sort((a, b) => a - b);
        return {
          armId: arm.armId,
          armSeq: arm.armSeq,
          callSiteIds: [...arm.callSiteIds],
          taken: bound.length > 0,
          takenCycles: cycles,
          instanceCount: bound.length,
        };
      });
    views.push({
      branchId: region.branchId,
      label: region.label,
      phase: region.phase,
      ...(region.parentBranchId !== undefined ? { parentBranchId: region.parentBranchId } : {}),
      loopNest: region.loopNest,
      ...(region.entrySiteId !== undefined ? { entrySiteId: region.entrySiteId } : {}),
      ...(region.joinSiteId !== undefined ? { joinSiteId: region.joinSiteId } : {}),
      linearBody: arms.length === 1 && arms[0]!.armId === 'body',
      arms,
      ...(region.unsupportedReason !== undefined ? { unsupportedReason: region.unsupportedReason } : {}),
    });
  }
  return views;
}

// ── 双层合成主入口 ──────────────────────────────────────────────────────────

/** phase occurrence 行（派生输入的行元素）。 */
type PhaseRow = WorkflowCanvasDerivationInput['phaseOccurrences'][number];

/** 列装配共享上下文（单次派生内的装配量集中传递，避免长参数表）。 */
interface DeriveAssembly {
  sortedSteps: readonly WorkflowCanvasStepInput[];
  agentSites: readonly WorkflowCanvasCallSiteInput[];
  skeleton: WorkflowCanvasSkeletonInput | null | undefined;
  skeletonParsed: boolean;
  /** stepIndex → cycle 序（region 臂运行证据 takenCycles 的挂接键）。 */
  cycleOfStep: Map<number, number>;
  unattributed: WorkflowCanvasInstance[];
}

/** 骨架静态调用点（parsed 才透传；非 agent 形态——matchKind 与 nameExpr 双缺——剔除）。 */
function agentSitesOf(
  skeleton: WorkflowCanvasSkeletonInput | null | undefined,
  skeletonParsed: boolean,
): WorkflowCanvasCallSiteInput[] {
  return skeletonParsed ? (skeleton?.callSites ?? []).filter((s) => s.matchKind !== undefined || s.nameExpr !== undefined) : [];
}

/** 同列同名塌缩消除后的卡名（首个保留可读名，后续同名追加 callSiteId 区分）。 */
function uniqueTitleOf(site: WorkflowCanvasCallSiteInput, seenTitles: Set<string>): string {
  const baseTitle = cardTitleOf(site);
  const title = seenTitles.has(baseTitle) ? `${baseTitle} #${site.callSiteId}` : baseTitle;
  seenTitles.add(title);
  return title;
}

/** 卡入列 + 实例 token 归列（列级 token 累加单点，装配两条路径共用）。 */
function appendCardTo(column: WorkflowCanvasColumn, card: WorkflowCanvasCard, instances: readonly WorkflowCanvasInstance[]): void {
  column.cards.push(card);
  for (const item of instances) column.tokens += instanceTokens(item.step);
}

/** 单列实例收集（occurrence 归属：强归属键 → 时间窗 → phase 名首配）+ step→cycle 挂接。 */
function columnInstancesOf(
  sortedSteps: readonly WorkflowCanvasStepInput[],
  phaseRows: readonly PhaseRow[],
  occIdx: number,
  cycleNo: number,
  cycleOfStep: Map<number, number>,
): WorkflowCanvasInstance[] {
  const columnInstances: WorkflowCanvasInstance[] = [];
  for (const step of sortedSteps) {
    if (occurrenceIndexOf(step, phaseRows) !== occIdx) continue;
    columnInstances.push({ step, stepIndex: step.stepIndex, cycle: cycleNo });
    cycleOfStep.set(step.stepIndex, cycleNo);
  }
  return columnInstances;
}

/**
 * 静态卡装配（skeletonParsed 列）：① 本段 phase 专属点或 callerPhases 含本列的转发点
 * （E25——转发点在每个调用方 phase 列各一张卡，零实例保持待触发不消失）；② 其余跨阶段
 * 点（phase===null 且 callerPhases 不含本列）仅在有真实执行时插入（Case 08 独立跨阶段
 * 静态区语义）；③ 本列实例中无静态对应的 → 未归属（按本列 usedSites 判定，不再用全局
 * 查表——跨 phase 执行非空 site.phase 点时实例显式落未归属，不静默消失）。
 */
function assembleSkeletonColumnCards(
  column: WorkflowCanvasColumn,
  phase: string,
  columnInstances: readonly WorkflowCanvasInstance[],
  agentSites: readonly WorkflowCanvasCallSiteInput[],
  unattributed: WorkflowCanvasInstance[],
): void {
  const primary = agentSites.filter((s) => s.phase === phase || s.callerPhases.includes(phase));
  const crossSites = agentSites.filter((s) => s.phase === null && !s.callerPhases.includes(phase));
  const usedSites = new Set<number>();
  const seenTitles = new Set<string>();
  for (const site of [...primary, ...crossSites]) {
    const siteInstances = columnInstances.filter((item) => item.step.callSiteId === site.callSiteId);
    const isCross = site.phase === null && !site.callerPhases.includes(phase);
    if (isCross && siteInstances.length === 0) continue; // 跨阶段点：零执行不渲染
    usedSites.add(site.callSiteId);
    appendCardTo(
      column,
      {
        site,
        title: uniqueTitleOf(site, seenTitles),
        instances: siteInstances,
        fanoutGroups: fanoutGroupsOf(siteInstances),
        pending: siteInstances.length === 0,
      },
      siteInstances,
    );
  }
  for (const item of columnInstances) {
    if (item.step.callSiteId === undefined || !usedSites.has(item.step.callSiteId)) {
      unattributed.push(item);
    }
  }
}

/** 纯运行态退化：每列一张聚合卡挂本列全部实例（零伪造静态点）。 */
function appendRuntimeAggregateCard(column: WorkflowCanvasColumn, phase: string, columnInstances: WorkflowCanvasInstance[]): void {
  if (columnInstances.length === 0) return;
  appendCardTo(
    column,
    {
      site: {
        callSiteId: -1,
        nameExpr: '',
        matchKind: 'wildcard',
        phase,
        callerPhases: [],
        loopNest: 0,
      },
      title: phase,
      instances: columnInstances,
      fanoutGroups: fanoutGroupsOf(columnInstances),
      pending: false,
    },
    columnInstances,
  );
}

/** occurrence 列装配主循环（列序 × cycle 泳道 × 卡装配 × token 汇总）。 */
function assembleOccurrenceColumns(
  phaseRows: readonly PhaseRow[],
  cycles: WorkflowCanvasCycle[],
  cycleOfOccurrence: readonly number[],
  assembly: DeriveAssembly,
): void {
  for (let occIdx = 0; occIdx < phaseRows.length; occIdx++) {
    const row = phaseRows[occIdx] as PhaseRow;
    const cycleNo = cycleOfOccurrence[occIdx] ?? 1;
    const cycle = cycles[cycleNo - 1] as WorkflowCanvasCycle;
    if (cycle === undefined) continue;
    const column: WorkflowCanvasColumn = {
      phase: row.phase,
      occurrenceIndex: occIdx,
      cycle: cycleNo,
      cards: [],
      tokens: 0,
    };
    // 本列实例（occurrence 归属：强归属键 → 时间窗 → phase 名首配）。
    const columnInstances = columnInstancesOf(assembly.sortedSteps, phaseRows, occIdx, cycleNo, assembly.cycleOfStep);
    if (assembly.skeletonParsed && assembly.skeleton !== undefined) {
      assembleSkeletonColumnCards(column, row.phase, columnInstances, assembly.agentSites, assembly.unattributed);
    } else {
      appendRuntimeAggregateCard(column, row.phase, columnInstances);
    }
    cycle.columns.push(column);
    cycle.tokens += column.tokens;
  }
}

/**
 * 开跑前静态骨架列（零 occurrence：declaredPhases ∪ skeleton.phases 列 + 待触发卡；
 * 转发点在每个调用方 phase 列各一张待触发卡——E25 归列契约）。
 */
function appendStaticPendingColumns(cycle: WorkflowCanvasCycle, staticPhases: readonly string[], agentSites: readonly WorkflowCanvasCallSiteInput[]): void {
  for (const phase of staticPhases) {
    const column: WorkflowCanvasColumn = { phase, occurrenceIndex: -1, cycle: 1, cards: [], tokens: 0 };
    const seenTitles = new Set<string>();
    for (const site of agentSites.filter((s) => s.phase === phase || s.callerPhases.includes(phase))) {
      column.cards.push({ site, title: uniqueTitleOf(site, seenTitles), instances: [], fanoutGroups: [], pending: true });
    }
    cycle.columns.push(column);
  }
}

export function deriveWorkflowCanvas(input: WorkflowCanvasDerivationInput): WorkflowCanvasResult {
  const skeleton = input.skeleton;
  const skeletonParsed = skeleton?.parsed === true;
  const agentSites = agentSitesOf(skeleton, skeletonParsed);
  const phaseRows: PhaseRow[] = [...input.phaseOccurrences];
  const cycleOfOccurrence = cycleAssignments(phaseRows);
  const cycleCount = Math.max(1, (phaseRows.length > 0 ? Math.max(...cycleOfOccurrence) : 1));

  // steps 按 stepIndex 升序（列内执行序）。
  const sortedSteps: WorkflowCanvasStepInput[] = [...input.steps].sort((a, b) => a.stepIndex - b.stepIndex);
  const cycleOfStep = new Map<number, number>();

  const unattributed: WorkflowCanvasInstance[] = [];
  const cycles: WorkflowCanvasCycle[] = Array.from({ length: cycleCount }, (_, i) => ({
    index: i + 1,
    columns: [],
    tokens: 0,
  }));

  assembleOccurrenceColumns(phaseRows, cycles, cycleOfOccurrence, {
    sortedSteps,
    agentSites,
    skeleton,
    skeletonParsed,
    cycleOfStep,
    unattributed,
  });

  const staticPhases = mergeStaticPhases(skeleton);
  if (phaseRows.length === 0 && skeletonParsed && skeleton !== undefined) {
    appendStaticPendingColumns(cycles[0] as WorkflowCanvasCycle, staticPhases, agentSites);
  }

  return {
    skeletonParsed,
    ...(skeleton?.parseError !== undefined ? { skeletonError: skeleton.parseError } : {}),
    cycles,
    unattributed,
    staticPhases,
    branchRegions: skeletonParsed && skeleton !== undefined ? branchRegionViewsOf(skeleton, input.steps, cycleOfStep) : [],
    totalTokens: input.totalTokens ?? 0,
    instanceCount: input.steps.length,
  };
}
