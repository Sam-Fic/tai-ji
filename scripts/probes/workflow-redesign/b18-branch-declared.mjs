#!/usr/bin/env node
/**
 * B18 探针 A（branch 声明式五正例 + 运行证据，判定值 B18_DECLARED_PASS）。
 *
 * 五份合成脚本全部显式 `await branch(label, fn)`（acceptance B18 ①——不用裸 if/else 或
 * 真实脚本推断命中冒充正例）。每个正例断言：
 * ② 开跑前零 step 的首帧冻结源码 AST 得到完整声明图（region label/branchId/armId/armSeq/
 *    callSiteIds/entry/join）；运行后只经真实 I10 的 callSiteId→region/arm 映射断言已走臂
 *    实线（taken）、未走臂灰色候选、join 证据正确；journal 事件类型严格 9 类、零 branch.*、
 *    Worker IPC 词表仍 7 条（静态断言 worker-host 消息类型）且 I10 不被反向改写
 *    （branch 包裹版 vs 剥离孪生版 binding 逐名一致）。
 *
 * 运行：node scripts/probes/workflow-redesign/b18-branch-declared.mjs
 * 通过判据：exit 0 且输出含 B18_DECLARED_PASS。
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  registerTsHook, repo,
  makeFakePorts,
  journalPathOf, readEvents, waitForEvent,
  obs, fact, finish,
} from './b37-lib.mjs'
import {
  importProbeModules,
  JOURNAL_EVENT_TYPES, canvasInputOfJournal, siteRegionMap,
} from './b18-lib.mjs'

const LABEL = 'B18-DECLARED'
registerTsHook()

const M = await importProbeModules()
const { Workflow2Engine, parseCallSiteSkeleton, reduce, readJournalEvents, deriveWorkflowCanvas, deriveCanvasEdges } = M

// ── IPC 词表静态断言（api.md §5：Worker↔Host 7 条；branch 原语零新消息）────────────
{
  const hostSrc = readFileSync(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'sandbox', 'worker-host.ts'), 'utf8')
  const ipcTypes = ['step-call', 'phase', 'log', 'return', 'error', 'step-result', 'abort']
  const present = ipcTypes.filter((t) => hostSrc.includes(`type: "${t}"`) || hostSrc.includes(`"${t}"`))
  obs('ipc.seven-types', present.length === 7, `present=${JSON.stringify(present)}`)
  obs('ipc.zero-branch-message', !/branch/i.test(hostSrc), `worker-host 含 branch 字样=零（原语只在 builder 直通）`)
}

/** 最小 @pi-meta 声明式脚本（name/description/phases 头 + 派发体）。 */
function meta(name, phases, body) {
  return `/* @pi-meta
name: ${name}
description: b18 declared probe ${name}
phases:
${phases.map((p) => `  - ${p}`).join('\n')}
parameters:
  type: object
  properties: {}
*/
${body}
`
}

// ── 五正例脚本（全部显式声明）─────────────────────────────────────────────────
const CASE_C37 = meta('b18-c37-fork', ['Review'], [
  'phase("Review");',
  'await agent({ name: "review-plan", prompt: "p" });',
  'await branch("审查并发声明", async () => {',
  '  await Promise.all([',
  '    agent({ name: "business-logic", prompt: "p" }),',
  '    agent({ name: "test-architecture", prompt: "p" }),',
  '  ]);',
  '});',
  'await agent({ name: "post-fork", prompt: "p" });',
].join('\n'))

const CASE_C38 = meta('b18-c38-join', ['branch-review', 'aggregate'], [
  'phase("branch-review");',
  'await branch("并发审查汇聚声明", async () => {',
  '  await Promise.all([',
  '    agent({ name: "reviewer-code", prompt: "p" }),',
  '    agent({ name: "reviewer-test", prompt: "p" }),',
  '  ]);',
  '});',
  'phase("聚合裁决");',
  'await agent({ name: "dmg-aggregator", prompt: "p" });',
].join('\n'))

const CASE_C42 = meta('b18-c42-diamond', ['gates', 'review'], [
  'phase("gates");',
  'const failed = true;',
  'await agent({ name: "quality-gates", prompt: "p" });',
  'await branch("质量门菱形声明", async () => {',
  '  if (failed) {',
  '    await agent({ name: "dmg-smoke-fix", prompt: "p" });',
  '  } else {',
  '    await agent({ name: "dmg-changeset-draft", prompt: "p" });',
  '  }',
  '});',
  'phase("review");',
  'await agent({ name: "branch-review", prompt: "p" });',
].join('\n'))

const CASE_C43 = meta('b18-c43-sequential', ['aggregate', 'fix'], [
  'phase("aggregate");',
  'const invalid = true;',
  'const envBroken = true;',
  'await agent({ name: "aggregate", prompt: "p" });',
  'await branch("聚合校验声明", async () => {',
  '  if (invalid) {',
  '    await agent({ name: "aggregate-retry", prompt: "p" });',
  '  } else {',
  '    await agent({ name: "aggregate-valid", prompt: "p" });',
  '  }',
  '});',
  'await agent({ name: "fix-dispatch", prompt: "p" });',
  'await branch("环境修复声明", async () => {',
  '  if (envBroken) {',
  '    await agent({ name: "commit-env-fix", prompt: "p" });',
  '  } else {',
  '    await agent({ name: "commit-content-fix", prompt: "p" });',
  '  }',
  '});',
  'phase("fix");',
  'await agent({ name: "verify-build", prompt: "p" });',
].join('\n'))

const CASE_C50 = meta('b18-c50-loopwrap', ['Review', 'Fix'], [
  'await branch("跨轮汇聚声明", async () => {',
  '  for (let round = 1; round <= 2; round++) {',
  '    phase("Review");',
  '    await Promise.all([',
  '      agent({ name: "reviewer-a-r" + round, prompt: "p" }),',
  '      agent({ name: "reviewer-b-r" + round, prompt: "p" }),',
  '    ]);',
  '  }',
  '});',
  'phase("Fix");',
  'await agent({ name: "final-fix", prompt: "p" });',
].join('\n'))

/** c37 的剥离孪生（branch 包裹 → 裸块，业务派发面逐字相同）——I10 不被反向改写的对照组。 */
const CASE_C37_TWIN = meta('b18-c37-fork-twin', ['Review'], [
  'phase("Review");',
  'await agent({ name: "review-plan", prompt: "p" });',
  '{',
  '  await Promise.all([',
  '    agent({ name: "business-logic", prompt: "p" }),',
  '    agent({ name: "test-architecture", prompt: "p" }),',
  '  ]);',
  '}',
  'await agent({ name: "post-fork", prompt: "p" });',
].join('\n'))

// ── 通用运行器（引擎真机台架：real Worker + 真 journal；fake 只在宿主端口边界）──────
async function runScript(scriptSource, label) {
  const tmp = mkdtempSync(join(tmpdir(), `wf2-b18-${label}-`))
  const dataDir = join(tmp, 'data')
  const scriptDir = join(tmp, 'scripts')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(scriptDir, { recursive: true })
  const prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  const rootSessionId = `b18-${label.toLowerCase()}`
  const scriptPath = join(scriptDir, `${label}.js`)
  writeFileSync(scriptPath, scriptSource)
  try {
    const { ports, dispatchLog } = makeFakePorts({})
    const engine = new Workflow2Engine(ports)
    const started = await engine.startRun({ rootSessionId, scriptPath, args: {} })
    const journalPath = journalPathOf({ dataDir, rootSessionId }, started.runId)
    const settled = await waitForEvent(journalPath, (e) => e.type === 'run.settled', 30000)
    const events = readEvents(journalPath) ?? []
    return { tmp, journalPath, events, settled, dispatchLog, view: reduce(events) }
  } finally {
    if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
  }
}

function cleanup(run) {
  rmSync(run.tmp, { recursive: true, force: true })
}

/** journal 词表封闭断言（严格 9 类、零 branch.*）。 */
function assertJournalClean(run, tag) {
  const types = [...new Set(run.events.map((e) => e.type))]
  const unknown = types.filter((t) => !JOURNAL_EVENT_TYPES.includes(t))
  obs(`${tag}.journal-nine-types-closed`, unknown.length === 0, `types=${JSON.stringify(types.sort())} unknown=${JSON.stringify(unknown)}`)
  obs(`${tag}.journal-zero-branch-events`, run.events.every((e) => !String(e.type).startsWith('branch.')), `zero branch.* 事件`)
}

/** 事件类型展开（含 step.started 细节）。 */
function bindingsOf(run) {
  const map = new Map()
  for (const e of run.events) {
    if (e.type === 'step.started') map.set(e.stepIndex, { name: e.name, callSiteId: e.callSiteId })
  }
  return map
}

// ── 各正例断言体 ────────────────────────────────────────────────────────────────
function assertPrerunDeclarationGraph(skeleton, tag, expect) {
  obs(`${tag}.prerun-region-count`, skeleton.branchRegions.length === expect.regions, `regions=${JSON.stringify(skeleton.branchRegions.map((r) => r.label))}`)
  const byLabel = new Map(skeleton.branchRegions.map((r) => [r.label, r]))
  for (const want of expect.declarations) {
    const region = byLabel.get(want.label)
    if (region === undefined) {
      obs(`${tag}.region[${want.label}]`, false, '声明缺失')
      continue
    }
    const armShape = region.arms.map((a) => [a.armId, a.armSeq, a.callSiteIds])
    obs(`${tag}.region[${want.label}].arms`, JSON.stringify(armShape) === JSON.stringify(want.arms), `arms=${JSON.stringify(armShape)}`)
    obs(`${tag}.region[${want.label}].entry`, region.entrySiteId === want.entry, `entry=${String(region.entrySiteId)} want=${String(want.entry)}`)
    obs(`${tag}.region[${want.label}].join`, region.joinSiteId === want.join, `join=${String(region.joinSiteId)} want=${String(want.join)}`)
    obs(`${tag}.region[${want.label}].loopNest-zero`, region.loopNest === 0, `loopNest=${String(region.loopNest)}`)
  }
}

function assertRunEvidence(tag, run, skeleton, expect) {
  assertJournalClean(run, tag)
  const settledOk = run.settled !== undefined && run.settled.outcome === 'done'
  obs(`${tag}.run-succeeded`, settledOk, `outcome=${String(run.settled?.outcome)}`)
  const bindings = bindingsOf(run)
  const nameToSite = new Map([...bindings.values()].map((b) => [b.name, b.callSiteId]))
  obs(`${tag}.dispatch-count`, bindings.size === expect.dispatchCount, `dispatched=${bindings.size} want=${expect.dispatchCount}`)
  for (const [name, wantSite] of Object.entries(expect.nameToSite)) {
    obs(`${tag}.bind[${name}]`, nameToSite.get(name) === wantSite, `callSiteId=${String(nameToSite.get(name))} want=${String(wantSite)}`)
  }
  // I10 → region/arm 静态映射：已走臂 = 臂内点有绑定实例
  const siteMap = siteRegionMap(skeleton)
  const takenArms = new Set(
    [...nameToSite.values()]
      .map((id) => siteMap.get(id))
      .filter((hit) => hit !== undefined)
      .map((hit) => `${hit.branchId}:${hit.armId}`),
  )
  obs(`${tag}.taken-arms`, JSON.stringify([...takenArms].sort()) === JSON.stringify([...expect.takenArms].sort()), `taken=${JSON.stringify([...takenArms].sort())} want=${JSON.stringify([...expect.takenArms].sort())}`)
  // 未走臂点零实例（候选态的构造性依据）
  for (const want of expect.untakenArms) {
    const [branchLabel, armId] = want.split('::')
    const region = skeleton.branchRegions.find((r) => r.label === branchLabel)
    const arm = region?.arms.find((a) => a.armId === armId)
    const untaken = (arm?.callSiteIds ?? []).every((id) => ![...nameToSite.values()].includes(id))
    obs(`${tag}.untaken[${branchLabel}/${armId}]`, untaken === true, `armSites=${JSON.stringify(arm?.callSiteIds)}`)
  }
  // join 证据：join 点已绑定（声明汇聚点有真实实例）
  if (expect.joinBoundName !== undefined) {
    const joinRegion = skeleton.branchRegions.find((r) => r.joinSiteId !== undefined && r.label === expect.joinRegion)
    obs(`${tag}.join-evidence[${expect.joinRegion}]`, joinRegion !== undefined && nameToSite.get(expect.joinBoundName) === joinRegion.joinSiteId, `bind=${String(nameToSite.get(expect.joinBoundName))} joinSite=${String(joinRegion?.joinSiteId)}`)
  }
}

function assertCanvasDerivation(tag, run, skeleton, expect) {
  const { canvas } = canvasInputOfJournal(M, run.events, skeleton)
  obs(`${tag}.canvas-region-views`, canvas.branchRegions.length === expect.regions, `views=${canvas.branchRegions.length}`)
  const viewByLabel = new Map(canvas.branchRegions.map((r) => [r.label, r]))
  for (const [label, want] of Object.entries(expect.armTaken)) {
    const view = viewByLabel.get(label)
    const shape = JSON.stringify((view?.arms ?? []).map((a) => [a.armId, a.taken, a.takenCycles]))
    obs(`${tag}.arm-view[${label}]`, shape === JSON.stringify(want), `arms=${shape}`)
  }
  const derivation = deriveCanvasEdges(canvas)
  const declared = derivation.edges.filter((e) => e.declaration !== undefined)
  const byRole = { fork: 0, arm: 0, join: 0 }
  for (const e of declared) byRole[e.declaration.role] += 1
  obs(`${tag}.declared-edge-count`, declared.length === expect.declaredEdges, `byRole=${JSON.stringify(byRole)} want=${expect.declaredEdges}`)
  const takenEdges = declared.filter((e) => e.declaration.taken)
  const candidateEdges = declared.filter((e) => !e.declaration.taken)
  obs(`${tag}.taken-solid`, takenEdges.every((e) => !e.dashed && !e.structure), `takenEdges=${takenEdges.length}`)
  obs(`${tag}.candidate-gray-dashed`, candidateEdges.every((e) => e.dashed && !e.structure), `candidateEdges=${candidateEdges.length}`)
  obs(`${tag}.candidate-count`, candidateEdges.length === expect.candidateEdges, `candidate=${candidateEdges.length} want=${expect.candidateEdges}`)
  return { canvas, derivation }
}

// ── 执行五正例 ────────────────────────────────────────────────────────────────
{
  // ── case 37：声明内 Promise.all 两臂 1→2 分叉 ──
  const run = await runScript(CASE_C37, 'c37')
  const sk = parseCallSiteSkeleton(CASE_C37)
  obs('c37.sites', sk.callSites.length === 4, `sites=${sk.callSites.length}`)
  assertPrerunDeclarationGraph(sk, 'c37', {
    regions: 1,
    declarations: [{ label: '审查并发声明', arms: [['arm-1', 1, [2]], ['arm-2', 2, [3]]], entry: 1, join: 4 }],
  })
  assertRunEvidence('c37', run, sk, {
    dispatchCount: 4,
    nameToSite: { 'review-plan': 1, 'business-logic': 2, 'test-architecture': 3, 'post-fork': 4 },
    takenArms: ['branch-1:arm-1', 'branch-1:arm-2'],
    untakenArms: [],
  })
  assertCanvasDerivation('c37', run, sk, {
    regions: 1,
    armTaken: { 审查并发声明: [['arm-1', true, [1]], ['arm-2', true, [1]]] },
    declaredEdges: 4,
    candidateEdges: 0,
  })
  fact('c37.journal-events', run.events.length)
  cleanup(run)
}
{
  // ── case 38：同类声明 + region 后 joinSiteId，2→1 汇聚 ──
  const run = await runScript(CASE_C38, 'c38')
  const sk = parseCallSiteSkeleton(CASE_C38)
  obs('c38.sites', sk.callSites.length === 3, `sites=${sk.callSites.length}`)
  assertPrerunDeclarationGraph(sk, 'c38', {
    regions: 1,
    declarations: [{ label: '并发审查汇聚声明', arms: [['arm-1', 1, [1]], ['arm-2', 2, [2]]], entry: undefined, join: 3 }],
  })
  assertRunEvidence('c38', run, sk, {
    dispatchCount: 3,
    nameToSite: { 'reviewer-code': 1, 'reviewer-test': 2, 'dmg-aggregator': 3 },
    takenArms: ['branch-1:arm-1', 'branch-1:arm-2'],
    untakenArms: [],
    joinRegion: '并发审查汇聚声明',
    joinBoundName: 'dmg-aggregator',
  })
  assertCanvasDerivation('c38', run, sk, {
    regions: 1,
    armTaken: { 并发审查汇聚声明: [['arm-1', true, [1]], ['arm-2', true, [1]]] },
    declaredEdges: 2,
    candidateEdges: 0,
  })
  cleanup(run)
}
{
  // ── case 42：声明内 if/else 菱形——then 走、else 候选 ──
  const run = await runScript(CASE_C42, 'c42')
  const sk = parseCallSiteSkeleton(CASE_C42)
  obs('c42.sites', sk.callSites.length === 4, `sites=${sk.callSites.length}`)
  assertPrerunDeclarationGraph(sk, 'c42', {
    regions: 1,
    declarations: [{ label: '质量门菱形声明', arms: [['then', 1, [2]], ['else', 2, [3]]], entry: 1, join: 4 }],
  })
  assertRunEvidence('c42', run, sk, {
    dispatchCount: 3,
    nameToSite: { 'quality-gates': 1, 'dmg-smoke-fix': 2, 'branch-review': 4 },
    takenArms: ['branch-1:then'],
    untakenArms: ['质量门菱形声明::else'],
  })
  const { derivation } = assertCanvasDerivation('c42', run, sk, {
    regions: 1,
    armTaken: { 质量门菱形声明: [['then', true, [1]], ['else', false, []]] },
    declaredEdges: 4,
    candidateEdges: 2,
  })
  // 菱形形态：fork 入口边 ×2（已走 + 候选）、join 汇聚边 ×2（已走 + 候选）
  obs('c42.diamond-shape', derivation.edges.filter((e) => e.declaration?.role === 'fork').length === 2
    && derivation.edges.filter((e) => e.declaration?.role === 'join').length === 2, 'fork=2 join=2')
  cleanup(run)
}
{
  // ── case 43：两个顺序声明 region 连续菱形；前一 join = 后一 entry ──
  const run = await runScript(CASE_C43, 'c43')
  const sk = parseCallSiteSkeleton(CASE_C43)
  obs('c43.sites', sk.callSites.length === 7, `sites=${sk.callSites.length}`)
  assertPrerunDeclarationGraph(sk, 'c43', {
    regions: 2,
    declarations: [
      { label: '聚合校验声明', arms: [['then', 1, [2]], ['else', 2, [3]]], entry: 1, join: 4 },
      { label: '环境修复声明', arms: [['then', 1, [5]], ['else', 2, [6]]], entry: 4, join: 7 },
    ],
  })
  obs('c43.region-ids', sk.branchRegions.map((r) => r.branchId).join(',') === 'branch-1,branch-2', `ids=${JSON.stringify(sk.branchRegions.map((r) => r.branchId))}`)
  assertRunEvidence('c43', run, sk, {
    dispatchCount: 5,
    nameToSite: { aggregate: 1, 'aggregate-retry': 2, 'fix-dispatch': 4, 'commit-env-fix': 5, 'verify-build': 7 },
    takenArms: ['branch-1:then', 'branch-2:then'],
    untakenArms: ['聚合校验声明::else', '环境修复声明::else'],
  })
  assertCanvasDerivation('c43', run, sk, {
    regions: 2,
    armTaken: {
      聚合校验声明: [['then', true, [1]], ['else', false, []]],
      环境修复声明: [['then', true, [1]], ['else', false, []]],
    },
    declaredEdges: 8,
    candidateEdges: 4,
  })
  cleanup(run)
}
{
  // ── case 50：词法上位于循环外、包裹完整循环的 branch → 跨泳道多入边；零跨迭代拼接 ──
  const run = await runScript(CASE_C50, 'c50')
  const sk = parseCallSiteSkeleton(CASE_C50)
  obs('c50.sites', sk.callSites.length === 3, `sites=${sk.callSites.length}`)
  const region = sk.branchRegions[0]
  const memberLoopNests = sk.callSites.filter((s) => s.callSiteId === 1 || s.callSiteId === 2).map((s) => s.loopNest)
  obs('c50.transparent-loop-members', JSON.stringify(memberLoopNests) === JSON.stringify([1, 1]) && region?.loopNest === 0, `memberLoopNest=${JSON.stringify(memberLoopNests)} regionLoopNest=${String(region?.loopNest)}`)
  assertPrerunDeclarationGraph(sk, 'c50', {
    regions: 1,
    declarations: [{ label: '跨轮汇聚声明', arms: [['arm-1', 1, [1]], ['arm-2', 2, [2]]], entry: undefined, join: 3 }],
  })
  assertRunEvidence('c50', run, sk, {
    dispatchCount: 5,
    nameToSite: { 'reviewer-a-r1': 1, 'reviewer-b-r1': 2, 'reviewer-a-r2': 1, 'reviewer-b-r2': 2, 'final-fix': 3 },
    takenArms: ['branch-1:arm-1', 'branch-1:arm-2'],
    untakenArms: [],
    joinRegion: '跨轮汇聚声明',
    joinBoundName: 'final-fix',
  })
  const { canvas } = assertCanvasDerivation('c50', run, sk, {
    regions: 1,
    armTaken: { 跨轮汇聚声明: [['arm-1', true, [1, 2]], ['arm-2', true, [1, 2]]] },
    declaredEdges: 2,
    candidateEdges: 0,
  })
  // 跨泳道证据：两轮臂实例都在（cycle1 2 个 + cycle2 2 个）、join 卡在 cycle2 的 Fix 列
  const cycle1Instances = canvas.cycles[0]?.columns.flatMap((c) => c.cards.flatMap((card) => card.instances.map((i) => i.stepIndex))) ?? []
  const cycle2Instances = canvas.cycles[1]?.columns.flatMap((c) => c.cards.flatMap((card) => card.instances.map((i) => i.stepIndex))) ?? []
  obs('c50.cross-lane-instances', cycle1Instances.length === 2 && cycle2Instances.length === 3, `cycle1=${JSON.stringify(cycle1Instances)} cycle2=${JSON.stringify(cycle2Instances)}`)
  cleanup(run)
}
{
  // ── I10 不被反向改写：branch 包裹版 vs 剥离孪生版 binding 逐名一致 ──
  const wrapped = await runScript(CASE_C37, 'c37w')
  const twin = await runScript(CASE_C37_TWIN, 'c37t')
  const wrappedSk = parseCallSiteSkeleton(CASE_C37)
  const twinSk = parseCallSiteSkeleton(CASE_C37_TWIN)
  obs('twin.zero-regions', twinSk.branchRegions.length === 0, `twinRegions=${twinSk.branchRegions.length}`)
  const shapeOf = (sk) => JSON.stringify(sk.callSites.map((s) => `${s.callSiteId}:${s.nameExpr}:${s.matchKind}`))
  obs('twin.callsite-order-identical', shapeOf(wrappedSk) === shapeOf(twinSk), '调用点赋序与字段逐字一致')
  const bindKey = (run) => JSON.stringify([...bindingsOf(run).values()].map((b) => `${b.name}:${b.callSiteId}`).sort())
  obs('i10.not-rewritten', bindKey(wrapped) === bindKey(twin), `wrapped=${bindKey(wrapped)} twin=${bindKey(twin)}`)
  cleanup(wrapped)
  cleanup(twin)
}

process.exit(finish('B18_DECLARED_PASS'))
