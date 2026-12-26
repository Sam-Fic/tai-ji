#!/usr/bin/env node
/**
 * run-extensions-tests.mjs —— `pnpm extensions:test` 的执行器：`@zhushanwen/pi-*` 全组
 * （extensions 三组 + packages/pi-rpc + packages/pi-subagent-cli）的测试执行合并为
 * **一次** vitest multi-project 调用（可合并包）+ 少量逐包独立调用（不可合并包）。
 *
 * 为什么合并：原形态 `pnpm -r --filter '@zhushanwen/pi-*' --workspace-concurrency=1 test`
 * = 33 次独立 `vitest run` 串行，每次调用固定开销（node/vite 引导 + pnpm 编排 + junit
 * 落盘）实测 ≈0.3s wall / ≈0.7 CPU s，合计占全组 wall 的 ~20%；用例本体全组合计仅
 * ~12s、最长单用例 0.2s。消调用是唯一过「静态省额 ≥0.1s」门槛的结构项，不改任何包内
 * 测试与配置。回退通道 = `pnpm extensions:test:legacy`（原逐包命令原样保留）。
 *
 * 等价性靠「逐包 config 原样加载」而不是在 runner 里复述配置：
 * - 合并调用的每个 project = `{ extends: <包 vitest.config.ts 绝对路径>, root: <包目录>,
 *   test: { pool } }`：vitest 自己加载该包 config——root / include / alias / setupFiles /
 *   testTimeout / globalSetup / maxWorkers 全部来自包 config，经 test-guard/factory 注入的
 *   防线照常生效；`resolve.alias` 是 project 级 vite 配置、各 project 各自解析，包间
 *   alias 冲突天然不存在（goal / plan / subagent-workflow 各自的 pi-* 桩互不串）。
 * - `pool` 是 CLI 覆盖项（根级 `--pool` 会压过全部 project），不能在合并调用里逐包传，
 *   故从各包 test script 的 `--pool=` 字面派生后写进 project 片段（未写 = vitest 4 默认
 *   forks），与逐包形态逐包同池。
 * - 调度：各包 config 自带 maxWorkers 3（factory DEFAULTS）；vitest 4 要求同 groupOrder
 *   的 project maxWorkers 一致，合并后同一 task group 仍 3 worker——并行度与逐包形态
 *   一致，不借合并调并发（调度调整是另一项、需单独 A/B 与裁决）。
 *
 * junit：vitest 的 junit reporter 是根级的（outputFile 只认根 config），合并调用只产一份，
 * 落 node_modules/.cache/taiji-ext-tests/（gitignored；check-slow-tests 的扫描剪枝
 * node_modules，不会误读合并件）；runner 按 `<testsuite name>` 的包目录前缀把它拆回各包
 * `test-results/vitest-junit.xml`（testsuite name / testcase classname 重写为相对包根，
 * 与逐包形态同形），下游消费方（check-slow-tests 扫描、growth gate 新鲜度判读、
 * check-test-results 聚合、check-test-junit-parity 对拍）路径与格式不变。
 *
 * 不可合并包（回退为各自 `pnpm --filter ./<dir> run test`，与 legacy 形态同一条命令）：
 * - vitest.config.ts 声明 `projects:`（嵌套 project，当前 file-lock）：vitest 4.1 的
 *   extends 形态不展开嵌套 project——unit / integration 两池调度契约
 *   （fileParallelism:false 串行尾组 + 逐 project guardProjectSetup）会丢，整包回退；
 * - test script 不是裸 `vitest run [--pool=X]` 形态（带额外 flag 时 runner 无法等价复述）；
 * - 无 vitest.config.ts / 无 test script；
 * - MERGE_EXCLUDED 静态登记：合并形态下 2 轮迭代仍红的包按 abort 判据回退于此，逐条附原因。
 *
 * 与 legacy 形态的已知差异（有意）：legacy `pnpm -r` 默认 bail——首个失败包之后的包不再
 * 跑；合并形态 vitest 跑完全部 project，失败面完整可见。
 *
 * 零收集守卫：legacy 形态下「包收集为空」= vitest exit 1（No test files found），除非
 * config 声明 passWithNoTests；合并调用没有逐包 exit code，runner 以该包的 testsuite 数
 * 复刻判据——零 testsuite 且 config 未声明 passWithNoTests → 整轮 exit 1 并点名。
 *
 * 用法：
 *   node scripts/run-extensions-tests.mjs                      # 全组
 *   node scripts/run-extensions-tests.mjs --only <包目录前缀>   # 缩小范围（可重复）
 *   node scripts/run-extensions-tests.mjs --exclude <包目录>    # 临时排除出合并（回退独立调用，可重复）
 *   node scripts/run-extensions-tests.mjs --list               # 只打印分批计划
 *   node scripts/run-extensions-tests.mjs --legacy             # 整体走逐包形态（= extensions:test:legacy）
 * 退出码：0 全绿 / 1 有包失败或零收集守卫红 / 2 环境错误。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackageNameMap } from './check-ci-vitest-targets.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORK_DIR = join(ROOT, 'node_modules', '.cache', 'taiji-ext-tests')
const MERGED_CONFIG = join(WORK_DIR, 'vitest.merged.config.ts')
const MERGED_JUNIT = join(WORK_DIR, 'vitest-junit.xml')
const VITEST_ENTRY = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs')
/** 包名过滤器 = legacy `pnpm -r --filter '@zhushanwen/pi-*'` 的同一谓词。 */
const PKG_NAME_FILTER = /^@zhushanwen\/pi-/
/** 可合并的 test script 形态：裸 vitest run + 可选 --pool（其它 flag 无法等价复述 → 回退）。 */
const MERGEABLE_TEST_SCRIPT = /^vitest\s+run(?:\s+--pool=(threads|forks|vmThreads|vmForks))?\s*$/
/** vitest 4 的默认 pool（test script 未写 --pool 时的实跑池）。 */
const DEFAULT_POOL = 'forks'
/**
 * 静态排除清单：合并形态下 2 轮迭代仍红的包回退于此（abort 判据），逐条附原因。
 * 当前为空——首批全组合并两轮全绿、用例守恒，无需回退。
 */
const MERGE_EXCLUDED = [
  // { dir: 'extensions/universal/<pkg>', reason: '<合并形态下的失败形态>' },
]

// ── 纯函数（导出供对账 / 复用）────────────────────────────────────────────────

/** 发现 `@zhushanwen/pi-*` 全组成员（与 pnpm-workspace.yaml globs 同源），按目录序。 */
export function discoverPackages(root = ROOT) {
  const nameMap = buildPackageNameMap(root, readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  const pkgs = []
  for (const [name, dir] of nameMap) {
    if (!PKG_NAME_FILTER.test(name)) continue
    const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
    pkgs.push({ name, dir, testScript: typeof manifest.scripts?.test === 'string' ? manifest.scripts.test : null })
  }
  return pkgs.sort((a, b) => a.dir.localeCompare(b.dir))
}

/** 去掉行注释与块注释（字符串字面量内原样保留），供 `projects:` 等特征扫描防注释误报。 */
function stripComments(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) =>
    m.startsWith('/') ? '' : m,
  )
}

/** 判定一个包走合并还是回退；合并包附带 config 路径 / pool / passWithNoTests 特征。 */
export function classifyPackage(pkg, root = ROOT) {
  const configPath = join(root, pkg.dir, 'vitest.config.ts')
  if (pkg.testScript === null) return { mergeable: false, reason: '无 test script' }
  if (!existsSync(configPath)) return { mergeable: false, reason: '无 vitest.config.ts' }
  const configText = readFileSync(configPath, 'utf8')
  if (/\bprojects\s*:/.test(stripComments(configText))) {
    return { mergeable: false, reason: 'vitest.config.ts 声明嵌套 projects（extends 形态不展开，两池调度契约会丢）' }
  }
  const script = MERGEABLE_TEST_SCRIPT.exec(pkg.testScript)
  if (!script) return { mergeable: false, reason: `test script 非裸 vitest run 形态：${pkg.testScript}` }
  return {
    mergeable: true,
    configPath,
    pool: script[1] ?? DEFAULT_POOL,
    passWithNoTests: /\bpassWithNoTests\s*:\s*true\b/.test(stripComments(configText)),
  }
}

/** 分批计划：merged = 进合并调用的包；fallback = 逐包独立调用的包（附原因）。 */
export function planBatches(pkgs, { excludes = [], legacy = false } = {}) {
  const merged = []
  const fallback = []
  for (const pkg of pkgs) {
    const verdict = classifyPackage(pkg)
    const staticExcluded = MERGE_EXCLUDED.find((e) => e.dir === pkg.dir)
    if (legacy) fallback.push({ ...pkg, reason: '--legacy' })
    else if (staticExcluded) fallback.push({ ...pkg, reason: `MERGE_EXCLUDED：${staticExcluded.reason}` })
    else if (excludes.includes(pkg.dir)) fallback.push({ ...pkg, reason: '--exclude' })
    else if (!verdict.mergeable) fallback.push({ ...pkg, reason: verdict.reason })
    else merged.push({ ...pkg, ...verdict })
  }
  return { merged, fallback }
}

/** 生成合并调用的根 config 文本（每次运行重写；路径全部绝对，cwd 无关）。 */
export function renderMergedConfig(merged, { workDir = WORK_DIR, junitPath = MERGED_JUNIT, factoryPath } = {}) {
  const factoryImport = factoryPath ?? relative(workDir, join(ROOT, 'test-guard', 'factory.ts')).split('\\').join('/')
  const lines = merged.map(
    (p) =>
      `\t\t{ extends: ${JSON.stringify(p.configPath)}, root: ${JSON.stringify(join(ROOT, p.dir))}, test: { pool: ${JSON.stringify(p.pool)} } },`,
  )
  return `// 由 scripts/run-extensions-tests.mjs 生成——勿手改、不入库（node_modules/.cache）。
import { taijiTestConfig } from ${JSON.stringify(factoryImport)}

export default taijiTestConfig({
\ttest: {
\t\t// passWithNoTests 是根级（NonProjectOptions）选项：逐包形态里默认档零收集的包（extension-logger）
\t\t// 自带 true；合并后整轮非空即过，逐包零收集由 runner 以 testsuite 数守卫（见 runner 文件头）。
\t\tpassWithNoTests: true,
\t\t// 合并 junit 落 node_modules/.cache（不进各包 test-results，防下游按包路径误读）；runner 拆回各包。
\t\treporters: ['default', 'junit'],
\t\toutputFile: { junit: ${JSON.stringify(junitPath)} },
\t\tprojects: [
${lines.join('\n')}
\t\t],
\t},
})
`
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" ?>\n'
/** vitest junit reporter 的秒格式（en-US、无分组、≤10 位小数）。 */
function formatSeconds(seconds) {
  return seconds.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 10 })
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`))
  return m ? m[1] : undefined
}

/** 单份 junit 的计数：files = testsuite 数；tests = testcase 数；failures / skipped = testsuite 属性求和。 */
export function junitStats(xml) {
  const suites = xml.match(/<testsuite\b[^>]*>/g) ?? []
  const tests = (xml.match(/<testcase\b/g) ?? []).length
  let failures = 0
  let skipped = 0
  for (const suite of suites) {
    failures += Number(attr(suite, 'failures') ?? 0)
    skipped += Number(attr(suite, 'skipped') ?? 0)
  }
  return { files: suites.length, tests, failures, skipped }
}

/**
 * 把合并 junit 拆成逐包 junit（与逐包形态同形：testsuite name / testcase classname 相对包根）。
 * pkgDirs = 相对仓库根的包目录；合并件的 name / classname 是相对根 config root（= 仓库根）的路径，
 * 故按「<pkgDir>/」前缀归属。返回 { byPkg: Map<pkgDir, xml>, unmapped: [testsuite name…] }。
 */
export function splitMergedJunit(xml, pkgDirs) {
  const rootTag = xml.match(/<testsuites\b[^>]*>/)
  if (!rootTag) throw new Error('合并 junit 无 <testsuites> 根元素')
  const byPkg = new Map()
  for (const dir of pkgDirs) byPkg.set(dir, [])
  const unmapped = []
  const blocks = xml.match(/\n[ \t]*<testsuite\b[^>]*>[\s\S]*?<\/testsuite>/g) ?? []
  for (const block of blocks) {
    const open = block.match(/<testsuite\b[^>]*>/)[0]
    const name = attr(open, 'name')
    const dir = pkgDirs.find((d) => name?.startsWith(`${d}/`))
    if (dir === undefined) {
      unmapped.push(name ?? '(无 name)')
      continue
    }
    const prefix = `${dir}/`
    // testsuite 开标签只改 name；标签体只改 classname / file——都用「空格 + 属性名 =」锚定属性起点，
    // 不碰 testcase 的 name 属性（用例名理论上可以以包路径开头）。
    const openIndex = block.indexOf(open)
    const body = block.slice(openIndex + open.length)
    const rewritten =
      block.slice(0, openIndex) +
      open.replace(` name="${prefix}`, ' name="') +
      body.replace(new RegExp(` (classname|file)="${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g'), ' $1="')
    byPkg.get(dir).push(rewritten)
  }
  const docs = new Map()
  for (const [dir, parts] of byPkg) {
    const doc = parts.join('')
    const stats = junitStats(doc)
    const time = (doc.match(/<testsuite\b[^>]*>/g) ?? []).reduce((sum, tag) => sum + Number(attr(tag, 'time') ?? 0), 0)
    const root = `<testsuites name="vitest tests" tests="${stats.tests}" failures="${stats.failures}" errors="0" time="${formatSeconds(time)}">`
    // 每个块自带前导换行与缩进（从合并件原样切出），根标签后不再补换行——与逐包形态字节同形。
    docs.set(dir, `${XML_HEADER}${root}${doc}\n</testsuites>\n`)
  }
  return { byPkg: docs, unmapped }
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

function argValues(name) {
  const values = []
  for (let i = 0; i < process.argv.length; i += 1) if (process.argv[i] === name && i + 1 < process.argv.length) values.push(process.argv[i + 1])
  return values
}

function log(message) {
  console.log(`[ext-tests] ${message}`)
}

function die(message, code = 2) {
  console.error(`[ext-tests] ${message}`)
  console.error('  恢复动作：核对参数后重试；回退通道 = pnpm extensions:test:legacy（逐包原形态）。')
  process.exit(code)
}

function pkgJunitPath(dir) {
  return join(ROOT, dir, 'test-results', 'vitest-junit.xml')
}

function printStats(dir, stats, tag) {
  log(
    `${dir.padEnd(48)} files=${String(stats.files).padStart(3)} tests=${String(stats.tests).padStart(4)} fail=${String(stats.failures).padStart(3)} skip=${String(stats.skipped).padStart(3)}  ${tag}`,
  )
}

function parseCliOptions() {
  return {
    excludes: argValues('--exclude'),
    onlys: argValues('--only'),
    listOnly: process.argv.includes('--list'),
    legacy: process.argv.includes('--legacy'),
  }
}

function selectPackages(all, onlys) {
  if (!onlys.length) return all
  return all.filter((p) => onlys.some((f) => p.dir === f || p.dir.startsWith(f)))
}

/** 输出选包计划；listOnly 时打印合并包清单并返回 true（调用方直接收尾）。 */
function logPlan(selected, merged, fallback, listOnly) {
  log(
    `选中 ${selected.length} 包：合并调用 ${merged.length} 包（1 次 vitest）+ 逐包回退 ${fallback.length} 包；门控 TAIJI_TEST_INTEGRATION=${process.env.TAIJI_TEST_INTEGRATION ?? '(未设)'}`,
  )
  for (const p of fallback) log(`  回退 ${p.dir}：${p.reason}`)
  if (!listOnly) return false
  for (const p of merged) log(`  合并 ${p.dir}（pool=${p.pool}${p.passWithNoTests ? '，passWithNoTests' : ''}）`)
  return true
}

function writeOneMergedPackage(p, doc) {
  mkdirSync(dirname(pkgJunitPath(p.dir)), { recursive: true })
  writeFileSync(pkgJunitPath(p.dir), doc)
  const stats = junitStats(doc)
  printStats(p.dir, stats, 'merged')
  // 零收集守卫 = 逐包形态「No test files found → exit 1」的等价复刻
  if (stats.files === 0 && !p.passWithNoTests) {
    console.error(`[ext-tests] ${p.dir} 合并形态零收集且 config 未声明 passWithNoTests（逐包形态此处 vitest exit 1）——核对 include glob / fs 池登记`)
    return true
  }
  return false
}

/** 拆分合并 junit 到各包并写回；返回是否失败（unmapped 或零收集守卫）。 */
function writeMergedPackages(merged, junitXml) {
  const { byPkg, unmapped } = splitMergedJunit(junitXml, merged.map((p) => p.dir))
  let failed = false
  if (unmapped.length > 0) {
    console.error(`[ext-tests] 合并 junit 含不属于任何合并包的 testsuite（${unmapped.length}）：${unmapped.slice(0, 5).join('、')}`)
    failed = true
  }
  for (const p of merged) {
    if (writeOneMergedPackage(p, byPkg.get(p.dir))) failed = true
  }
  return failed
}

/** 合并调用（1 次 vitest）；返回是否失败。 */
function runMerged(merged) {
  if (merged.length === 0) return false
  mkdirSync(WORK_DIR, { recursive: true })
  rmSync(MERGED_JUNIT, { force: true })
  // 先清各合并包的旧 junit：合并调用若在写 junit 前崩掉，下游不会读到上一轮的陈旧件。
  for (const p of merged) rmSync(pkgJunitPath(p.dir), { force: true })
  writeFileSync(MERGED_CONFIG, renderMergedConfig(merged))
  log(`vitest run --config ${relative(ROOT, MERGED_CONFIG)}（${merged.length} projects）`)
  const startedAt = Date.now()
  const run = spawnSync(process.execPath, [VITEST_ENTRY, 'run', '--config', MERGED_CONFIG], { cwd: ROOT, stdio: 'inherit' })
  const wall = ((Date.now() - startedAt) / 1000).toFixed(1)
  const rc = run.status ?? 1
  log(`合并调用结束 rc=${rc} wall=${wall}s`)
  const rcFailed = rc !== 0
  if (!existsSync(MERGED_JUNIT)) {
    console.error(`[ext-tests] 合并 junit 未落盘（${relative(ROOT, MERGED_JUNIT)}）——vitest 在写报告前退出，无法拆分与判定零收集`)
    return true
  }
  const junitFailed = writeMergedPackages(merged, readFileSync(MERGED_JUNIT, 'utf8'))
  return rcFailed || junitFailed
}

function runOneFallback(p) {
  rmSync(pkgJunitPath(p.dir), { force: true })
  log(`pnpm --filter ./${p.dir} run test（${p.reason}）`)
  const run = spawnSync('pnpm', ['--filter', `./${p.dir}`, 'run', 'test'], { cwd: ROOT, stdio: 'inherit' })
  const rc = run.status ?? 1
  const junit = pkgJunitPath(p.dir)
  if (existsSync(junit)) printStats(p.dir, junitStats(readFileSync(junit, 'utf8')), `fallback rc=${rc}`)
  else log(`${p.dir.padEnd(48)} (无 junit)  fallback rc=${rc}`)
  return rc
}

/** 逐包回退（与 legacy 同一条命令；不 bail，失败面完整可见）；返回是否失败。 */
function runFallback(fallback) {
  let failed = false
  for (const p of fallback) {
    if (runOneFallback(p) !== 0) failed = true
  }
  return failed
}

function main() {
  const { excludes, onlys, listOnly, legacy } = parseCliOptions()

  const all = discoverPackages()
  const selected = selectPackages(all, onlys)
  if (selected.length === 0) die(`--only 过滤后无匹配包：${onlys.join(', ')}`)
  const { merged, fallback } = planBatches(selected, { excludes, legacy })

  if (logPlan(selected, merged, fallback, listOnly)) process.exit(0)

  const mergedFailed = runMerged(merged)
  const fallbackFailed = runFallback(fallback)
  const failed = mergedFailed || fallbackFailed

  log(failed ? 'FAIL：有包失败 / 零收集守卫红（回退通道 pnpm extensions:test:legacy）' : `PASS：${selected.length} 包全绿`)
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
