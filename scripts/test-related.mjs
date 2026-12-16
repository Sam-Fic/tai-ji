#!/usr/bin/env node
/**
 * scripts/test-related.mjs —— diff 关联文件级测试跑（tree-plant relatedTestCommand 登记的执行体
 * `node scripts/test-related.mjs {changed}`；realtime-file-refresh 设计实体 E23）。
 *
 * 用途：日常循环只跑「本次改动触及的源文件」按 import 关系反查出的关联测试
 * （vitest related 语义），而非包级全量。
 *
 * ── 输入形态（既有接口；prune-attacks card06 P2-8 合并恢复）────────────────────
 * 1. 显式文件列表：`node scripts/test-related.mjs <file> [<file> ...]`
 *    路径相对仓库根或绝对路径均可；不存在的文件按 0 关联容错。
 * 2. 无参数：自动取 `git diff --name-only $(git merge-base HEAD <base>)`（工作树 vs
 *    base，含未提交改动——日常循环的主场景是 feat worktree 上「分支以来 + 未提交」）。
 *    base 解析顺序：`--base <ref>` 参数 > env `TAIJI_TEST_RELATED_BASE` > 自动推导。
 *
 *    默认 base = HEAD 与主开发分支的 merge-base。选 merge-base 而非固定 ref 的理由：
 *    DEV-WORKFLOW 的 worktree 模型下 feat 分支从 dev 队列分支切出，
 *    merge-base(HEAD, dev) 恰好 = 分叉点，diff 即「本分支自己的改动」，不含 dev 分支
 *    上别人的未发布提交（对比 merge-base(HEAD, main) 会把 dev 领先 main 的整段都算进来）。
 *    主开发分支自动推导：取远程 github/dev-* 中版本号最高者（dev 队列尾即当前活跃
 *    dev 分支），排除与当前分支同名者；无 dev-* 时退化 main。merge-base == HEAD
 *    （当前就在主开发分支上，无独立改动）时 diff 为空 → 打印提示退出 0——此时请显式
 *    传文件或 --base。
 * 3. `--help` / `-h`：打印用法并退出 0（e2e-map 旧 rule `node scripts/test-related.mjs --help`）。
 *
 * ── 定位与执行（与基线能力合并）────────────────────────────────────────────────
 * - 归属：`packages/<pkg>/…` → `packages/<pkg>`；`apps/<app>/…` → `apps/<app>`；
 *   `extensions/<group>/<pkg>/…` → `extensions/<group>/<pkg>`。其余（根级配置、docs、scripts、
 *   e2e…）无包归属 → 跳过并在 stderr 提示。
 * - 每包一次 vitest 程序化预检（vitest/node 的 createVitest + getRelevantTestSpecifications，
 *   即 `vitest list --files-only` 同款纯枚举管线，做 import 图分析但不执行测试）：
 *   - 静态不兼容名单（packages/subagent-core，related 预检 transform 构建期壳模板 parse 失败）
 *     或预检抛错 → 该包回退包全量（npx vitest run，cwd = 包根，走该包 config 分池与门控）。
 *   - 关联测试数 N == 0 → 打印「无关联测试」，正常跳过（门控文件单独 related 即此形态）。
 *   - 0 < N <= CAP → `npx vitest run <预检枚举出的 N 个文件>`（文件集合与 related 过滤器输出
 *     相同，省掉第二次 import 图分析——runtime 级大模块图单次 ~7s）。
 *   - N > CAP → 该包回退包全量（触及 barrel / 大模块枢纽时 related 爆炸保护）。
 * - CAP = env `TAIJI_TEST_RELATED_CAP`（默认 60）。
 * - 逐包严格串行（本脚本不引入任何并发）；overall 并行度 = 1。内部统一带
 *   TAIJI_SKIP_REAL_PI=1（不烧真实 LLM token）。
 * - 某包 vitest 输出 `No test files found`（exit 0 零用例；fs-pool 门控文件的 related 即此
 *   形态，fact-check E-③b / N-19）→ 计通过但 stderr 打 warning（含包名与文件清单），让
 *   「零用例」可见；不把零用例伪造成失败（门控是既定设计）。gate 侧以「Tests > 0」判绿由
 *   运行配置承接。
 * - 输入文件登记在 test-guard/integration-fs-pool.json（真文件系统协作测试门控池，默认不
 *   收集）→ stderr 逐文件提示（同轮若整包零用例，上一条 warning 覆盖）。
 * - 全部通过时末行打印 `related-ok` 与逐包用例数（gate 的成功锚）。
 * - 退出码：全部包绿（或全部无关联/跳过）= 0；任一包测试红或启动失败 = 1；显式文件全部无
 *   包归属 = 1（无参 diff 模式无包归属照基线退化 0）。
 *
 * 用法：node scripts/test-related.mjs [--base <ref>] [<file…>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const FS_POOL_FILE = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')

/** `vitest related` 零用例时 vitest 的输出原句（stdout / stderr 任一命中即判定）。 */
export const NO_TEST_FILES_MARKER = 'No test files found'
/** 全部通过时的末行标记（gate 成功锚）。 */
export const OK_MARKER = 'related-ok'
/** 关联测试数上限：超过回退该包全量（env TAIJI_TEST_RELATED_CAP 覆盖，默认 60）。 */
export const CAP = Number.parseInt(process.env.TAIJI_TEST_RELATED_CAP ?? '60', 10)
/** 静态不兼容名单（related 预检不可用，直接回退包全量；理由见基线头注释）。 */
export const STATIC_FALLBACK_PKGS = new Set(['packages/subagent-core'])
/** 内部统一子进程 env（不烧真实 LLM token）。 */
const TEST_ENV = { ...process.env, TAIJI_SKIP_REAL_PI: '1', NO_COLOR: '1' }

/** 用法文本（`--help` / `-h` 输出；退出码 0）。 */
export function usageText() {
  return `用法:
  node scripts/test-related.mjs <file> [<file> ...]   显式文件列表（相对仓库根或绝对）
  node scripts/test-related.mjs --base <ref>          无文件时 git diff 的 base 覆盖
  node scripts/test-related.mjs                       自动：git diff merge-base(HEAD, 主开发分支)
  node scripts/test-related.mjs --help | -h           打印本用法

环境变量:
  TAIJI_TEST_RELATED_BASE   默认 base ref 覆盖（优先级低于 --base）
  TAIJI_TEST_RELATED_CAP    关联测试文件数上限（默认 60，超过回退该包全量）
内部统一带 TAIJI_SKIP_REAL_PI=1。`
}

/** 参数解析（纯函数）：--base <ref> / --base=<ref> / --help / -h / 其余为文件参数。 */
export function parseArgs(argv) {
  const files = []
  let base = null
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') {
      const next = argv[++i]
      if (!next) throw new Error('--base 需要一个 ref 参数')
      base = next
    } else if (a.startsWith('--base=')) {
      base = a.slice('--base='.length)
    } else if (a === '--help' || a === '-h') {
      help = true
    } else {
      files.push(a)
    }
  }
  return { files, base, help }
}

/** base 覆盖解析（纯函数）：--base 参数 > env TAIJI_TEST_RELATED_BASE > null（自动推导）。 */
export function resolveBaseRef(baseOverride, env = process.env) {
  if (baseOverride) return baseOverride
  const fromEnv = env.TAIJI_TEST_RELATED_BASE
  return fromEnv ? fromEnv : null
}

/**
 * 仓根相对路径 → 包目录（仓根相对）。无包归属返回 null。
 * 规则：packages/<pkg>（2 段）/ apps/<app>（2 段）/ extensions/<group>/<pkg>（3 段）。
 */
export function packageDirOf(repoRelPath) {
  const parts = repoRelPath.split('/')
  if (parts[0] === 'packages' || parts[0] === 'apps') {
    return parts.length >= 3 && parts[1] ? `${parts[0]}/${parts[1]}` : null
  }
  if (parts[0] === 'extensions') {
    return parts.length >= 4 && parts[1] && parts[2] ? `extensions/${parts[1]}/${parts[2]}` : null
  }
  return null
}

/** 输入路径归一为仓根相对（'/' 分隔；绝对路径须在仓内，否则原样返回交由上层跳过）。 */
export function toRepoRelative(input, repoRoot = REPO_ROOT) {
  const abs = resolve(repoRoot, input)
  const rel = relative(repoRoot, abs)
  return rel.startsWith('..') ? rel.split(sep).join('/') : rel.split(sep).join('/')
}

/**
 * 把输入文件按包分组。
 * @returns {{ grouped: Map<string, { dir: string, files: string[] }>, skipped: string[] }}
 *   grouped 保插入序（按首次出现的包）；files = 包内相对路径（去重）。
 */
export function groupByPackage(inputs, repoRoot = REPO_ROOT) {
  const grouped = new Map()
  const skipped = []
  for (const raw of inputs) {
    const rel = toRepoRelative(raw, repoRoot)
    if (rel.startsWith('..')) {
      skipped.push(rel)
      continue
    }
    const pkgDir = packageDirOf(rel)
    if (!pkgDir) {
      skipped.push(rel)
      continue
    }
    let entry = grouped.get(pkgDir)
    if (!entry) {
      entry = { dir: join(repoRoot, pkgDir), files: [] }
      grouped.set(pkgDir, entry)
    }
    const inFile = rel.slice(pkgDir.length + 1)
    if (inFile && !entry.files.includes(inFile)) entry.files.push(inFile)
  }
  return { grouped, skipped }
}

/**
 * 输入源文件 → 其同目录同名测试文件候选（`X.ts` → `X.test.ts` / `X.test.tsx` / `X.spec.ts`；
 * 输入本身是测试文件时即自身）。vitest related 对某输入零收集的事实只在 vitest 内部可知，脚本侧用
 * 「同名测试在门控池」做静态判定，只为让门控文件的零用例可见（不参与红绿）。
 */
export function siblingTestCandidates(pkgRelFile) {
  const idx = pkgRelFile.lastIndexOf('.')
  const base = idx === -1 ? pkgRelFile : pkgRelFile.slice(0, idx)
  const ext = idx === -1 ? '' : pkgRelFile.slice(idx)
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(pkgRelFile)) return [pkgRelFile]
  return [`${base}.test.ts`, `${base}.test.tsx`, `${base}.spec.ts`].filter((c) => c !== pkgRelFile || ext === '')
}

/** 读 fs-pool 登记表（仓根相对路径集合）；文件缺失或不可解析 → 空集合（提示功能降级，不影响判定）。 */
export function loadFsPoolPaths() {
  const out = new Set()
  try {
    if (!existsSync(FS_POOL_FILE)) return out
    const json = JSON.parse(readFileSync(FS_POOL_FILE, 'utf8'))
    for (const [pkgDir, files] of Object.entries(json.packages ?? {})) {
      for (const f of files ?? []) out.add(`${pkgDir}/${f}`)
    }
  } catch {
    return out
  }
  return out
}

/**
 * 从 vitest 输出提取摘要。
 * @returns {{ noTestFiles: boolean, testsPassed: number|null, filesPassed: number|null }}
 */
export function summarizeVitestOutput(stdout, stderr) {
  const text = `${stdout}\n${stderr}`
  const noTestFiles = text.includes(NO_TEST_FILES_MARKER)
  // vitest 摘要行形态：` Tests  1320 passed (1320)` 或 ` Tests  1 failed | 71 passed (72)`——取 passed 前的数
  const tests = [...text.matchAll(/^\s*Tests\s+(?:[^\n]*\|\s*)?(\d+)\s+passed/gm)]
  const files = [...text.matchAll(/^\s*Test Files\s+(?:[^\n]*\|\s*)?(\d+)\s+passed/gm)]
  return {
    noTestFiles,
    testsPassed: tests.length ? Number(tests.at(-1)[1]) : null,
    filesPassed: files.length ? Number(files.at(-1)[1]) : null,
  }
}

/**
 * 单包执行模式判定（纯函数）：静态不兼容名单 / 关联数超 CAP → full-fallback；0 → no-related；
 * 其余 → related（预检枚举出的清单交给 npx vitest run）。
 * @returns {{ mode: 'related' | 'no-related' | 'full-fallback', reason?: string }}
 */
export function decidePackageMode({ pkgDir, relatedCount, cap = CAP }) {
  if (STATIC_FALLBACK_PKGS.has(pkgDir)) return { mode: 'full-fallback', reason: 'static-fallback-list' }
  if (relatedCount === 0) return { mode: 'no-related' }
  if (relatedCount > cap) return { mode: 'full-fallback', reason: `cap-${relatedCount}-gt-${cap}` }
  return { mode: 'related' }
}

// ── git 收集（无参模式）──────────────────────────────────────────────────────

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', ...opts }).trim()
}

function versionKey(ref) {
  const m = ref.match(/dev-(\d+(?:\.\d+)*)$/)
  return m ? m[1].split('.').map(Number) : null
}

function cmpVersion(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d) return d
  }
  return 0
}

function resolveMainDevBranch() {
  const refs = git(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/github'])
    .split('\n')
    .filter(Boolean)
  const devRefs = refs
    .map((r) => r.replace(/^github\//, ''))
    .filter((r) => r.startsWith('dev-') && versionKey(r))
    .sort((x, y) => cmpVersion(versionKey(x), versionKey(y)))
  if (devRefs.length) return `github/${devRefs[devRefs.length - 1]}`
  return 'github/main'
}

function collectChangedFiles(baseOverride) {
  const baseRef = resolveBaseRef(baseOverride) ?? resolveMainDevBranch()
  const mergeBase = git(['merge-base', 'HEAD', baseRef])
  // merge-base == HEAD 的两种场景都合法：当前分支即主开发分支（diff 退化为
  // 未提交改动）；或当前分支领先 base。均直接用 merge-base，diff 为空再退出。
  process.stdout.write(`[test-related] 无文件参数：git diff --name-only ${mergeBase}（base 分支 ${baseRef} 的 merge-base，含未提交改动）\n`)
  return git(['diff', '--name-only', mergeBase]).split('\n').filter(Boolean)
}

// ── 单包执行：预检枚举 → 按判定跑 related 清单 / 全量回退 ─────────────────────

async function enumerateRelated(pkgRoot, absTargets) {
  const { createVitest } = await import('vitest/node')
  const vitest = await createVitest('test', {
    root: pkgRoot,
    watch: false,
    run: true,
    reporters: [],
    related: absTargets,
  })
  try {
    const specs = await vitest.getRelevantTestSpecifications()
    return specs.map((s) => s.moduleId)
  } finally {
    await vitest.close().catch(() => {})
  }
}

function runVitest(pkgDir, args) {
  const t0 = Date.now()
  const r = spawnSync('npx', ['vitest', ...args], {
    cwd: pkgDir,
    encoding: 'utf-8',
    env: TEST_ENV,
    maxBuffer: 64 * 1024 * 1024,
  })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error, elapsedMs: Date.now() - t0 }
}

function emitOutput(r) {
  if (r.stdout) process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`)
  if (r.stderr) process.stderr.write(r.stderr.endsWith('\n') ? r.stderr : `${r.stderr}\n`)
}

/** 执行一个包（返回聚合条目；不抛：vitest 失败折算为 code 非零）。 */
async function runPackage(pkgDir, dir, files) {
  let relatedFiles = null
  let decision
  if (STATIC_FALLBACK_PKGS.has(pkgDir)) {
    decision = decidePackageMode({ pkgDir, relatedCount: 0 })
  } else {
    try {
      relatedFiles = await enumerateRelated(dir, files.map((f) => resolve(dir, f)))
      decision = decidePackageMode({ pkgDir, relatedCount: relatedFiles.length })
    } catch (e) {
      const reason = String(e instanceof Error ? e.message : e).split('\n')[0]
      decision = { mode: 'full-fallback', reason: `enumerate-failed: ${reason}` }
    }
  }

  if (decision.mode === 'no-related') {
    process.stdout.write(`[test-related] ${pkgDir}: 无关联测试，跳过（files=${files.join(', ')}）\n`)
    return { pkgDir, files, mode: 'no-related', code: 0, noTestFiles: false, testsPassed: 0, filesPassed: 0, elapsedMs: 0 }
  }

  let r
  if (decision.mode === 'full-fallback') {
    process.stdout.write(`[test-related] ${pkgDir}: 包全量回退执行（npx vitest run，reason=${decision.reason}）\n`)
    r = runVitest(dir, ['run'])
  } else {
    process.stdout.write(`[test-related] ${pkgDir}: related 模式，关联测试文件 ${relatedFiles.length} 个（files=${files.join(', ')}）\n`)
    r = runVitest(dir, ['run', ...relatedFiles])
  }
  emitOutput(r)
  const s = summarizeVitestOutput(r.stdout, r.stderr)
  return {
    pkgDir,
    files,
    mode: decision.mode,
    code: r.code,
    error: r.error,
    noTestFiles: s.noTestFiles,
    testsPassed: s.testsPassed,
    filesPassed: s.filesPassed,
    elapsedMs: r.elapsedMs,
  }
}

async function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    process.stderr.write(`[test-related] ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
  if (args.help) {
    process.stdout.write(`${usageText()}\n`)
    return 0
  }

  let inputs
  if (args.files.length > 0) {
    inputs = args.files
  } else {
    const collected = collectChangedFilesSafe(args.base)
    if (collected === null) return 1
    inputs = collected
  }
  if (inputs.length === 0) {
    process.stdout.write('[test-related] 变更文件列表为空，无事可做。\n')
    return 0
  }

  const { grouped, skipped } = groupByPackage(inputs)
  for (const f of skipped) process.stderr.write(`[test-related] 跳过（无包归属）：${f}\n`)
  if (grouped.size === 0) {
    if (args.files.length > 0) {
      process.stderr.write('[test-related] 全部输入无包归属，未执行任何用例。\n')
      return 1
    }
    // 无参 diff 模式：改动只在 docs / 根配置等无包归属文件 → 照基线正常退出 0
    process.stdout.write('[test-related] total tests=0\n')
    process.stdout.write(`${OK_MARKER}\n`)
    return 0
  }

  const { summaries, failed } = await runPackages(grouped, loadFsPoolPaths())
  return summarizePackages(summaries, failed)
}

/** diff 模式改动收集；失败出声并返回 null（调用方 exit 1）。 */
function collectChangedFilesSafe(base) {
  try {
    return collectChangedFiles(base)
  } catch (e) {
    process.stderr.write(`[test-related] 收集改动文件失败：${e instanceof Error ? e.message : String(e)}\n`)
    return null
  }
}

/** fs-pool 门控预警：related 用例落在 integration-fs-pool 里的文件逐个出声（N-19）。 */
function warnPoolGatedRelated(pkgDir, files, pool) {
  for (const f of files) {
    if (siblingTestCandidates(f).some((c) => pool.has(`${pkgDir}/${c}`))) {
      process.stderr.write(`[test-related] WARNING ${pkgDir}/${f} 的 related 用例在 integration-fs-pool（真文件系统协作测试门控，默认不收集）：单独 related 即「${NO_TEST_FILES_MARKER}」形态（exit 0 零用例，N-19），本轮同包有用例时不触发整包 warning\n`)
    }
  }
}

/** 消化单包结果：打 ok / FAIL / WARNING 日志，返回 failed 计数增量。 */
function absorbPackageResult(pkgDir, r, files) {
  if (r.error) {
    process.stderr.write(`[test-related] FAIL ${pkgDir}: vitest 不可用 — ${r.error.message}\n`)
    return 1
  }
  if (r.code !== 0) {
    process.stderr.write(`[test-related] FAIL ${pkgDir}: exit ${r.code}\n`)
    return 1
  }
  if (r.mode === 'no-related') return 0
  if (r.noTestFiles) {
    process.stderr.write(`[test-related] WARNING ${pkgDir}: vitest 输出「${NO_TEST_FILES_MARKER}」——零用例计通过但不是绿灯信号；文件：${files.join(', ')}\n`)
    return 0
  }
  process.stdout.write(`[test-related] ok ${pkgDir}: ${r.testsPassed ?? '?'} tests / ${r.filesPassed ?? '?'} files (${r.elapsedMs}ms)\n`)
  return 0
}

/** 逐包执行 related 用例，返回 summaries 与失败包数。 */
async function runPackages(grouped, pool) {
  const summaries = []
  let failed = 0
  for (const [pkgDir, { dir, files }] of grouped) {
    process.stdout.write(`\n[test-related] ▶ ${pkgDir} (${files.length} 文件)\n`)
    warnPoolGatedRelated(pkgDir, files, pool)
    const r = await runPackage(pkgDir, dir, files)
    summaries.push(r)
    failed += absorbPackageResult(pkgDir, r, files)
  }
  return { summaries, failed }
}

/** 汇总包结果：失败报总数 exit 1；否则打总测试数与逐包计数，OK 收尾。 */
function summarizePackages(summaries, failed) {
  const total = summaries.reduce((n, s) => n + (s.testsPassed ?? 0), 0)
  if (failed > 0) {
    process.stderr.write(`\n[test-related] ${failed}/${summaries.length} 包失败（零用例包：${summaries.filter((s) => s.noTestFiles).map((s) => s.pkgDir).join(', ') || '无'}）\n`)
    return 1
  }
  const perPkg = summaries.map((s) => `${s.pkgDir}=${s.testsPassed ?? 0}`).join(' ')
  process.stdout.write(`\n[test-related] total tests=${total} ${perPkg}\n`)
  process.stdout.write(`${OK_MARKER}\n`)
  return 0
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`[test-related] 未捕获失败：${e instanceof Error ? e.stack ?? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}
