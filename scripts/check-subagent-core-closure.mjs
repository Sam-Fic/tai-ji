#!/usr/bin/env node
/**
 * check-subagent-core-closure.mjs —— subagent-core 依赖闭包检查（D9-①）+ 检查点 5 断言。
 *
 * 背景：packages/subagent-core（@zhushanwen/subagent-core）是跨宿主共享的引擎中立
 * 执行层，设计红线 = 依赖闭包不含 pi SDK 与宿主专属依赖（否则 zcode 宿主被拖入
 * pi 依赖树，双宿主统一实现的目标失效）。人工 review 守不住漂移（设计 §2.3 实证），
 * 本脚本机器化该判据（docs/architecture/subagent-core-package-extraction.md §3.3 D9-①）。
 *
 * 检查项：
 * 0. 版本双源一致性（残留风险 11 已完成）：src/index.ts 的 CORE_PACKAGE_VERSION 与
 *    package.json version 两处字面量必须相等——手动同步漂移在 pre-commit/CI 拦截，
 *    不等发布现场（smoke 门仅断言非空，不比对）。
 * 1. package.json：dependencies + peerDependencies + optionalDependencies 不含
 *    禁用依赖（@earendil-works/* 前缀通配 + 四个宿主专属包精确/子路径匹配）。
 *    optionalDependencies 同样进入发布物运行时闭包（npm 会安装），与 deps/peers
 *    同判据，不扫 = 换段绕过。
 * 2. 源码 import 闭包：C/src 全量非测试源码（.ts/.mts/.cts/.js/.mjs/.cjs，
 *    .d.ts/.d.mts/.d.cts 声明文件豁免）的 import/export-from/动态 import/
 *    require 说明符不含禁用依赖。扫描范围为可达闭包的超集（全量已发布源码；
 *    传递闭包经相对 import 的真实展开由检查项 3 的 worker 子图承载）。
 *    非测试源码中类型 import 同样违规——dist d.ts 会引用 pi 类型，npm 消费者
 *    （zsw 纯 CJS 无 TS loader）的 TS 编译侧被拖入 pi SDK。
 *    __tests__/ 豁免：测试 type-only import 在编译期擦除、不进 dist、vitest 由
 *    workspace devDeps 解析，不构成发布物运行时闭包（mocks/ + vitest.config.ts
 *    alias 同理）。
 * 3. 检查点 5：worker 入口模块的 import 子图不含 core/host-services 与
 *    core/notify-ports（worker 内零宿主服务，设计 §5 检查点 5）。worker 入口
 *    集合（读码确认）：① workflows/ 全部脚本——worker 线程内加载（workflow 沙箱
 *    IIFE 闭包，workerData 首事件 scriptSource 快照为执行体）；
 *    ② workflow/sandbox/worker-script-builder.ts 构建的 worker 执行体源码
 *    （字符串字面量承载）。
 *    [cleanup-legacy] orchestration/ 旧引擎（worker-host eval:true 生成链 /
 *    launcher 主线程编排）已退役。
 *
 * 扫描形态：原文 + 定向模式（同 check-extension-dependencies.mjs 的一层路径残留
 * 扫描），不做 JS/TS 词法化——正则字面量（实证 src/orchestration/script-lint.ts:531
 * /['"]/ 形态）会让简化 lexer 状态错乱漏报（fail-open），原文扫描宁可误报注释里的
 * import 语法样式（fail-closed，修注释即可），不漏真实违规。
 *
 * 零第三方依赖（node:fs/node:path/node:module）。退出码：0 = 通过；1 = 违规。
 *
 * 自测模式 --self-test（残留风险 10 已完成）：以子进程跑脚本本体，双探针（D9-①
 * import 闭包 + 检查点 5 worker 子图）各自注入违规源码 → 断言转红（exit 1 且
 * stderr 指名违规定位）→ 移除 → 断言复绿（exit 0），把 V6-①「检查有牙」证据
 * 固化为可随时复现的命令。要求当前基线干净——基线本身红时复绿段诚实失败，不绕过。
 */
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, resolve, sep, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinModules } from 'node:module'
import { spawnSync } from 'node:child_process'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const CORE_DIR = join(ROOT, 'packages', 'subagent-core')
const SRC_DIR = join(CORE_DIR, 'src')
const WORKFLOWS_DIR = join(CORE_DIR, 'workflows')
const PKG_FILE = join(CORE_DIR, 'package.json')

// D9-① 禁用依赖：pi SDK（前缀通配）+ 宿主专属包（精确匹配）
const BANNED_PREFIXES = ['@earendil-works/']
const BANNED_EXACT = new Set([
  '@zhushanwen/pi-ext-kit',
  '@zhushanwen/pi-notify',
  '@zhushanwen/session-delivery',
])
// 精确项双口径：裸名精确相等 或 子路径 import（如 ".../pi-ext-kit/logger"）。
// 只匹配裸名时，子路径说明符绕过精确匹配——包根被 ban 则其任意子路径导出同 ban。
const isBanned = (spec) =>
  BANNED_PREFIXES.some((p) => spec.startsWith(p)) ||
  [...BANNED_EXACT].some((b) => spec === b || spec.startsWith(`${b}/`))

// 检查点 5：worker 内禁止到达的宿主服务模块（相对 src/ 的路径）
const HOST_SERVICE_MODULES = ['core/host-services.ts', 'core/notify-ports.ts']

let failed = 0
const fail = (msg) => {
  console.error(`  ✗ ${msg}`)
  failed = 1
}
const rel = (p) => p.slice(ROOT.length + 1).split(sep).join('/')

// import/require 说明符提取模式（原文应用）
const FROM_SPEC_RE = /\bfrom\s*["']([^"']+)["']/g // import ... from / export ... from
const IMPORT_SPEC_RE = /\bimport\s*["']([^"']+)["']/g // side-effect import
const DYNAMIC_SPEC_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g // dynamic import
const REQUIRE_SPEC_RE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g // cjs require
function extractSpecs(text, patterns) {
  const specs = []
  for (const re of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) specs.push(m[1])
  }
  return specs
}
const isNodeBuiltin = (spec) => spec.startsWith('node:') || builtinModules.includes(spec)


function runSelfTest() {
  const selfPath = fileURLToPath(import.meta.url)
  const runGuard = () => spawnSync(process.execPath, [selfPath], { encoding: 'utf-8' })

  const PHASES = [
    {
      label: 'D9-① import 闭包',
      probe: join(SRC_DIR, '__closure_selftest_probe__.mjs'),
      content: 'import "@earendil-works/pi-coding-agent"\n',
      redPattern: /__closure_selftest_probe__/,
    },
    {
      label: '检查点 5 worker 子图',
      probe: join(WORKFLOWS_DIR, '__cp5_selftest_probe__.cjs'),
      content: 'require("../src/core/host-services.ts")\n',
      redPattern: /host-services/,
    },
    {
      label: 'task pi spawn 单入口',
      probe: join(SRC_DIR, 'execution', 'pi', 'runner', '__spawn_single_entry_selftest_probe__.ts'),
      content: 'import { spawn } from "node:child_process";\nexport const probeSpawn = spawn;\n',
      redPattern: /__spawn_single_entry_selftest_probe__/,
    },
  ]
  let allOk = true
  for (const { label, probe, content, redPattern } of PHASES) {
    try {
      writeFileSync(probe, content)
      const red = runGuard()
      const redHit = red.status === 1 && redPattern.test(red.stderr ?? '')
      console.log(`  ${redHit ? '✓' : '✗'} [${label}] 注入探针 → 转红（exit ${red.status}${redHit ? '，stderr 指名违规定位' : '，未指名——检查可能无牙'}）`)
      if (!redHit) {
        allOk = false
        console.error((red.stderr ?? '').split('\n').filter(Boolean).slice(0, 5).join('\n'))
      }
    } finally {
      rmSync(probe, { force: true })
    }
  }
  const green = runGuard()
  const greenOk = green.status === 0
  console.log(`  ${greenOk ? '✓' : '✗'} 移除全部探针 → 复绿（exit ${green.status}${greenOk ? '' : '——基线不干净或检查误报'}）`)
  if (!greenOk) {
    allOk = false
    console.error((green.stderr ?? '').split('\n').filter(Boolean).slice(0, 5).join('\n'))
  }
  if (!allOk) {
    console.error('subagent-core 闭包检查自测未通过（注入不转红 / 移除不复绿——扫描范围或 fail 链路断裂）')
    return 1
  }
  console.log('✓ 闭包与 spawn 单入口检查自测通过（三探针注入-转红-移除-复绿）')
  return 0
}

// task pi 子进程唯一入口 = execution/pi/process/spawn.ts（只提「单入口收敛」不变量，不含已退役多引擎断言）。
export const TASK_PI_SPAWN_ENTRY_REL = 'execution/pi/process/spawn.ts'
export const TASK_PI_SPAWN_CONSUMER_REL = 'execution/pi/runner/spawn-runner.ts'

export const TASK_PI_CHILD_PROCESS_ALLOWLIST = {
  [TASK_PI_SPAWN_ENTRY_REL]: {
    symbols: ['spawn'],
    reason: 'task pi 唯一 spawn 入口（child_process.spawn 唯一持有处）',
  },
  'execution/pi/runner/spawn-args.ts': {
    symbols: ['execFile'],
    reason: 'git branch 探测（prompt 环境块），非 task pi spawn',
  },
  'execution/worktree/worktree-manager.ts': {
    symbols: ['execFile'],
    reason: 'git worktree 子命令，非 task pi spawn',
  },
  'shared/file-lock.ts': {
    symbols: ['spawnSync'],
    reason: 'ps 进程启动时间探测，非 task pi spawn',
  },
}

const CHILD_PROCESS_VALUE_IMPORT_RE = /\bimport\s+([^'"]*?)\s+from\s*["'](?:node:)?child_process["']/g
const CHILD_PROCESS_DYNAMIC_RE = /(?:\brequire\s*\(|\bimport\s*\()\s*["'](?:node:)?child_process["']\s*\)/g
const TEST_FILE_NAME_RE = /\.(?:test|spec)\.[cm]?[jt]$/

function parseImportClause(clause) {
  const trimmed = clause.trim()
  if (trimmed === '' || /^type\b/.test(trimmed)) {
    return { skipped: true, named: [], hasNamespace: false, hasDefault: false }
  }
  const named = []
  let hasNamespace = false
  let hasDefault = false
  const braces = trimmed.match(/\{([^}]*)\}/)
  if (braces) {
    for (const raw of braces[1].split(',')) {
      const item = raw.trim()
      if (item === '' || item.startsWith('type ')) continue
      const parts = item.split(/\s+as\s+/)
      named.push({ imported: parts[0].trim(), local: (parts[1] ?? parts[0]).trim() })
    }
  }
  const beforeBraces = trimmed.replace(/\{[^}]*\}/, '').replace(/,\s*$/, '').trim()
  if (/^\*\s+as\s+/.test(beforeBraces) || /,\s*\*\s+as\s+/.test(trimmed)) hasNamespace = true
  if (/^[A-Za-z_$][\w$]*$/.test(beforeBraces) || /^[A-Za-z_$][\w$]*,/.test(beforeBraces)) hasDefault = true
  return { skipped: false, named, hasNamespace, hasDefault }
}

/**
 * 纯函数：对 src/ 相对 POSIX 路径文件集断言 task pi spawn 单入口。
 * files: Array<{ path: string; content: string }>（path 相对 src/，如 execution/pi/runner/spawn-runner.ts）。
 */
function normalizeSrcFiles(files) {
  return files
    .map((f) => ({ path: f.path.split(sep).join('/'), content: f.content }))
    .filter((f) => !f.path.split('/').some((seg) => seg === '__tests__' || seg === '__golden__' || seg === '__fixtures__'))
    .filter((f) => !TEST_FILE_NAME_RE.test(f.path) && !/\.d\.[cm]?ts$/.test(f.path))
}

/** 检查项 4a-入口锚：task pi spawn 入口存在且仍是 child_process.spawn 包装导出。 */
function checkSpawnEntryAnchor(normalized, violations) {
  const entry = normalized.find((f) => f.path === TASK_PI_SPAWN_ENTRY_REL)
  if (!entry) {
    violations.push(`找不到 task pi 唯一 spawn 入口 src/${TASK_PI_SPAWN_ENTRY_REL}（入口被移动/删除？同步本检查锚点）`)
    return
  }
  let entryHasNodeSpawn = false
  CHILD_PROCESS_VALUE_IMPORT_RE.lastIndex = 0
  for (const m of entry.content.matchAll(CHILD_PROCESS_VALUE_IMPORT_RE)) {
    const parsed = parseImportClause(m[1])
    if (!parsed.skipped && parsed.named.some((n) => n.imported === 'spawn')) entryHasNodeSpawn = true
  }
  const exportsSpawn = /\bexport\s+(?:async\s+)?(?:function|const|let)\s+spawn\b/.test(entry.content)
    || /\bexport\s*\{[^}]*\bspawn\b[^}]*\}/.test(entry.content)
  if (!entryHasNodeSpawn || !exportsSpawn) {
    violations.push(`src/${TASK_PI_SPAWN_ENTRY_REL} 不再是 child_process.spawn 包装导出锚点（须 value-import spawn 并 export spawn）`)
  }
}

/** child_process value-import 白名单违规文案（符号分型三选一）。 */
function childProcessImportViolation(file, unallowed, allow) {
  const names = unallowed.map((n) => n.imported).join(', ')
  return (
    `src/${file.path}: value-imports { ${names} } from child_process — `
    + (unallowed.some((n) => n.imported === 'spawn')
      ? `task pi 子进程只能经唯一入口 src/${TASK_PI_SPAWN_ENTRY_REL} spawn，禁止散落直调`
      : (allow === undefined
        ? '不在 allowlist（非 task pi 探测类子进程须登记 allowlist 带理由）'
        : `超出 allowlist 符号侧（已登记：${allow.symbols.join(', ')}；理由：${allow.reason}）`))
  )
}

/** 检查项 4a-消费面：child_process value-import 白名单 + 动态形态 + 入口消费统计。 */
function checkChildProcessConsumers(normalized, violations, consumerFiles) {
  for (const file of normalized) {
    const allow = TASK_PI_CHILD_PROCESS_ALLOWLIST[file.path]
    CHILD_PROCESS_VALUE_IMPORT_RE.lastIndex = 0
    for (const m of file.content.matchAll(CHILD_PROCESS_VALUE_IMPORT_RE)) {
      const parsed = parseImportClause(m[1])
      if (parsed.skipped) continue
      if (parsed.hasNamespace || parsed.hasDefault) {
        violations.push(`src/${file.path}: child_process 使用 namespace/default import 绕过符号白名单——任务子进程只能经 src/${TASK_PI_SPAWN_ENTRY_REL}`)
      }
      const unallowed = parsed.named.filter((n) => allow === undefined || !allow.symbols.includes(n.imported))
      if (unallowed.length > 0) {
        violations.push(childProcessImportViolation(file, unallowed, allow))
      }
    }

    CHILD_PROCESS_DYNAMIC_RE.lastIndex = 0
    if (CHILD_PROCESS_DYNAMIC_RE.test(file.content)) {
      violations.push(`src/${file.path}: 动态 import/require child_process 绕过单入口检查——请移除或使用白名单内静态 import`)
    }

    // 统计经入口包装函数 spawn(...) 的消费文件（同时核对 import 来源与调用形态）
    const wrapperRe = /\bimport\s+([^'"]*?)\s+from\s*["']([^"']+)["']/g
    for (const m of file.content.matchAll(wrapperRe)) {
      const spec = m[2]
      if (!spec.startsWith('.')) continue
      const resolved = posix.normalize(posix.join(posix.dirname(file.path), spec)).replace(/\.js$/, '.ts')
      if (resolved !== TASK_PI_SPAWN_ENTRY_REL) continue
      const parsed = parseImportClause(m[1])
      for (const n of parsed.named) {
        if (n.imported !== 'spawn') continue
        const callRe = new RegExp(`\\b${n.local}\\s*\\(`)
        if (callRe.test(file.content)) consumerFiles.push(file.path)
      }
    }
  }
}

export function checkTaskPiSpawnSingleEntry(files) {
  const violations = []
  const normalized = normalizeSrcFiles(files)

  checkSpawnEntryAnchor(normalized, violations)

  const consumerFiles = []
  checkChildProcessConsumers(normalized, violations, consumerFiles)

  const uniqueConsumers = [...new Set(consumerFiles)]
  if (uniqueConsumers.length === 0) {
    violations.push(`未找到任何经 src/${TASK_PI_SPAWN_ENTRY_REL} 包装函数 spawn 的消费文件——检查 green 但 vacuous`)
  }
  if (!uniqueConsumers.includes(TASK_PI_SPAWN_CONSUMER_REL)) {
    violations.push(`src/${TASK_PI_SPAWN_CONSUMER_REL} 未消费唯一 spawn 入口 src/${TASK_PI_SPAWN_ENTRY_REL}（runner 绕过入口 spawn 或调用链已改）`)
  }
  return violations
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

function main() {
if (process.argv.includes('--self-test')) {
  process.exit(runSelfTest())
}

let pkg
try {
  pkg = JSON.parse(readFileSync(PKG_FILE, 'utf-8'))
} catch (e) {
  console.error(`  ✗ packages/subagent-core/package.json 解析失败: ${e.message}`)
  process.exit(1)
}

// 0. 版本双源一致性（残留风险 11 已完成，见头注检查项 0）：CORE_PACKAGE_VERSION 与
//    package.json version 两处字面量必须相等，手动同步漂移在此拦截而非发布现场。
function checkVersionDualSource() {
  const INDEX_TS = join(SRC_DIR, 'index.ts')
  if (!existsSync(INDEX_TS)) {
    fail('找不到 src/index.ts（CORE_PACKAGE_VERSION 锚点文件被移动？请同步本检查路径）')
    return
  }
  const vMatches = [...readFileSync(INDEX_TS, 'utf-8').matchAll(/export const CORE_PACKAGE_VERSION = "([^"]+)"/g)]
  if (vMatches.length === 0) {
    fail('src/index.ts 缺少 CORE_PACKAGE_VERSION 导出字面量（版本双源断言锚点丢失）')
  } else if (vMatches.length > 1) {
    fail(`src/index.ts CORE_PACKAGE_VERSION 声明出现 ${vMatches.length} 处（复制残留？锚点必须唯一——多声明会静默漏拦真实漂移）`)
  } else if (vMatches[0][1] !== pkg.version) {
    fail(`版本双源漂移: src/index.ts CORE_PACKAGE_VERSION = "${vMatches[0][1]}" ≠ package.json version = "${pkg.version}"（两处字面量须同步修改）`)
  }
}

// 1. declared deps 禁用面；返回声明依赖总数（摘要行用）。
function checkDeclaredDeps() {
  let declaredDepCount = 0
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      declaredDepCount += 1
      if (isBanned(name)) {
        fail(`package.json ${section} 含禁用依赖: ${name}（pi SDK / 宿主专属依赖不得进入 subagent-core 闭包）`)
      }
    }
  }
  return declaredDepCount
}

// ── 2. 源码 import 闭包（非测试源码全量扫描，扩展名见头注释检查项 2） ──────────
// 已发布源码的 TS/JS 全形态扩展名都在扫描范围（.mts/.cts/.js/.mjs/.cjs 漏扫 =
// 换扩展名绕过）；声明文件（.d.ts/.d.mts/.d.cts）豁免——不承载可执行 import，
// 且其内容随实现文件进入检查项 2 的类型违规判据（非测试 type import 同样违规）。
const SRC_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']
const DECLARATION_SUFFIXES = ['.d.ts', '.d.mts', '.d.cts']
const isSrcFile = (name) =>
  SRC_EXTENSIONS.some((ext) => name.endsWith(ext)) &&
  !DECLARATION_SUFFIXES.some((suffix) => name.endsWith(suffix))

function* walkSrc(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue // 豁免理由见头注释检查项 2
      yield* walkSrc(p)
    } else if (isSrcFile(entry.name)) {
      yield p
    }
  }
}
const SRC_SPEC_PATTERNS = [FROM_SPEC_RE, IMPORT_SPEC_RE, DYNAMIC_SPEC_RE, REQUIRE_SPEC_RE]

function scanSourceImportClosure() {
  let srcFileCount = 0
  let srcSpecCount = 0
  for (const file of walkSrc(SRC_DIR)) {
    const specs = extractSpecs(readFileSync(file, 'utf-8'), SRC_SPEC_PATTERNS)
      .filter((s) => !s.startsWith('.'))
    srcFileCount += 1
    srcSpecCount += specs.length
    for (const spec of specs) {
      if (isBanned(spec)) {
        fail(`源码 import 闭包违规: ${rel(file)} import "${spec}"（类型 import 同样违规——dist d.ts 会引用 pi 类型）`)
      }
    }
  }
  return { srcFileCount, srcSpecCount }
}

// ── 3. 检查点 5：worker 入口 import 子图零宿主服务 ──────────────────
// 3a. workflows/ 脚本闭包。CJS 资产只扫 require()/import() 调用形态（不带 from
//     模式——散文 "parsed from "x"" 会误报）。可静态解析的形态：
//     - 字面量 require("spec")
//     - SCRIPT_DIR + "/y" 拼接（D1 scriptPath 目录锚定契约，SCRIPT_DIR =
//       dirname(workerData.scriptPath) = 顶层入口脚本目录）
//     - require(require("path").dirname(workerData.scriptPath) + "/y") 同义拼接
//     相对目标在 workflows/ 内递归展开；其余 require(<表达式>) 无法静态展开
//     → fail-closed（无法证明 = 不通过）。
const workerRoots = []
for (const name of readdirSync(WORKFLOWS_DIR)) {
  if (name.endsWith('.js') || name.endsWith('.cjs')) workerRoots.push(join(WORKFLOWS_DIR, name))
}
const SCRIPT_DIR_CONCAT_RE =
  /require\s*\(\s*SCRIPT_DIR\s*\+\s*["']([^"']+)["']\s*\)/g
const SCRIPT_PATH_DIRNAME_CONCAT_RE =
  /require\s*\(\s*require\s*\(\s*["']path["']\s*\)\s*\.\s*dirname\s*\(\s*workerData\s*\.\s*scriptPath\s*\)\s*\+\s*["']([^"']+)["']\s*\)/g
const LEFTOVER_CONCAT_RE =
  /require\s*\(\s*(?:SCRIPT_DIR|require\s*\(\s*["']path["']\s*\)\s*\.\s*dirname\s*\(\s*workerData\s*\.\s*scriptPath\s*\))\s*\+\s*["'][^"']*["']\s*\)/g

function checkWorkerTarget(target, fromFile, seen, rootDir) {
  if (!existsSync(target) || !statSync(target).isFile()) {
    fail(`worker 入口子图引用不可解析目标: ${target}（from ${rel(fromFile)}）`)
    return
  }
  const norm = target.split(sep).join('/')
  if (norm.startsWith(SRC_DIR.split(sep).join('/'))) {
    const srcRel = target.slice(SRC_DIR.length + 1).split(sep).join('/')
    if (HOST_SERVICE_MODULES.includes(srcRel)) {
      fail(`检查点 5 违规: worker 入口子图到达宿主服务模块 src/${srcRel}（worker 内零宿主服务——AgentRunner 在主线程，见设计 §5 检查点 5）`)
    } else {
      fail(`worker 入口子图到达 src/ 源码: src/${srcRel}（workflow 资产必须自包含——builtin staged 布局无 src/）`)
    }
    return
  }
  if (/\.(js|cjs|mjs)$/.test(target.split(sep).pop() ?? '')) {
    scanWorkerClosure(target, rootDir, seen)
  }
}

function scanWorkerClosure(file, rootDir, seen) {
  const key = resolve(file)
  if (seen.has(key)) return
  seen.add(key)
  const text = readFileSync(file, 'utf-8')
  // ① 拼接形态展开（目标以 "/" 开头，join 到入口脚本目录下）
  for (const re of [SCRIPT_DIR_CONCAT_RE, SCRIPT_PATH_DIRNAME_CONCAT_RE]) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      checkWorkerTarget(join(rootDir, m[1]), file, seen, rootDir)
    }
  }
  // ② 字面量说明符：node 内置是叶子；相对路径在 worker 资产内展开；
  //    裸名包违规（staged 布局无 node_modules，且禁宿主服务）
  for (const spec of extractSpecs(text, [REQUIRE_SPEC_RE, DYNAMIC_SPEC_RE])) {
    if (isNodeBuiltin(spec)) continue
    if (spec.startsWith('.')) {
      checkWorkerTarget(resolve(dirname(file), spec), file, seen, rootDir)
      continue
    }
    fail(`worker 入口子图违规: ${rel(file)} require/import "${spec}"（workflow 脚本只能用 node 内置与 scriptPath 目录锚定相对 require）`)
  }
  // ③ fail-closed：残余 require(<非字面量>) 无法静态展开
  const normalized = text.replace(LEFTOVER_CONCAT_RE, ' ')
  const leftover = /\brequire\s*\(\s*[^"')\s]/g
  while (leftover.exec(normalized) !== null) {
    fail(`worker 入口子图含无法静态解析的 require(...)（${rel(file)}）——闭包检查无法证明 worker 零宿主服务，请改为字面量或 SCRIPT_DIR 拼接形态`)
  }
}

function scanWorkerEntryClosure() {
  for (const root of workerRoots) {
    scanWorkerClosure(root, dirname(root), new Set())
  }
}

// 3b. worker-script-builder.ts：worker 执行体构建的承载文件（workflow 域
//     沙箱 IIFE 闭包）。
//     模板源码在字符串字面量里，在 worker 线程执行——其 require 面只允许 node
//     内置，且禁止任何 host-services / notify-ports / 禁用依赖引用。该文件自身
//     的真实 import（主线程、type-only）不在 call-form 扫描范围，不误报。
//     [已知局限（前瞻性登记，当前零实例）] ① FROM_HOST_RE 只拦「指向
//     host-services/notify-ports 的 from-import」——模板内其他裸 from-import
//     不拦，与上方 require 面的 fail-closed 口径不一致；② 本条正则作用于全文、
//     不区分模板字面量区段与主线程代码，worker-script-builder.ts 主线程侧未来
//     若合法 import core/host-services 会误报。修复方向（模板字面量区段提取 +
//     node 内置放行后的裸名 fail-closed）留待真实用例出现时实施。
// workflow 沙箱 worker 执行体构建承载文件（唯一路径）。
const WSB_RELS = ['src/workflow/sandbox/worker-script-builder.ts']

function scanWorkerScriptBuilder() {
  let wsbFound = false
  for (const rel of WSB_RELS) {
    const file = join(CORE_DIR, rel)
    if (!existsSync(file)) continue
    wsbFound = true
    const text = readFileSync(file, 'utf-8')
    for (const spec of extractSpecs(text, [REQUIRE_SPEC_RE, DYNAMIC_SPEC_RE])) {
      if (isNodeBuiltin(spec)) continue
      const low = spec.toLowerCase()
      if (isBanned(spec) || low.includes('host-services') || low.includes('notify-ports')) {
        fail(`检查点 5 违规: ${rel} 内联 worker 模板引用 "${spec}"（模板字符串在 worker 线程执行，零宿主服务）`)
      } else {
        fail(`检查点 5 违规: ${rel} 内联 worker 模板 require "${spec}"（模板只能用 node 内置）`)
      }
    }
    const FROM_HOST_RE = /\bfrom\s*["'][^"']*(?:host-services|notify-ports)/gi
    if (FROM_HOST_RE.test(text)) {
      fail(`检查点 5 违规: ${rel} 出现指向 host-services/notify-ports 的 import（内联模板零宿主服务）`)
    }
  }
  if (!wsbFound) {
    fail(`找不到 worker 模板承载文件（${WSB_RELS.join(' / ')}；请同步本检查的检查点 5 路径）`)
  }
}

function collectSpawnFiles() {
  const spawnFiles = []
  for (const file of walkSrc(SRC_DIR)) {
    const relToSrc = file.slice(SRC_DIR.length + 1).split(sep).join('/')
    spawnFiles.push({ path: relToSrc, content: readFileSync(file, 'utf-8') })
  }
  return spawnFiles
}

function checkSpawnSingleEntry() {
  for (const violation of checkTaskPiSpawnSingleEntry(collectSpawnFiles())) {
    fail(`task pi spawn 单入口违规: ${violation}`)
  }
}

checkVersionDualSource()
const declaredDepCount = checkDeclaredDeps()
const { srcFileCount, srcSpecCount } = scanSourceImportClosure()
scanWorkerEntryClosure()
scanWorkerScriptBuilder()
checkSpawnSingleEntry()

if (failed === 0) {
  console.log(
    `✓ subagent-core 依赖闭包干净（package.json deps+peers ${declaredDepCount} 项 · ` +
      `源码 ${srcFileCount} 文件 ${srcSpecCount} 个包级 import · ` +
      `worker 入口 ${workerRoots.length} 脚本 + 内联模板，检查点 5 与 task pi spawn 单入口断言通过）`,
  )
  process.exit(0)
}
console.error('subagent-core 依赖闭包检查未通过（D9-① / 检查点 5 / task pi spawn 单入口），修复上方 ✗ 明细后重跑')
process.exit(1)
}
if (isDirectRun) main()
