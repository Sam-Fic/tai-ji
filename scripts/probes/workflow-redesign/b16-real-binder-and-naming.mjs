#!/usr/bin/env node
// scripts/probes/workflow-redesign/b16-real-binder-and-naming.mjs
//
// B16 轻量探针：原生产物静态骨架 + I10 绑定消歧 + 人类可读命名无塌缩（判定值 B16_PASS）。
// 直调共享 parseCallSiteSkeleton + createCallSiteBinder + 共享 deriveWorkflowCanvas
// （extension-protocol/workflow-canvas——E31 唯一实现），禁手填坐标。
//
// 断言面（acceptance.md B16 行逐条落探针；⑥ branch region 覆验归波次 3+5 汇合不在本探针）：
// ① RFL 9/9（主调/重试段游标、Fix 拼接模式、第二轮 occurrence 归零）且零未归属
// ② 原生 .agents/workflows/{dev-merge-gates,pr-lifecycle,merge}.js 24/24 全绑定
//    （dev 9 / pr 10 / merge 5，与 run/agent-writepoint-reconciliation-r3.md 对账），
//    RFL 5 点 + 并行多维审查 reviewer 调用点单点扇出 3 实例同 callSiteId（原 batch.js
//    3/3 扇出断言随 batch.js 退役迁至现行生产者脚本）
// ③ rescueOnce/dispatchReviewer/runAggregator/runFixGroups/main 零 phase 泄漏；
//    dev 零 `main · 转发`、pr 零 `runCrFixOnce · 转发`；全集卡名零 `*` 零 L<行>:<列>
// ④ failFastAgent 静态 callerPhases=[Review,Fix]，开跑前两列各一张待触发转发卡且零实例
//    不消失，运行实例仍按 I10 逐实例归列；dev 四阶段静态列全非空；跨 phase 实例按本列
//    usedSites 不静默消失；同档异形双模板拒绑落未归属
// ⑤ 首帧与磁盘原生产物调用点序一致（同源重解析逐 callSite 稳定；无前导剥离）
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')

// ── TS resolve 钩子（extensionless 相对 import 补 .ts；.js 规格映射到同名 .ts）────
const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)

const wf2Domain = join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'domain')
const { parseCallSiteSkeleton } = await import(join(wf2Domain, 'skeleton.ts'))
const { createCallSiteBinder } = await import(join(wf2Domain, 'callsite-bind.ts'))
const { deriveWorkflowCanvas } = await import(join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas', 'derive.ts'))

// ── 断言记账 ────────────────────────────────────────────────────────────────
const results = []
function obs(id, ok, detail) {
  results.push({ id, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  for (const f of failed) process.stdout.write(`DIAG FAIL ${f.id} :: ${f.detail}\n`)
  if (results.length === 0) return 1
  return failed.length === 0 ? 0 : 1
}

// ── 共享工具：pattern 段 → 真实步名（按脚本同名规则填 1/G1——只产候选站点可产生的名字）──
function stepNameOf(site) {
  if (site.matchKind === 'literal') return site.literalValue ?? ''
  if (site.matchKind === 'pattern' && Array.isArray(site.patternSegments)) {
    return site.patternSegments.reduce((acc, seg, i) => (i === 0 ? seg : `${acc}1${seg}`), '')
  }
  return 'opaque-forwarded-name'
}

/** 中立输入适配（探针侧最小 adapter：骨架直映 + steps 按 callSiteId 生成）。 */
function canvasInputOf(skeleton, occurrences, steps) {
  return {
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
      branchRegions: [],
    },
    phaseOccurrences: occurrences,
    steps,
  }
}

function allTitlesOf(canvas) {
  return canvas.cycles.flatMap((cycle) => cycle.columns.flatMap((col) => col.cards.map((card) => card.title)))
}

const RFL_PATH = join(repo, 'packages', 'subagent-core', 'workflows', 'review-fix-loop.js')
const WF_DIR = join(repo, '.agents', 'workflows')
const AGENTS_PRESENT = existsSync(join(WF_DIR, 'dev-merge-gates.js'))

// ── ① RFL：9/9 绑定 + 段游标 + occurrence 归零 + 零未归属 + failFast callerPhases ──
{
  const src = readFileSync(RFL_PATH, 'utf8')
  const sk = parseCallSiteSkeleton(src)
  obs('b16.rfl.parsed', sk.parsed === true, `parseError=${sk.parseError ?? '-'}`)
  obs('b16.rfl.sites', sk.callSites.length === 5, `sites=${sk.callSites.length}`)
  const failFast = sk.callSites.find((s) => s.helperOf === 'failFastAgent')
  obs('b16.rfl.failfast-callerphases', JSON.stringify(failFast?.callerPhases) === JSON.stringify(['Review', 'Fix']) && failFast?.phase === null,
    `callerPhases=${JSON.stringify(failFast?.callerPhases)} phase=${String(failFast?.phase)}`)

  const binder = createCallSiteBinder(sk)
  const bind = (phase, occ, name) => binder.bind({ phase, phaseOccurrenceIndex: occ, stepName: name })
  const round1 = [
    bind('Review', 0, 'fl-haw'),
    bind('Review', 0, 'fl-ds'),
    bind('Review', 0, 'fl-haw-retry'),
    bind('Aggregate', 0, 'aggregate'),
    bind('Aggregate', 0, 'aggregate'),
    bind('Fix', 0, 'fix-1'),
    bind('Fix', 0, 'commit-env-fix-b1-r1'),
    bind('Fix', 0, 'commit-content-fix-b1-r1-a1'),
    bind('Fix', 0, 'commit-content-fix-b1-r1-a2'),
  ]
  obs('b16.rfl.round1-9of9', JSON.stringify(round1) === JSON.stringify([1, 1, 1, 2, 3, 1, 4, 5, 5]), `round1=${JSON.stringify(round1)}`)
  // 第二轮 occurrence 归零：aggregate 段游标回主点
  const round2 = [bind('Review', 1, 'fl-haw'), bind('Aggregate', 1, 'aggregate'), bind('Aggregate', 1, 'aggregate')]
  obs('b16.rfl.round2-reset', JSON.stringify(round2) === JSON.stringify([1, 2, 3]), `round2=${JSON.stringify(round2)}`)

  // 零未归属：两轮全部实例（含 failFast 转发点在 Review/Fix 两列的实例）逐实例归列
  const occurrences = [
    { phase: 'Review', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 },
    { phase: 'Aggregate', occurrenceIndex: 1, startedSeq: 4, startedAtMs: 10 },
    { phase: 'Fix', occurrenceIndex: 2, startedSeq: 8, startedAtMs: 20 },
    { phase: 'Review', occurrenceIndex: 3, startedSeq: 12, startedAtMs: 30 },
    { phase: 'Aggregate', occurrenceIndex: 4, startedSeq: 14, startedAtMs: 40 },
  ]
  const mkStep = (idx, phase, occ, callSiteId) => ({
    stepIndex: idx,
    stepName: `rfl-step-${idx}`,
    status: 'done',
    phase,
    phaseOccurrenceIndex: occ,
    ...(callSiteId !== undefined ? { callSiteId } : {}),
    tokens: 3,
  })
  const steps = [
    mkStep(0, 'Review', 0, 1),
    mkStep(1, 'Review', 0, 1),
    mkStep(2, 'Review', 0, 1),
    mkStep(3, 'Aggregate', 1, 2),
    mkStep(4, 'Aggregate', 1, 3),
    mkStep(5, 'Fix', 2, 1),
    mkStep(6, 'Fix', 2, 4),
    mkStep(7, 'Fix', 2, 5),
    mkStep(8, 'Fix', 2, 5),
    mkStep(9, 'Review', 3, 1),
    mkStep(10, 'Aggregate', 4, 2),
    mkStep(11, 'Aggregate', 4, 3),
  ]
  const canvas = deriveWorkflowCanvas(canvasInputOf(sk, occurrences, steps))
  obs('b16.rfl.zero-unattributed', canvas.unattributed.length === 0, `unattributed=${canvas.unattributed.length}`)
  // failFast 转发点（callSiteId 1）在 Review 与 Fix 列各挂本列实例；未执行列保持待触发
  const findCard = (canvas, phase, occurrenceIndex, callSiteId) =>
    canvas.cycles.flatMap((c) => c.columns).find((col) => col.phase === phase && col.occurrenceIndex === occurrenceIndex)
      ?.cards.find((card) => card.site.callSiteId === callSiteId)
  const c1 = findCard(canvas, 'Review', 0, 1)
  const c2 = findCard(canvas, 'Fix', 2, 1)
  const c3 = findCard(canvas, 'Review', 3, 1)
  obs('b16.rfl.forward-instance-per-column',
    c1?.instances.length === 3 && c2?.instances.length === 1 && c3?.instances.length === 1,
    `review#0=${c1?.instances.length} fix#2=${c2?.instances.length} review#3=${c3?.instances.length}`)
  // 开跑前（零 step）：failFast 在 Review 与 Fix 两列各一张待触发转发卡
  const prerun = deriveWorkflowCanvas(canvasInputOf(sk, [], []))
  const prerunReview = prerun.cycles[0]?.columns.find((col) => col.phase === 'Review')?.cards ?? []
  const prerunFix = prerun.cycles[0]?.columns.find((col) => col.phase === 'Fix')?.cards ?? []
  obs('b16.rfl.prerun-forward-card-both-columns',
    prerunReview.some((c) => c.site.callSiteId === 1 && c.pending) && prerunFix.some((c) => c.site.callSiteId === 1 && c.pending),
    `prerunReview=${JSON.stringify(prerunReview.map((c) => [c.site.callSiteId, c.pending]))} prerunFix=${JSON.stringify(prerunFix.map((c) => [c.site.callSiteId, c.pending]))}`)
  // 全部卡名零 * 零 L:col；failFastAgent 转发名保留、零 `Review · 转发` 类 phase 泄漏
  const titles = [...allTitlesOf(canvas), ...allTitlesOf(prerun)]
  obs('b16.rfl.zero-star-zero-lcol', titles.every((t) => !t.includes('*') && !/L\d+:\d+/.test(t)), `titles=${JSON.stringify(titles)}`)
}

// ── ② 原生技能流 24 写点全绑定（dev 9 / pr 10 / merge 5）+ 单点扇出（pr 视角）──

let agentsBoundOk = true
let agentsDetail = {}
if (AGENTS_PRESENT) {
  // dev-merge-gates：9 点。同名 changeset-draft ×2（起草案 / 修复案）按段游标轮转。
  {
    const src = readFileSync(join(WF_DIR, 'dev-merge-gates.js'), 'utf8')
    const sk = parseCallSiteSkeleton(src)
    const binder = createCallSiteBinder(sk)
    const gates = sk.phases.find((p) => p.startsWith('gates'))
    const crLoop = sk.phases.find((p) => p.startsWith('branch-review 审查修复循环'))
    const agg = sk.phases.find((p) => p.startsWith('聚合裁决'))
    const fix = sk.phases.find((p) => p.startsWith('修复执行'))
    obs('b16.dev.sites', sk.callSites.length === 9, `sites=${sk.callSites.length}`)
    const bound = sk.callSites.map((site) => {
      const phase = site.phase ?? site.callerPhases[0] ?? gates
      return binder.bind({ phase, phaseOccurrenceIndex: 0, stepName: stepNameOf(site) })
    })
    const ok = JSON.stringify(bound) === JSON.stringify(sk.callSites.map((s) => s.callSiteId))
    agentsBoundOk = agentsBoundOk && ok
    agentsDetail.dev = { sites: sk.callSites.length, bound }
    obs('b16.dev.9of9', ok, `bound=${JSON.stringify(bound)} expected=${JSON.stringify(sk.callSites.map((s) => s.callSiteId))}`)
    // 同名 literal ×2 段游标：changeset-draft 起草案在前、修复案在后
    const drafts = sk.callSites.filter((s) => s.matchKind === 'literal' && s.literalValue === 'dmg-changeset-draft')
    const draftBinds = [0, 1].map(() => binder.bind({ phase: gates, phaseOccurrenceIndex: 0, stepName: 'dmg-changeset-draft' }))
    obs('b16.dev.changeset-cursor', drafts.length === 2 && JSON.stringify(draftBinds) === JSON.stringify(drafts.map((s) => s.callSiteId)),
      `drafts=${JSON.stringify(drafts.map((s) => s.callSiteId))} binds=${JSON.stringify(draftBinds)}`)
    // 四阶段静态列全非空（gates / branch-review 审查修复循环 / 聚合裁决 / 修复执行）
    const prerun = deriveWorkflowCanvas(canvasInputOf(sk, [], []))
    const counts = {}
    for (const [name, phase] of [['gates', gates], ['cr-loop', crLoop], ['aggregate', agg], ['fix', fix]]) {
      counts[name] = prerun.cycles[0]?.columns.find((col) => col.phase === phase)?.cards.length ?? 0
    }
    obs('b16.dev.four-columns-nonempty', Object.values(counts).every((n) => n >= 1), `counts=${JSON.stringify(counts)}`)
    obs('b16.dev.zero-main-forward', !allTitlesOf(prerun).some((t) => t.includes('main · 转发')), `titles=${JSON.stringify(allTitlesOf(prerun))}`)
    // 塌缩消除（同列内判据——转发点跨列复用同名合法）：每列内各卡标题两两互异
    const columnsTitles = (prerun.cycles[0]?.columns ?? []).map((col) => ({ phase: col.phase, titles: col.cards.map((c) => c.title) }))
    const collapsed = columnsTitles.filter(({ titles }) => new Set(titles).size !== titles.length)
    obs('b16.dev.no-title-collapse', collapsed.length === 0, `collapsed=${JSON.stringify(collapsed)} columns=${JSON.stringify(columnsTitles)}`)
  }
  // pr-lifecycle：10 点。commit-content 同形双点段游标 + occurrence 归零；零 runCrFixOnce · 转发。
  {
    const src = readFileSync(join(WF_DIR, 'pr-lifecycle.js'), 'utf8')
    const sk = parseCallSiteSkeleton(src)
    const binder = createCallSiteBinder(sk)
    obs('b16.pr.sites', sk.callSites.length === 10, `sites=${sk.callSites.length}`)
    const bound = sk.callSites.map((site) => {
      const phase = site.phase ?? site.callerPhases[0] ?? sk.phases[0]
      return binder.bind({ phase, phaseOccurrenceIndex: 0, stepName: stepNameOf(site) })
    })
    const ok = JSON.stringify(bound) === JSON.stringify(sk.callSites.map((s) => s.callSiteId))
    agentsBoundOk = agentsBoundOk && ok
    agentsDetail.pr = { sites: sk.callSites.length, bound }
    obs('b16.pr.10of10', ok, `bound=${JSON.stringify(bound)} expected=${JSON.stringify(sk.callSites.map((s) => s.callSiteId))}`)
    // 单点扇出（原 batch.js 3/3 形态的现行承接）：并行多维审查的多个维度名只命中同一
    // pattern 调用点（reviewer-<dim>-a1-r1），3 个运行实例全绑到同一 callSiteId。
    const reviewerSite = sk.callSites.find((s) => (s.patternSegments ?? [])[0] === 'reviewer-')
    const reviewerBinds = reviewerSite === undefined
      ? []
      : ['reviewer-cr-a1-r1', 'reviewer-arch-a1-r1', 'reviewer-test-a1-r1'].map((stepName) =>
          binder.bind({ phase: reviewerSite.phase ?? '', phaseOccurrenceIndex: 0, stepName }))
    obs('b16.pr.fanout-single-site', reviewerSite !== undefined && JSON.stringify(reviewerBinds) === JSON.stringify([2, 2, 2]),
      `site=${String(reviewerSite?.callSiteId)} binds=${JSON.stringify(reviewerBinds)}`)
    const fixPhase = sk.phases.find((p) => p.startsWith('分组并行修复'))
    const contentFixes = sk.callSites.filter((s) => (s.patternSegments ?? []).includes('commit-content-fix-r'))
    const cursor = [0, 1, 2].map((i) => binder.bind({ phase: fixPhase, phaseOccurrenceIndex: i < 2 ? 0 : 1, stepName: i < 2 ? `commit-content-fix-r1-a${i + 1}` : 'commit-content-fix-r2-a1' }))
    obs('b16.pr.content-cursor-reset', contentFixes.length === 2 && JSON.stringify(cursor) === JSON.stringify([contentFixes[0]?.callSiteId, contentFixes[1]?.callSiteId, contentFixes[0]?.callSiteId]),
      `contentFixes=${JSON.stringify(contentFixes.map((s) => s.callSiteId))} cursor=${JSON.stringify(cursor)}`)
    const prerun = deriveWorkflowCanvas(canvasInputOf(sk, [], []))
    obs('b16.pr.zero-rcrfix-forward', !allTitlesOf(prerun).some((t) => t.includes('runCrFixOnce · 转发')), `titles=${JSON.stringify(allTitlesOf(prerun))}`)
  }
  // merge：5 点。rescueOnce 互斥三分支各绑各点；squash-plan/notes-draft 字面量。
  {
    const src = readFileSync(join(WF_DIR, 'merge.js'), 'utf8')
    const sk = parseCallSiteSkeleton(src)
    const binder = createCallSiteBinder(sk)
    obs('b16.merge.sites', sk.callSites.length === 5, `sites=${sk.callSites.length}`)
    const rescue = sk.callSites.filter((s) => s.helperOf === 'rescueOnce')
    const rescueBinds = ['rescue-premerge-r1', 'rescue-version-r1', 'rescue-bump-r1'].map((name) =>
      binder.bind({ phase: '本地验证', phaseOccurrenceIndex: 0, stepName: name }))
    const ok = rescue.length === 3
      && JSON.stringify(rescueBinds) === JSON.stringify(rescue.map((s) => s.callSiteId))
      && binder.bind({ phase: 'commit 整理判定', phaseOccurrenceIndex: 0, stepName: 'squash-plan' }) === 4
      && binder.bind({ phase: sk.phases.find((p) => p.startsWith('Release Notes')) ?? '', phaseOccurrenceIndex: 0, stepName: 'notes-draft' }) === 5
    agentsBoundOk = agentsBoundOk && ok
    agentsDetail.merge = { sites: sk.callSites.length, rescueBinds }
    obs('b16.merge.5of5', ok, `rescueBinds=${JSON.stringify(rescueBinds)} rescueSites=${JSON.stringify(rescue.map((s) => s.callSiteId))}`)
    // rescueOnce 零 phase 泄漏（helper 定义点 phase=null，转发列经 callerPhases 承载）
    obs('b16.merge.rescue-zero-phase-leak', rescue.every((s) => s.phase === null), `phases=${JSON.stringify(rescue.map((s) => s.phase))}`)
  }
  // ② 汇总：24/24（dev 9 + pr 10 + merge 5）
  const total = (agentsDetail.dev?.sites ?? 0) + (agentsDetail.pr?.sites ?? 0) + (agentsDetail.merge?.sites ?? 0)
  obs('b16.agents.24of24', total === 24 && agentsBoundOk, `total=${total} detail=${JSON.stringify(agentsDetail)}`)
} else {
  obs('b16.agents.24of24', false, '.agents/workflows 未物化（workspace symlink 缺失）——B16 无法对账 24 写点')
}

// ── ③ 零 phase 泄漏（helper 定义点恒 null；dev/pr 全集）──
if (AGENTS_PRESENT) {
  const helpers = ['dispatchReviewer', 'runAggregator', 'runFixGroups', 'rescueOnce']
  const leaks = []
  for (const name of ['dev-merge-gates.js', 'merge.js']) {
    const sk = parseCallSiteSkeleton(readFileSync(join(WF_DIR, name), 'utf8'))
    for (const site of sk.callSites) {
      if (helpers.includes(site.helperOf ?? '') && site.phase !== null) leaks.push(`${name}#${site.callSiteId}:${site.helperOf}=${site.phase}`)
    }
  }
  obs('b16.helpers.zero-phase-leak', leaks.length === 0, `leaks=${JSON.stringify(leaks)}`)
}

// ── ④ 同档异形双模板拒绑 → 未归属（构造性：两个前缀重叠 pattern 同段同名）──
{
  const synthetic = {
    parsed: true,
    phases: ['p'],
    declaredPhases: [],
    branchRegions: [],
    callSites: [
      { callSiteId: 1, nameExpr: '"pre-" + x', matchKind: 'pattern', patternSegments: ['pre-', ''], phase: 'p', callerPhases: [], loopNest: 0 },
      { callSiteId: 2, nameExpr: '"pre-" + y + "-suf"', matchKind: 'pattern', patternSegments: ['pre-', '-suf'], phase: 'p', callerPhases: [], loopNest: 0 },
    ],
  }
  const binder = createCallSiteBinder(synthetic)
  const refused = binder.bind({ phase: 'p', phaseOccurrenceIndex: 0, stepName: 'pre-1-suf' })
  const canvas = deriveWorkflowCanvas(canvasInputOf(synthetic, [{ phase: 'p', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 }], [
    { stepIndex: 0, stepName: 'pre-1-suf', status: 'done', phase: 'p', phaseOccurrenceIndex: 0, tokens: 1 },
  ]))
  obs('b16.hetero.refuse-and-unattributed', refused === undefined && canvas.unattributed.length === 1,
    `refused=${String(refused)} unattributed=${canvas.unattributed.length}`)
}

// ── ⑤ 首帧与磁盘原生产物调用点序一致（同源重解析逐 callSite 稳定）──
{
  const sources = [RFL_PATH, ...(AGENTS_PRESENT ? ['dev-merge-gates.js', 'pr-lifecycle.js', 'merge.js'].map((f) => join(WF_DIR, f)) : [])]
  let stable = true
  const detail = []
  for (const path of sources) {
    const src = readFileSync(path, 'utf8')
    const a = parseCallSiteSkeleton(src)
    const b = parseCallSiteSkeleton(readFileSync(path, 'utf8'))
    const keyOf = (s) => `${s.callSiteId}:${s.line}:${s.column}:${s.nameExpr}:${s.matchKind}`
    const same = JSON.stringify(a.callSites.map(keyOf)) === JSON.stringify(b.callSites.map(keyOf))
    if (!same) stable = false
    detail.push(`${path.split('/').pop()}=${a.callSites.length}`)
  }
  obs('b16.firstframe-disk-stable', stable, `sites=${JSON.stringify(detail)}（同源重解析逐 callSite 稳定；产物无前导剥离）`)
}

// ── ⑥ branch region 归属覆验（波次 3：dev-merge-gates 真实 branch 声明迁移后）────
// acceptance B16 ⑥：branch 内写点映射到预期 branchId + armId + armSeq（region label 与
// 声明一致）；branch 外写点 region 归属为空；24/24 总数不增不减；callerPhases/phase 不被
// region 覆盖；zcode 与 pi 产物声明拓扑一致。
if (AGENTS_PRESENT) {
  const { createRequire } = await import('node:module')
  const ts = createRequire(join(repo, 'package.json'))('typescript')
  const regionShape = (sk) => JSON.stringify((sk.branchRegions ?? []).map((r) => [r.branchId, r.label, r.arms.map((a) => [a.armId, a.armSeq, a.callSiteIds])]))

  const devSrc = readFileSync(join(WF_DIR, 'dev-merge-gates.js'), 'utf8')
  const devSk = parseCallSiteSkeleton(devSrc)
  // ① dev 声明图：4 region、label 与声明一致、单 body 臂（真实质量闸/审查分支的标签化线性段）
  const wantRegions = [
    ['branch-1', 'pi 冒烟修复分支', [[ 'body', 1, [3]]]],
    ['branch-2', 'changeset 起草分支', [['body', 1, [4, 5]]]],
    ['branch-3', '质量门修复分支', [['body', 1, [6]]]],
    ['branch-4', '审查修复循环', [['body', 1, []]]],
  ]
  obs('b16.dev.region-count', devSk.branchRegions.length === 4, `regions=${JSON.stringify(devSk.branchRegions.map((r) => r.label))}`)
  obs('b16.dev.region-shape', regionShape(devSk) === JSON.stringify(wantRegions), `shape=${regionShape(devSk)}`)
  obs('b16.dev.region-labels-from-declaration', devSk.branchRegions.every((r) => typeof r.label === 'string' && devSrc.includes(`branch("${r.label}"`)), `labels=${JSON.stringify(devSk.branchRegions.map((r) => r.label))}`)

  // ② 写点 → region/arm 归属（静态映射；I10 绑定结果经 callSiteId 反查归属）
  const siteRegion = new Map()
  for (const r of devSk.branchRegions) {
    for (const arm of r.arms) for (const id of arm.callSiteIds) siteRegion.set(id, `${r.branchId}:${arm.armId}:${arm.armSeq}`)
  }
  const attributionOf = (id) => siteRegion.get(id) ?? ''
  const wantAttribution = { 1: '', 2: '', 3: 'branch-1:body:1', 4: 'branch-2:body:1', 5: 'branch-2:body:1', 6: 'branch-3:body:1', 7: '', 8: '', 9: '' }
  const gotAttribution = Object.fromEntries(devSk.callSites.map((s) => [s.callSiteId, attributionOf(s.callSiteId)]))
  obs('b16.dev.writepoint-region-attribution', JSON.stringify(gotAttribution) === JSON.stringify(wantAttribution), `attribution=${JSON.stringify(gotAttribution)}`)
  // I10 绑定与归属正交：绑定结果反查归属（绑定本身由 ② 段 9/9 断言；此处断言绑定 id 的归属非空判读路径）
  const devBinder = createCallSiteBinder(devSk)
  const smokeFix = devSk.callSites.find((s) => (s.patternSegments ?? []).includes('dmg-smoke-fix-r'))
  const boundSmoke = devBinder.bind({ phase: smokeFix.phase ?? '', phaseOccurrenceIndex: 0, stepName: 'dmg-smoke-fix-r1' })
  obs('b16.dev.branch-writepoint-binding-unchanged', boundSmoke === 3 && attributionOf(boundSmoke) === 'branch-1:body:1', `bind=${String(boundSmoke)} attribution=${attributionOf(boundSmoke)}`)

  // ③ callerPhases/phase 不被 region 覆盖（callSite 无 region 字段泄漏；helper 转发点保持原状）
  const siteFieldLeak = devSk.callSites.some((s) => 'branchId' in s || 'armId' in s || 'regionOf' in s)
  obs('b16.dev.no-region-fields-on-callsites', siteFieldLeak === false, 'callSite 零 region 字段（region 归属只经 branchRegions 静态映射）')

  // ④ zcode 与 pi 产物声明拓扑一致（zcode 壳 shim 经 TS 剥离后同骨架提取）
  const dwfSrc = readFileSync(join(WF_DIR, 'dev-merge-gates.dwf.ts'), 'utf8')
  const dwfJs = ts.transpileModule(dwfSrc, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  const zcSk = parseCallSiteSkeleton(dwfJs)
  obs('b16.zcode.parsed', zcSk.parsed === true, `parseError=${zcSk.parseError ?? '-'}`)
  obs('b16.zcode.topology-identical', regionShape(zcSk) === regionShape(devSk) && zcSk.callSites.length === devSk.callSites.length,
    `zcodeRegions=${JSON.stringify((zcSk.branchRegions ?? []).map((r) => r.label))} piRegions=${JSON.stringify(devSk.branchRegions.map((r) => r.label))}`)

  // ⑤ pr/merge 无声明产物：全部写点 region 归属为空（24/24 总数不增不减由 ② 段承载）
  for (const name of ['pr-lifecycle.js', 'merge.js']) {
    const sk = parseCallSiteSkeleton(readFileSync(join(WF_DIR, name), 'utf8'))
    obs(`b16.${name.split('.')[0]}.zero-regions`, (sk.branchRegions ?? []).length === 0, `regions=${(sk.branchRegions ?? []).length}`)
  }
}

process.exit(finish('B16_PASS'))
