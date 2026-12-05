#!/usr/bin/env node
/**
 * check-slow-tests.mjs —— CI 慢用例门禁（结果性防线，判据权威 = docs/TEST-STRATEGY.md
 * 「新写测试判据」节）。
 *
 * 解析各包 `test-results/vitest-junit.xml`（vitest config 每次运行自动落盘的用例级
 * 耗时，见 AGENTS.md「用例级耗时报告」），默认组任一用例超阈值即红。e2e-map
 * `E2E-INTEG-*` 规则登记的门控资产文件豁免——它们的耗时属集成组语义（真进程 / 真 IO
 * 用例在 CI 经 TAIJI_TEST_INTEGRATION=1 真跑，本就不受单测层 ≤1s 判据约束）。
 *
 * 用法：node scripts/check-slow-tests.mjs [--max-ms 2000] [--if-fresh]
 *   - CI：各 test job 的 Test 步骤后运行（cwd = 仓库根，扫全部已落盘 junit——每个
 *     job 的工作区只有自己包的 junit，天然按 job 范围判定）
 *   - 本地对账：任意时点跑当前已落盘套件（junit 每次运行覆盖式重写）
 *   - pre-commit（--if-fresh）：只查「本次 staged 测试文件所属包」且 junit 新鲜
 *     （mtime ≥ staged 文件 mtime，即改完真跑过）的包；junit 缺失或陈旧的包黄字
 *     跳过不拦（防陈旧数据误拦与「未跑测试不许提交」的过度强制）；无测试文件
 *     staged 时静默通过
 *
 * --budgets 模式（与默认慢用例模式互斥）：测试耗时预算事后对账（SSOT =
 * scripts/test-budgets.json，预算数字只由用户裁决修改）。用法：
 *   node scripts/check-slow-tests.mjs --budgets scripts/test-budgets.json
 *     [--tier plain|coverage] [--json]
 *     [--junit <pkg>/test-results/vitest-junit.xml]...      包总耗时判定（testsuite time 求和）
 *     [--gate <name> [--wall-seconds <n>]]...               gate 墙钟固定值判定
 *     [--ran-package <pkg>]...                              披露所跑包（影响 gate 判定资格披露）
 *   判定（登记条目 key 精确匹配包相对路径 / gate 名）：包 suites 总和 ≤ budgetMinutes*60；
 *   未登记 = 不判定逐项披露（exit 0）；全部无可判定项 = verdict skip；任一超 = fail（exit 1）；
 *   登记文件缺失/结构非法 = exit 2。--json 输出单一 JSON 对象（verdict/reason/packages/
 *   gates/lines），供 workflow 门禁结构化消费；缺省人读文本。
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { relative, join, resolve, dirname } from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
// L6 后缀统一：测试文件判定正则单源自 scripts/test-file-patterns.mjs（与 vitest 默认
// include 全集对齐；本文件旧正则 /(?:\.test\.(?:ts|tsx|mjs)|\.spec\.ts)$/ 漏 .spec.mjs
// / .js 系后缀——新后缀文件的慢用例不经 --if-fresh 过滤门）
import { TEST_FILE_RE } from './test-file-patterns.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const maxIdx = args.indexOf('--max-ms')
const MAX_MS = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 2000
if (!Number.isFinite(MAX_MS) || MAX_MS <= 0) {
  console.error('[check-slow-tests] --max-ms 需为正数')
  process.exit(2)
}
const IF_FRESH = args.includes('--if-fresh')

// ── --budgets 模式参数 ──
const budgetsIdx = args.indexOf('--budgets')
const BUDGETS_REGISTRY = budgetsIdx >= 0 ? args[budgetsIdx + 1] : null
const JSON_OUT = args.includes('--json')
const tierIdx = args.indexOf('--tier')
const TIER = tierIdx >= 0 ? args[tierIdx + 1] : 'plain'
const budgetJunitPaths = []
for (let i = 0; i < args.length; i++) if (args[i] === '--junit') budgetJunitPaths.push(args[i + 1])
const budgetGateInputs = []
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--gate') continue
  const gate = args[i + 1]
  let wallSeconds = null
  if (args[i + 2] === '--wall-seconds') { wallSeconds = Number(args[i + 3]); i += 3 }
  budgetGateInputs.push({ gate, wallSeconds })
}
const ranPackages = []
for (let i = 0; i < args.length; i++) if (args[i] === '--ran-package') ranPackages.push(args[i + 1])

/** 登记表加载与结构校验（非法 = exit 2，不自动重试）。 */
function loadBudgetRegistry() {
  let raw
  try {
    raw = readFileSync(resolve(ROOT, BUDGETS_REGISTRY), 'utf8')
  } catch {
    console.error(`[check-slow-tests] 登记文件不可读：${BUDGETS_REGISTRY}`)
    process.exit(2)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    console.error(`[check-slow-tests] 登记文件非法 JSON：${BUDGETS_REGISTRY}（${e.message}）`)
    process.exit(2)
  }
  const entries = parsed?._meta?.entries
  if (!Array.isArray(entries)) {
    console.error(`[check-slow-tests] 登记文件结构非法：${BUDGETS_REGISTRY}（_meta.entries 需为数组）`)
    process.exit(2)
  }
  for (const e of entries) {
    if (typeof e?.key !== 'string' || e.key === '' || !Number.isFinite(e?.budgetMinutes) || e.budgetMinutes <= 0) {
      console.error(`[check-slow-tests] 登记文件结构非法：条目需含非空 key 与正数 budgetMinutes（${JSON.stringify(e)}）`)
      process.exit(2)
    }
  }
  return entries
}

/** 单份 junit 的包键 + testsuite 时间总和（<testsuites> 根不计，只加每文件 <testsuite>）。 */
export function junitSuiteSeconds(junitPath) {
  const pkgKey = relative(ROOT, dirname(dirname(junitPath)))
  const xml = readFileSync(junitPath, 'utf8')
  let seconds = 0
  const suites = []
  const cases = []
  for (const m of xml.matchAll(/<testsuite\s[^>]*name="([^"]*)"[^>]*time="([0-9.]+)"/g)) {
    const secs = Number(m[2])
    seconds += secs
    suites.push({ name: m[1], seconds: secs })
  }
  for (const m of xml.matchAll(/<testcase\s+classname="([^"]*)"\s+name="([^"]*)"\s+time="([0-9.]+)"/g)) {
    cases.push({ classname: m[1], name: m[2], seconds: Number(m[3]) })
  }
  suites.sort((a, b) => b.seconds - a.seconds)
  cases.sort((a, b) => b.seconds - a.seconds)
  return { pkgKey, seconds, suites, cases }
}

/** 单份 junit 的包总耗时判定（junit 缺失 / 包未登记 = 披露不判定）。 */
function judgePackageJunit(entries, p, lines, packageResults) {
  const junit = resolve(ROOT, p)
  if (!existsSync(junit)) {
    lines.push(`junit 缺失（不判定）：${p}`)
    return
  }
  const { pkgKey, seconds, suites, cases } = junitSuiteSeconds(junit)
  const entry = entries.find((e) => e.key === pkgKey)
  if (!entry) {
    lines.push(`包 ${pkgKey}：未登记预算（不判定，披露）——suiteSeconds=${seconds.toFixed(3)}s`)
    packageResults.push({ key: pkgKey, status: 'unregistered', seconds: Number(seconds.toFixed(3)) })
    return
  }
  const status = seconds <= entry.budgetMinutes * 60 ? 'pass' : 'fail'
  lines.push(`包 ${pkgKey}：${status}——suiteSeconds=${seconds.toFixed(3)}s / budget=${entry.budgetMinutes}min`)
  packageResults.push({
    key: pkgKey,
    status,
    seconds: Number(seconds.toFixed(3)),
    budget: entry.budgetMinutes * 60,
    ...(status === 'fail'
      ? { top: { suites: suites.slice(0, 3), cases: cases.slice(0, 5) } }
      : {}),
  })
}

/** 单道 gate 的墙钟固定值判定（gate 未登记 / 缺 --wall-seconds 证据 = 披露不判定）。 */
function judgeGateInput(entries, g, lines, gateResults) {
  const entry = entries.find((e) => e.key === g.gate)
  if (!entry) {
    lines.push(`gate ${g.gate}：未登记固定预算（不判定，披露）${g.wallSeconds !== null ? `——wallSeconds=${g.wallSeconds}s` : '（无 timing 证据）'}`)
    gateResults.push({ gate: g.gate, status: 'unregistered', wallSeconds: g.wallSeconds })
    return
  }
  if (g.wallSeconds === null || !Number.isFinite(g.wallSeconds)) {
    lines.push(`gate ${g.gate}：缺 --wall-seconds 证据（不判定，披露）`)
    gateResults.push({ gate: g.gate, status: 'no-evidence', budget: entry.budgetMinutes * 60 })
    return
  }
  const budget = entry.budgetMinutes * 60
  const status = g.wallSeconds <= budget ? 'pass' : 'fail'
  lines.push(`gate ${g.gate}：${status}——wallSeconds=${g.wallSeconds}s / budget=${entry.budgetMinutes}min`)
  gateResults.push({ gate: g.gate, status, wallSeconds: g.wallSeconds, budget })
}

/** --budgets 对账主流程（判定口径见文件头）。 */
function budgetsMain() {
  const entries = loadBudgetRegistry()
  const lines = [`tier=${TIER}`, `registry=${BUDGETS_REGISTRY}`]
  const packageResults = []
  const gateResults = []

  for (const p of budgetJunitPaths) judgePackageJunit(entries, p, lines, packageResults)
  for (const g of budgetGateInputs) judgeGateInput(entries, g, lines, gateResults)

  const judged = [...packageResults, ...gateResults].filter((r) => r.status === 'pass' || r.status === 'fail')
  let verdict
  let reason
  if (judged.some((r) => r.status === 'fail')) {
    verdict = 'fail'
    reason = '存在超预算项（详见 packages/gates 的 fail 条目与 lines）；正面修法见 pr-cr-fix SKILL 耗时预算门禁节，禁止抬高预算数字（改预算须用户裁决）'
  } else if (judged.length === 0) {
    verdict = 'skip'
    reason = `登记表无适用于本次对账的条目（tier=${TIER}，包 ${budgetJunitPaths.length} 个 / gate ${budgetGateInputs.length} 道全部未登记或缺证据）——不阻塞，接线随门禁改造补登记`
  } else {
    verdict = 'pass'
    reason = `全部判定项在预算内（${judged.length} 项）`
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ verdict, reason, packages: packageResults, gates: gateResults, lines }))
  } else {
    for (const l of lines) console.log(`[check-slow-tests] ${l}`)
    console.log(`[check-slow-tests] ${verdict.toUpperCase()}：${reason}`)
  }
  process.exit(verdict === 'fail' ? 1 : 0)
}

/** staged 测试文件 → junit 落点所属包；扩展包与 Electron 主进程不是一级目录。 */
export function packageForTestFile(file) {
  return file.match(/^(packages\/[^/]+|apps\/electron\/main|apps\/[^/]+|extensions\/[^/]+\/[^/]+)\//)?.[1] ?? null
}

/** 递归收集 <root>/…​/test-results/vitest-junit.xml（剪枝依赖、构建产物与临时基线） */
export function findJunitFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', '.tmp'].includes(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'test-results') {
        const junit = join(full, 'vitest-junit.xml')
        if (existsSync(junit)) out.push(junit)
        continue
      }
      findJunitFiles(full, out)
    }
  }
  return out
}

/** 门控资产文件集合（仓库相对路径）——e2e-map E2E-INTEG-* 规则的全部 assets */
function gatedAssetSet() {
  const mapPath = join(ROOT, 'docs/testing/e2e-map.json')
  if (!existsSync(mapPath)) return new Set()
  const map = JSON.parse(readFileSync(mapPath, 'utf8'))
  const set = new Set()
  for (const rule of map.rules ?? []) {
    if (!String(rule.id ?? '').startsWith('E2E-INTEG-')) continue
    for (const asset of rule.assets ?? []) {
      if (typeof asset.ref === 'string') set.add(asset.ref)
    }
  }
  return set
}

/** --if-fresh：按 staged 测试文件过滤出「该查」的 junit（新鲜 = 改完真跑过）。
 *  返回 null 表示静默通过（无测试文件 staged / 非 git 上下文）。 */
function freshJunitFilter(junitFiles) {
  let staged = []
  try {
    staged = execSync('git diff --cached --name-only --diff-filter=ACMR', { cwd: ROOT, encoding: 'utf-8' })
      .split('\n')
      .filter((f) => TEST_FILE_RE.test(f))
  } catch {
    return { pass: true, files: [] }
  }
  if (staged.length === 0) return { pass: true, files: [] }
  const pkgCutoff = new Map() // junit 落点所属包 → staged 文件最新 mtime
  for (const f of staged) {
    const pkgRel = packageForTestFile(f)
    if (!pkgRel || !existsSync(join(ROOT, f))) continue
    const t = statSync(join(ROOT, f)).mtimeMs
    pkgCutoff.set(pkgRel, Math.max(pkgCutoff.get(pkgRel) ?? 0, t))
  }
  if (pkgCutoff.size === 0) return { pass: true, files: [] }
  const files = []
  const stale = []
  const junitPkgs = new Set()
  for (const junit of junitFiles) {
    const pkgRel = relative(ROOT, dirname(dirname(junit)))
    const cutoff = pkgCutoff.get(pkgRel)
    if (cutoff === undefined) continue // 该包本次无测试改动，不查
    junitPkgs.add(pkgRel)
    if (statSync(junit).mtimeMs >= cutoff) files.push(junit)
    else stale.push(pkgRel)
  }
  for (const pkgRel of pkgCutoff.keys()) {
    if (!junitPkgs.has(pkgRel)) stale.push(pkgRel) // 有 staged 改动但 junit 缺失
  }
  return { pass: false, files, stale }
}

function main() {
  if (BUDGETS_REGISTRY !== null) budgetsMain()
  let junitFiles = findJunitFiles(ROOT, [])
  if (IF_FRESH) {
    const filter = freshJunitFilter(junitFiles)
    if (filter.pass) return // 无测试文件 staged：静默通过
    if (filter.stale.length > 0) {
      console.warn(`⚠ [check-slow-tests] junit 缺失或早于 staged 测试文件，跳过这些包的本地慢用例检查（建议提交前重跑对应包测试）：${filter.stale.join('、')}`)
    }
    if (filter.files.length === 0) return // 相关包全部陈旧：提示已给，不拦
    junitFiles = filter.files
  }
  if (junitFiles.length === 0) {
    console.error('[check-slow-tests] 未找到任何 test-results/vitest-junit.xml——先跑测试（junit 由 vitest config 自动落盘）再执行本门禁。')
    process.exit(2)
  }
  const exempt = gatedAssetSet()
  const offenders = []
  let cases = 0
  let exemptedCases = 0
  for (const junit of junitFiles) {
    const pkgDir = dirname(dirname(junit)) // …/<pkg>/test-results → <pkg>
    const pkgRel = relative(ROOT, pkgDir)
    const xml = readFileSync(junit, 'utf8')
    for (const m of xml.matchAll(/<testcase\s+classname="([^"]*)"\s+name="([^"]*)"\s+time="([0-9.]+)"/g)) {
      const [, classname, name, time] = m
      const secs = Number(time)
      if (!Number.isFinite(secs) || secs * 1000 <= MAX_MS) continue
      cases += 1
      const cls = classname.replace(/\\/g, '/').replace(/^\.\//, '')
      const repoRel = cls.startsWith(`${pkgRel}/`) ? cls : `${pkgRel}/${cls}`
      if (exempt.has(repoRel)) {
        exemptedCases += 1
        continue
      }
      offenders.push(`  ${repoRel}  「${name}」  ${secs.toFixed(2)}s`)
    }
  }
  if (offenders.length > 0) {
    console.error(`[check-slow-tests] 默认组存在超 ${MAX_MS}ms 的用例（判据 = docs/TEST-STRATEGY.md「新写测试判据」）：`)
    console.error(offenders.join('\n'))
    console.error('  [恢复动作] 按判据处置：确定性同步化 / 缩数据量 / 挂 TAIJI_TEST_INTEGRATION 门控（并在 e2e-map 登记 E2E-INTEG 规则）；')
    console.error('            真进程或性能水位语义确需保留时挂门控，不留在默认组。')
    process.exit(1)
  }
  const exemptFiles = exempt.size
  console.log(`[check-slow-tests] OK（${junitFiles.length} 份 junit，超阈值 ${cases} 条中 ${exemptedCases} 条为门控资产豁免、默认组零慢用例；豁免清单 = e2e-map E2E-INTEG-* ${exemptFiles} 个文件）`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
