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
 * scripts/test-budgets.json，预算数字只由用户裁决修改）。判定口径 = 包级进程树 CPU
 * （user+sys 秒；/usr/bin/time 的 wait4 rusage 覆盖整棵已收割子树，与
 * scripts/run-unit-tests.mjs 同源口径；墙钟受并发负载摆动同包实测 2.1 倍，不作为
 * 判定口径）。用法：
 *   node scripts/check-slow-tests.mjs --budgets scripts/test-budgets.json
 *     [--tier plain|coverage] [--json]
 *     [--cpu-evidence <coverage.json>]...                   包级进程树 CPU 证据
 *                                                           （timing.packages[key].cpuSeconds，
 *                                                           测量方 /usr/bin/time 落盘）
 *     [--junit <pkg>/test-results/vitest-junit.xml]...      归因输入（超预算时列最慢套件/用例；
 *                                                           墙钟只披露不判红，存量条目除外）
 *     [--gate <name> [--wall-seconds <n>] [--cpu-seconds <n>]]...
 *                                                           gate 级证据（--cpu-seconds 参与
 *                                                           CPU 判定；--wall-seconds 只归因）
 *     [--ran-package <pkg>]...                              披露所跑包（gate 判定资格披露）
 *     [--machine <model>]                                   本机型号注入（缺省 sysctl hw.model；
 *                                                           仅测试与诊断用）
 *   判定（登记条目 key 精确匹配包相对路径 / gate 名）：
 *   - metric=cpu-seconds 条目：判定阶梯（首环不成立即披露停判，不带病判定）——前提字段
 *     maxWorkers/machineClass 齐 → 本机型号与 machineClass 一致（换机器类别必须重标定）→
 *     预算数字已裁决（status=active）→ CPU 证据在手 → 证据 max_workers 与登记 maxWorkers
 *     一致（并行档位不同 CPU 读数不可比）→ cpuSeconds ≤ budgetCpuSeconds 判 pass/fail。
 *     junit 墙钟与登记 diagnosticWallMinutes 只作归因披露（fail 时附最慢套件/用例）。
 *   - 无 metric 的存量条目（budgetMinutes）：沿旧墙钟口径判 junit suites 求和（兼容
 *     迁移前登记，新登记禁止——cpu-seconds 条目结构见 scripts/test-budgets.json
 *     _meta.fieldNotes）。
 *   未登记 = 不判定逐项披露（exit 0）；全部无可判定项 = verdict skip；任一超 = fail（exit 1）；
 *   登记文件缺失/结构非法 = exit 2。测量期持机器级互斥锁
 *   （<tmpdir>/taiji-test-budget-measure.lock，实现单源 = quality-gates 的 acquireGateLock：
 *   冲突即报错退出，不等待不重试）= exit 2。--json 输出单一 JSON 对象（verdict/reason/
 *   packages/gates/lines），供 workflow 门禁结构化消费；缺省人读文本。
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { relative, join, resolve, dirname } from 'node:path'
import { execSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
// L6 后缀统一：测试文件判定正则单源自 scripts/test-file-patterns.mjs（与 vitest 默认
// include 全集对齐；本文件旧正则 /(?:\.test\.(?:ts|tsx|mjs)|\.spec\.ts)$/ 漏 .spec.mjs
// / .js 系后缀——新后缀文件的慢用例不经 --if-fresh 过滤门）
import { TEST_FILE_RE } from './test-file-patterns.mjs'
// CPU 预算数字引用单源：budgetRef 条目的判定数字直接 import 全仓树 CPU 预算唯一登记处
// 的常量，登记表只留引用不抄数字（禁止第二份实现）。acquireGateLock 同理单源复用——
// 测量锁语义与 quality-gates 锁严格一致（无主回收走确定性事实判定，冲突即退不等待）。
import { CPU_BUDGET_SECONDS } from './run-unit-tests.mjs'
import { acquireGateLock } from './quality-gates.mjs'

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
  let cpuSeconds = null
  let j = i + 2
  while (args[j] === '--wall-seconds' || args[j] === '--cpu-seconds') {
    const value = Number(args[j + 1])
    if (Number.isFinite(value)) {
      if (args[j] === '--wall-seconds') wallSeconds = value
      else cpuSeconds = value
    }
    j += 2
  }
  budgetGateInputs.push({ gate, wallSeconds, cpuSeconds })
  i = j - 1
}
const ranPackages = []
for (let i = 0; i < args.length; i++) if (args[i] === '--ran-package') ranPackages.push(args[i + 1])
const cpuEvidencePaths = []
for (let i = 0; i < args.length; i++) if (args[i] === '--cpu-evidence') cpuEvidencePaths.push(args[i + 1])
// 本机型号注入：生产口径 = sysctl hw.model 单源（与 scripts/test-growth-snapshot.json 同源），
// 注入仅测试与诊断用——不改变判定逻辑，只替换 machineClass 核对源。
const machineIdx = args.indexOf('--machine')
const MACHINE_OVERRIDE = machineIdx >= 0 && args[machineIdx + 1] ? args[machineIdx + 1] : null

// ── cpu-seconds 条目常量（字段语义 SSOT = scripts/test-budgets.json _meta.fieldNotes）──
// metric 值域：唯一现值 cpu-seconds（进程树 CPU）。新增口径先改此处与 fieldNotes 再接线。
const CPU_METRIC = 'cpu-seconds'
// budgetRef 唯一合法引用：全仓树 CPU 预算唯一登记处 = scripts/run-unit-tests.mjs，
// 检查器直接 import 其常量比较，登记表只留引用不抄数字（禁止第二份实现）。
const BUDGET_REF_SSOT = 'scripts/run-unit-tests.mjs CPU_BUDGET_SECONDS'
// status 值域：pending-calibration = 键位已登记、数字待标定 + 用户裁决（不判定只披露）。
const ENTRY_STATUSES = ['active', 'pending-calibration']

/** 登记文件读取与 JSON 解析（非法 = exit 2，不自动重试）。 */
function readBudgetRegistryJson() {
  let raw
  try {
    raw = readFileSync(resolve(ROOT, BUDGETS_REGISTRY), 'utf8')
  } catch {
    console.error(`[check-slow-tests] 登记文件不可读：${BUDGETS_REGISTRY}`)
    process.exit(2)
  }
  try {
    return JSON.parse(raw)
  } catch (e) {
    console.error(`[check-slow-tests] 登记文件非法 JSON：${BUDGETS_REGISTRY}（${e.message}）`)
    process.exit(2)
  }
}

/** 单条目校验的失败报告（exit 2 单点，输出含条目原文）。 */
function failEntry(entry, why) {
  console.error(`[check-slow-tests] 登记文件结构非法：${why}（${JSON.stringify(entry)}）`)
  process.exit(2)
}

/** 存量墙钟条目判定（无 metric 字段：budgetMinutes 口径，仅兼容迁移前登记，新登记禁止）。 */
function isLegacyWallClockEntry(e) {
  return e.metric === undefined
}

function validateLegacyEntry(e) {
  if (!Number.isFinite(e?.budgetMinutes) || e.budgetMinutes <= 0) failEntry(e, '存量条目需正数 budgetMinutes')
}

/** active cpu-seconds 条目：需正数预算数字，或 budgetRef 指向全仓 CPU 预算唯一登记处。 */
function validateActiveCpuEntry(e) {
  const hasNumber = Number.isFinite(e?.budgetCpuSeconds) && e.budgetCpuSeconds > 0
  if (!hasNumber && e.budgetRef !== BUDGET_REF_SSOT) {
    failEntry(e, `active 条目需正数 budgetCpuSeconds，或 budgetRef 指向全仓 CPU 预算唯一登记处（${BUDGET_REF_SSOT}）`)
  }
}

/** cpu-seconds 条目的 metric/status/预算一致性校验。 */
function validateCpuEntry(e) {
  if (e.metric !== CPU_METRIC) failEntry(e, `未知 metric=${e.metric}（现值只支持 ${CPU_METRIC}）`)
  const status = e.status ?? 'pending-calibration'
  if (!ENTRY_STATUSES.includes(status)) failEntry(e, `未知 status=${status}（值域 ${ENTRY_STATUSES.join(' / ')}）`)
  if (status === 'active') return validateActiveCpuEntry(e)
  if (e.budgetCpuSeconds !== undefined) {
    failEntry(e, 'pending-calibration 条目不得携带 budgetCpuSeconds——预算数字须用户裁决后连同 status=active 一并登记')
  }
}

/** 单条目校验阶梯：key 完备 → 存量墙钟 / cpu-seconds 分支。 */
function validateRegistryEntry(e) {
  if (typeof e?.key !== 'string' || e.key === '') failEntry(e, '条目需含非空 key')
  if (isLegacyWallClockEntry(e)) return validateLegacyEntry(e)
  validateCpuEntry(e)
}

/** 登记表加载与结构校验（非法 = exit 2，不自动重试）。只做结构面：key / metric 值域 /
 *  状态与预算数字一致性；前提字段（maxWorkers/machineClass）的完备性在判定阶梯上披露
 *  （方向与「未登记不判定」一致，不拦登记文件本身）。 */
function loadBudgetRegistry() {
  const parsed = readBudgetRegistryJson()
  const entries = parsed?._meta?.entries
  if (!Array.isArray(entries)) {
    console.error(`[check-slow-tests] 登记文件结构非法：${BUDGETS_REGISTRY}（_meta.entries 需为数组）`)
    process.exit(2)
  }
  for (const e of entries) validateRegistryEntry(e)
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

/** 正整数守卫（前提字段形态校验用）。 */
function isPositiveInt(v) {
  return Number.isInteger(v) && v > 0
}

/** 本机型号（machineClass 前提核对源）：sysctl hw.model 原值；非 mac / 读不到 = null。
 *  --machine 注入仅测试与诊断用（生产口径 = sysctl 单源，与 scripts/test-growth-snapshot.json
 *  _meta.machineClass 同源同值）。 */
function currentMachineModel() {
  if (MACHINE_OVERRIDE !== null) return MACHINE_OVERRIDE
  const r = spawnSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' })
  const out = (r.stdout ?? '').trim()
  return r.status === 0 && out ? out : null
}

/** 一份 CPU 证据（coverage.json 形态）：timing.packages[key].cpuSeconds = 该包进程树 CPU
 *  （测量方 /usr/bin/time rusage user+sys 落盘，与 run-unit-tests 同源口径）；
 *  timing.max_workers = 测量时 vitest 并行度（与登记 maxWorkers 对账：档位不同 CPU 读数
 *  不可比）。缺 cpuSeconds 的包不入表（= 该包缺证据，由判定阶梯披露）。 */
function parseCpuEvidence(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolve(ROOT, path), 'utf8'))
  } catch (e) {
    return { ok: false, error: `不可读（${e.message.slice(0, 80)}）` }
  }
  const timing = parsed?.timing
  if (!timing || typeof timing !== 'object') return { ok: false, error: '缺 timing 节（测量方未写入 CPU 证据）' }
  const cpuByPkg = new Map()
  for (const [pkg, t] of Object.entries(timing.packages ?? {})) {
    const cpu = t?.cpuSeconds
    if (Number.isFinite(cpu) && cpu >= 0) cpuByPkg.set(pkg, cpu)
  }
  const maxWorkers = isPositiveInt(timing.max_workers) ? timing.max_workers : null
  return { ok: true, cpuByPkg, maxWorkers }
}

/** 汇载全部 --cpu-evidence 文件：不可读者逐份披露后跳过；可读者的 cpuByPkg 后份覆盖前份，
 *  maxWorkers 取最后一份非空值。 */
function loadCpuEvidence(lines) {
  const cpuByPkg = new Map()
  let maxWorkers = null
  for (const p of cpuEvidencePaths) {
    const e = parseCpuEvidence(p)
    if (!e.ok) {
      lines.push(`CPU 证据 ${p}：${e.error}（不判定，披露）`)
      continue
    }
    for (const [k, v] of e.cpuByPkg) cpuByPkg.set(k, v)
    if (e.maxWorkers !== null) maxWorkers = e.maxWorkers
  }
  return { cpuByPkg, maxWorkers }
}

/** 条目的 CPU 预算数字：budgetRef → import 全仓唯一登记处常量（单源）；budgetCpuSeconds 直读。
 *  都无 = null（待标定）。 */
function entryBudgetCpuSeconds(entry) {
  if (entry.budgetRef === BUDGET_REF_SSOT) return CPU_BUDGET_SECONDS
  return Number.isFinite(entry.budgetCpuSeconds) && entry.budgetCpuSeconds > 0 ? entry.budgetCpuSeconds : null
}

/** 前提字段完备性：cpu-seconds 条目需 machineClass（非空字符串）+ maxWorkers（正整数精确
 *  档位，或非空字符串编排语义说明——后者不参与机器对账）。 */
function entryPreconditionsReady(entry) {
  const maxWorkersOk = isPositiveInt(entry.maxWorkers) || (typeof entry.maxWorkers === 'string' && entry.maxWorkers !== '')
  return maxWorkersOk && typeof entry.machineClass === 'string' && entry.machineClass !== ''
}

/** 单份 junit 输入的包级判定入口：junit 缺失 / 包未登记 = 披露不判定；按条目口径分派
 *  存量墙钟 / cpu-seconds 判定。junit 墙钟在 CPU 口径下只作归因（fail 附最慢清单）。 */
function judgePackageInput(entries, p, evidence, lines, packageResults) {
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
  if (entry.metric === undefined) {
    judgePackageWallLegacy(entry, pkgKey, seconds, suites, cases, lines, packageResults)
    return
  }
  judgePackageCpu(entry, pkgKey, seconds, suites, cases, evidence, lines, packageResults)
}

/** [judgePackageInput 拆分] 存量墙钟条目（无 metric）：junit suites 求和 ≤ budgetMinutes*60。
 *  仅兼容迁移前登记；新登记禁止（cpu-seconds 口径见文件头与登记表 fieldNotes）。 */
function judgePackageWallLegacy(entry, pkgKey, seconds, suites, cases, lines, packageResults) {
  const status = seconds <= entry.budgetMinutes * 60 ? 'pass' : 'fail'
  lines.push(`包 ${pkgKey}：${status}——suiteSeconds=${seconds.toFixed(3)}s / budget=${entry.budgetMinutes}min（存量墙钟口径，迁移 cpu-seconds 后退役）`)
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

/** [judgePackageInput 拆分] cpu-seconds 条目判定阶梯（文件头口径；首环不成立即披露停判）。
 *  墙钟与 diagnosticWallMinutes 只归因：fail 时附 junit 最慢套件/用例，供定位「哪里涨了」。 */
function judgePackageCpu(entry, pkgKey, wallSeconds, suites, cases, evidence, lines, packageResults) {
  const wallNote = `wall(归因)=${wallSeconds.toFixed(3)}s${Number.isFinite(entry.diagnosticWallMinutes) && entry.diagnosticWallMinutes > 0 ? ` / diagnostic=${entry.diagnosticWallMinutes}min（不判红）` : ''}`
  const wallAttribution = Number(wallSeconds.toFixed(3))
  if (!entryPreconditionsReady(entry)) {
    lines.push(`包 ${pkgKey}：登记缺前提（不判定，披露）——cpu-seconds 条目需 maxWorkers 与 machineClass（并行档位与机器类别改变 CPU 读数，缺前提的数字不可比）；${wallNote}`)
    packageResults.push({ key: pkgKey, status: 'missing-precondition', wallSeconds: wallAttribution })
    return
  }
  const machine = currentMachineModel()
  if (machine !== entry.machineClass) {
    lines.push(`包 ${pkgKey}：机器类别不符（不判定，披露）——登记 machineClass=${entry.machineClass}，本机=${machine ?? '未知'}；CPU 读数随核型落位漂移，换机器类别须重标定；${wallNote}`)
    packageResults.push({ key: pkgKey, status: 'machine-mismatch', machineClass: entry.machineClass, localMachine: machine, wallSeconds: wallAttribution })
    return
  }
  const budget = entryBudgetCpuSeconds(entry)
  if (budget === null) {
    lines.push(`包 ${pkgKey}：预算待标定（不判定，披露）——status=pending-calibration，数字待机器级测量锁落地后第一轮标定 + 用户裁决；${wallNote}`)
    packageResults.push({ key: pkgKey, status: 'pending-calibration', wallSeconds: wallAttribution })
    return
  }
  if (!evidence.cpuByPkg.has(pkgKey)) {
    lines.push(`包 ${pkgKey}：缺进程树 CPU 证据（不判定，披露）——需 --cpu-evidence（coverage.json timing.packages[${pkgKey}].cpuSeconds，由测量方 /usr/bin/time 落盘）；${wallNote}`)
    packageResults.push({ key: pkgKey, status: 'no-evidence', wallSeconds: wallAttribution })
    return
  }
  if (isPositiveInt(entry.maxWorkers) && evidence.maxWorkers !== null && evidence.maxWorkers !== entry.maxWorkers) {
    lines.push(`包 ${pkgKey}：并行档位不符（不判定，披露）——证据 max_workers=${evidence.maxWorkers}，登记 maxWorkers=${entry.maxWorkers}；并发度不同 CPU 读数不可比（满核实测膨胀 +59%、4 进程 +39%）；${wallNote}`)
    packageResults.push({ key: pkgKey, status: 'tier-mismatch', maxWorkers: entry.maxWorkers, evidenceMaxWorkers: evidence.maxWorkers, wallSeconds: wallAttribution })
    return
  }
  const cpu = evidence.cpuByPkg.get(pkgKey)
  const status = cpu <= budget ? 'pass' : 'fail'
  lines.push(`包 ${pkgKey}：${status}——cpuSeconds=${cpu.toFixed(1)}s / budgetCpuSeconds=${budget}s（进程树 CPU，maxWorkers=${entry.maxWorkers}@${entry.machineClass}）；${wallNote}`)
  packageResults.push({
    key: pkgKey,
    status,
    cpuSeconds: Number(cpu.toFixed(3)),
    budget,
    maxWorkers: entry.maxWorkers,
    machineClass: entry.machineClass,
    wallSeconds: wallAttribution,
    ...(status === 'fail'
      ? { top: { suites: suites.slice(0, 3), cases: cases.slice(0, 5) } }
      : {}),
  })
}

/** gate 证据摘要（披露行尾；无任何证据 = 无 timing 证据）。 */
function gateEvidenceSummary(g) {
  const parts = []
  if (g.wallSeconds !== null) parts.push(`wallSeconds=${g.wallSeconds}s`)
  if (Number.isFinite(g.cpuSeconds)) parts.push(`cpuSeconds=${g.cpuSeconds}s`)
  return parts.length > 0 ? `——${parts.join(' / ')}` : '（无 timing 证据）'
}

/** 单道 gate 的证据判定（gate 未登记 / 缺证据 = 披露不判定）。cpu-seconds 条目吃 --cpu-seconds；
 *  --wall-seconds 只归因披露不判红（墙钟不作为预算口径）。 */
function judgeGateInput(entries, g, lines, gateResults) {
  const entry = entries.find((e) => e.key === g.gate)
  if (!entry) {
    lines.push(`gate ${g.gate}：未登记固定预算（不判定，披露）${gateEvidenceSummary(g)}`)
    gateResults.push({ gate: g.gate, status: 'unregistered', wallSeconds: g.wallSeconds, ...(Number.isFinite(g.cpuSeconds) ? { cpuSeconds: g.cpuSeconds } : {}) })
    return
  }
  if (entry.metric === undefined) {
    judgeGateWallLegacy(entry, g, lines, gateResults)
    return
  }
  if (!entryPreconditionsReady(entry)) {
    lines.push(`gate ${g.gate}：登记缺前提（不判定，披露）——cpu-seconds 条目需 maxWorkers 与 machineClass`)
    gateResults.push({ gate: g.gate, status: 'missing-precondition', wallSeconds: g.wallSeconds })
    return
  }
  const machine = currentMachineModel()
  if (machine !== entry.machineClass) {
    lines.push(`gate ${g.gate}：机器类别不符（不判定，披露）——登记 machineClass=${entry.machineClass}，本机=${machine ?? '未知'}；换机器类别须重标定`)
    gateResults.push({ gate: g.gate, status: 'machine-mismatch', machineClass: entry.machineClass, localMachine: machine })
    return
  }
  const budget = entryBudgetCpuSeconds(entry)
  if (budget === null) {
    lines.push(`gate ${g.gate}：预算待标定（不判定，披露）——status=pending-calibration，数字待第一轮标定 + 用户裁决`)
    gateResults.push({ gate: g.gate, status: 'pending-calibration', wallSeconds: g.wallSeconds })
    return
  }
  if (!Number.isFinite(g.cpuSeconds) || g.cpuSeconds < 0) {
    lines.push(`gate ${g.gate}：缺 --cpu-seconds 证据（不判定，披露）${g.wallSeconds !== null ? `——wallSeconds=${g.wallSeconds}s 为墙钟口径，只归因不判红` : '（无证据）'}`)
    gateResults.push({ gate: g.gate, status: 'no-evidence', ...(g.wallSeconds !== null ? { wallSeconds: g.wallSeconds } : {}) })
    return
  }
  const status = g.cpuSeconds <= budget ? 'pass' : 'fail'
  lines.push(`gate ${g.gate}：${status}——cpuSeconds=${g.cpuSeconds}s / budgetCpuSeconds=${budget}s（maxWorkers=${entry.maxWorkers}@${entry.machineClass}）`)
  gateResults.push({ gate: g.gate, status, cpuSeconds: g.cpuSeconds, budget, maxWorkers: entry.maxWorkers, machineClass: entry.machineClass })
}

/** [judgeGateInput 拆分] 存量墙钟条目（无 metric）：--wall-seconds ≤ budgetMinutes*60。 */
function judgeGateWallLegacy(entry, g, lines, gateResults) {
  if (g.wallSeconds === null || !Number.isFinite(g.wallSeconds)) {
    lines.push(`gate ${g.gate}：缺 --wall-seconds 证据（不判定，披露）`)
    gateResults.push({ gate: g.gate, status: 'no-evidence', budget: entry.budgetMinutes * 60 })
    return
  }
  const budget = entry.budgetMinutes * 60
  const status = g.wallSeconds <= budget ? 'pass' : 'fail'
  lines.push(`gate ${g.gate}：${status}——wallSeconds=${g.wallSeconds}s / budget=${entry.budgetMinutes}min（存量墙钟口径，迁移 cpu-seconds 后退役）`)
  gateResults.push({ gate: g.gate, status, wallSeconds: g.wallSeconds, budget })
}

// ── 测量期机器级互斥锁 ──
// 预算对账比较的数字只有在「同机、同并行档位、无并发测量」条件下产生才可比：登记前提字段
// maxWorkers / machineClass 承载前两项，本锁承载第三项——机器级（不分 worktree 桶）串行化
// budget 对账与其证据测量窗口。实现单源 = quality-gates 的 acquireGateLock（无主回收走
// 确定性事实判定；冲突即报错退出，不等待不重试——等待窗已随时间机制删除裁决退役）。
export const MEASURE_LOCK_PATH = join(tmpdir(), 'taiji-test-budget-measure.lock')

/** 取机器级测量锁；冲突 = 环境错误 exit 2（不等待不重试，与 quality-gates 锁同语义）。 */
function acquireMeasureLockOrDie() {
  try {
    return acquireGateLock(MEASURE_LOCK_PATH)
  } catch {
    let holder = '未知'
    try {
      const parsed = JSON.parse(readFileSync(MEASURE_LOCK_PATH, 'utf8'))
      if (typeof parsed?.pid === 'number') holder = String(parsed.pid)
    } catch {
      // 锁内容不可读（损坏残留）——holder 保持未知，恢复动作不变
    }
    console.error(`[check-slow-tests] 测量互斥锁冲突：${MEASURE_LOCK_PATH} 被进程 ${holder} 持有（budget 对账测量期机器级互斥，不等待不重试）。恢复：确认另一测量 / 对账结束后重跑；无进程在跑（pid 复用 / 异常残留）则删除该锁文件后重跑`)
    process.exit(2)
  }
}

/** --budgets 对账主流程（判定口径见文件头）。全程持机器级测量锁（含判定与输出组装，
 *  finally 释放——fail 退出路径同样不留锁残留）。 */
function budgetsMain() {
  const entries = loadBudgetRegistry()
  const releaseMeasureLock = acquireMeasureLockOrDie()
  const lines = [`tier=${TIER}`, `registry=${BUDGETS_REGISTRY}`]
  const packageResults = []
  const gateResults = []
  try {
    const evidence = loadCpuEvidence(lines)
    if (ranPackages.length > 0) lines.push(`实跑包 ${ranPackages.length} 个（gate 判定资格披露）`)
    for (const p of budgetJunitPaths) judgePackageInput(entries, p, evidence, lines, packageResults)
    for (const g of budgetGateInputs) judgeGateInput(entries, g, lines, gateResults)
  } finally {
    releaseMeasureLock()
  }

  const judged = [...packageResults, ...gateResults].filter((r) => r.status === 'pass' || r.status === 'fail')
  let verdict
  let reason
  if (judged.some((r) => r.status === 'fail')) {
    verdict = 'fail'
    reason = '存在超预算项（详见 packages/gates 的 fail 条目与 lines）；正面修法见 pr-cr-fix SKILL 耗时预算门禁节，禁止抬高预算数字（改预算须用户裁决）'
  } else if (judged.length === 0) {
    verdict = 'skip'
    reason = `无可判定项（tier=${TIER}，包 ${budgetJunitPaths.length} 个 / gate ${budgetGateInputs.length} 道全部未登记、缺前提或缺 CPU 证据——判定口径 = 进程树 CPU，登记条目 status=active 且测量方落盘 cpuSeconds 后生效）——不阻塞`
  } else {
    verdict = 'pass'
    reason = `全部判定项在预算内（${judged.length} 项，进程树 CPU 口径）`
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
/** staged 里是否有测试文件（与 freshJunitFilter 同口径；git 不可用按「有」处理走原路径） */
function hasStagedTestFiles() {
  try {
    return execSync('git diff --cached --name-only --diff-filter=ACMR', { cwd: ROOT, encoding: 'utf-8' })
      .split('\n')
      .some((f) => TEST_FILE_RE.test(f))
  } catch {
    return true
  }
}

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

/**
 * junit 选取（--if-fresh 形态）：无测试文件 staged 或相关包全部陈旧 → null（静默通过 / 已提示不拦）。
 * 先判 staged 再遍历：无测试文件 staged 时 findJunitFiles 的全仓递归（实测 65ms，大量包时更高）
 * 纯属白付——提交任意非测试文件都走这条路径。
 */
function selectJunitFiles() {
  if (!IF_FRESH) return findJunitFiles(ROOT, [])
  if (!hasStagedTestFiles()) return null // 无测试文件 staged：静默通过
  const filter = freshJunitFilter(findJunitFiles(ROOT, []))
  if (filter.pass) return null // 无测试文件 staged：静默通过
  if (filter.stale.length > 0) {
    console.warn(`⚠ [check-slow-tests] junit 缺失或早于 staged 测试文件，跳过这些包的本地慢用例检查（建议提交前重跑对应包测试）：${filter.stale.join('、')}`)
  }
  return filter.files.length === 0 ? null : filter.files // 相关包全部陈旧：提示已给，不拦
}

/** 扫描 junit 收集默认组超阈值用例（门控资产豁免单独计数，不进 offenders）。 */
function collectSlowCases(junitFiles, exempt) {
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
  return { offenders, cases, exemptedCases }
}

function main() {
  if (BUDGETS_REGISTRY !== null) budgetsMain()
  const junitFiles = selectJunitFiles()
  if (junitFiles === null) return
  if (junitFiles.length === 0) {
    console.error('[check-slow-tests] 未找到任何 test-results/vitest-junit.xml——先跑测试（junit 由 vitest config 自动落盘）再执行本门禁。')
    process.exit(2)
  }
  const exempt = gatedAssetSet()
  const { offenders, cases, exemptedCases } = collectSlowCases(junitFiles, exempt)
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
