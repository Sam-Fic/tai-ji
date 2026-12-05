#!/usr/bin/env node
/**
 * run-unit-tests.mjs —— 全仓单测入口（硬墙钟预算，与 git 无关）。
 *
 * git 无关 [MANDATORY]：本脚本不读分支、不读 diff、不读任何 git 状态——任何分支、
 * detached HEAD、脏工作树下行为完全一致：跑全部带 test 脚本的 workspace 包。
 * 整轮墙钟超过预算（默认 60s）即杀掉全部子进程并判失败——预算不允许调大换绿灯，
 * 只允许让测试变少/变快。
 *
 * 用法：
 *   node scripts/run-unit-tests.mjs                       # 全仓，60s 预算
 *   node scripts/run-unit-tests.mjs --list                # 只打印包清单不执行
 *   node scripts/run-unit-tests.mjs --only <目录前缀>      # 缩小范围（可重复）
 *   node scripts/run-unit-tests.mjs --budget-seconds 60 --concurrency 5
 *
 * 退出码：0 全绿且在预算内 / 1 有包失败或超预算 / 2 环境错误（参数非法、无测试包）。
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// L6 后缀统一：包内测试文件计数（LPT 成本）与整包集成池判定用的测试文件正则单源引用
// （本文件旧正则 /\.(test|spec)\.(ts|tsx|mjs)$/ 漏 .js/.cjs/.jsx 系后缀；成本计算行为不变，仅后缀集合变大）
import { TEST_FILE_RE } from './test-file-patterns.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE_ROOTS = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared']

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

/**
 * vitest 直拉 fast path（省 pnpm launcher 固定开销）。
 *
 * `pnpm --filter ./pkg run test` 每包要付 pnpm launcher 的 workspace 扫描成本
 * （实测小包 2.6s vs 直接跑 vitest 1.8s，≈0.8s/包 × ~47 包 ≈ 38s CPU 求和，
 * 并发 3 下 ≈ 12s 墙钟——60s 预算下的最大无语义开销）。故对「test 脚本就是裸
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
    const capArgs = workerCap ? ['--maxWorkers', String(workerCap)] : []
    return {
      command: process.execPath,
      args: runtimeWrapper
        ? [join(REPO_ROOT, pkg.dir, 'scripts', 'vitest-run.mjs'), ...scriptArgs, ...capArgs]
        : [VITEST_ENTRY, ...scriptArgs, ...capArgs],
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

const budgetSeconds = parsePositiveInt(argValue('--budget-seconds'), 60, '--budget-seconds')
const concurrency = parsePositiveInt(argValue('--concurrency'), 5, '--concurrency')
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
// 仓库文件故与 git 无关）；快照缺失/无该包时回退包内测试文件数（与真实耗时单调相关，
// 无需历史数据）。文件数会严重误排「单文件重」的包（renderer 挂载环境 vs runtime 纯
// node 同量级文件数、CPU 差 4 倍），实测墙钟才是调度真信号。
function readSnapshotWalls() {
  try {
    const doc = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'test-growth-snapshot.json'), 'utf8'))
    const out = {}
    for (const [dir, entry] of Object.entries(doc.packages ?? {})) {
      const wall = entry && typeof entry === 'object' ? entry.wallSeconds : undefined
      const median = typeof wall === 'object' && wall !== null ? wall.median : wall
      if (typeof median === 'number' && median > 0) out[dir] = median
    }
    return out
  } catch {
    return {}
  }
}

const snapshotWalls = readSnapshotWalls()
const runnable = selected
  .filter((p) => !skippedFullyGated.has(p.dir))
  .map((p) => ({
    ...p,
    cost: snapshotWalls[p.dir] ?? listPackageTestFiles(p.dir).length,
  }))
  .sort((a, b) => b.cost - a.cost)

// 首包独占槽（exclusive head）：CPU 饱和型重包（renderer 一类）单跑时吃满全部核心，
// 与任何其他包并发都会按线程超额比例互相拖慢（实测 5 车道下 renderer 72.9s = 独跑
// ~24s 的 3 倍，且它独占关键路径拖爆整轮墙钟）。让最大的包先独占跑完，其余包再用
// 多车道并发，总吞吐不变（核心是硬约束）而墙钟显著缩短。仅在首包成本显著大于次包
// （≥1.8 倍）时启用，防止快照漂移后为小包白白付串行代价；快照缺失全走文件数时
// 同一守卫适用。
const headExclusive = runnable.length >= 2 && runnable[0].cost >= 1.8 * runnable[1].cost

console.log(`[unit] 选中 ${selected.length} 个包${budgetSeconds ? ` / 预算 ${budgetSeconds}s` : ''}：${selected.map((p) => p.dir).join(', ')}`)
if (skippedFullyGated.size > 0) {
  console.log(`[unit] 整包皆在集成池、门控关闭跳过 ${skippedFullyGated.size} 个（真跑 = TAIJI_TEST_INTEGRATION=1）：${[...skippedFullyGated].join(', ')}`)
}
if (listOnly || selected.length === 0) process.exit(0)

const startedAt = Date.now()
const budgetMs = budgetSeconds * 1000
let nextIndex = 0
let running = 0
let failed = false
let budgetHit = false
let headDone = !headExclusive
const live = new Set()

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

let finished = false

function finish(code) {
  if (finished) return
  finished = true
  if (budgetTimer) clearTimeout(budgetTimer)
  for (const child of live) killTree(child)
  const wall = (Date.now() - startedAt) / 1000
  console.log(`[unit] 墙钟 ${wall.toFixed(1)}s / 预算 ${budgetSeconds}s`)
  if (budgetHit) console.error('[unit] 超预算：已杀掉在跑的单测进程，按失败处理（不允许调大预算换绿灯）')
  process.exit(code)
}

const budgetTimer = setTimeout(() => {
  budgetHit = true
  failed = true
  for (const child of live) killTree(child)
}, budgetMs)

function schedule() {
  if (budgetHit) return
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
  // 上下文切换），远贵于每包单跑变慢的损失。独占首包不设限（它就该吃满机器）；
  // 最后一个起跑的包也不设限（其余车道已在收尾排空，让它用满机器跑完尾巴）。
  // pnpm 回退路径（apps/electron 等包装脚本）无法安全附加参数，保持不设限。
  let workerCap = 0
  if (headDone && !(headExclusive && running === 0)) {
    const unstartedAfter = runnable.length - nextIndex
    workerCap = unstartedAfter === 0 ? availableParallelism() : Math.max(2, Math.floor(availableParallelism() / concurrency))
  }
  const plan = resolveSpawnPlan(pkg, pkg.testScript, workerCap)
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    env: { ...process.env, TAIJI_SKIP_REAL_PI: '1' },
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  })
  const started = Date.now()
  child.on('close', (code) => {
    live.delete(child)
    running -= 1
    const secs = (Date.now() - started) / 1000
    console.log(`[unit] ${pkg.dir} ${secs.toFixed(1)}s rc=${code}`)
    if (code !== 0) failed = true
    if (!headDone) {
      // 独占首包（无论成败）收尾即开闸，预算期内不空转
      headDone = true
    }
    schedule()
    if (running === 0 && (budgetHit || nextIndex >= runnable.length)) {
      if ((Date.now() - startedAt) / 1000 > budgetSeconds) {
        budgetHit = true
        failed = true
      }
      finish(failed ? 1 : 0)
    }
  })
  return child
}

process.on('SIGINT', () => finish(1))
process.on('SIGTERM', () => finish(1))
schedule()
