// parseCallSiteSkeleton 单测（workflow2/domain）。
// fixture 策略（A1 波次裁决）：真实交付产物 review-fix-loop.js 优先——玩具夹具曾绕过
// 「log 全量误报 + 循环内 phase 置 null → 开跑前骨架全空」缺陷（G4 实锤缺口），
// 真实产物回归锚锁定调用点总量与派发结构；定向行为用内嵌代表性片段覆盖。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { parseCallSiteSkeleton } from '../skeleton.ts'

/** 真实交付产物（packages/subagent-core/workflows/review-fix-loop.js）。 */
const RFL_PATH = fileURLToPath(new URL('../../../../workflows/review-fix-loop.js', import.meta.url))

describe('parseCallSiteSkeleton：真实 review-fix-loop.js 产物回归锚', () => {
  const src = readFileSync(RFL_PATH, 'utf8')
  const sk = parseCallSiteSkeleton(src)

  it('只产 agent 调用点：零 log/phase 误报（曾 70 点中 62 个 log 垃圾卡）', () => {
    expect(sk.parsed).toBe(true)
    expect(sk.callSites.length).toBe(5)
    expect(sk.callSites.every((s) => s.kind === 'agent')).toBe(true)
    // 日志字符串不再是调用点（曾把 log("Locked review base: …") 画成卡）
    expect(sk.callSites.some((s) => s.nameExpr.includes('Locked review base'))).toBe(false)
  })

  it('静态阶段序 = 三段 phase() 字面量序', () => {
    expect(sk.phases).toEqual(['Review', 'Aggregate', 'Fix'])
  })

  it('helper 转发点：failFastAgent 内 agent 标 helperOf，phase=null（跨阶段点）', () => {
    const helpers = sk.callSites.filter((s) => s.helperOf !== undefined)
    expect(helpers).toHaveLength(1)
    expect(helpers[0]?.helperOf).toBe('failFastAgent')
    expect(helpers[0]?.phase).toBeNull()
    expect(helpers[0]?.loopNest).toBe(0)
    expect(helpers[0]?.nameExpr).toBe('call')
  })

  it('循环内 agent 点：phase 归属段位正确（不再因 loopNest>0 置 null），loopNest=2', () => {
    const byNameExpr = sk.callSites.filter((s) => s.helperOf === undefined)
    const aggregates = byNameExpr.filter((s) => s.nameExpr.includes('aggregate'))
    expect(aggregates).toHaveLength(2)
    for (const site of aggregates) {
      expect(site.phase).toBe('Aggregate')
      expect(site.loopNest).toBe(2)
      expect(site.dynamicName).toBe(false)
    }
    const envFix = byNameExpr.find((s) => s.nameExpr.includes('commit-env-fix-b'))
    expect(envFix?.phase).toBe('Fix')
    expect(envFix?.loopNest).toBe(2)
    const contentFix = byNameExpr.find((s) => s.nameExpr.includes('commit-content-fix-b'))
    expect(contentFix?.phase).toBe('Fix')
    expect(contentFix?.loopNest).toBe(2)
  })
})

describe('parseCallSiteSkeleton：定向行为（内嵌片段）', () => {
  it('只认 agent callee：别名导入 / 非计算成员 .agent 识别，log/phase 不进骨架', () => {
    const src = [
      'import { agent as dispatch } from "x";',
      'const r1 = dispatch({ name: "aliased" });',
      'phase("P");',
      'const r2 = ctx.agent({ name: "member" });',
      'log("just a log line");',
      'const ignored = other("not agent");',
      'phase("Q");',
      'const r3 = agent({ prompt: "p", name: "plain" });',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.parsed).toBe(true)
    expect(sk.callSites).toHaveLength(3)
    expect(sk.callSites.map((s) => s.nameExpr)).toEqual(['"aliased"', '"member"', '"plain"'])
    expect(sk.callSites.map((s) => s.phase)).toEqual([null, 'P', 'Q'])
    expect(sk.phases).toEqual(['P', 'Q'])
  })

  it('phase 段：字面量实参切段；非字面量 phase(x) 不切段不进骨架', () => {
    const src = [
      'phase(dynamic);',
      'const a = agent({ name: "before" });',
      'phase("lit");',
      'const b = agent({ name: "in-lit" });',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites.map((s) => s.phase)).toEqual([null, 'lit'])
    expect(sk.phases).toEqual(['lit'])
    expect(sk.callSites.every((s) => s.kind === 'agent')).toBe(true)
  })

  it('helper 名：具名函数 / 具名函数表达式 / const 具名箭头产 helperOf；匿名箭头不产名', () => {
    const src = [
      'function failFastAgent(call, label) {',
      '  return agent(call).then((raw) => raw);',
      '}',
      'const namedArrow = (x) => agent({ prompt: x, name: "arrow" });',
      'transform((p) => agent({ prompt: p, name: "cb" }));',
      'void failFastAgent; void namedArrow; void transform;',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites).toHaveLength(3)
    expect(sk.callSites[0]?.helperOf).toBe('failFastAgent')
    expect(sk.callSites[1]?.helperOf).toBe('namedArrow')
    expect(sk.callSites[2]?.helperOf).toBeUndefined()
  })

  it('loopNest：循环 body 子树 +1；循环内 phase 归属不受 loopNest 影响', () => {
    const src = [
      'phase("outer");',
      'for (const batch of batches) {',
      '  while (cond) {',
      '    const a = agent({ name: "deep" });',
      '  }',
      '}',
      'const b = agent({ name: "flat" });',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites).toHaveLength(2)
    expect(sk.callSites[0]?.loopNest).toBe(2)
    expect(sk.callSites[0]?.phase).toBe('outer')
    expect(sk.callSites[1]?.loopNest).toBe(0)
  })

  it('nameExpr：对象 name 值 / 第二参对象 / 缺 name 记第一参；多行对象无 name 记空串', () => {
    const src = [
      'agent({ prompt: "p", name: myVar });',
      'agent("prompt text", { name: "two" });',
      'agent("bare prompt");',
      'agent({',
      '  prompt: "multi",',
      '});',
    ].join('\n')
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites.map((s) => s.nameExpr)).toEqual(['myVar', '"two"', '"bare prompt"', ''])
    expect(sk.callSites.map((s) => s.dynamicName)).toEqual([true, false, false, true])
  })

  it('计算成员 / 非 agent callee 不误报；语法破损 parsed:false 零否决权', () => {
    const src = 'const x = ctx["agent"]({ name: "computed" }); log("hi");'
    const sk = parseCallSiteSkeleton(src)
    expect(sk.callSites).toHaveLength(0)
    const broken = parseCallSiteSkeleton('const a = ;')
    expect(broken.parsed).toBe(false)
    expect(broken.callSites).toHaveLength(0)
    expect(broken.parseError).toBeDefined()
  })
})
