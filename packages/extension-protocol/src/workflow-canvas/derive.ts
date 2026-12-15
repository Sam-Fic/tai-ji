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

/** 操作数短名：标识符/成员链原样；过长或复杂表达式 → …。 */
function shortOperandOf(expr: string): string {
  const t = expr.trim();
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(t) && t.length <= MAX_OPERAND_LENGTH ? t : '…';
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
  if (t.length >= MIN_QUOTED_LENGTH && t[0] === '`' && t[t.length - 1] === '`') return readableTemplate(t);
  return concatenatedNameOf(t);
}

/** 纯 + 拼接链臂（项 = 字符串字面量 | 模板串 | 标识符/成员链）：全项可读才重建。 */
function concatenatedNameOf(t: string): string | undefined {
  const parts = t.split('+').map((p) => p.trim());
  if (parts.length < MIN_QUOTED_LENGTH || parts.some((p) => p === '')) return undefined;
  const out: string[] = [];
  for (const p of parts) {
    const piece = readableConcatPart(p);
    if (piece === undefined) return undefined;
    out.push(piece);
  }
  return out.join('');
}

/** 拼接项单臂翻译：引号字面量去壳 / 模板串结构化 / 短操作数花括号包裹；其余 undefined。 */
function readableConcatPart(p: string): string | undefined {
  if (/^("|').*$/.test(p) && p[p.length - 1] === p[0] && !p.includes('\\')) return unquoteLiteral(p);
  if (p.length >= MIN_QUOTED_LENGTH && p[0] === '`' && p[p.length - 1] === '`') return readableTemplate(p);
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(p) && p.length <= MAX_OPERAND_LENGTH) return `{${p}}`;
  return undefined;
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

// ── 双层合成主入口 ──────────────────────────────────────────────────────

/** 卡名同列去重：同名塌缩消除——首个保留可读名，后续同名追加 callSiteId 区分。 */
function dedupColumnTitle(baseTitle: string, callSiteId: number, seenTitles: Set<string>): string {
  const title = seenTitles.has(baseTitle) ? `${baseTitle} #${callSiteId}` : baseTitle;
  seenTitles.add(title);
  return title;
}

/** 静态点归列判据：本段 phase 专属或 callerPhases 含本列（E25 转发点逐列各一张卡）。 */
function siteInPhase(site: WorkflowCanvasCallSiteInput, phase: string): boolean {
  return site.phase === phase || site.callerPhases.includes(phase);
}

/** 跨阶段点判据：phase === null 且 callerPhases 不含本列（零执行不渲染）。 */
function isCrossPhaseSite(site: WorkflowCanvasCallSiteInput, phase: string): boolean {
  return site.phase === null && !site.callerPhases.includes(phase);
}

/** occurrence 序号最大值（零 occurrence → 1）。 */
function maxCycleOf(cycleOfOccurrence: readonly number[], rowCount: number): number {
  return rowCount > 0 ? Math.max(...cycleOfOccurrence) : 1;
}

function isNamedCallSite(s: WorkflowCanvasCallSiteInput): boolean {
  return s.matchKind !== undefined || s.nameExpr !== undefined;
}

function sortStepsByIndex(steps: readonly WorkflowCanvasStepInput[]): WorkflowCanvasStepInput[] {
  return [...steps].sort((a, b) => a.stepIndex - b.stepIndex);
}

function emptyCycles(cycleCount: number): WorkflowCanvasCycle[] {
  return Array.from({ length: cycleCount }, (_, i) => ({
    index: i + 1,
    columns: [],
    tokens: 0,
  }));
}

/** 本列实例收集（occurrence 归属：强归属键 → 时间窗 → phase 名首配）+ cycle 挂接键登记。 */
function collectColumnInstances(
  sortedSteps: readonly WorkflowCanvasStepInput[],
  phaseRows: WorkflowCanvasDerivationInput['phaseOccurrences'],
  occIdx: number,
  cycleNumber: number,
  cycleOfStep: Map<number, number>,
): WorkflowCanvasInstance[] {
  const columnInstances: WorkflowCanvasInstance[] = [];
  for (const step of sortedSteps) {
    if (occurrenceIndexOf(step, phaseRows) === occIdx) {
      columnInstances.push({ step, stepIndex: step.stepIndex, cycle: cycleNumber });
      cycleOfStep.set(step.stepIndex, cycleNumber);
    }
  }
  return columnInstances;
}

/** 静态卡装配列：① 本段 phase 专属点或 callerPhases 含本列的转发点（E25——转发点在
 *  每个调用方 phase 列各一张卡，零实例保持待触发不消失）；② 其余跨阶段点
 *  （phase===null 且 callerPhases 不含本列）仅在有真实执行时插入（Case 08 独立跨
 *  阶段静态区语义）。 */
function fillSkeletonColumnCards(
  column: WorkflowCanvasColumn,
  columnInstances: readonly WorkflowCanvasInstance[],
  agentSites: readonly WorkflowCanvasCallSiteInput[],
  phase: string,
  unattributed: WorkflowCanvasInstance[],
): void {
  const primary = agentSites.filter((s) => siteInPhase(s, phase));
  const crossSites = agentSites.filter((s) => isCrossPhaseSite(s, phase));
  const usedSites = new Set<number>();
  const seenTitles = new Set<string>();
  for (const site of [...primary, ...crossSites]) {
    const siteInstances = columnInstances.filter((item) => item.step.callSiteId === site.callSiteId);
    if (isCrossPhaseSite(site, phase) && siteInstances.length === 0) continue; // 跨阶段点：零执行不渲染
    usedSites.add(site.callSiteId);
    const title = dedupColumnTitle(cardTitleOf(site), site.callSiteId, seenTitles);
    const card: WorkflowCanvasCard = {
      site,
      title,
      instances: siteInstances,
      fanoutGroups: fanoutGroupsOf(siteInstances),
      pending: siteInstances.length === 0,
    };
    column.cards.push(card);
    for (const item of siteInstances) column.tokens += instanceTokens(item.step);
  }
  // 本列实例中无本列静态对应的 → 未归属（按本列 usedSites 判定，不再用全局查表——
  // 跨 phase 执行非空 site.phase 点时实例显式落未归属，不静默消失）。
  for (const item of columnInstances) {
    if (item.step.callSiteId === undefined || !usedSites.has(item.step.callSiteId)) {
      unattributed.push(item);
    }
  }
}

/** 纯运行态退化列：每列一张聚合卡挂本列全部实例（零伪造静态点）。 */
function fillRuntimeColumnCard(
  column: WorkflowCanvasColumn,
  columnInstances: readonly WorkflowCanvasInstance[],
  phase: string,
): void {
  if (columnInstances.length === 0) return;
  column.cards.push({
    site: {
      callSiteId: -1,
      nameExpr: '',
      matchKind: 'wildcard',
      phase,
      callerPhases: [],
      loopNest: 0,
    },
    title: phase,
    instances: [...columnInstances],
    fanoutGroups: fanoutGroupsOf(columnInstances),
    pending: false,
  });
  for (const item of columnInstances) column.tokens += instanceTokens(item.step);
}

/** 单 occurrence 列装配（cycle 缺位静默跳过——cycleOfOccurrence 与 cycles 同源构造）。 */
function appendOccurrenceColumn(
  cycles: readonly WorkflowCanvasCycle[],
  phaseRows: WorkflowCanvasDerivationInput['phaseOccurrences'],
  cycleOfOccurrence: readonly number[],
  occIdx: number,
  sortedSteps: readonly WorkflowCanvasStepInput[],
  agentSites: readonly WorkflowCanvasCallSiteInput[],
  skeletonParsed: boolean,
  skeleton: WorkflowCanvasSkeletonInput | null | undefined,
  cycleOfStep: Map<number, number>,
  unattributed: WorkflowCanvasInstance[],
): void {
  const row = phaseRows[occIdx] as WorkflowCanvasDerivationInput['phaseOccurrences'][number];
  const cycleNumber = cycleOfOccurrence[occIdx] ?? 1;
  const cycle = cycles[cycleNumber - 1] as WorkflowCanvasCycle | undefined;
  if (cycle === undefined) return;
  const column: WorkflowCanvasColumn = { phase: row.phase, occurrenceIndex: occIdx, cycle: cycleNumber, cards: [], tokens: 0 };
  const columnInstances = collectColumnInstances(sortedSteps, phaseRows, occIdx, cycleNumber, cycleOfStep);
  if (skeletonParsed && skeleton !== undefined) {
    fillSkeletonColumnCards(column, columnInstances, agentSites, row.phase, unattributed);
  } else {
    fillRuntimeColumnCard(column, columnInstances, row.phase);
  }
  cycle.columns.push(column);
  cycle.tokens += column.tokens;
}

// 开跑前（零 occurrence）：静态骨架照画（declaredPhases ∪ skeleton.phases 列 + 待触发卡；
// 转发点在每个调用方 phase 列各一张待触发卡——E25 归列契约）。
function preopenStaticColumns(
  cycle: WorkflowCanvasCycle,
  staticPhases: readonly string[],
  agentSites: readonly WorkflowCanvasCallSiteInput[],
): void {
  for (const phase of staticPhases) {
    const column: WorkflowCanvasColumn = { phase, occurrenceIndex: -1, cycle: 1, cards: [], tokens: 0 };
    const seenTitles = new Set<string>();
    for (const site of agentSites.filter((s) => siteInPhase(s, phase))) {
      const title = dedupColumnTitle(cardTitleOf(site), site.callSiteId, seenTitles);
      column.cards.push({ site, title, instances: [], fanoutGroups: [], pending: true });
    }
    cycle.columns.push(column);
  }
}

export function deriveWorkflowCanvas(input: WorkflowCanvasDerivationInput): WorkflowCanvasResult {
  const skeleton = input.skeleton;
  const skeletonParsed = skeleton?.parsed === true;
  const agentSites = skeletonParsed ? (skeleton?.callSites ?? []).filter(isNamedCallSite) : [];
  const phaseRows = [...input.phaseOccurrences];
  const cycleOfOccurrence = cycleAssignments(phaseRows);
  const cycleCount = Math.max(1, maxCycleOf(cycleOfOccurrence, phaseRows.length));

  // steps 按 stepIndex 升序（列内执行序）。
  const sortedSteps = sortStepsByIndex(input.steps);
  // stepIndex → cycle 序（region 臂运行证据 takenCycles 的挂接键）。
  const cycleOfStep = new Map<number, number>();

  const unattributed: WorkflowCanvasInstance[] = [];
  const cycles = emptyCycles(cycleCount);

  for (let occIdx = 0; occIdx < phaseRows.length; occIdx++) {
    appendOccurrenceColumn(cycles, phaseRows, cycleOfOccurrence, occIdx, sortedSteps, agentSites, skeletonParsed, skeleton, cycleOfStep, unattributed);
  }

  // 开跑前（零 occurrence）：静态骨架照画（declaredPhases ∪ skeleton.phases 列 + 待触发卡；
  // 转发点在每个调用方 phase 列各一张待触发卡——E25 归列契约）。
  const staticPhases = mergeStaticPhases(skeleton);
  if (phaseRows.length === 0 && skeletonParsed && skeleton !== undefined) {
    preopenStaticColumns(cycles[0] as WorkflowCanvasCycle, staticPhases, agentSites);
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
