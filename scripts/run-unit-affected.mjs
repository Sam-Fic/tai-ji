#!/usr/bin/env node
/**
 * run-unit-affected.mjs —— 单测入口（影响包选择 + 硬墙钟预算）。
 *
 * 语义：以当前分支与父分支的 fork 点（merge-base）为基线，取基线到工作树的变更文件
 * （含已提交、staged、未提交与 untracked），映射到所属 workspace 包，并加入一跳依赖方
 * （改被依赖包时，依赖方的单测也要跑）。只跑这些包的单测；整轮墙钟超过预算
 * （默认 30s）即杀掉全部子进程并判失败——预算不允许调大换绿灯，只允许让测试变少/变快。
 *
 * 父分支解析（纯本地事实，不依赖 push、不新增检查点）：
 *   - 当前分支是 dev-X.Y.Z → 父分支候选 = main；
 *   - 其余任务分支 → 候选 = main 与所有 dev-X.Y.Z；
 *   - 取「与 HEAD 的 merge-base 最新」的候选为父分支。
 *
 * 用法：
 *   node scripts/run-unit-affected.mjs                     # 影响包，30s 预算
 *   node scripts/run-unit-affected.mjs --list              # 只打印清单不执行
 *   node scripts/run-unit-affected.mjs --all               # 全仓单测（CI / 收尾）
 *   node scripts/run-unit-affected.mjs --budget-seconds 30 --concurrency 3
 *   node scripts/run-unit-affected.mjs --base <ref>        # 显式基线
 *
 * 退出码：0 全绿且在预算内 / 1 有包失败或超预算 / 2 环境错误（git、无基线、参数非法）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE_ROOTS = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared']

function die(message, code = 2) {
  console.error(`[unit] ${message}`)
  console.error('  恢复动作：核对参数与 git 状态后重试；影响包模式要求当前在任务分支上。')
  process.exit(code)
}

function git(args, allowFail = false) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    if (allowFail) return null
    die(`git ${args.join(' ')} 失败`)
  }
}

function argValue(name) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) die(`${name} 需为正整数，收到 ${raw}`)
  return value
}

/** 发现 workspace 内带 test 脚本的包（与 pnpm-workspace.yaml 的目录规则一致）。 */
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
      packages.push({
        dir,
        name: pkg.name,
        deps: { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies },
      })
    }
  }
  return packages
}

/** 父分支候选：main + dev-X.Y.Z（当前分支是 dev 时只用 main）；取 merge-base 最新者。 */
function resolveParentBase(explicitBase) {
  if (explicitBase) {
    if (!git(['rev-parse', '--verify', '--quiet', `${explicitBase}^{commit}`], true)) die(`--base "${explicitBase}" 不是可用 ref`)
    return { ref: explicitBase, desc: `--base ${explicitBase}` }
  }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === 'HEAD') die('当前是 detached HEAD；先切到任务分支再跑单测')
  if (branch === 'main') die('main 分支没有父分支基线；单测入口只用于任务分支')

  const isDev = /^dev-\d+\.\d+\.\d+$/.test(branch)
  const refs = [
    ...git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n'),
    ...(git(['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], true) ?? '').split('\n'),
  ].filter(Boolean)

  const candidates = []
  for (const ref of refs) {
    const short = ref.split('/').pop()
    if (ref === branch || ref.endsWith(`/${branch}`)) continue
    if (short === 'main') candidates.push(ref)
    else if (!isDev && /^dev-\d+\.\d+\.\d+$/.test(short)) candidates.push(ref)
  }

  let best = null
  for (const ref of candidates) {
    const mergeBase = git(['merge-base', 'HEAD', ref], true)
    if (!mergeBase) continue
    const committedAt = Number(git(['show', '-s', '--format=%ct', mergeBase]))
    if (!best || committedAt > best.committedAt) best = { ref, mergeBase, committedAt }
  }
  if (!best) die('找不到父分支基线（main / dev-X.Y.Z 均不可达）；用 --base 显式指定')
  return { ref: best.mergeBase, desc: `父分支 ${best.ref} 的 fork 点（${best.mergeBase.slice(0, 10)}）` }
}

function changedFiles(baseRef) {
  const changed = git(['diff', '--name-only', '--diff-filter=d', baseRef]).split('\n').filter(Boolean)
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  return [...new Set([...changed, ...untracked])].sort()
}

/** 变更文件 → 所属包（最长目录前缀）；再加一跳依赖方。 */
function affectedPackages(allPackages, files) {
  const owned = new Set()
  for (const file of files) {
    let match = null
    for (const pkg of allPackages) {
      if (file === pkg.dir || file.startsWith(`${pkg.dir}/`)) {
        if (!match || pkg.dir.length > match.dir.length) match = pkg
      }
    }
    if (match) owned.add(match.name)
  }
  const affected = new Set(owned)
  for (const pkg of allPackages) {
    if (owned.has(pkg.name)) continue
    for (const depName of Object.keys(pkg.deps)) {
      if (owned.has(depName)) {
        affected.add(pkg.name)
        break
      }
    }
  }
  return allPackages.filter((pkg) => affected.has(pkg.name))
}

const explicitBase = argValue('--base')
const budgetSeconds = parsePositiveInt(argValue('--budget-seconds'), 30, '--budget-seconds')
const concurrency = parsePositiveInt(argValue('--concurrency'), 3, '--concurrency')
const runAll = process.argv.includes('--all')
const listOnly = process.argv.includes('--list')

const allPackages = discoverPackages()
if (allPackages.length === 0) die('未发现任何带 test 脚本的 workspace 包')

let selected
if (runAll) {
  selected = allPackages
} else {
  const base = resolveParentBase(explicitBase)
  const files = changedFiles(base.ref)
  selected = affectedPackages(allPackages, files)
  console.log(`[unit] 基线：${base.desc}；变更文件 ${files.length} 个`)
}

console.log(`[unit] 选中 ${selected.length} 个包：${selected.map((p) => p.dir).join(', ') || '（无）'}`)
if (listOnly || selected.length === 0) process.exit(0)

const startedAt = Date.now()
const budgetMs = runAll ? 0 : budgetSeconds * 1000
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
  console.log(`[unit] 墙钟 ${wall.toFixed(1)}s${budgetMs ? ` / 预算 ${budgetSeconds}s` : ''}`)
  if (budgetHit) console.error(`[unit] 超预算：已杀掉在跑的单测进程，按失败处理（不允许调大预算换绿灯）`)
  process.exit(code)
}

const budgetTimer = budgetMs
  ? setTimeout(() => {
      budgetHit = true
      failed = true
      for (const child of live) killTree(child)
    }, budgetMs)
  : null

function schedule() {
  if (budgetHit) return
  while (running < concurrency && nextIndex < selected.length) {
    const pkg = selected[nextIndex++]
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
      if (budgetMs && (Date.now() - startedAt) / 1000 > budgetSeconds) {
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
