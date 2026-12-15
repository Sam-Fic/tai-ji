// branch 声明提取单测（api.md §4.A E32 方案 iii 的解析规则逐条落测：五正例声明形态、
// 五负例回退、遮蔽守卫、label 静态性、entry/join 同词法层级、嵌套 parentBranchId、
// 调用点归属最内层 region；callSiteId 赋序与既有 callSites/phases 保持逐字段不变）。
import { describe, expect, it } from 'vitest'

import { parseCallSiteSkeleton } from '../domain/skeleton.ts'

/** 最小声明式脚本（agent 走对象单参形态，与原生切轨产物同形）。 */
const agentCall = (name: string): string => `await agent({ name: ${JSON.stringify(name)}, prompt: "p" })`

describe('parseCallSiteSkeleton：branch 声明提取（正例）', () => {
  it('case 37 形态：声明内顶层 Promise.all 两臂 → arm-1/arm-2，entry/join 同语句列表直取', () => {
    const src = [
      'phase("Review");',
      `const plan = await agent({ name: "review-plan", prompt: "p" });`,
      'await branch("审查并发声明", async () => {',
      '  await Promise.all([',
      `    ${agentCall('business-logic')},`,
      `    ${agentCall('test-architecture')},`,
      '  ]);',
      '});',
      `await agent({ name: "after", prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.parsed).toBe(true)
    expect(sk.callSites.map((s) => s.literalValue)).toEqual(['review-plan', 'business-logic', 'test-architecture', 'after'])
    expect(sk.branchRegions).toHaveLength(1)
    const region = sk.branchRegions[0]!
    expect(region.branchId).toBe('branch-1')
    expect(region.label).toBe('审查并发声明')
    expect(region.phase).toBe('Review')
    expect(region.entrySiteId).toBe(1)
    expect(region.joinSiteId).toBe(4)
    expect(region.arms.map((a) => [a.armId, a.armSeq, a.callSiteIds])).toEqual([
      ['arm-1', 1, [2]],
      ['arm-2', 2, [3]],
    ])
  })

  it('case 38 形态：汇聚声明 region 后 joinSiteId 指向汇合点', () => {
    const src = [
      'phase("branch-review");',
      'await branch("并发审查汇聚声明", async () => {',
      '  await Promise.all([',
      `    ${agentCall('reviewer-code')},`,
      `    ${agentCall('reviewer-test')},`,
      '  ]);',
      '});',
      'phase("聚合裁决");',
      `const agg = await agent({ name: "dmg-aggregator", prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions).toHaveLength(1)
    const region = sk.branchRegions[0]!
    expect(region.joinSiteId).toBe(3)
    expect(region.arms.map((a) => a.armId)).toEqual(['arm-1', 'arm-2'])
  })

  it('case 42 形态：声明内 if/else → then/else 菱形（then/else 臂序 1/2）', () => {
    const src = [
      `await agent({ name: "quality-gates", prompt: "p" });`,
      'await branch("质量门菱形声明", async () => {',
      '  if (failed) {',
      `    ${agentCall('dmg-smoke-fix')}`,
      '  } else {',
      `    ${agentCall('dmg-changeset-draft')}`,
      '  }',
      '});',
      `await agent({ name: "branch-review", prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions).toHaveLength(1)
    const region = sk.branchRegions[0]!
    expect(region.arms.map((a) => [a.armId, a.armSeq, a.callSiteIds])).toEqual([
      ['then', 1, [2]],
      ['else', 2, [3]],
    ])
    expect(region.entrySiteId).toBe(1)
    expect(region.joinSiteId).toBe(4)
  })

  it('case 43 形态：两个顺序声明 → branch-1/branch-2，前一 join 同时是后一 entry', () => {
    const src = [
      `const agg = await agent({ name: "aggregate", prompt: "p" });`,
      'await branch("聚合校验声明", async () => {',
      '  if (invalid) {',
      `    ${agentCall('aggregate-retry')}`,
      '  } else {',
      `    ${agentCall('aggregate-valid')}`,
      '  }',
      '});',
      `const fix = await agent({ name: "fix-dispatch", prompt: "p" });`,
      'await branch("环境修复声明", async () => {',
      '  if (envBroken) {',
      `    ${agentCall('commit-env-fix')}`,
      '  } else {',
      `    ${agentCall('commit-content-fix')}`,
      '  }',
      '});',
      `await agent({ name: "verify-build", prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions.map((r) => r.branchId)).toEqual(['branch-1', 'branch-2'])
    const [r1, r2] = sk.branchRegions as [NonNullable<ReturnType<typeof parseCallSiteSkeleton>['branchRegions'][number]>, NonNullable<ReturnType<typeof parseCallSiteSkeleton>['branchRegions'][number]>]
    expect(r1.joinSiteId).toBe(4)
    expect(r2.entrySiteId).toBe(4)
    expect(r2.joinSiteId).toBe(7)
    expect(r2.arms.map((a) => a.callSiteIds)).toEqual([[5], [6]])
  })

  it('case 50 形态：声明完整词法包裹循环 → 透明进入循环体识别 Promise.all，成员 loopNest=1，join 取声明后语句', () => {
    const src = [
      'await branch("跨轮汇聚声明", async () => {',
      '  for (const round of [1, 2]) {',
      '    await Promise.all([',
      '      agent({ name: "reviewer-a-r" + round, prompt: "p" }),',
      '      agent({ name: "reviewer-b-r" + round, prompt: "p" }),',
      '    ]);',
      '  }',
      '});',
      'phase("Fix");',
      `await agent({ name: "final-fix", prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions).toHaveLength(1)
    const region = sk.branchRegions[0]!
    expect(region.arms.map((a) => [a.armId, a.armSeq])).toEqual([
      ['arm-1', 1],
      ['arm-2', 2],
    ])
    // 成员点保留自身循环深度（透明进入不覆盖成员 loopNest）
    expect(sk.callSites.filter((s) => s.callSiteId === 1).map((s) => s.loopNest)).toEqual([1])
    expect(region.joinSiteId).toBe(3)
  })

  it('无 else 独占路径 → then/bypass（bypass 臂恒空）', () => {
    const src = [
      'await branch("独占路径声明", async () => {',
      '  if (broken) {',
      `    ${agentCall('fix-it')}`,
      '  }',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions[0]?.arms.map((a) => [a.armId, a.callSiteIds])).toEqual([
      ['then', [1]],
      ['bypass', []],
    ])
  })

  it('phase()/log() 注释语句不降级结构识别（回调体与透明循环体两侧）', () => {
    const src = [
      'await branch("注释共存声明", async () => {',
      '  log("准备并发");',
      '  phase("Review");',
      '  await Promise.all([',
      `    ${agentCall('annot-arm-1')},`,
      `    ${agentCall('annot-arm-2')},`,
      '  ]);',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions[0]?.arms.map((a) => [a.armId, a.callSiteIds])).toEqual([
      ['arm-1', [1]],
      ['arm-2', [2]],
    ])
    // 循环体侧：phase + Promise.all 共存仍透明识别
    const looped = [
      'await branch("循环注释声明", async () => {',
      '  for (const r of [1, 2]) {',
      '    phase("Review");',
      '    await Promise.all([',
      `      ${agentCall('loop-arm-1')},`,
      `      ${agentCall('loop-arm-2')},`,
      '    ]);',
      '  }',
      '});',
    ].join('\n')
    const sk2 = parseCallSiteSkeleton(looped)
    expect(sk2.branchRegions[0]?.arms.map((a) => a.armId)).toEqual(['arm-1', 'arm-2'])
    expect(sk2.callSites[0]?.loopNest).toBe(1)
  })

  it('嵌套声明：内层点归内层 region，父子以 parentBranchId 连接', () => {
    const src = [
      'await branch("外层声明", async () => {',
      `  const a = await agent({ name: "outer-a", prompt: "p" });`,
      '  await branch("内层声明", async () => {',
      '    if (x) {',
      `      ${agentCall('inner-then')}`,
      '    } else {',
      `      ${agentCall('inner-else')}`,
      '    }',
      '  });',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions).toHaveLength(2)
    const outer = sk.branchRegions.find((r) => r.label === '外层声明')!
    const inner = sk.branchRegions.find((r) => r.label === '内层声明')!
    expect(inner.parentBranchId).toBe(outer.branchId)
    // 外层 body 臂只收自己的直接点（inner 点归内层 region）
    expect(outer.arms).toHaveLength(1)
    expect(outer.arms[0]?.callSiteIds).toEqual([1])
    expect(inner.arms.map((a) => a.callSiteIds)).toEqual([[2], [3]])
  })

  it('声明 region 内 phase() 只影响后续 callSite 自身 phase；callerPhases 与 region 正交', () => {
    const src = [
      'phase("gates");',
      'await branch("门后声明", async () => {',
      `  const a = await agent({ name: "in-branch", prompt: "p" });`,
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions[0]?.phase).toBe('gates')
    expect(sk.callSites[0]?.phase).toBe('gates')
  })
})

describe('parseCallSiteSkeleton：branch 提取负例（线性回退，零报错）', () => {
  it('负例 1：未声明的裸 if/else 与裸 Promise.all → 零 region', () => {
    const src = [
      `await agent({ name: "a", prompt: "p" });`,
      'if (flag) {',
      `  ${agentCall('b')}`,
      '} else {',
      `  ${agentCall('c')}`,
      '}',
      'await Promise.all([',
      `  ${agentCall('d')},`,
      `  ${agentCall('e')},`,
      ']);',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.parsed).toBe(true)
    expect(sk.callSites).toHaveLength(5)
    expect(sk.branchRegions).toEqual([])
  })

  it('负例 2：声明内无可识别结构 → 单 body 臂标签化线性段 + 诊断 token', () => {
    const src = [
      'await branch("body降级声明", async () => {',
      `  const a = await agent({ name: "b1", prompt: "p" });`,
      `  const b = await agent({ name: "b2", prompt: "p" });`,
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.branchRegions).toHaveLength(1)
    const region = sk.branchRegions[0]!
    expect(region.arms).toEqual([{ armId: 'body', armSeq: 1, callSiteIds: [1, 2] }])
    expect(region.unsupportedReason).toContain('body-fallback')
  })

  it('负例 3：局部 branch 遮蔽 → 跳过对应子树不伪造声明，同级真声明照常提取', () => {
    const src = [
      'async function helper(branch) {',
      '  await branch("遮蔽声明", async () => {',
      `    ${agentCall('shadowed-site')}`,
      '  });',
      '}',
      'await branch("真声明", async () => {',
      '  if (x) {',
      `    ${agentCall('real-then')}`,
      '  } else {',
      `    ${agentCall('real-else')}`,
      '  }',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites.map((s) => s.literalValue)).toEqual(['shadowed-site', 'real-then', 'real-else'])
    expect(sk.branchRegions).toHaveLength(1)
    expect(sk.branchRegions[0]?.label).toBe('真声明')
    expect(sk.branchRegions[0]?.arms.map((a) => a.callSiteIds)).toEqual([[2], [3]])
  })

  it('负例 4：变量 label 与含插值模板串 label → 零 region 且不报错（parsed 保持 true）', () => {
    const src = [
      'const lbl = "dynamic";',
      'await branch(lbl, async () => {',
      `  ${agentCall('d1')}`,
      '});',
      'await branch(`tag-${round}`, async () => {',
      `  ${agentCall('d2')}`,
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.parsed).toBe(true)
    expect(sk.callSites).toHaveLength(2)
    expect(sk.branchRegions).toEqual([])
  })

  it('负例 5：循环体内声明（跨迭代边界）→ 零 region 线性回退', () => {
    const src = [
      'for (const it of items) {',
      '  await branch("循环内声明", async () => {',
      '    if (bad) {',
      `      ${agentCall('in-loop-fix')}`,
      '    } else {',
      `      ${agentCall('in-loop-ok')}`,
      '    }',
      '  });',
      '}',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites).toHaveLength(2)
    expect(sk.branchRegions).toEqual([])
  })

  it('直通 shim 形态（zcode 壳级）是原语本体：不遮蔽、照常提取；包裹形态遮蔽', () => {
    // zcode 壳 const branch = (label, fn) => fn() 与沙箱第 8 形参同义（裁决 ②）
    const shim = [
      'const branch = (label, fn) => fn();',
      'await branch("shim 声明", async () => {',
      '  if (x) {',
      `    ${agentCall('s-then')}`,
      '  } else {',
      `    ${agentCall('s-else')}`,
      '  }',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(shim)
    expect(sk.branchRegions).toHaveLength(1)
    expect(sk.branchRegions[0]?.label).toBe('shim 声明')
    expect(sk.branchRegions[0]?.arms.map((a) => a.callSiteIds)).toEqual([[1], [2]])
    // 包裹形态（多一层 log）= 真实重声明 → 遮蔽子树回退线性
    const wrapping = [
      'const branch = (label, fn) => { log(label); return fn(); };',
      'await branch("包裹声明", async () => {',
      `  ${agentCall('w-1')}`,
      '});',
    ].join('\n')
    const sk2 = parseCallSiteSkeleton(wrapping)
    expect(sk2.branchRegions).toEqual([])
  })

  it('else-if / switch / try 顶层形态 → body 臂降级（不猜分叉）', () => {
    const elseIf = [
      'await branch("else-if声明", async () => {',
      '  if (a) {',
      `    ${agentCall('x1')}`,
      '  } else if (b) {',
      `    ${agentCall('x2')}`,
      '  } else {',
      `    ${agentCall('x3')}`,
      '  }',
      '});',
    ].join('\n')
    const withTry = [
      'await branch("try声明", async () => {',
      '  try {',
      `    ${agentCall('y1')}`,
      '  } catch {',
      `    ${agentCall('y2')}`,
      '  }',
      '});',
    ].join('\n')
    for (const src of [elseIf, withTry]) {
      const sk = parseCallSiteSkeleton(src)
      expect(sk.branchRegions).toHaveLength(1)
      expect(sk.branchRegions[0]?.arms.map((a) => a.armId)).toEqual(['body'])
    }
  })
})

describe('parseCallSiteSkeleton：branch 提取与既有骨架正交', () => {
  it('有无声明不改变 callSiteId 赋序（同一脚本包/不包声明，调用点逐字段一致）', () => {
    const bare = [
      `await agent({ name: "a", prompt: "p" });`,
      `await agent({ name: "b", prompt: "p" });`,
    ].join('\n')
    const wrapped = [
      'await branch("包裹声明", async () => {',
      `  const a = await agent({ name: "a", prompt: "p" });`,
      `  const b = await agent({ name: "b", prompt: "p" });`,
      '});',
    ].join('\n')
    const keyOf = (sk: ReturnType<typeof parseCallSiteSkeleton>) =>
      sk.callSites.map((s) => `${s.callSiteId}:${s.nameExpr}:${s.matchKind}:${s.phase}:${s.loopNest}:${s.dynamicName}`)
    expect(keyOf(parseCallSiteSkeleton(wrapped))).toEqual(keyOf(parseCallSiteSkeleton(bare)))
  })

  it('不可解析源码 → parsed:false + branchRegions 空（零否决权不受声明影响）', () => {
    const sk = parseCallSiteSkeleton('await branch("x", async () => { broken(((;')
    expect(sk.parsed).toBe(false)
    expect(sk.branchRegions).toEqual([])
    expect(sk.callSites).toEqual([])
  })

  it('真实产物回归：review-fix-loop.js（无声明产物）零 region 且调用点数不变', () => {
    // 产物无 branch 声明——region 提取必须是纯加法（零 region、调用点序不变）。
    // 用夹具源码代替读盘产物（单测零 IO 纪律）：多 helper + pattern 名 + 循环的合成形态。
    const src = [
      'phase("Review");',
      'for (const dim of dims) {',
      `  await agent({ name: 'rv-' + dim, prompt: "p" });`,
      '}',
      'async function forward() {',
      `  await agent({ name: "fw", prompt: "p" });`,
      '}',
      'phase("Fix");',
      'await forward();',
      `await agent({ name: 'commit-fix-r' + round, prompt: "p" });`,
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.parsed).toBe(true)
    expect(sk.callSites).toHaveLength(3)
    expect(sk.branchRegions).toEqual([])
  })
})
