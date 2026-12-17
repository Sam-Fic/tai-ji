/**
 * b18-lib.mjs — B18 branch 声明探针共用装配（仅 b18-* 探针消费）。
 *
 * 复用 b37-lib 的引擎真机台架（real Worker + 真单文件 journal + mkdtemp 隔离；只读消费，
 * 不改动它）与 extension-protocol workflow-canvas 源码派生（共享包唯一实现）。
 * 纪律：mkdtempSync 自建自清、绝不触碰 ~/.taiji；等待一律条件轮询（禁盲 sleep）。
 */
import { register } from 'node:module'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const repo = resolve(here, '..', '..', '..')

// ── TS resolve 钩子（extensionless 相对 import 补 .ts；.js 规格映射到同名 .ts）────
const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../'))) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : undefined;
    if (parentPath !== undefined) {
      const base = fileURLToPath(new URL(specifier, context.parentURL));
      if (!/\\.[a-z]+$/.test(specifier)) {
        const candidate = base + '.ts';
        if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
      } else if (specifier.endsWith('.js')) {
        const candidate = base.replace(/\\.js$/, '.ts');
        if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
`
export function registerTsHook() {
  register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)
}

/** workflow2 引擎族 + canvas 派生族（调用方先 registerTsHook）。 */
export async function importProbeModules() {
  const WF2 = join(repo, 'packages', 'subagent-core', 'src', 'workflow2')
  const engine = await import(join(WF2, 'engine', 'engine.ts'))
  const skeleton = await import(join(WF2, 'domain', 'skeleton.ts'))
  const reduce = await import(join(WF2, 'domain', 'reduce.ts'))
  const store = await import(join(WF2, 'storage', 'journal-store.ts'))
  const canvasDir = join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas')
  const derive = await import(join(canvasDir, 'derive.ts'))
  const edges = await import(join(canvasDir, 'edges.ts'))
  return {
    Workflow2Engine: engine.Workflow2Engine,
    parseCallSiteSkeleton: skeleton.parseCallSiteSkeleton,
    reduce: reduce.reduce,
    readJournalEvents: store.readJournalEvents,
    deriveWorkflowCanvas: derive.deriveWorkflowCanvas,
    deriveCanvasEdges: edges.deriveCanvasEdges,
  }
}

/** journal 9 类事件词表（api.md 裁决 ①：锁定零新增——region 提取零 journal 事件的机验锚）。 */
export const JOURNAL_EVENT_TYPES = Object.freeze([
  'run.created',
  'phase.entered',
  'step.started',
  'step.settled',
  'run.logged',
  'model.overridden',
  'run.interrupted',
  'run.resumed',
  'run.settled',
])

/**
 * journal 事件 → 画布派生输入（探针侧最小 adapter；occurrence 归属用 journal phase.entered
 * 的 index 强归属——phase.entered 事件携带 occurrenceIndex，step.started 的 phaseOccurrenceIndex
 * 由 reduce 折叠产物承载）。
 */
export function canvasInputOfJournal({ deriveWorkflowCanvas }, events, skeleton) {
  const phaseOccurrences = events
    .filter((e) => e.type === 'phase.entered')
    .map((e, i) => ({
      phase: e.phase,
      occurrenceIndex: typeof e.occurrenceIndex === 'number' ? e.occurrenceIndex : i,
      startedSeq: e.seq,
      startedAtMs: Date.parse(e.ts),
    }))
  const occByIndex = new Map(phaseOccurrences.map((o) => [o.occurrenceIndex, o]))
  const startedAtOf = new Map()
  const settledAtOf = new Map()
  const tokensOf = new Map()
  for (const e of events) {
    if (e.type === 'step.started') startedAtOf.set(e.stepIndex, { name: e.name, phase: e.phase, occ: e.phaseOccurrenceIndex, callSiteId: e.callSiteId, ts: Date.parse(e.ts) })
    if (e.type === 'step.settled') {
      settledAtOf.set(e.stepIndex, Date.parse(e.ts))
      const usage = e.usage ?? {}
      tokensOf.set(e.stepIndex, (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
    }
  }
  const steps = [...startedAtOf.entries()].map(([stepIndex, started]) => ({
    stepIndex,
    stepName: started.name,
    status: settledAtOf.has(stepIndex) ? 'done' : 'running',
    ...(started.phase !== undefined ? { phase: started.phase } : {}),
    ...(started.occ !== undefined && occByIndex.has(started.occ) ? { phaseOccurrenceIndex: started.occ } : {}),
    ...(started.callSiteId !== undefined ? { callSiteId: started.callSiteId } : {}),
    ...(tokensOf.has(stepIndex) ? { tokens: tokensOf.get(stepIndex) } : {}),
    startedAtMs: started.ts,
    ...(settledAtOf.has(stepIndex) ? { settledAtMs: settledAtOf.get(stepIndex) } : {}),
  }))
  const input = {
    skeleton: {
      parsed: skeleton.parsed,
      ...(skeleton.parseError !== undefined ? { parseError: skeleton.parseError } : {}),
      phases: skeleton.phases,
      declaredPhases: skeleton.declaredPhases,
      callSites: skeleton.callSites.map((s) => ({
        callSiteId: s.callSiteId,
        nameExpr: s.nameExpr,
        matchKind: s.matchKind,
        ...(s.literalValue !== undefined ? { literalValue: s.literalValue } : {}),
        ...(s.patternSegments !== undefined ? { patternSegments: s.patternSegments } : {}),
        ...(s.helperOf !== undefined ? { helperOf: s.helperOf } : {}),
        phase: s.phase,
        callerPhases: s.callerPhases,
        loopNest: s.loopNest,
      })),
      branchRegions: (skeleton.branchRegions ?? []).map((r) => ({
        branchId: r.branchId,
        label: r.label,
        phase: r.phase,
        ...(r.parentBranchId !== undefined ? { parentBranchId: r.parentBranchId } : {}),
        loopNest: r.loopNest,
        ...(r.entrySiteId !== undefined ? { entrySiteId: r.entrySiteId } : {}),
        arms: r.arms.map((a) => ({ armId: a.armId, armSeq: a.armSeq, callSiteIds: [...a.callSiteIds] })),
        ...(r.joinSiteId !== undefined ? { joinSiteId: r.joinSiteId } : {}),
        ...(r.unsupportedReason !== undefined ? { unsupportedReason: r.unsupportedReason } : {}),
      })),
    },
    phaseOccurrences,
    steps,
  }
  return { input, canvas: deriveWorkflowCanvas(input) }
}

/** callSiteId → 所在 region/arm 静态映射（骨架 branchRegions 的反向索引；最内层优先）。 */
export function siteRegionMap(skeleton) {
  const map = new Map()
  for (const region of skeleton.branchRegions ?? []) {
    for (const arm of region.arms) {
      for (const siteId of arm.callSiteIds) map.set(siteId, { branchId: region.branchId, label: region.label, armId: arm.armId, armSeq: arm.armSeq })
    }
  }
  return map
}
