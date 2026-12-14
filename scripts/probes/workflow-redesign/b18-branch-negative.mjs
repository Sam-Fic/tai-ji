#!/usr/bin/env node
/**
 * B18 探针 B（回退负例组，判定值 B18_NEGATIVE_PASS）。
 *
 * 负例逐项断言（acceptance B18 ③）：
 * 1. 未声明裸 if/else 与裸 Promise.all → 零 region 线性回退；
 * 2. 声明内无可识别结构 → 单 body 臂标签化线性段；
 * 3. 局部 branch 遮蔽 → 跳过对应子树且不伪造声明；
 * 4. 变量或含插值模板串的动态 label → 零 region 线性回退且不报错；
 * 5. 跨循环迭代边界拼接声明 → 零 region 线性回退且回调仍正常执行（引擎真机：派发发生、
 *    run.settled done、journal 词表封闭）；
 * 6. case 45/46/48 保持不连线/循环分支/多后继回边规则（派生层回归）。
 *
 * 运行：node scripts/probes/workflow-redesign/b18-branch-negative.mjs
 * 通过判据：exit 0 且输出含 B18_NEGATIVE_PASS。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  registerTsHook, repo,
  makeFakePorts,
  journalPathOf, readEvents, waitForEvent,
  obs, fact, finish,
} from './b37-lib.mjs'
import { importProbeModules } from './b18-lib.mjs'

registerTsHook()
const M = await importProbeModules()
const { Workflow2Engine, parseCallSiteSkeleton, reduce, deriveWorkflowCanvas, deriveCanvasEdges } = M

/** 骨架 + 派生的纯静态快照（regions 数 + 声明边数 + 前向边数）。 */
function staticShape(source) {
  const sk = parseCallSiteSkeleton(source)
  const canvas = deriveWorkflowCanvas({
    skeleton: {
      parsed: sk.parsed,
      ...(sk.parseError !== undefined ? { parseError: sk.parseError } : {}),
      phases: sk.phases,
      declaredPhases: sk.declaredPhases,
      callSites: sk.callSites.map((s) => ({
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
      branchRegions: (sk.branchRegions ?? []).map((r) => ({
        branchId: r.branchId,
        label: r.label,
        phase: r.phase,
        loopNest: r.loopNest,
        arms: r.arms.map((a) => ({ armId: a.armId, armSeq: a.armSeq, callSiteIds: [...a.callSiteIds] })),
      })),
    },
    phaseOccurrences: [],
    steps: [],
  })
  const derivation = deriveCanvasEdges(canvas)
  return {
    sk,
    canvas,
    regions: sk.branchRegions.length,
    declaredEdges: derivation.edges.filter((e) => e.declaration !== undefined).length,
    forwardEdges: derivation.edges.filter((e) => e.kind === 'forward' && e.declaration === undefined).length,
    backEdges: derivation.edges.filter((e) => e.kind === 'back' || e.kind === 'self').length,
    dashedEdges: derivation.edges.filter((e) => e.dashed).length,
  }
}

// ── 负例 1：未声明裸 if/else 与裸 Promise.all → 零 region 线性回退 ────────────────
{
  const src = [
    'phase("run");',
    'const flag = true;',
    'await agent({ name: "a", prompt: "p" });',
    'if (flag) {',
    '  await agent({ name: "b", prompt: "p" });',
    '} else {',
    '  await agent({ name: "c", prompt: "p" });',
    '}',
    'await Promise.all([',
    '  agent({ name: "d", prompt: "p" }),',
    '  agent({ name: "e", prompt: "p" }),',
    ']);',
  ].join('\n')
  const shape = staticShape(src)
  obs('n1.bare-zero-region', shape.regions === 0, `regions=${shape.regions}`)
  obs('n1.bare-linear-fallback', shape.declaredEdges === 0 && shape.sk.parsed === true, `declaredEdges=${shape.declaredEdges} parsed=${String(shape.sk.parsed)}`)
  obs('n1.bare-chain-edges', shape.forwardEdges === 4, `chainEdges=${shape.forwardEdges}（a→b→c→d→e 相邻 4 条）`)
}

// ── 负例 2：声明内无可识别结构 → 单 body 臂标签化线性段 ────────────────────────────
{
  const src = [
    'await branch("body降级声明", async () => {',
    '  const a = await agent({ name: "b1", prompt: "p" });',
    '  const b = await agent({ name: "b2", prompt: "p" });',
    '});',
  ].join('\n')
  const shape = staticShape(src)
  obs('n2.body-single-arm', shape.regions === 1 && shape.sk.branchRegions[0]?.arms.length === 1 && shape.sk.branchRegions[0]?.arms[0]?.armId === 'body', `arms=${JSON.stringify(shape.sk.branchRegions[0]?.arms)}`)
  obs('n2.body-arm-seq-1', shape.sk.branchRegions[0]?.arms[0]?.armSeq === 1, `armSeq=${String(shape.sk.branchRegions[0]?.arms[0]?.armSeq)}`)
  obs('n2.body-no-fork-edges', shape.declaredEdges === 0, `declaredEdges=${shape.declaredEdges}（body 臂只加标签不制造分叉）`)
  obs('n2.body-diagnostic-token', String(shape.sk.branchRegions[0]?.unsupportedReason ?? '').includes('body-fallback'), `reason=${String(shape.sk.branchRegions[0]?.unsupportedReason)}`)
}

// ── 负例 3：局部 branch 遮蔽 → 跳过对应子树且不伪造声明 ───────────────────────────
{
  const src = [
    'async function helper(branch) {',
    '  await branch("遮蔽声明", async () => {',
    '    await agent({ name: "s1", prompt: "p" });',
    '  });',
    '}',
    'await branch("真声明", async () => {',
    '  if (x) {',
    '    await agent({ name: "t1", prompt: "p" });',
    '  } else {',
    '    await agent({ name: "t2", prompt: "p" });',
    '  }',
    '});',
  ].join('\n')
  const shape = staticShape(src)
  obs('n3.shadowed-subtree-skipped', shape.sk.callSites.length === 3, `sites=${shape.sk.callSites.length}（遮蔽子树的调用点仍入骨架，只是不产声明）`)
  obs('n3.only-real-declaration', shape.regions === 1 && shape.sk.branchRegions[0]?.label === '真声明', `regions=${JSON.stringify(shape.sk.branchRegions.map((r) => r.label))}`)
  obs('n3.no-fabricated-region', shape.sk.branchRegions.every((r) => r.label !== '遮蔽声明'), '遮蔽声明未被伪造')
  // 参数遮蔽之外的 let 重声明（包裹形态——非直通 shim，语义已变，遮蔽子树回退线性）
  const src2 = [
    'if (cond) {',
    '  let branch = (label, fn) => { log(label); return fn(); };',
    '  await branch("局部重声明", async () => {',
    '    await agent({ name: "l1", prompt: "p" });',
    '  });',
    '}',
    'await branch("顶层真声明", async () => {',
    '  await agent({ name: "l2", prompt: "p" });',
    '});',
  ].join('\n')
  const shape2 = staticShape(src2)
  obs('n3.local-redeclare-skipped', shape2.regions === 1 && shape2.sk.branchRegions[0]?.label === '顶层真声明', `regions=${JSON.stringify(shape2.sk.branchRegions.map((r) => r.label))}`)
  // 直通 shim 形态（zcode 壳级承载，裁决 ②）是原语本体：声明它的子树照常提取
  const src3 = [
    'const branch = (label, fn) => fn();',
    'await branch("shim 等价声明", async () => {',
    '  await Promise.all([',
    '    agent({ name: "shim-a", prompt: "p" }),',
    '    agent({ name: "shim-b", prompt: "p" }),',
    '  ]);',
    '});',
  ].join('\n')
  const shape3 = staticShape(src3)
  obs('n3.passthrough-shim-extracts', shape3.regions === 1 && shape3.sk.branchRegions[0]?.label === 'shim 等价声明'
    && shape3.sk.branchRegions[0]?.arms.map((a) => a.armId).join(',') === 'arm-1,arm-2', `regions=${JSON.stringify(shape3.sk.branchRegions.map((r) => r.label))}`)
}

// ── 负例 4：动态 label（变量 / 含插值模板串）→ 零 region 且不报错 ───────────────────
{
  const src = [
    'const lbl = "dynamic";',
    'await branch(lbl, async () => {',
    '  await agent({ name: "d1", prompt: "p" });',
    '});',
    'await branch(`tag-${round}`, async () => {',
    '  await agent({ name: "d2", prompt: "p" });',
    '});',
    'await branch(42, async () => {',
    '  await agent({ name: "d3", prompt: "p" });',
    '});',
  ].join('\n')
  const shape = staticShape(src)
  obs('n4.dynamic-label-zero-region', shape.regions === 0, `regions=${shape.regions}`)
  obs('n4.no-error-parsed', shape.sk.parsed === true, `parsed=${String(shape.sk.parsed)} parseError=${String(shape.sk.parseError)}`)
  obs('n4.sites-intact', shape.sk.callSites.length === 3, `sites=${shape.sk.callSites.length}`)
}

// ── 负例 5：跨循环迭代边界拼接声明 → 零 region + 引擎真机回调仍正常执行 ─────────────
{
  const src = [
    '/* @pi-meta',
    'name: b18-n5-loop-internal',
    'description: branch declared inside loop body (cross-iteration) falls back to linear',
    'phases:',
    '  - run',
    'parameters:',
    '  type: object',
    '  properties: {}',
    '*/',
    'phase("run");',
    'for (const item of ["x", "y"]) {',
    '  await branch("循环内声明", async () => {',
    '    if (item === "x") {',
    '      await agent({ name: "loop-fix-x", prompt: "p" });',
    '    } else {',
    '      await agent({ name: "loop-fix-y", prompt: "p" });',
    '    }',
    '  });',
    '}',
    'await agent({ name: "after-loop", prompt: "p" });',
  ].join('\n')
  const shape = staticShape(src)
  obs('n5.loop-internal-zero-region', shape.regions === 0, `regions=${shape.regions}（跨迭代边界声明按线性回退）`)
  obs('n5.sites-keep-own-loopnest', JSON.stringify(shape.sk.callSites.map((s) => s.loopNest)) === JSON.stringify([1, 1, 0]), `loopNests=${JSON.stringify(shape.sk.callSites.map((s) => s.loopNest))}`)

  // 引擎真机：声明不产 region 但回调原样执行（派发发生 + run 收敛 + journal 词表封闭）
  const tmp = mkdtempSync(join(tmpdir(), 'wf2-b18-n5-'))
  const dataDir = join(tmp, 'data')
  const scriptDir = join(tmp, 'scripts')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(scriptDir, { recursive: true })
  const prev = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  try {
    const scriptPath = join(scriptDir, 'n5.js')
    writeFileSync(scriptPath, src)
    const { ports, dispatchLog } = makeFakePorts({})
    const engine = new Workflow2Engine(ports)
    const started = await engine.startRun({ rootSessionId: 'b18-n5', scriptPath, args: {} })
    const journalPath = journalPathOf({ dataDir, rootSessionId: 'b18-n5' }, started.runId)
    const settled = await waitForEvent(journalPath, (e) => e.type === 'run.settled', 30000)
    const events = readEvents(journalPath) ?? []
    obs('n5.callback-executes', dispatchLog.length === 3, `dispatched=${JSON.stringify(dispatchLog.map((d) => d.name))} want=3（两次迭代臂各一 + after-loop）`)
    obs('n5.run-settles-done', settled?.outcome === 'done', `outcome=${String(settled?.outcome)}`)
    obs('n5.journal-closed', events.every((e) => ['run.created', 'phase.entered', 'step.started', 'step.settled', 'run.settled'].includes(e.type)), `types=${JSON.stringify([...new Set(events.map((e) => e.type))])}`)
    fact('n5.journal-events', events.length)
  } finally {
    if (prev === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prev
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 负例 6：case 45/46/48 现行规则不回归（派生层，零声明输入）───────────────────────
{
  // case 45：同一静态点跨两 phase 各一张卡（转发点）——相邻链位成弱化虚线（顺序关系非数据流），
  // 且实例经 I10 逐列归位不串列。
  const canvas45 = deriveWorkflowCanvas({
    skeleton: {
      parsed: true,
      phases: ['A', 'B'],
      declaredPhases: [],
      callSites: [
        { callSiteId: 1, nameExpr: '"shared"', matchKind: 'literal', literalValue: 'shared', phase: null, callerPhases: ['A', 'B'], loopNest: 0 },
      ],
      branchRegions: [],
    },
    phaseOccurrences: [
      { phase: 'A', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
      { phase: 'B', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 10 },
    ],
    steps: [
      { stepIndex: 0, stepName: 'shared', status: 'done', phase: 'A', phaseOccurrenceIndex: 0, callSiteId: 1, startedAtMs: 1, settledAtMs: 5, tokens: 1 },
      { stepIndex: 1, stepName: 'shared', status: 'done', phase: 'B', phaseOccurrenceIndex: 1, callSiteId: 1, startedAtMs: 11, settledAtMs: 15, tokens: 1 },
    ],
  })
  const d45 = deriveCanvasEdges(canvas45)
  const sameSite = d45.edges.find((e) => e.from === e.to || e.dashed)
  obs('case45.same-site-dashed-or-absent', d45.edges.filter((e) => e.declaration !== undefined).length === 0
    && (sameSite === undefined || sameSite.dashed), `edges=${JSON.stringify(d45.edges.map((e) => [e.kind, e.dashed]))}`)
  obs('case45.zero-declared', d45.edges.every((e) => e.declaration === undefined), '零声明派生无 declaration 边')

  // case 46：循环 × 分支——循环体内调用点 loopNest>0 标注保持；回边通道分层仍在。
  const canvas46 = deriveWorkflowCanvas({
    skeleton: {
      parsed: true,
      phases: ['A'],
      declaredPhases: [],
      callSites: [
        { callSiteId: 1, nameExpr: '"in-loop"', matchKind: 'literal', literalValue: 'in-loop', phase: 'A', callerPhases: [], loopNest: 1 },
      ],
      branchRegions: [],
    },
    phaseOccurrences: [
      { phase: 'A', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
      { phase: 'A', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 10 },
    ],
    steps: [
      { stepIndex: 0, stepName: 'in-loop', status: 'done', phase: 'A', phaseOccurrenceIndex: 0, callSiteId: 1, startedAtMs: 1, settledAtMs: 5, tokens: 1 },
      { stepIndex: 1, stepName: 'in-loop', status: 'done', phase: 'A', phaseOccurrenceIndex: 1, callSiteId: 1, startedAtMs: 11, settledAtMs: 15, tokens: 1 },
    ],
  })
  const d46 = deriveCanvasEdges(canvas46)
  // 单卡泳道回环退化为自环（case 39 路径）；lane 归属不变
  const back46 = d46.edges.find((e) => e.kind === 'back' || e.kind === 'self')
  obs('case46.back-edge-lane-preserved', back46 !== undefined && back46.lane === 1, `back=${JSON.stringify(back46?.kind)} lane=${String(back46?.lane)}`)
  obs('case46.loopnest-annotated', canvas46.cycles[0]?.columns[0]?.cards[0]?.site.loopNest === 1, '循环体内调用点 ↻ 标注保持')

  // case 48：多后继回边规则——单卡泳道回环退化为自环，末轮收敛不画回边。
  const canvas48 = deriveWorkflowCanvas({
    skeleton: {
      parsed: true,
      phases: ['A'],
      declaredPhases: [],
      callSites: [
        { callSiteId: 1, nameExpr: '"solo"', matchKind: 'literal', literalValue: 'solo', phase: 'A', callerPhases: [], loopNest: 0 },
        { callSiteId: 2, nameExpr: '"after"', matchKind: 'literal', literalValue: 'after', phase: 'A', callerPhases: [], loopNest: 0 },
      ],
      branchRegions: [],
    },
    phaseOccurrences: [
      { phase: 'A', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
      { phase: 'A', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 10 },
    ],
    steps: [
      { stepIndex: 0, stepName: 'solo', status: 'done', phase: 'A', phaseOccurrenceIndex: 0, callSiteId: 1, startedAtMs: 1, settledAtMs: 5, tokens: 1 },
      { stepIndex: 1, stepName: 'after', status: 'done', phase: 'A', phaseOccurrenceIndex: 0, callSiteId: 2, startedAtMs: 6, settledAtMs: 9, tokens: 1 },
      { stepIndex: 2, stepName: 'solo', status: 'done', phase: 'A', phaseOccurrenceIndex: 1, callSiteId: 1, startedAtMs: 11, settledAtMs: 15, tokens: 1 },
      { stepIndex: 3, stepName: 'after', status: 'done', phase: 'A', phaseOccurrenceIndex: 1, callSiteId: 2, startedAtMs: 16, settledAtMs: 19, tokens: 1 },
    ],
  })
  const d48 = deriveCanvasEdges(canvas48)
  obs('case48.back-then-converge', d48.edges.some((e) => e.kind === 'back') && d48.convergedCycleIndex === 2, `converged=${String(d48.convergedCycleIndex)} kinds=${JSON.stringify(d48.edges.map((e) => e.kind))}`)
  obs('case48.zero-declared', d48.edges.every((e) => e.declaration === undefined), '末轮收敛零声明边残留')
}

process.exit(finish('B18_NEGATIVE_PASS'))
