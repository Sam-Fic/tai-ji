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

console.log(`[unit] 选中 ${selected.length} 个包${budgetSeconds ? ` / 预算 ${budgetSeconds}s` : ''}：${selected.map((p) => p.dir).join(', ')}`)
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
  while (running < concurrency && nextIndex < selected.length) {
    const pkg = selected[nextIndex]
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
    if (running === 0 && (budgetHit || nextIndex >= selected.length)) {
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
