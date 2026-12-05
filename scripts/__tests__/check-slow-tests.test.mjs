import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TEST_FILE_RE } from '../test-file-patterns.mjs'
import { findJunitFiles, junitSuiteSeconds, packageForTestFile } from '../check-slow-tests.mjs'

const SCRIPT = fileURLToPath(new URL('../check-slow-tests.mjs', import.meta.url))
const REPO_ROOT = resolve(dirname(SCRIPT), '..')

let tmpRoots = []

afterEach(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  tmpRoots = []
})

describe('staged 测试文件识别', () => {
  it('--if-fresh 过滤与单源常量 TEST_FILE_RE 同源（vitest include 全集后缀）', () => {
    // L6 后缀统一：本检查的 staged 过滤改引 scripts/test-file-patterns.mjs 单源常量，
    // 不再自带旧正则；此处锁定 import 接线与常量语义，防退回私有副本
    for (const file of ['a.test.ts', 'a.test.tsx', 'a.spec.ts', 'a.test.mjs', 'a.spec.mjs', 'a.test.js', 'a.spec.cjs']) {
      expect(TEST_FILE_RE.test(file), file).toBe(true)
    }
    for (const file of ['a.ts', 'a.test.js.bak', 'a.testdata.ts']) {
      expect(TEST_FILE_RE.test(file), file).toBe(false)
    }
  })

  it('映射到实际 junit 落点所属包', () => {
    expect(packageForTestFile('packages/core/src/a.test.ts')).toBe('packages/core')
    expect(packageForTestFile('apps/desktop/src/a.spec.ts')).toBe('apps/desktop')
    expect(packageForTestFile('apps/electron/main/src/a.test.ts')).toBe('apps/electron/main')
    expect(packageForTestFile('extensions/universal/todo/src/a.test.mjs')).toBe('extensions/universal/todo')
    expect(packageForTestFile('scripts/__tests__/guard.test.mjs')).toBeNull()
  })
})

describe('junit 收集', () => {
  it('不把 .tmp 中的修改前基线当成当前结果', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-'))
    tmpRoots.push(root)
    const current = join(root, 'packages/core/test-results/vitest-junit.xml')
    const baseline = join(root, '.tmp/baseline/test-results/vitest-junit.xml')
    for (const file of [current, baseline]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '<testsuite/>')
    }
    expect(findJunitFiles(root, [])).toEqual([current])
  })
})

describe('--budgets 对账模式', () => {
  const writeJunit = (dir, suiteTimes, caseTimes = []) => {
    const junit = join(dir, 'test-results/vitest-junit.xml')
    mkdirSync(dirname(junit), { recursive: true })
    const suites = suiteTimes
      .map((t, i) => `<testsuite name="s${i}.test.ts" tests="1" time="${t}"></testsuite>`)
      .join('')
    const cases = caseTimes
      .map((c) => `<testcase classname="${c.cls}" name="${c.name}" time="${c.secs}"></testcase>`)
      .join('')
    writeFileSync(junit, `<testsuites name="vitest tests">${suites}${cases}</testsuites>`)
    return junit
  }

  it('junitSuiteSeconds：只加每文件 testsuite，根 testsuites 不计', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const junit = writeJunit(root, [0.5, 1.25])
    const r = junitSuiteSeconds(junit)
    expect(r.seconds).toBeCloseTo(1.75)
    expect(r.suites[0].name).toBe('s1.test.ts')
  })

  it('未登记包与 gate → verdict skip（exit 0），JSON 结构可被 workflow 消费', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const junit = writeJunit(root, [0.5])
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: 'full-suite-integration-wall', scope: 'x', budgetMinutes: 5 }] } }))
    const out = JSON.parse(
      execFileSync('node', [SCRIPT, '--budgets', registry, '--tier', 'coverage', '--json', '--junit', junit, '--gate', 'coverage-gate', '--wall-seconds', '12', '--ran-package', 'x'], { encoding: 'utf8' }),
    )
    expect(out.verdict).toBe('skip')
    expect(out.packages[0].status).toBe('unregistered')
    expect(out.gates[0].status).toBe('unregistered')
  })

  it('登记包在预算内 pass', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const fast = writeJunit(join(root, 'pkgA'), [0.5])
    const keyA = relative(REPO_ROOT, join(root, 'pkgA'))
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: keyA, scope: 'x', budgetMinutes: 1 }] } }))
    const pass = JSON.parse(execFileSync('node', [SCRIPT, '--budgets', registry, '--json', '--junit', fast], { encoding: 'utf8' }))
    expect(pass.verdict).toBe('pass')
  })

  it('fail 路径 exit 1（用退出码断言）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const slow = writeJunit(join(root, 'pkgB'), [30, 40])
    const keyB = relative(REPO_ROOT, join(root, 'pkgB'))
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: keyB, scope: 'x', budgetMinutes: 1 }] } }))
    let code = 0
    try {
      execFileSync('node', [SCRIPT, '--budgets', registry, '--json', '--junit', slow], { encoding: 'utf8' })
    } catch (e) {
      code = e.status
    }
    expect(code).toBe(1)
  })

  it('登记文件结构非法 → exit 2', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const registry = join(root, 'bad.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: '', budgetMinutes: -1 }] } }))
    let code = 0
    try {
      execFileSync('node', [SCRIPT, '--budgets', registry, '--json'], { encoding: 'utf8' })
    } catch (e) {
      code = e.status
    }
    expect(code).toBe(2)
  })
})
