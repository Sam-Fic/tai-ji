/**
 * integration-fs-pool-scan.mjs —— 真文件系统测试池闭包判据扫描（生成器/检查器唯一同源实现）。
 *
 * 生成器（scripts/gen-integration-fs-pool.mjs）与漂移检查器（scripts/check-integration-fs-pool.mjs）
 * 必须引用本模块做实况扫描——两处各扫各的会让登记表与实况口径分叉，漂移检查立刻红灯。
 * 覆盖率门的「池内轨道」分桶（coverage-gate.py，CLI 入口 `node 本文件 --subjects`）同样
 * 只消费本模块导出，不在 Python 侧复制 import 解析语义。
 *
 * 入池判据（闭包，dev-0.13.8 测试耗时防劣化设计 §4 第 5 步）：
 *   1. 测试文件本体命中 MARKER（mkdtemp 调用）→ 直接入池；
 *   2. 否则解析其一阶本地 import（相对路径 / 仓库根相对 + 所属包 vite/vitest.config.ts 的
 *      resolve.alias），任一被引仓内文件命中 MARKER → 入池（hit: 'import'，via 记被引文件）。
 *   二阶不扩：被引文件不再继续展开其 import（helper 的 helper 不查，设计明示一阶；
 *   与 check-test-extremes 双向扫描的「概率防线」口径一致，不做绝对证明承诺）。
 *
 * import 解析的失败语义：
 *   - 相对路径 / 仓库根相对 / alias 命中但目标文件不存在 → 解析失败：该条忽略 + WARN
 *     （判据对该条退化为只查本体；WARN 出声但不改判红绿，登记表仍可复现）；
 *   - 裸包名 / node: 内置等无 alias 命中的 specifier 属外部依赖，静默忽略不算失败。
 *
 * 与 .githooks/check-test-extremes.mjs 的关系：该文件有一套「一阶本地 import 解析 + alias
 * 表提取」先例实现（helper 双向扫描用）。本模块的解析语义与它等价，但按仓库根参数化重写
 * ——不依赖 git toplevel（CI 与临时 fixture 目录同样可用），alias 表按 importer 所属包提取
 * （消除 '@' 等短 alias 跨包歧义）。两份实现暂时并存、互相指路，未来批次收敛为单源。
 *
 * 测试文件判定复用 scripts/test-file-patterns.mjs 的 TEST_FILE_RE（L6 后缀统一单源）。
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TEST_FILE_RE } from './test-file-patterns.mjs'

export const MARKER = /mkdtemp(Sync)?\(/

export const WORKSPACE_ROOTS = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared']

/** 测试文件收集时剪掉的目录（产物 / 运行残留，与生成器/检查器既有口径一致）。 */
const PRUNED_DIRS = new Set(['node_modules', 'test-results', 'dist'])

function walkTestFiles(dir, base, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (PRUNED_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkTestFiles(full, base, out)
    else if (TEST_FILE_RE.test(entry.name)) out.push({ abs: full, rel: full.slice(base.length + 1) })
  }
}

/** WORKSPACE_ROOTS 下含 package.json 的一级目录（与生成器/检查器既有包发现口径一致）。 */
function collectWorkspacePackages(repoRoot) {
  const packages = []
  for (const root of WORKSPACE_ROOTS) {
    const rootDir = join(repoRoot, root)
    if (!existsSync(rootDir)) continue
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgDir = `${root}/${entry.name}`
      if (!existsSync(join(repoRoot, pkgDir, 'package.json'))) continue
      packages.push({ pkgDir, abs: join(repoRoot, pkgDir) })
    }
  }
  return packages
}

// —— import 解析（一阶本地 import；尽力而为，解析不了的按失败语义处理） ——

/** 提取静态 import / export-from / 动态 import / require 的 specifier */
function parseImportSpecifiers(text) {
  const specs = new Set()
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) specs.add(m[1])
  }
  return [...specs]
}

const RESOLVE_SUFFIXES = [
  '', '.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.cjs', '.jsx',
  '/index.ts', '/index.tsx', '/index.mts', '/index.cts', '/index.mjs', '/index.js', '/index.cjs', '/index.jsx',
]

function expandSpecifierCandidates(base) {
  // TS 惯例：specifier 写 .js/.mjs/.cjs 实指 .ts 源（allowJs 仓内互见）；无后缀按后缀表探测
  const stem = base.replace(/\.(js|mjs|cjs|jsx)$/, '')
  return [...new Set([base, stem].flatMap((p) => RESOLVE_SUFFIXES.map((ext) => p + ext)))]
}

/** 「同仓文件」口径 = 位于本次扫描的仓库根内（前缀判定；剪 node_modules）且真实存在 */
function inRepoFile(repoRoot, abs) {
  if (!abs.startsWith(`${repoRoot}/`)) return false
  if (abs.includes('node_modules')) return false
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

// alias 表：从包根的 vite/vitest.config 提取 resolve.alias，尽力而为。静态解析不了的条目
// （值引用变量、复杂表达式）跳过；config 缺失或解析失败退化为空表（相对路径解析不受影响）。
// 按包提取而非全仓一张表：'@' 这类短 alias 在不同包指向不同 src，全表会跨包串线。

/** 截取 `alias:` 后平衡的 {} / [] 块文本 */
function extractAliasBlock(text) {
  const m = /(^|[^\w$])alias\s*:\s*([{\[])/.exec(text)
  if (!m) return null
  const open = m[2]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  for (let i = m.index + m[0].length - 1; i < text.length; i += 1) {
    if (text[i] === open) depth += 1
    else if (text[i] === close) {
      depth -= 1
      if (depth === 0) return text.slice(m.index + m[0].length - 1, i + 1)
    }
  }
  return null
}

/** 模板插值 `${...resolve(__dirname|dir, 'rel')}...` 中的路径段解析为绝对路径 */
function resolveReplacement(raw, configDir) {
  let v = raw.replace(/\$\{[^}]*?['"]([^'"]+)['"][^}]*?\}/g, (_, p) => resolve(configDir, p))
  if (v.includes('${')) return null // 含未解析变量（piStub 等），放弃该条
  return v
}

function parseAliasEntries(text, configDir, table) {
  const block = extractAliasBlock(text)
  if (!block) return
  // 对象形态：'@': resolve(__dirname, 'src') / "typebox": path.resolve(dir, "mocks/x.ts")
  const resolveEntry =
    /['"]([^'"]+)['"]\s*:\s*(?:path\.)?resolve\(\s*(?:__dirname|[A-Za-z_$][\w$]*)\s*,\s*['"]([^'"]+)['"]\s*\)/g
  for (const m of block.matchAll(resolveEntry)) {
    table.push({ find: m[1], target: resolve(configDir, m[2]) })
  }
  // 对象形态（纯字符串值）：'@taiji/shared': '../shared/src'
  const plainEntry = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g
  for (const m of block.matchAll(plainEntry)) {
    const [, name, value] = m
    if (table.some((e) => e.find === name)) continue
    if (value.startsWith('.')) table.push({ find: name, target: resolve(configDir, value) })
  }
  // 数组形态：{ find: 'str' | /re/, replacement: '...' | `...$1` }
  const arrayEntry =
    /\{\s*find\s*:\s*(\/((?:[^/\\\n]|\\.)+)\/[a-z]*|['"]([^'"]+)['"])\s*,\s*replacement\s*:\s*([`'"])([\s\S]*?)\4/g
  for (const m of block.matchAll(arrayEntry)) {
    const regexLiteral = m[1]
    const regexBody = m[2]
    const stringFind = m[3]
    const target = resolveReplacement(m[5], configDir)
    if (target === null) continue
    if (regexBody !== undefined) {
      try {
        // 保留原 flags 但去掉 g/y（有状态匹配会让 .test 跨条目漂移）
        const flags = (regexLiteral.match(/\/([a-z]*)$/) ?? [])[1]?.replace(/[gy]/g, '') ?? ''
        table.push({ find: new RegExp(regexBody, flags), target })
      } catch {
        // 非法正则跳过
      }
    } else if (stringFind !== undefined) {
      table.push({ find: stringFind, target })
    }
  }
}

function buildPackageAliasTable(pkgRootDir) {
  const table = []
  let entries
  try {
    entries = readdirSync(pkgRootDir)
  } catch {
    return table
  }
  for (const name of entries) {
    if (!/^(vite|vitest)\.config\.(ts|mts|mjs|js)$/.test(name)) continue
    let text
    try {
      text = readFileSync(join(pkgRootDir, name), 'utf8')
    } catch {
      continue
    }
    try {
      parseAliasEntries(text, pkgRootDir, table)
    } catch {
      // 单个 config 解析失败不影响整体（尽力而为）
    }
  }
  return table
}

/**
 * @returns {{resolved: string|null, lookedLocal: boolean}}
 *   resolved = 解析到的仓内文件绝对路径；lookedLocal = 该条 specifier 疑似本地引用
 *   （相对路径 / 仓库根相对 / alias 命中）——resolved 为 null 且 lookedLocal 为 true 即解析失败。
 */
function resolveSpecifier(spec, importerAbs, repoRoot, aliasEntries) {
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const base = spec.startsWith('.') ? resolve(dirname(importerAbs), spec) : join(repoRoot, spec)
    const hit = expandSpecifierCandidates(base).find((p) => inRepoFile(repoRoot, p))
    return { resolved: hit ?? null, lookedLocal: true }
  }
  let lookedLocal = false
  for (const entry of aliasEntries) {
    let candidate = null
    if (typeof entry.find === 'string') {
      if (spec === entry.find || spec.startsWith(`${entry.find}/`)) {
        candidate = entry.target + spec.slice(entry.find.length)
      }
    } else if (entry.find.test(spec)) {
      candidate = spec.replace(entry.find, entry.target)
    }
    if (candidate === null) continue
    lookedLocal = true
    if (inRepoFile(repoRoot, candidate)) return { resolved: candidate, lookedLocal: true }
    // 别名展开后还需后缀探测（如 '@taiji/shared/paths' → src/paths.ts）
    const hit = expandSpecifierCandidates(candidate).find((p) => inRepoFile(repoRoot, p))
    if (hit) return { resolved: hit, lookedLocal: true }
  }
  return { resolved: null, lookedLocal }
}

/**
 * 单个测试文件的入池判定（闭包判据最小单元，导出供检查器 stale 说明与单测复用）。
 * @param {object} ctx { repoRoot, aliasEntries, readText, hasMarker, relOf, warn }
 */
export function judgeTestFile(testAbs, ctx) {
  const text = ctx.readText(testAbs)
  if (text === null) {
    ctx.warn(`测试文件不可读（判据按无命中处理）：${ctx.relOf(testAbs)}`)
    return { pooled: false, hit: null, via: [] }
  }
  if (MARKER.test(text)) return { pooled: true, hit: 'self', via: [] }
  const via = []
  for (const spec of parseImportSpecifiers(text)) {
    const { resolved, lookedLocal } = resolveSpecifier(spec, testAbs, ctx.repoRoot, ctx.aliasEntries)
    if (resolved === null) {
      if (lookedLocal) {
        ctx.warn(`疑似本地 import 解析失败：'${spec}'（${ctx.relOf(testAbs)}）——该条按忽略处理，判据对该文件退化为只查本体`)
      }
      continue
    }
    if (ctx.hasMarker(resolved)) via.push(ctx.relOf(resolved))
  }
  if (via.length > 0) return { pooled: true, hit: 'import', via: [...new Set(via)] }
  return { pooled: false, hit: null, via: [] }
}

/**
 * 全仓扫描（生成器与检查器的唯一实况口径）。
 * @returns {{
 *   packages: Record<string, {rel: string, hit: 'self'|'import', via: string[]}[]>,
 *   totalFiles: number,
 *   warnings: string[],
 *   packageCount: number,
 * }} packages 键 = 包目录（仓库根相对），值 = 入池文件（rel 为包目录相对，已排序）。
 */
export function scanFsPool(repoRoot) {
  const warnings = []
  const contentCache = new Map()
  const readText = (abs) => {
    if (contentCache.has(abs)) return contentCache.get(abs)
    let text = null
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      text = null
    }
    contentCache.set(abs, text)
    return text
  }
  const markerCache = new Map()
  const hasMarker = (abs) => {
    if (markerCache.has(abs)) return markerCache.get(abs)
    const text = readText(abs)
    const hit = text !== null && MARKER.test(text)
    markerCache.set(abs, hit)
    return hit
  }

  const packages = {}
  let totalFiles = 0
  const workspacePackages = collectWorkspacePackages(repoRoot)
  for (const { pkgDir, abs: pkgRoot } of workspacePackages) {
    const aliasEntries = buildPackageAliasTable(pkgRoot)
    const files = []
    walkTestFiles(pkgRoot, pkgRoot, files)
    const hits = []
    const relOf = (abs) => abs.startsWith(`${pkgRoot}/`) ? abs.slice(pkgRoot.length + 1) : abs
    const ctx = { repoRoot, aliasEntries, readText, hasMarker, relOf, warn: (msg) => warnings.push(`[${pkgDir}] ${msg}`) }
    for (const f of files) {
      const verdict = judgeTestFile(f.abs, ctx)
      if (verdict.pooled) hits.push({ rel: f.rel, hit: verdict.hit, via: verdict.via })
    }
    if (hits.length > 0) {
      hits.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
      packages[pkgDir] = hits
      totalFiles += hits.length
    }
  }
  return { packages, totalFiles, warnings, packageCount: workspacePackages.length }
}

/**
 * 池内测试文件的一阶本地 import 全集——覆盖率门「池内轨道」分桶的唯一数据源。
 *
 * 消费方：scripts/integration-fs-pool-scan.mjs --subjects（stdout JSON）→ coverage-gate.py。
 * 成员判定与 scanFsPool 同口径（judgeTestFile）；对每个入池测试用同一 resolveSpecifier
 * 解析其全部一阶本地 import，得到的仓内文件集合 = 该测试真实驱动的源码面（subjects）。
 * 覆盖率门据此把「默认档未覆盖但专属测试在池内」的新增行分入池内轨道桶（分类不折算：
 * 不把池内执行折成默认档覆盖，只退出比率分母并在报告披露；口径裁决 2026-12-04，
 * 依据 = TEST-STRATEGY「新写测试判据」单测只留 mock 型 + 池 _meta 入池判据机器推导）。
 *
 * @returns {{packages: Record<string, Record<string, string[]>>, warnings: string[]}}
 *   packages[包目录][测试文件包相对路径] = subjects（包相对源码路径，升序去重，不含测试文件）。
 */
export function poolSubjects(repoRoot) {
  const warnings = []
  const contentCache = new Map()
  const readText = (abs) => {
    if (contentCache.has(abs)) return contentCache.get(abs)
    let text = null
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      text = null
    }
    contentCache.set(abs, text)
    return text
  }
  const markerCache = new Map()
  const hasMarker = (abs) => {
    if (markerCache.has(abs)) return markerCache.get(abs)
    const text = readText(abs)
    const hit = text !== null && MARKER.test(text)
    markerCache.set(abs, hit)
    return hit
  }

  const packages = {}
  for (const { pkgDir, abs: pkgRoot } of collectWorkspacePackages(repoRoot)) {
    const aliasEntries = buildPackageAliasTable(pkgRoot)
    const files = []
    walkTestFiles(pkgRoot, pkgRoot, files)
    const relOf = (abs) => (abs.startsWith(`${pkgRoot}/`) ? abs.slice(pkgRoot.length + 1) : abs)
    const ctx = { repoRoot, aliasEntries, readText, hasMarker, relOf, warn: (msg) => warnings.push(`[${pkgDir}] ${msg}`) }
    for (const f of files) {
      if (!judgeTestFile(f.abs, ctx).pooled) continue
      const text = readText(f.abs)
      if (text === null) continue
      const subjects = new Set()
      for (const spec of parseImportSpecifiers(text)) {
        const { resolved } = resolveSpecifier(spec, f.abs, repoRoot, aliasEntries)
        if (resolved === null || resolved === f.abs) continue
        const rel = relOf(resolved)
        if (TEST_FILE_RE.test(rel.split('/').pop() ?? '')) continue // 测试文件不是「被测面」
        subjects.add(rel)
      }
      if (subjects.size > 0) {
        ;(packages[pkgDir] ??= {})[f.rel] = [...subjects].sort()
      }
    }
  }
  return { packages, warnings }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] !== '--subjects') {
    console.error('用法：node scripts/integration-fs-pool-scan.mjs --subjects [repoRoot]')
    process.exit(2)
  }
  const repoRoot = process.argv[3] ? resolve(process.argv[3]) : process.cwd()
  process.stdout.write(JSON.stringify(poolSubjects(repoRoot)))
}
