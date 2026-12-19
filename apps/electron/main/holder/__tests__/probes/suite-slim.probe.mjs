/**
 * SU1（acceptance.md case 表）：单测套件瘦身（G7 = F20 A 层 + F21 B7）的机器面探针。
 * node 直跑、零交互、零 LLM；exit 0 且六个 `*=ok` 标记齐 = 全过。
 *
 * 断言六组（与 acceptance.md SU1 行一一对应）：
 * 1. runner-budget-line：真实 runner 子进程（node scripts/run-unit-tests.mjs --only
 *    packages/shared）输出含「CPU 预算 707s」行——预算三常量未动（505 × 1.4 = 707）。
 * 2. runner-judge-pass：同一子进程 exit 0 且含 CPU 核算 judge pass 语义行（「CPU 核算
 *    … → pass」）——真实判定路径走通。
 * 3. runner-defaults：import runner 模块断言导出常量 HANG_FALLBACK_SECONDS_DEFAULT === 900
 *    （B7）、CPU_BUDGET_SECONDS === 707；默认并发断言源码形态：--concurrency 缺省走
 *    availableParallelism()（2026-12-19 用户裁决「正面压缩，不调预算」，车道 = 核数），
 *    且不再含已删除的 CONCURRENCY_DEFAULT 常量。
 *    副作用已核实：runner 顶层仅常量 + 函数声明，main() 由 argv[1] 路径门控（探针进程
 *    内不触发）；import 异常时退化为源码文本断言（同一语义，双保险）。
 * 4. worker-caps：renderer / mobile-renderer / ui 三包 test script 含 --maxWorkers=2
 *    （A3，只降不升）。
 * 5. case-counts-kept：markdown-incremental junit 用例数 ≥ 48 且 skipped = 0（A4 不删
 *    用例）；chat-log-property 用例数 ≥ 1 且 skipped = 0（A5 补做：steps 2000→1000（用例数与 expect 调用数不变））。
 *    轻形态优先：读包 junit（新鲜判据 = junit mtime ≥ 测试文件 mtime 且套件在册）；
 *    缺失/过期/套件缺失 → 单文件跑一次再解析（vitest run <file>，产物即同款 junit）。
 * 6. expect-counts-kept：markdown-incremental 源码 `expect(` 计数 ≥ 202、
 *    chat-log-property ≥ 11（grep -o 口径，与 A4 实施自验一致）。
 *
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv，lib/probe-env.mjs 同款），不触碰
 * 真实 ~/.taiji；子进程（runner / vitest）继承同一净化 env。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cleanup, selfCleanEnv, waitExit } from './lib/probe-env.mjs'

const PROBE_DIR = dirname(fileURLToPath(import.meta.url))
/** 仓根定位：向上找 pnpm-workspace.yaml（对探针存放层级变化稳健） */
function findRepoRoot() {
  let dir = PROBE_DIR
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    dir = dirname(dir)
  }
  throw new Error(`repo root not found from ${PROBE_DIR}（向上 10 级无 pnpm-workspace.yaml）`)
}
const REPO_ROOT = findRepoRoot()

/** junit 套件轻解析（零依赖：正则取 <testsuite> 属性；vitest junit 属性名固定） */
function parseJUnitSuites(xml) {
  const suites = []
  for (const m of String(xml).matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = m[0]
    const attr = (k) => {
      const a = tag.match(new RegExp(`${k}="([^"]*)"`))
      return a ? a[1] : undefined
    }
    suites.push({
      name: attr('name') ?? '',
      tests: Number(attr('tests') ?? -1),
      skipped: Number(attr('skipped') ?? 0),
      failures: Number(attr('failures') ?? 0),
    })
  }
  return suites
}

/** junit 新鲜且含目标套件 → { tests, skipped }；否则 null（调用方走单文件跑回退） */
function junitCaseCount(pkgDir, testRelPath) {
  const junitPath = join(REPO_ROOT, pkgDir, 'test-results', 'vitest-junit.xml')
  const testPath = join(REPO_ROOT, pkgDir, testRelPath)
  if (!existsSync(junitPath) || !existsSync(testPath)) return null
  // 新鲜 = junit 生成不早于测试文件最后编辑（文件改过而 junit 未重跑 = 过期读数）
  if (statSync(junitPath).mtimeMs < statSync(testPath).mtimeMs) return null
  const base = testRelPath.split('/').pop()
  const suite = parseJUnitSuites(readFileSync(junitPath, 'utf8')).find((s) => s.name.endsWith(base))
  if (!suite || suite.tests < 0) return null
  return { tests: suite.tests, skipped: suite.skipped, source: 'junit' }
}

/** 单文件跑（runner 同款直拉形态：node node_modules/vitest/vitest.mjs run <file>）后重读 junit */
async function runSingleFileAndCount(pkgDir, testRelPath, childEnv) {
  const vitestEntry = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
  const child = spawn(process.execPath, [vitestEntry, 'run', testRelPath], {
    cwd: join(REPO_ROOT, pkgDir),
    env: { ...childEnv, TAIJI_SKIP_REAL_PI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const r = await waitExit(child, { timeoutMs: 150_000, label: `vitest run ${testRelPath}` })
  if (r.code !== 0) {
    throw new Error(`单文件跑失败 rc=${r.code}：${pkgDir}/${testRelPath}（先跑 testCommand 修复再复测）\n${r.stderr.slice(-800)}`)
  }
  const counts = junitCaseCount(pkgDir, testRelPath)
  if (!counts) throw new Error(`单文件跑后 junit 仍无 ${testRelPath} 套件（${pkgDir}/test-results/vitest-junit.xml）`)
  return { ...counts, source: 'run' }
}

async function checkRunner(childEnv) {
  const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'run-unit-tests.mjs'), '--only', 'packages/shared'], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const r = await waitExit(child, { timeoutMs: 150_000, label: 'run-unit-tests --only packages/shared' })
  return { code: r.code, stdout: r.stdout, stderr: r.stderr }
}

async function run() {
  const dataDir = selfCleanEnv('suite-slim-probe-')
  const childEnv = { ...process.env }
  const results = []
  const check = (name, ok, detail = '') => results.push({ name, ok, detail })

  try {
    // ── 1 + 2：真实 runner 子进程（同一次跑供两组断言）────────────────────────
    let runner = null
    try {
      runner = await checkRunner(childEnv)
    } catch (error) {
      check('runner-budget-line', false, `runner 子进程异常：${error.message}`)
      check('runner-judge-pass', false, `runner 子进程异常：${error.message}`)
    }
    if (runner) {
      check('runner-budget-line', runner.stdout.includes('CPU 预算 707s'),
        runner.stdout.includes('CPU 预算 707s') ? '' : `输出无预算行，tail：${runner.stdout.slice(-600)}`)
      const judgePass = runner.code === 0 && /CPU 核算 [^\n]*→ pass/.test(runner.stdout)
      check('runner-judge-pass', judgePass,
        judgePass ? '' : `rc=${runner.code}，tail：${runner.stdout.slice(-600)} ${runner.stderr.slice(-300)}`)
    }

    // ── 3：runner 导出常量（import 为主，源码文本断言兜底）────────────────────
    // 默认并发形态（两分支共用）：车道缺省 = availableParallelism()，且无 CONCURRENCY_DEFAULT 残留
    const runnerSrc = readFileSync(join(REPO_ROOT, 'scripts', 'run-unit-tests.mjs'), 'utf8')
    const concurrencyFormOk = runnerSrc.includes("parsePositiveInt(argValue('--concurrency'), availableParallelism(), '--concurrency')")
      && !runnerSrc.includes('CONCURRENCY_DEFAULT')
    const concurrencyDetail = (missing) => `concurrencyFormOk=${concurrencyFormOk}${missing ? ` ${missing}` : ''}`
    try {
      const runnerModule = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'run-unit-tests.mjs')).href)
      const constsOk = runnerModule.HANG_FALLBACK_SECONDS_DEFAULT === 900
        && runnerModule.CPU_BUDGET_SECONDS === 707
      const ok = concurrencyFormOk && constsOk
      check('runner-defaults', ok, ok ? ''
        : concurrencyDetail(`HANG=${runnerModule.HANG_FALLBACK_SECONDS_DEFAULT} BUDGET=${runnerModule.CPU_BUDGET_SECONDS}`))
    } catch {
      // import 不可用（环境次序等）→ 源码文本断言（同一语义；SU1 设计行的 fallback 形态）
      const constsOk = /export const HANG_FALLBACK_SECONDS_DEFAULT = 900\b/.test(runnerSrc)
        && /export const CPU_BUDGET_SECONDS = Math\.ceil\(TREE_CPU_BASELINE_SECONDS \* CPU_BUDGET_FACTOR\)/.test(runnerSrc)
        && /export const TREE_CPU_BASELINE_SECONDS = 505\b/.test(runnerSrc)
        && /export const CPU_BUDGET_FACTOR = 1\.4\b/.test(runnerSrc)
      const ok = concurrencyFormOk && constsOk
      check('runner-defaults', ok, ok ? '(source-text fallback)' : `源码断言不匹配 ${concurrencyDetail(`constsOk=${constsOk}`)}`)
    }

    // ── 4：三包 worker 上限（A3，只降不升）──────────────────────────────────
    const caps = ['packages/renderer', 'packages/mobile-renderer', 'packages/ui'].map((pkg) => {
      const script = JSON.parse(readFileSync(join(REPO_ROOT, pkg, 'package.json'), 'utf8')).scripts?.test ?? ''
      return { pkg, script, ok: script.includes('--maxWorkers=2') }
    })
    check('worker-caps', caps.every((c) => c.ok), caps.map((c) => `${c.pkg}: ${c.script}`).join(' | '))

    // ── 5：用例数守恒（junit 轻读优先，缺失/过期 → 单文件跑）───────────────────
    const caseTargets = [
      { pkg: 'packages/ui', file: 'src/features/chat/__tests__/markdown-incremental.test.ts', minTests: 48 },
      { pkg: 'packages/core', file: 'src/domain/chat/__tests__/chat-log-property.test.ts', minTests: 1 },
    ]
    const caseResults = []
    for (const t of caseTargets) {
      let counts = junitCaseCount(t.pkg, t.file)
      if (!counts) counts = await runSingleFileAndCount(t.pkg, t.file, childEnv)
      const ok = counts.tests >= t.minTests && counts.skipped === 0
      caseResults.push(`${t.file.split('/').pop()}: tests=${counts.tests} skipped=${counts.skipped} (${counts.source})`)
      if (!ok) caseResults.push(`  ↑ 不达标（要求 tests ≥ ${t.minTests} 且 skipped = 0）`)
    }
    check('case-counts-kept', caseResults.every((line) => !line.includes('不达标')), caseResults.join('\n'))

    // ── 6：expect 调用数守恒（grep -o 'expect(' 口径，源码文本统计）─────────────
    const expectTargets = [
      { file: 'packages/ui/src/features/chat/__tests__/markdown-incremental.test.ts', min: 202 },
      { file: 'packages/core/src/domain/chat/__tests__/chat-log-property.test.ts', min: 11 },
    ]
    const expectResults = expectTargets.map((t) => {
      const count = readFileSync(join(REPO_ROOT, t.file), 'utf8').split('expect(').length - 1
      return { ok: count >= t.min, detail: `${t.file.split('/').pop()}: expect=${count}（要求 ≥ ${t.min}）` }
    })
    check('expect-counts-kept', expectResults.every((r) => r.ok), expectResults.map((r) => r.detail).join('\n'))
  } catch (error) {
    // 未分类异常：六个标记全部显式 FAIL（gate 的 contains 断言拿不到 ok 即红，信息可操作）
    const known = new Set(results.map((r) => r.name))
    for (const name of ['runner-budget-line', 'runner-judge-pass', 'runner-defaults', 'worker-caps', 'case-counts-kept', 'expect-counts-kept']) {
      if (!known.has(name)) check(name, false, `探针未达该组即中断：${error.message}`)
    }
  } finally {
    cleanup(dataDir)
  }

  let failed = 0
  for (const r of results) {
    if (r.ok) console.log(`${r.name}=ok`)
    else {
      failed += 1
      console.log(`${r.name}=FAIL`)
      if (r.detail) console.error(`  [${r.name}] ${r.detail}`)
    }
  }
  console.log(`suite-slim.probe: ${results.length - failed}/${results.length} 组通过`)
  return failed === 0 ? 0 : 1
}

process.exit(await run())
