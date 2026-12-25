#!/usr/bin/env node
/**
 * run-unit-tests.mjs —— 全仓单测入口（CPU 预算判定，负载无关；与 git 无关）。
 *
 * git 无关 [MANDATORY]：本脚本不读分支、不读 diff、不读任何 git 状态——任何分支、
 * detached HEAD、脏工作树下行为完全一致：跑全部带 test 脚本的 workspace 包。
 *
 * 判定口径（2026-12-05 用户裁决「监控负载，用负载无关的客观时间值作评判」）：
 * - **CPU 时间核算**为唯一性能判定：对 runner 派生的全部子进程树累计 CPU（user+sys），
 *   与本轮预算（CPU_BUDGET_SECONDS）比较。墙钟受并发负载（另一台会话跑门禁/索引）影响
 *   可膨胀 3 倍以上，CPU 总量基本不受影响（极端超订阅有小幅 sys 膨胀，见常量区
 *   [2026-12-19 修正] 注）——历史 60s 硬墙钟在负载下连续假失败（子进程被杀
 *   后的撕裂态还产出次生怪错误），已退役。
 * - CPU 的采集双层：主路径 = 每包命令用 `/usr/bin/time -l -o <file>` 包一层，包收尾时
 *   读 rusage 报告（wait4 语义天然覆盖整棵已收割子树：pnpm → vitest → fork/线程 workers，
 *   提前终止但被父进程收割的子进程不丢）；采样层 = 每秒 `ps -axo pid=,ppid=,cputime=`
 *   全表一次，按 ppid 闭包求 runner 子树 CPU 与 load1——只用于人读日志行与 kill 路径的
 *   兜底值（快照口径：已退出进程不再计入，天然下界），不参与正常路径判定。
 * - **墙钟不构成性能判死**。唯一墙钟角色 = 挂死兜底（--hang-seconds，默认 900s）：整轮
 *   无任何包收尾进展且超时才杀全部并判失败，防 vitest 内部死锁 / 同步死循环类真挂死
 *   （用例级挂死由各包 vitest testTimeout/hookTimeout 承接）。挂死兜底与 CPU 预算完全
 *   分离，不得回退成性能判定。
 *
 * 用法：
 *   node scripts/run-unit-tests.mjs                       # 全仓，CPU 预算 + 900s 挂死兜底
 *   node scripts/run-unit-tests.mjs --list                # 只打印包清单不执行
 *   node scripts/run-unit-tests.mjs --only <目录前缀>      # 缩小范围（可重复）
 *   node scripts/run-unit-tests.mjs --concurrency 2 --hang-seconds 600   # 显式覆盖默认（车道 = 核数）
 *
 * 退出码：0 全绿且 CPU 在预算内 / 1 有包失败、超 CPU 预算或触发挂死兜底 / 2 环境错误。
 */
import { spawn, spawnSync } from 'node:child_process'
import { availableParallelism, loadavg, tmpdir } from 'node:os'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// L6 后缀统一：包内测试文件计数（LPT 成本）与整包集成池判定用的测试文件正则单源引用
// （本文件旧正则 /\.(test|spec)\.(ts|tsx|mjs)$/ 漏 .js/.cjs/.jsx 系后缀；成本计算行为不变，仅后缀集合变大）
import { TEST_FILE_RE } from './test-file-patterns.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE_ROOTS = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared']

// —— CPU 预算登记（本文件 = 该预算的唯一登记处 SSOT；调大须用户裁决，与 test-budgets.json 同纪律）——
// 判定量纲 = 进程树 CPU 总量（user+sys，秒，全核求和）。与快照 suiteSeconds 口径不同：
// suiteSeconds（scripts/test-growth-snapshot.json，2026-12-04 校准，全仓总和 61.7s）只计
// vitest 用例串行执行时间；树 CPU 额外包含（a）每包 node/vitest 引导 + vite 转换 +
// worker fork 固定开销（实测每包 ~8-11 CPU-s × ~47 包）与（b）包内多 worker 并行度
// （renderer 树 CPU ≈ suite 的 5.4 倍，全仓 ≈ 8 倍，2026-12-05 实测）。两者都是真实
// 消耗的客观 CPU 时间：并发负载主要抬高墙钟，不抬高树 CPU——这正是判定用 CPU 不用墙钟的原因。
// [2026-12-19 修正] 「负载只抬墙钟」在极端超订阅下不成立：load ≈ 84（10 核）时实测
// 树 CPU 603 → 720s（+19%，sys 时间与缓存压力膨胀，连续两轮 finish 超预算）。对策 =
// worker 数从全核默认压到车道 = 核数 × 每车道 1 worker（run-unit-tests.mjs resolveWorkerCap
// + 默认 concurrency = cores，及 factory maxWorkers: 3 兼底非 runner 路径，用户裁决
// 「正面压缩，不调预算」）：压缩后 quiet ≈ 583s（原 603），同等负载系数下预算内余量
// ≈ 18%；预算仍按 CPU 口径不变，负载敏感度大幅下降但未归零。
// 锚点 = 本机全仓 solo 实测树 CPU（验收记录见运行输出），预算 = 锚点 × 余量系数；
// 余量覆盖：跨轮波动、测试集合小幅增长、并行任务对 renderer 的改动（瘦身后总量只会更低）。
export const TREE_CPU_BASELINE_SECONDS = 505
export const CPU_BUDGET_FACTOR = 1.4
export const CPU_BUDGET_SECONDS = Math.ceil(TREE_CPU_BASELINE_SECONDS * CPU_BUDGET_FACTOR)
// 挂死兜底（唯一墙钟角色，与性能判定无关）：900s —— 整轮无任何包收尾进展才触发。
// 与并发形态解耦：默认并发车道 = 核数（见 mainInner 默认 concurrency），整轮墙钟随
// 车道 × 每车道 worker（resolveWorkerCap）形态变化，900s 是容量跟随裕度不是判死放宽
// （达兜底即杀 = 挂死兑底），负载下墙钟可膨胀数倍（采样层 load 行提供每轮实证）。
// 只兜 vitest 内部死锁 / 同步死循环类真挂死（用例级挂死由各包 vitest
// testTimeout/hookTimeout 承接）。可被 --hang-seconds 覆盖（缩小 --only 范围时可调小）。
export const HANG_FALLBACK_SECONDS_DEFAULT = 900
const SAMPLE_INTERVAL_MS = 1000
const TIME_BIN = '/usr/bin/time'

function die(message, code = 2) {
  console.error(`[unit] ${message}`)
  console.error('  恢复动作：核对参数后重试；如需缩小范围用 --only <包目录前缀>。')
  process.exit(code)
}

function argValue(name) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function argValues(name) {
  const values = []
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === name && i + 1 < process.argv.length) values.push(process.argv[i + 1])
  }
  return values
}

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) die(`${name} 需为正整数，收到 ${raw}`)
  return value
}

// —— CPU 采集纯函数（单测导出面）——

/** ps/time 的 CPU 时长词法 → 秒。macOS "M:SS.cc"/"H:MM:SS.cc"，Linux "M:SS"/"H:MM:SS"。 */
export function parseCpuTime(text) {
  const parts = String(text).trim().split(':').map(Number)
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return 0
  const secs = parts.pop() ?? 0
  const mins = parts.pop() ?? 0
  const hours = parts.pop() ?? 0
  return hours * 3600 + mins * 60 + secs
}

/**
 * /usr/bin/time 报告 → { real, user, sys, total }；识别不了返回 null。
 * BSD（macOS）首行 "0.53 real 0.38 user 0.10 sys"；GNU（Linux）"0.38user 0.10system 0:00.53elapsed"。
 */
export function parseTimeReport(text) {
  const bsd = String(text).match(/([0-9.]+)\s+real\s+([0-9.]+)\s+user\s+([0-9.]+)\s+sys/)
  if (bsd) {
    const [real, user, sys] = [Number(bsd[1]), Number(bsd[2]), Number(bsd[3])]
    return { real, user, sys, total: user + sys }
  }
  const gnu = String(text).match(/([0-9.]+)user\s+([0-9.]+)system\s+([0-9:.]+)elapsed/)
  if (gnu) {
    const [user, sys, real] = [Number(gnu[1]), Number(gnu[2]), parseCpuTime(gnu[3])]
    return { real, user, sys, total: user + sys }
  }
  return null
}

/** `ps -axo pid=,ppid=,cputime=` 全表输出 → { cpuByPid, parentByPid }；表头/空行/非数行跳过。 */
export function parseCpuSample(text) {
  const cpuByPid = new Map()
  const parentByPid = new Map()
  for (const line of String(text).split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 3) continue
    const pid = Number(cols[0])
    const ppid = Number(cols[1])
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
    cpuByPid.set(pid, parseCpuTime(cols[2]))
    parentByPid.set(pid, ppid)
  }
  return { cpuByPid, parentByPid }
}

/** 采样表内 pid 子树的 CPU 总和（ppid 闭包；孤儿进程被收养后自然离开子树）。 */
export function subtreeCpuSeconds(sample, rootPid) {
  const children = new Map()
  for (const [pid, ppid] of sample.parentByPid) {
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid).push(pid)
  }
  const seen = new Set([rootPid])
  const stack = [rootPid]
  let total = 0
  while (stack.length > 0) {
    const pid = stack.pop()
    total += sample.cpuByPid.get(pid) ?? 0
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      stack.push(child)
    }
  }
  return total
}

/** 判定纯函数：树 CPU 总量 vs 预算。 */
export function judgeCpuBudget(totalSeconds, budgetSeconds = CPU_BUDGET_SECONDS) {
  return { budget: budgetSeconds, total: totalSeconds, pass: totalSeconds <= budgetSeconds }
}

/**
 * 第二阶段每包 worker 上限（纯函数面）：
 * - head 未收尾（独占首包在跑）：0 = 不设限——它就该吃满机器；
 * - 还有未起跑的包（开闸后的并发中段）：cores / concurrency（向下取整，下限 1）
 *   —— [2026-12-19 用户裁决「正面压缩，不调预算」] 下限从 2 降为 1：每包一个 worker
 *   已足够用例并行度（vitest 内部 file 串行不影响判定），省掉第二 fork 的固定引导
 *   （runner 实测每包固定 ~8-11 CPU-s 的主要成分）与重度负载下的抢占面（load ≈ 84
 *   实测树 CPU 603 → 720s 超预算的直接放大源）；包级并发（concurrency）不变，
 *   总吞吐由并发车道数承担；
 * - 全部已起跑（真尾巴包）：满核——其余车道已在收尾排空，让它用满机器跑完尾巴。
 *
 * 「真尾巴」只锚 unstartedAfter === 0，不借 running === 0：独占首包收尾的开闸时刻
 * close handler 先 running -= 1 再 schedule，running === 0 同样成立，借它当「尾巴」
 * 义会让 phase-2 首个包不设限起跑、随即与并发限流包叠加超订阅（~9 + 4×2 线程抢 10 核）。
 */
export function resolveWorkerCap({ headDone, unstartedAfter, cores, concurrency }) {
  if (!headDone) return 0
  if (unstartedAfter === 0) return cores
  return Math.max(1, Math.floor(cores / concurrency))
}

/**
 * 包脚本的静态 worker 数与运行期 cap 归一（纯函数面，NF-09）：
 * - cap 非正整数 = 不设限（独占首包 / pnpm 回退档）：脚本参数原样透传，不注入；
 * - 脚本钉了静态 --maxWorkers（`--maxWorkers=N` 内联或 `--maxWorkers N` 分离值）：
 *   生效值 = 静态值 > 0 ? Math.min(静态值, cap) : cap，原地改写该参数的值——不删参数、
 *   不追加第二份（vitest 的 cac 对重复单值选项直接抛错 rc=1）。只下调不上调：cap 只是
 *   并发资源裁决，不得把包脚本刻意钉死的防线上限（renderer 的 --maxWorkers=4，防
 *   线程池超订阅 crash）在尾段 cap=cores 时抬回满核；
 * - 无静态值：追加 `--maxWorkers <cap>`。
 *
 * 返回 { args, value }：args = 最终透传给 vitest 的参数；value = 生效 worker 数
 * （不设限时 undefined，供观测，不另起传参）。
 */
export function effectiveWorkerCap(scriptArgs, cap) {
  if (!Number.isInteger(cap) || cap <= 0) return { args: scriptArgs, value: undefined }
  const clampToCap = (n) => (Number.isFinite(n) && n > 0 ? Math.min(n, cap) : cap)
  for (let i = scriptArgs.length - 1; i >= 0; i -= 1) {
    const inline = scriptArgs[i].match(/^--maxWorkers=(.*)$/)
    if (inline) {
      const args = [...scriptArgs]
      args[i] = `--maxWorkers=${clampToCap(Number(inline[1]))}`
      return { args, value: Number(args[i].slice('--maxWorkers='.length)) }
    }
    // 分离值形态只在下一个 token 是数字时认作静态值；否则当未识别（不消费，继续扫）。
    if (scriptArgs[i] === '--maxWorkers' && i + 1 < scriptArgs.length && /^-?\d+(\.\d+)?$/.test(scriptArgs[i + 1])) {
      const value = clampToCap(Number(scriptArgs[i + 1]))
      const args = [...scriptArgs]
      args[i + 1] = String(value)
      return { args, value }
    }
  }
  return { args: [...scriptArgs, '--maxWorkers', String(cap)], value: cap }
}

/** 快照 wallSeconds → median（旧形态直数透传，对象形态取 median 字段）。 */
function snapshotWallMedian(wall) {
  return typeof wall === 'object' && wall !== null ? wall.median : wall
}

/** 快照条目的耗时 median：v3 = cpuSeconds.median（进程树 CPU，负载无关）；旧 wallSeconds 形态兼容。 */
function snapshotCostMedian(entry) {
  const cpu = entry?.cpuSeconds
  if (typeof cpu === 'object' && cpu !== null && typeof cpu.median === 'number') return cpu.median
  return snapshotWallMedian(entry?.wallSeconds)
}

/**
 * 单个快照包条目 → { median, files }（纯函数面；非对象 entry 两个字段均 undefined）。
 * 拆出本函数只为把 entry 合法性判定从 parseSnapshotWalls 摘走（metrics-gate 阈值 maxCyclomatic=15）。
 */
function snapshotEntryMetrics(entry) {
  const isObject = entry !== null && typeof entry === 'object'
  return {
    median: isObject ? snapshotCostMedian(entry) : undefined,
    files: isObject ? entry.files : undefined,
  }
}

/**
 * 增长快照文档 → { walls: 包耗时 median 表, secondsPerFile: 汇总每文件秒数 }（纯函数面）。
 * 口径 = 进程树 CPU 秒（cpuSeconds.median，快照 v3）：CPU 饱和型重包（renderer 类）要按 CPU
 * 识别——它单跑吃满全部核心，墙钟与次包接近但 CPU 是次包的 2 倍以上；墙钟在并发负载下还会
 * 膨胀数倍，按它排序会把重包排错位。（曾读已删的 wallSeconds 字段：快照 v3 只含 cpuSeconds，
 * 读取恒空 → 全仓退纯文件数档 → 独占首包恒假——这就是本函数要锁住的退化形态。）
 * secondsPerFile 是 LPT 成本的单位归一系数：快照未覆盖的包按它把测试文件数折算成秒，
 * 保证排序序列与独占首包 1.8× 判据同单位——裸文件数混入 CPU 秒序列，新增包漏登快照时
 * 即错排 LPT 序、误触发/抑制独占首包。推导不出系数（快照缺失/损坏/无 files 字段）时返回
 * null，消费方整体退纯文件数档（全序列同单位，宁要一致的粗档也不混单位）。
 */
export function parseSnapshotWalls(doc) {
  const walls = {}
  let wallSum = 0
  let fileSum = 0
  for (const [dir, entry] of Object.entries(doc?.packages ?? {})) {
    const { median, files } = snapshotEntryMetrics(entry)
    if (typeof median === 'number' && median > 0) walls[dir] = median
    if (typeof median === 'number' && median > 0 && typeof files === 'number' && files > 0) {
      wallSum += median
      fileSum += files
    }
  }
  return { walls, secondsPerFile: fileSum > 0 ? wallSum / fileSum : null }
}

/**
 * LPT（最长优先）排序 + 独占首包判定（纯函数面，契约单测直接喂真实快照断言）。
 * costOf(p) 给每包一个同单位的代价；独占首包只在首包成本 ≥ 1.8 × 次包时启用——防止快照
 * 漂移后为小包白白付串行代价；少于 2 包不启用。
 */
export function planLptOrder(packages, costOf) {
  const runnable = packages.map((p) => ({ ...p, cost: costOf(p) })).sort((a, b) => b.cost - a.cost)
  const headExclusive = runnable.length >= 2 && runnable[0].cost >= 1.8 * runnable[1].cost
  return { runnable, headExclusive, head: headExclusive ? runnable[0] : null }
}

/**
 * vitest 直拉 fast path（省 pnpm launcher 固定开销）。
 *
 * `pnpm --filter ./pkg run test` 每包要付 pnpm launcher 的 workspace 扫描成本
 * （实测小包 2.6s vs 直接跑 vitest 1.8s，≈0.8s/包 × ~47 包 ≈ 38s CPU 求和，
 * 并发 3 下 ≈ 12s 墙钟——预算下的最大无语义开销）。故对「test 脚本就是裸
 * vitest 调用」的包（绝大多数）直接 node 拉 vitest 入口、cwd 设包目录；其余
 * 包装脚本（runtime 的 vitest-run.mjs、apps/electron 的 pnpm run test:main）
 * 与脚本形态不确定时一律回退 pnpm，保持包脚本是唯一契约。快慢两路 env、stdio、
 * detached、rc 语义完全一致。
 */
const VITEST_ENTRY = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
const SHELL_METACHARS = /[;&|<>$`]/

function resolveSpawnPlan(pkg, testScript, workerCap) {
  const trimmed = testScript.trim()
  // runtime 的 wrapper（剥 pnpm `--` 前导后透传 vitest）也走直拉，避免 --filter 的
  // launcher 开销；cap 附加在脚本路径后，wrapper 原样透传给 vitest。
  const runtimeWrapper = /^node\s+scripts\/vitest-run\.mjs$/.test(trimmed) && existsSync(join(REPO_ROOT, pkg.dir, 'scripts', 'vitest-run.mjs'))
  if ((runtimeWrapper || (/^vitest(\s|$)/.test(trimmed) && !SHELL_METACHARS.test(trimmed))) && existsSync(runtimeWrapper ? join(REPO_ROOT, pkg.dir, 'scripts', 'vitest-run.mjs') : VITEST_ENTRY)) {
    // vitest 分支：scriptArgs = 脚本名后的参数（run --pool=threads）；wrapper 分支：
    // 脚本本身是最后一个 token，不能再透传，否则脚本路径会被当成 vitest 文件过滤器
    // （→ No test files found 误红，教训见本行注释）。
    const scriptArgs = runtimeWrapper ? [] : trimmed.split(/\s+/).slice(1)
    // cap 归一（NF-09）：包脚本钉了静态 worker 数时（如 renderer 的 --maxWorkers=4）
    // 不再摘参数追加 cap——尾段 cap=cores 会把静态 4 上调回满核，回到防线程池超订阅
    // crash 的旧难题。生效值 = min(静态值, cap)，参数原地改写、不删不重（cac 对重复
    // 单值选项抛错）；无静态值才追加。归一规则见 effectiveWorkerCap。互并裁决：
    // 覆盖 no-ask 侧同题早期解（摘参数+追加 capArgs）——本解兼含去重语义且不回退超订阅。
    const { args: scriptArgsWithCap } = effectiveWorkerCap(scriptArgs, workerCap)
    // 用例/钩子墙钟超时放宽（R-O）：性能判定已解耦为进程树 CPU（负载无关）， vitest 默认
    // 5s 用例墙钟在并发负载下会误杀慢启动用例（实测 load1≈20-30 时单测 3-5 倍墙钟膨胀，
    // 5s 阈值被 0.05s 级噪声击穿）——墙钟只兜真挂死，判死与告警都走 CPU 口径。
    const timeoutArgs = ['--testTimeout=120000', '--hookTimeout=120000']
    // 120s = 用户裁决口径（2026-12-05）：判定走 CPU（负载无关），墙钟超时只兜真挂死，    // 放大不虚警——负载下 5s 级用例墙钟可膨胀 10 倍+
    return {
      command: process.execPath,
      args: runtimeWrapper
        ? [join(REPO_ROOT, pkg.dir, 'scripts', 'vitest-run.mjs'), ...scriptArgsWithCap, ...timeoutArgs]
        : [VITEST_ENTRY, ...scriptArgsWithCap, ...timeoutArgs],
      cwd: join(REPO_ROOT, pkg.dir),
    }
  }
  return { command: 'pnpm', args: ['--filter', `./${pkg.dir}`, 'run', 'test'], cwd: REPO_ROOT }
}

/** 发现 workspace 内带 test 脚本的包（目录规则与 pnpm-workspace.yaml 一致）。 */
function discoverPackages() {
  const packages = []
  for (const root of WORKSPACE_ROOTS) {
    const rootDir = join(REPO_ROOT, root)
    if (!existsSync(rootDir)) continue
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = `${root}/${entry.name}`
      const pkgFile = join(REPO_ROOT, dir, 'package.json')
      if (!existsSync(pkgFile)) continue
      let pkg
      try {
        pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
      } catch {
        continue
      }
      if (!pkg.name || !pkg.scripts?.test) continue
      packages.push({ dir, name: pkg.name, testScript: pkg.scripts.test })
    }
  }
  return packages
}

/** 包内测试文件清单（.test/.spec，剪 node_modules 与产物目录）——用于判定「整包皆在集成池」。 */
function listPackageTestFiles(pkgDir) {
  const out = []
  function walk(dir) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'test-results' || entry.name === 'dist') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (TEST_FILE_RE.test(entry.name)) out.push(full.slice(join(REPO_ROOT, pkgDir).length + 1))
    }
  }
  walk(join(REPO_ROOT, pkgDir))
  return out
}

/**
 * 门控关闭时，「全部测试文件都在集成池（integration-fs-pool.json）」的包收集为零，
 * vitest 会以 No test files found 退出 1——这不是失败，整包跳过并明示。git 无关不受影响
 * （登记表是仓库文件）。门控开启时全量真跑，不做跳过。
 */
function fullyGatedPackages(dirs) {
  if (process.env.TAIJI_TEST_INTEGRATION === '1') return new Set()
  let registry
  try {
    registry = JSON.parse(readFileSync(join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json'), 'utf8')).packages ?? {}
  } catch {
    return new Set()
  }
  const skip = new Set()
  for (const dir of dirs) {
    const files = listPackageTestFiles(dir)
    const pooled = new Set(registry[dir] ?? [])
    if (files.length > 0 && files.every((f) => pooled.has(f))) skip.add(dir)
  }
  return skip
}

export function main(argv) {
  // 兼容旧 flags 面的参数解析：argv 注入（main 形态）与 process.argv（直跑形态）等价。
  const origArgv = process.argv
  if (argv !== undefined) process.argv = [origArgv[0], origArgv[1], ...argv]
  try {
    mainInner()
  } finally {
    process.argv = origArgv
  }
}

function mainInner() {
  const hangSeconds = parsePositiveInt(argValue('--hang-seconds'), HANG_FALLBACK_SECONDS_DEFAULT, '--hang-seconds')
  if (argValue('--budget-seconds') !== undefined) {
    die('--budget-seconds 已退役：墙钟不再作性能判定，预算口径 = CPU_BUDGET_SECONDS（scripts/run-unit-tests.mjs），挂死兜底用 --hang-seconds')
  }
  // 默认并发车道 = 核数（2026-12-19 用户裁决「正面压缩，不调预算」）：每车道 worker cap =
  // floor(cores/concurrency) = 1，每包单 fork——固定引导成本 ×1、抢占面最小；总 worker 数
  // ≈ 核数不变（原 5 车道 × 2 worker 同为满核语义），包级并行度换单个 worker 的双份引导。
  const concurrency = parsePositiveInt(argValue('--concurrency'), availableParallelism(), '--concurrency')
  const onlyFilters = argValues('--only')
  const listOnly = process.argv.includes('--list')

  const allPackages = discoverPackages()
  if (allPackages.length === 0) die('未发现任何带 test 脚本的 workspace 包')

  const selected = onlyFilters.length
    ? allPackages.filter((pkg) => onlyFilters.some((f) => pkg.dir === f || pkg.dir.startsWith(f)))
    : allPackages
  if (onlyFilters.length > 0 && selected.length === 0) die(`--only 过滤后无匹配包：${onlyFilters.join(', ')}`)

  const skippedFullyGated = fullyGatedPackages(selected.map((p) => p.dir))
  // 最长优先（LPT）调度：大包先上车，减少包级并发尾部的机器空转（削墙钟不改 CPU）。
  // 代价估计优先用增长快照的实测包墙钟（scripts/test-growth-snapshot.json，标定机数据，
  // 仓库文件故与 git 无关）；快照未覆盖的包按「快照覆盖包的汇总每文件秒数」把测试
  // 文件数折算成秒（parseSnapshotWalls）——同一排序序列与 1.8× 独占判据必须同单位，
  // 裸文件数混入墙钟秒序列会在新增包漏登快照时错排 LPT 序、误触发/抑制独占首包。
  // 快照整体不可用时系数为 null，全序列退纯文件数档（单位仍一致）。文件数会严重
  // 误排「单文件重」的包（renderer 挂载环境 vs runtime 纯 node 同量级文件数、CPU 差
  // 4 倍），实测墙钟才是调度真信号——所以折算系数只兑缺口包，不整体替代墙钟档。
  function readSnapshotDoc() {
    try {
      return JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'test-growth-snapshot.json'), 'utf8'))
    } catch {
      return null
    }
  }

  const { walls: snapshotCosts, secondsPerFile } = parseSnapshotWalls(readSnapshotDoc())
  // ?? 短路：快照命中的包不白走一遍文件树（listPackageTestFiles 只在缺口包上调用）。
  const { runnable, headExclusive } = planLptOrder(
    selected.filter((p) => !skippedFullyGated.has(p.dir)),
    (p) => {
      const cost = secondsPerFile === null ? undefined : snapshotCosts[p.dir]
      return cost ?? listPackageTestFiles(p.dir).length * (secondsPerFile ?? 1)
    },
  )

  // 首包独占槽（exclusive head）：CPU 饱和型重包（renderer 一类）单跑时吃满全部核心，
  // 与任何其他包并发都会按线程超额比例互相拖慢（实测 5 车道下 renderer 72.9s = 独跑
  // ~24s 的 3 倍，且它独占关键路径拖爆整轮墙钟）。让最大的包先独占跑完，其余包再用
  // 多车道并发，总吞吐不变（核心是硬约束）而墙钟显著缩短。排序与 1.8× 判据在 planLptOrder。


  console.log(`[unit] 选中 ${selected.length} 个包 / CPU 预算 ${CPU_BUDGET_SECONDS}s / 挂死兜底 ${hangSeconds}s：${selected.map((p) => p.dir).join(', ')}`)
  console.log(`[unit] LPT headExclusive=${headExclusive} head=${runnable[0]?.dir ?? '(无)'}${headExclusive ? '（独占首包跑完后其余包多车道）' : ''}`)
  if (skippedFullyGated.size > 0) {
    console.log(`[unit] 整包皆在集成池、门控关闭跳过 ${skippedFullyGated.size} 个（真跑 = TAIJI_TEST_INTEGRATION=1）：${[...skippedFullyGated].join(', ')}`)
  }
  if (listOnly || selected.length === 0) process.exit(0)

  // /usr/bin/time 可用性探测：不可用（非 BSD 形态 / 极简环境）时回退采样口径核算
  // （每包子树快照求和，天然下界——两采样点之间生灭的进程 CPU 不计入），输出行以
  // cpu(sampled) 标明口径降级。
  const timeProbe = spawnSync(TIME_BIN, ['-l', '-o', '/dev/null', 'true'], { encoding: 'utf8' })
  const exactAccounting = !timeProbe.error && timeProbe.status === 0
  if (!exactAccounting) {
    console.log(`[unit] ${TIME_BIN} 不可用，CPU 核算降级为采样口径（每包子树快照求和，下界）`)
  }

  const startedAt = Date.now()
  const hangMs = hangSeconds * 1000
  const tmpRoot = mkdtempSync(join(tmpdir(), 'unit-runner-'))
  let nextIndex = 0
  let running = 0
  let failed = false
  let hangHit = false
  let headDone = !headExclusive
  const live = new Set()
  let finished = false

  // 采样层状态：load1 峰值（人读）+ runner 子树 CPU 快照 + kill 路径兜底值；非 darwin
  // 无 time 包装时兼任每包 CPU 核算源（lastKnownChildCpu）。
  let loadPeak = 0
  let lastTreeCpu = 0
  const lastKnownChildCpu = new Map()
  const startedWallOf = new Map()

  function sampleOnce() {
    loadPeak = Math.max(loadPeak, loadavg()[0])
    const probe = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,cputime='], { encoding: 'utf8' })
    if (probe.error || probe.status !== 0) return
    const sample = parseCpuSample(probe.stdout)
    lastTreeCpu = subtreeCpuSeconds(sample, process.pid)
    for (const child of live) {
      if (child.pid) lastKnownChildCpu.set(child.pid, subtreeCpuSeconds(sample, child.pid))
    }
    const wall = (Date.now() - startedAt) / 1000
    console.log(`[unit] load ${loadavg()[0].toFixed(2)} tree-cpu ${lastTreeCpu.toFixed(1)}s wall ${wall.toFixed(1)}s`)
  }

  function killTree(child) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程已退出
      }
    }
  }

  function finish(code) {
    if (finished) return
    finished = true
    clearInterval(samplerTimer)
    clearTimeout(hangTimer)
    for (const child of live) killTree(child)
    const wall = (Date.now() - startedAt) / 1000
    try {
      rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // 清理失败不影响判定
    }
    if (hangHit) {
      console.error(`[unit] 挂死兜底触发：墙钟 ${wall.toFixed(1)}s ≥ hang ${hangSeconds}s，已杀掉全部子进程判失败（仅挂死兜底，与 CPU 性能判定无关）`)
      console.error(`[unit] 最后采样 tree-cpu ${lastTreeCpu.toFixed(1)}s（快照口径：已退出进程不再计入，下界）`)
    } else {
      const judged = exactAccounting ? exactTotalSeconds() : lastTreeCpu
      const incomplete = [...perPackageCpu.values()].includes(null)
      const verdict = judgeCpuBudget(judged)
      if (incomplete) {
        // 撕裂态（SIGINT 等非挂死 kill 路径）：部分包无报告，总量失真——如实报不可判定，
        // 不输出误导性 pass/fail；退出码已由 failed（rc≠0）承载。
        console.log(`[unit] CPU 核算不可判定（有包被终止，报告缺失）/ 已收到部分 ${judged.toFixed(1)}s / 预算 ${verdict.budget}s`)
      } else {
        console.log(`[unit] CPU 核算 ${judged.toFixed(1)}s / 预算 ${verdict.budget}s（树 CPU = 锚点 ${TREE_CPU_BASELINE_SECONDS}s × 余量 ${CPU_BUDGET_FACTOR}，负载无关判定）→ ${verdict.pass ? 'pass' : 'fail'}${exactAccounting ? '' : '（采样口径）'}`)
        if (!verdict.pass) {
          console.error('[unit] CPU 超预算：性能门禁失败——修复方向 = 让测试更快/更少；调大 CPU_BUDGET_SECONDS 须用户裁决，不允许换绿灯')
          code = 1
        }
      }
      console.log(`[unit] 墙钟 ${wall.toFixed(1)}s（不参与判定）/ load1 峰值 ${loadPeak.toFixed(2)}`)
    }
    process.exit(code)
  }

  /** 正常收尾路径的精确 CPU 总量 = Σ 各包 time 报告（user+sys）。 */
  function exactTotalSeconds() {
    let total = 0
    for (const report of perPackageCpu.values()) {
      if (report !== null) total += report
    }
    return total
  }

  const perPackageCpu = new Map()

  const samplerTimer = setInterval(() => {
    if (finished) return
    sampleOnce()
  }, SAMPLE_INTERVAL_MS)
  samplerTimer.unref?.()
  // 挂死兜底（唯一墙钟角色）：到点杀全部子进程并判失败。语义 = 「整轮真挂死」逃生口，
  // 不是性能判定——CPU 预算才是性能判定，两者完全分离（见文件头）。
  const hangTimer = setTimeout(() => {
    hangHit = true
    failed = true
    for (const child of live) killTree(child)
  }, hangMs)

  function schedule() {
    if (hangHit) return
    const laneLimit = headDone ? concurrency : 1
    while (running < laneLimit && nextIndex < runnable.length) {
      const pkg = runnable[nextIndex]
      nextIndex += 1
      const child = spawnPackage(pkg)
      live.add(child)
      running += 1
    }
  }

  function spawnPackage(pkg) {
    // 第二阶段按「总线程 ≈ 核数」给每包设 vitest worker 上限：不加上限时 3-5 个并发
    // 包 × 各自默认 ~9 worker = 30-45 线程抢 10 核，实测整轮膨胀 2.2-3 倍（缓存抖动 +
    // 上下文切换），远贵于每包单跑变慢的损失。档位语义与「真尾巴只锚 unstartedAfter，
    // 不借 running === 0」的判据见 resolveWorkerCap 注释。
    // pnpm 回退路径（apps/electron 等包装脚本）无法安全附加参数，保持不设限。
    const workerCap = resolveWorkerCap({
      headDone,
      unstartedAfter: runnable.length - nextIndex,
      cores: availableParallelism(),
      concurrency,
    })
    const plan = resolveSpawnPlan(pkg, pkg.testScript, workerCap)
    const reportPath = join(tmpRoot, `${pkg.dir.replaceAll('/', '__')}.time`)
    // CPU 核算包装：/usr/bin/time 的 wait4 rusage = 整棵已收割子树（pnpm→vitest→
    // workers）的 user+sys 精确值，短命子进程不丢（对比：采样口径会漏两拍之间生灭的
    // 进程）。-o 落盘读侧解析，不污染子进程 stdio。
    const spawnCommand = exactAccounting ? TIME_BIN : plan.command
    const spawnArgs = exactAccounting ? ['-l', '-o', reportPath, plan.command, ...plan.args] : plan.args
    const child = spawn(spawnCommand, spawnArgs, {
      cwd: plan.cwd,
      env: { ...process.env, TAIJI_SKIP_REAL_PI: '1' },
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    })
    startedWallOf.set(child.pid, Date.now())
    child.on('close', (code) => {
      live.delete(child)
      running -= 1
      const secs = (Date.now() - startedWallOf.get(child.pid)) / 1000
      let cpuSeconds = null
      if (exactAccounting) {
        try {
          cpuSeconds = parseTimeReport(readFileSync(reportPath, 'utf8'))?.total ?? null
        } catch {
          cpuSeconds = null
        }
      } else {
        cpuSeconds = lastKnownChildCpu.get(child.pid) ?? 0
      }
      perPackageCpu.set(pkg.dir, cpuSeconds)
      const cpuTag = cpuSeconds === null ? 'cpu=?' : `cpu=${cpuSeconds.toFixed(1)}s${exactAccounting ? '' : '(sampled)'}`
      console.log(`[unit] ${pkg.dir} ${secs.toFixed(1)}s rc=${code} ${cpuTag}`)
      if (code !== 0) failed = true
      if (!headDone) {
        // 独占首包（无论成败）收尾即开闸，预算期内不空转
        headDone = true
      }
      schedule()
      if (running === 0 && (hangHit || nextIndex >= runnable.length)) {
        finish(failed ? 1 : 0)
      }
    })
    return child
  }

  process.on('SIGINT', () => finish(1))
  process.on('SIGTERM', () => finish(1))
  schedule()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
