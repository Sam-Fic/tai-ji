/**
 * gate-scope-map.mjs 单测（G1-2 ⑥ 门依赖图 SSOT 契约锁，纯函数面）。
 * 锁定：多规则命中取并集不短路、映射外保守回退全量、纯文档零门、test-guard/** 与锁文件的触发边
 * （有源码锚点的三条边曾是漏网：scripts-guards 直读真仓 test-guard/、锁文件改变依赖类型解析）。
 */
import { describe, it, expect } from 'vitest'
import { RULES, DOWNSTREAM, GATES, gatesForPath, gatesForPaths, resolveOnlySet } from '../gate-scope-map.mjs'
import { TEST_FILE_RE } from '../test-file-patterns.mjs'

const set = (xs) => new Set(xs)
const has = (g, name) => g !== null && g !== 'none' && g !== 'all' && g.has(name)

describe('门依赖表（DOWNSTREAM）', () => {
  it('每个门的下游都是合法门名；coverage 连带 metrics', () => {
    for (const [g, ds] of Object.entries(DOWNSTREAM)) {
      expect(GATES).toContain(g)
      for (const d of ds) expect(GATES).toContain(d)
    }
    expect(DOWNSTREAM.coverage).toEqual(['metrics'])
  })
  it('DOWNSTREAM 覆盖全部 --only 组名（新增门不登记即红）', () => {
    expect(Object.keys(DOWNSTREAM).sort()).toEqual([...GATES].sort())
  })
})

describe('路径→门规则表（RULES）', () => {
  it('每条规则：gates 全合法、re 可编译、why 非空（防凭感觉加触发面）', () => {
    for (const r of RULES) {
      expect(r.re).toBeInstanceOf(RegExp)
      expect(typeof r.why).toBe('string')
      expect(r.why.length).toBeGreaterThan(4)
      for (const g of r.gates) expect(GATES).toContain(g)
    }
  })
  it('叶子测试规则直接复用单源 TEST_FILE_RE（不另抄正则）', () => {
    const leaf = RULES.find((r) => r.testFile && r.re === TEST_FILE_RE)
    expect(leaf).toBeDefined()
    expect(leaf.gates).not.toContain('test')
  })
})

describe('生产源码与包清单：同时触发 typecheck + coverage + test-growth + test', () => {
  it.each([
    'packages/renderer/src/a.ts',
    'packages/runtime/src/x/y.tsx',
    'apps/electron/main/src/z.mts',
    'extensions/universal/foo/src/b.ts',
    'packages/shared/src/components/C.vue',
    'packages/shared/package.json',
  ])('%s', (p) => {
    const g = gatesForPath(p)
    for (const name of ['typecheck', 'coverage', 'test-growth', 'test']) expect(has(g, name)).toBe(true)
  })
})

describe('有源码锚点的三条触发边（审计补入，曾漏）', () => {
  it('test-guard/** → test-growth + coverage + test（scripts-guards 直读真仓 test-guard/）', () => {
    const g = gatesForPath('test-guard/integration-fs-pool.json')
    expect(has(g, 'test')).toBe(true)
    expect(has(g, 'test-growth')).toBe(true)
    expect(has(g, 'coverage')).toBe(true)
  })
  it('pnpm-lock.yaml / pnpm-workspace.yaml → typecheck + test（并集，不被 SHARED_INPUT_FILES 规则短路）', () => {
    for (const p of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      const g = gatesForPath(p)
      expect(has(g, 'typecheck')).toBe(true)
      expect(has(g, 'test')).toBe(true)
      expect(has(g, 'test-growth')).toBe(true)
      expect(has(g, 'coverage')).toBe(true)
    }
  })
  it('scripts/__tests__/*.test.mjs 同时命中 scripts/**（test）与叶子测试规则——取并集', () => {
    const g = gatesForPath('scripts/__tests__/foo.test.mjs')
    expect(has(g, 'test')).toBe(true)
    expect(has(g, 'test-growth')).toBe(true)
    expect(has(g, 'typecheck')).toBe(true)
  })
})

describe('纯文档与映射外', () => {
  it('非受检纯 .md 零门（none），与映射外（null → all）区分', () => {
    expect(gatesForPath('docs/design/x.md')).toBe('none')
    expect(gatesForPath('README.md')).toBe('none')
    expect(gatesForPaths(['docs/design/x.md']).gates).toEqual([])
  })
  it('受检文档仍触发 test：docs/architecture/**、docs/constraints.json', () => {
    expect(has(gatesForPath('docs/architecture/feature-map.md'), 'test')).toBe(true)
    expect(has(gatesForPath('docs/constraints.json'), 'test')).toBe(true)
  })
  it('映射外路径保守回退全量并点名', () => {
    const r = gatesForPaths(['packages/renderer/src/a.ts', '.agents/workflows/x.js'])
    expect(r.gates).toBe('all')
    expect(r.unknownPaths).toEqual(['.agents/workflows/x.js'])
  })
})

describe('resolveOnlySet：失败门 ∪ 下游 ∪ 受影响门', () => {
  it('coverage 失败连带 metrics；fixer 只改纯文档不扩面', () => {
    const r = resolveOnlySet({ failed: ['coverage'], changedPaths: ['docs/x.md'] })
    expect(r.only).toEqual(['coverage', 'metrics'])
    expect(r.reason).toBeNull()
  })
  it('test-growth 失败 + fixer 改生产码 → typecheck/coverage/test-growth/test（metrics 为 coverage 下游，不在生产码直接边）', () => {
    const r = resolveOnlySet({ failed: ['test-growth'], changedPaths: ['packages/runtime/src/a.ts'] })
    expect(r.only).toEqual(['coverage', 'test', 'test-growth', 'typecheck'])
  })
  it('映射外改动 → only=all 并给出原因', () => {
    const r = resolveOnlySet({ failed: ['typecheck'], changedPaths: ['.github/workflows/build.yml'] })
    expect(r.only).toBe('all')
    expect(r.reason).toMatch(/映射外路径/)
  })
  it('单门失败 + 单文件修复（映射内）：复跑集 === 影响图预测值；改叶子测试不带上 test 组（与生产码规则互斥）', () => {
    const r = resolveOnlySet({ failed: ['typecheck'], changedPaths: ['packages/renderer/src/__tests__/a.test.ts'] })
    expect(r.only).toEqual(['coverage', 'test-growth', 'typecheck'])
    expect(gatesForPath('packages/renderer/src/x/y.test.ts').has('test')).toBe(false)
    // scripts/__tests__ 下的测试仍带 test（scripts/** 规则不被互斥逻辑吞掉——它同时含 test-growth）
    expect(gatesForPath('scripts/__tests__/foo.test.mjs').has('test')).toBe(true)
  })
  it('fixer 改四类（源码 / 共享脚本 / dist 类 / 配置）任一都使凭证失效对应门重跑（供 G2-2 读侧复用判定）', () => {
    for (const p of ['packages/runtime/src/a.ts', 'scripts/quality-gates.mjs', 'pnpm-lock.yaml', 'vitest.config.ts']) {
      const r = resolveOnlySet({ failed: [], changedPaths: [p] })
      expect(r.only.length).toBeGreaterThan(0)
    }
  })
})
