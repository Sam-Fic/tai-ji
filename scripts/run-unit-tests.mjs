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
 *   node scripts/run-unit-tests.mjs --budget-seconds 60 --concurrency 3
 *
 * 退出码：0 全绿且在预算内 / 1 有包失败或超预算 / 2 环境错误（参数非法、无测试包）。
 */
import { spawn } from 'node:child_process'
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
      packages.push({ dir, name: pkg.name })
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
const concurrency = parsePositiveInt(argValue('--concurrency'), 3, '--concurrency')
const onlyFilters = argValues('--only')
const listOnly = process.argv.includes('--list')

const allPackages = discoverPackages()
if (allPackages.length === 0) die('未发现任何带 test 脚本的 workspace 包')

const selected = onlyFilters.length
  ? allPackages.filter((pkg) => onlyFilters.some((f) => pkg.dir === f || pkg.dir.startsWith(f)))
  : allPackages
if (onlyFilters.length > 0 && selected.length === 0) die(`--only 过滤后无匹配包：${onlyFilters.join(', ')}`)

const skippedFullyGated = fullyGatedPackages(selected.map((p) => p.dir))
// 最长优先（LPT）调度：大包先上车，减少包级并发尾部的机器空转（削墙钟不改 CPU；
// 代价估计 = 包内测试文件数，与真实耗时单调相关，无需历史数据）。
const runnable = selected
  .filter((p) => !skippedFullyGated.has(p.dir))
  .map((p) => ({ pkg: p, cost: listPackageTestFiles(p.dir).length }))
  .sort((a, b) => b.cost - a.cost)
  .map((entry) => entry.pkg)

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
  while (running < concurrency && nextIndex < runnable.length) {
    const pkg = runnable[nextIndex]
    nextIndex += 1
    const child = spawnPackage(pkg)
    live.add(child)
    running += 1
  }
}

function spawnPackage(pkg) {
  const child = spawn('pnpm', ['--filter', `./${pkg.dir}`, 'run', 'test'], {
    cwd: REPO_ROOT,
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
