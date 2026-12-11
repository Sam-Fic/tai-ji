import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TEST_FILE_RE } from '../test-file-patterns.mjs'
import { captureProcessStartTime } from '../quality-gates.mjs'
import { MEASURE_LOCK_PATH, findJunitFiles, junitSuiteSeconds, packageForTestFile } from '../check-slow-tests.mjs'

const SCRIPT = fileURLToPath(new URL('../check-slow-tests.mjs', import.meta.url))
const REPO_ROOT = resolve(dirname(SCRIPT), '..')

let tmpRoots = []

afterEach(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(MEASURE_LOCK_PATH, { force: true }) // 测量锁不残留（冲突用例的预置锁 / 对账用例的验证残留）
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

  it('pending-calibration 条目携带 budgetCpuSeconds → 结构非法 exit 2', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-budgets-'))
    tmpRoots.push(root)
    const registry = join(root, 'bad.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: 'p', metric: 'cpu-seconds', status: 'pending-calibration', budgetCpuSeconds: 10 }] } }))
    let code = 0
    try {
      execFileSync('node', [SCRIPT, '--budgets', registry, '--json'], { encoding: 'utf8' })
    } catch (e) {
      code = e.status
    }
    expect(code).toBe(2)
  })
})

describe('--budgets CPU 判定口径（进程树 CPU）', () => {
  // --machine 注入本机型号（生产口径 = sysctl hw.model，注入使 PASS/FAIL 路径不依赖宿主机型号）
  const MACHINE = 'TestMac'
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
  const cpuEntry = (key, extra = {}) => ({
    key,
    metric: 'cpu-seconds',
    tier: 'coverage',
    maxWorkers: 3,
    machineClass: MACHINE,
    status: 'active',
    budgetCpuSeconds: 100,
    ...extra,
  })
  const writeEvidence = (dir, packages, maxWorkers = 3) => {
    const file = join(dir, 'coverage.json')
    writeFileSync(file, JSON.stringify({ timing: { max_workers: maxWorkers, total_wall_seconds: 1, packages } }))
    return file
  }
  const runBudgets = (registry, cliArgs) => {
    let out = null
    let code = 0
    try {
      out = JSON.parse(execFileSync('node', [SCRIPT, '--budgets', registry, '--json', '--machine', MACHINE, ...cliArgs], { encoding: 'utf8' }))
    } catch (e) {
      code = e.status
      out = JSON.parse(e.stdout)
    }
    return { code, out }
  }

  it('cpuSeconds 在预算内 → pass（进程树 CPU 判定，墙钟只归因）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgA'), [0.5])
    const key = relative(REPO_ROOT, join(root, 'pkgA'))
    const evidence = writeEvidence(root, { [key]: { cpuSeconds: 50.5, wall_seconds: 1.2 } })
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key, { diagnosticWallMinutes: 2 })] } }))
    const { code, out } = runBudgets(registry, ['--junit', junit, '--cpu-evidence', evidence])
    expect(code).toBe(0)
    expect(out.verdict).toBe('pass')
    expect(out.packages[0].status).toBe('pass')
    expect(out.packages[0].cpuSeconds).toBe(50.5)
    expect(out.packages[0].budget).toBe(100)
    expect(out.packages[0].wallSeconds).toBeCloseTo(0.5) // 墙钟只归因输出
    expect(out.lines.join('\n')).toContain('diagnostic=2min（不判红）')
  })

  it('cpuSeconds 超预算 → fail（exit 1）且附 junit 最慢套件/用例归因', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgB'), [30, 40], [{ cls: 'a.test.ts', name: 'slow case', secs: 40 }])
    const key = relative(REPO_ROOT, join(root, 'pkgB'))
    const evidence = writeEvidence(root, { [key]: { cpuSeconds: 120.25 } })
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key)] } }))
    const { code, out } = runBudgets(registry, ['--junit', junit, '--cpu-evidence', evidence])
    expect(code).toBe(1)
    expect(out.verdict).toBe('fail')
    expect(out.packages[0].status).toBe('fail')
    expect(out.packages[0].cpuSeconds).toBe(120.25)
    expect(out.packages[0].top.suites.map((s) => s.seconds)).toEqual([40, 30])
    expect(out.packages[0].top.cases[0].name).toBe('slow case')
  })

  it('pending-calibration 条目不判定（预算数字待用户裁决，verdict skip）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgC'), [0.5])
    const key = relative(REPO_ROOT, join(root, 'pkgC'))
    const evidence = writeEvidence(root, { [key]: { cpuSeconds: 50 } })
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key, { status: 'pending-calibration', budgetCpuSeconds: undefined })] } }))
    const { code, out } = runBudgets(registry, ['--junit', junit, '--cpu-evidence', evidence])
    expect(code).toBe(0)
    expect(out.verdict).toBe('skip')
    expect(out.packages[0].status).toBe('pending-calibration')
  })

  it('machineClass 与本机不符 → 不判定披露（换机器类别必须重标定）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgD'), [0.5])
    const key = relative(REPO_ROOT, join(root, 'pkgD'))
    const evidence = writeEvidence(root, { [key]: { cpuSeconds: 50 } })
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key, { machineClass: 'OtherMac' })] } }))
    // 不注入 --machine：核对源回到 sysctl hw.model（mac 上非 OtherMac；非 mac 读不到同为不符）
    let out = null
    let code = 0
    try {
      out = JSON.parse(execFileSync('node', [SCRIPT, '--budgets', registry, '--json', '--junit', junit, '--cpu-evidence', evidence], { encoding: 'utf8' }))
    } catch (e) {
      code = e.status
      out = JSON.parse(e.stdout)
    }
    expect(code).toBe(0)
    expect(out.verdict).toBe('skip')
    expect(out.packages[0].status).toBe('machine-mismatch')
  })

  it('证据 max_workers 与登记 maxWorkers 不符 → 并行档位不符不判定', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgE'), [0.5])
    const key = relative(REPO_ROOT, join(root, 'pkgE'))
    const evidence = writeEvidence(root, { [key]: { cpuSeconds: 50 } }, 8)
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key)] } }))
    const { code, out } = runBudgets(registry, ['--junit', junit, '--cpu-evidence', evidence])
    expect(code).toBe(0)
    expect(out.verdict).toBe('skip')
    expect(out.packages[0].status).toBe('tier-mismatch')
    expect(out.packages[0].evidenceMaxWorkers).toBe(8)
  })

  it('缺 --cpu-evidence → 缺证据不判定（junit 墙钟只归因，不回退墙钟判定）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const junit = writeJunit(join(root, 'pkgF'), [500]) // 墙钟巨大也不判红：判定口径只剩 CPU
    const key = relative(REPO_ROOT, join(root, 'pkgF'))
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry(key)] } }))
    const { code, out } = runBudgets(registry, ['--junit', junit])
    expect(code).toBe(0)
    expect(out.verdict).toBe('skip')
    expect(out.packages[0].status).toBe('no-evidence')
  })

  it('gate 级 --cpu-seconds 参与 CPU 判定（--wall-seconds 只归因不判红）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-cpu-'))
    tmpRoots.push(root)
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [cpuEntry('coverage-gate', { key: 'coverage-gate' })] } }))
    const wallOnly = runBudgets(registry, ['--gate', 'coverage-gate', '--wall-seconds', '99999'])
    expect(wallOnly.code).toBe(0)
    expect(wallOnly.out.gates[0].status).toBe('no-evidence') // 墙钟证据不参与 CPU 判定
    const over = runBudgets(registry, ['--gate', 'coverage-gate', '--cpu-seconds', '100.5'])
    expect(over.code).toBe(1)
    expect(over.out.gates[0].status).toBe('fail')
    expect(over.out.gates[0].budget).toBe(100)
  })
})

describe('--budgets 测量期机器级互斥锁', () => {
  const runBudgetsRaw = (registry) => {
    let code = 0
    let stderr = ''
    try {
      execFileSync('node', [SCRIPT, '--budgets', registry, '--json'], { encoding: 'utf8' })
    } catch (e) {
      code = e.status
      stderr = String(e.stderr ?? '')
    }
    return { code, stderr }
  }
  const writeRegistry = (root) => {
    const registry = join(root, 'budgets.json')
    writeFileSync(registry, JSON.stringify({ _meta: { entries: [{ key: 'nobody', metric: 'cpu-seconds', status: 'pending-calibration' }] } }))
    return registry
  }

  it('锁被活持锁方占用 → exit 2（不等待不重试）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-lock-'))
    tmpRoots.push(root)
    const registry = writeRegistry(root)
    // 持锁方 = 当前测试进程：活 pid + 真实启动时间 → 无主判定三通道全不命中，偷锁不发生。
    // 启动时间采集与检查器完全同源（captureProcessStartTime：darwin 带 darwin: 前缀），
    // 自拼 ps 输出会因前缀不一致被误判 pid 复用而偷锁，测试自身就造不出冲突
    const started = captureProcessStartTime(process.pid)
    expect(started).not.toBeNull()
    writeFileSync(MEASURE_LOCK_PATH, JSON.stringify({ pid: process.pid, started }))
    const { code, stderr } = runBudgetsRaw(registry)
    expect(code).toBe(2)
    expect(stderr).toContain('测量互斥锁冲突')
  })

  it('对账完成后测量锁无残留（含 fail 退出路径）', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-lock-'))
    tmpRoots.push(root)
    const registry = writeRegistry(root)
    expect(runBudgetsRaw(registry).code).toBe(0) // skip 路径
    expect(existsSync(MEASURE_LOCK_PATH)).toBe(false)
  })
})
