/**
 * real-tests-core.mjs —— @real-impl 注解与 runtime 测试影响面共享核心。
 *
 * 消费方：gen-real-tests-map.mjs（生成）、check-real-tests-map（漂移检查）、
 * select-real-tests（按改动选测）、packages/runtime/vitest.config.ts（gated 分组）。
 * 路径口径：注解内与解析结果对外均以 runtime 包相对路径（src/...）为准，
 * map 文件内统一 repo 相对（packages/runtime/...），双向换算收敛到下方
 * toRepoRel / toRuntimeRel 两个幂等函数。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const ROOT = path.resolve(HERE, '../..')
export const RUNTIME_PREFIX = 'packages/runtime/'
export const RUNTIME_DIR = path.join(ROOT, 'packages/runtime')
export const MAP_PATH = path.join(ROOT, 'docs/testing/real-tests-map.json')

const SCAN_DIRS = ['src', 'test']
const TEST_FILE_SUFFIX = '.test.ts'
const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.mjs']

function normalizeSlashes(p) {
  return String(p).replace(/\\/g, '/')
}

function stripDotSlash(p) {
  return p.startsWith('./') ? p.slice(2) : p
}

/** 任意形态（runtime 相对 / repo 相对 / 仓库内绝对路径）→ repo 相对路径。幂等。 */
export function toRepoRel(p) {
  let s = normalizeSlashes(p).trim()
  if (s === '') return ''
  if (path.isAbsolute(s)) s = normalizeSlashes(path.relative(ROOT, s))
  s = stripDotSlash(s)
  if (s === RUNTIME_PREFIX.slice(0, -1)) return RUNTIME_PREFIX
  if (s.startsWith(RUNTIME_PREFIX)) return s
  return RUNTIME_PREFIX + s.replace(/^\/+/, '')
}

/** 任意形态（runtime 相对 / repo 相对 / 仓库内绝对路径）→ runtime 包相对路径。幂等。 */
export function toRuntimeRel(p) {
  let s = normalizeSlashes(p).trim()
  if (s === '') return ''
  if (path.isAbsolute(s)) s = normalizeSlashes(path.relative(ROOT, s))
  s = stripDotSlash(s)
  if (s === RUNTIME_PREFIX.slice(0, -1)) return ''
  if (s.startsWith(RUNTIME_PREFIX)) return s.slice(RUNTIME_PREFIX.length)
  return s.replace(/^\/+/, '')
}

function walkFiles(absDir, { skipDirNames = new Set(['test-results', 'node_modules']), accept }) {
  const out = []
  if (!fs.existsSync(absDir)) return out
  const stack = [absDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skipDirNames.has(entry.name)) continue
        stack.push(full)
      } else if (entry.isFile() && accept(normalizeSlashes(full))) {
        out.push(full)
      }
    }
  }
  return out
}

/** runtime 下 src/**\/*.test.ts 与 test/**\/*.test.ts（repo 相对、排序、排除 test-results）。 */
export function listRuntimeTestFiles() {
  const files = []
  for (const dir of SCAN_DIRS) {
    const absDir = path.join(RUNTIME_DIR, dir)
    for (const full of walkFiles(absDir, { accept: (p) => p.endsWith(TEST_FILE_SUFFIX) })) {
      files.push(normalizeSlashes(path.relative(ROOT, full)))
    }
  }
  return files.sort()
}

/**
 * 解析测试文件顶部注释的 @real-impl 注解。
 * 只取 /** ... *\/ 块内 @real-impl 之后到块尾的路径 token（逗号 / 空白 / 换行分隔）。
 * 返回 runtime 相对路径（去重排序）；非 src/ 开头 token 原样保留，由 check 侧校验报错。
 */
export function parseRealImplAnnotation(absOrRepoPath) {
  const abs = path.isAbsolute(absOrRepoPath) ? absOrRepoPath : path.join(ROOT, absOrRepoPath)
  if (!fs.existsSync(abs)) return []
  const source = fs.readFileSync(abs, 'utf8')
  const tokens = []
  for (const blockMatch of source.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const block = blockMatch[0]
    const m = block.match(/@real-impl\b([\s\S]*)$/)
    if (!m) continue
    const body = m[1].replace(/\*\//g, '').replace(/\*/g, ' ')
    for (const raw of body.split(/[\s,]+/)) {
      const token = stripDotSlash(normalizeSlashes(raw.trim()))
      if (token === '') continue
      tokens.push(toRuntimeRel(token))
    }
  }
  return [...new Set(tokens)].sort()
}

/** 读取 real-tests-map.json；缺失时返回空映射（由 drift 检查判定失败）。 */
export function loadRealTestsMap() {
  if (!fs.existsSync(MAP_PATH)) {
    return { version: 1, generatedAt: null, files: [] }
  }
  const parsed = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'))
  return {
    version: parsed.version,
    generatedAt: parsed.generatedAt,
    files: Array.isArray(parsed.files) ? parsed.files : [],
  }
}

/**
 * 扫描 runtime 测试文件的 @real-impl 注解。
 * 返回仅含注解的文件：{ testFile: repoRel, runtimeTestFile: runtimeRel, impl: [repoRel...] }。
 * 目录前缀保留末尾 '/' 并归一为 packages/runtime/...。
 */
export function collectRealTests() {
  const results = []
  for (const testFile of listRuntimeTestFiles()) {
    const runtimeTestFile = toRuntimeRel(testFile)
    const implRuntimeRel = parseRealImplAnnotation(testFile)
    if (implRuntimeRel.length === 0) continue
    const impl = [...new Set(implRuntimeRel.map(toRepoRel))].sort()
    results.push({ testFile, runtimeTestFile, impl })
  }
  return results.sort((a, b) => a.testFile.localeCompare(b.testFile))
}

/** 构建 map 对象（files 按 testFile 排序，每项 { testFile, impl }，均 repo 相对）。 */
export function buildRealTestsMap() {
  const files = collectRealTests().map(({ testFile, impl }) => ({ testFile, impl }))
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    files,
  }
}

function resolveRelativeSpecifier(fromAbsFile, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  let base = path.resolve(path.dirname(fromAbsFile), specifier)
  // TS NodeNext 写法：源码 import '../x.js' 实际落盘是 x.ts / x.tsx
  if (/\.(?:js|jsx|mjs|cjs)$/.test(base)) base = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '')
  const candidates = []
  for (const ext of SOURCE_EXTS) candidates.push(base + ext)
  for (const ext of SOURCE_EXTS) candidates.push(path.join(base, 'index' + ext))
  candidates.push(base)
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // 候选不存在，继续尝试下一形态
    }
  }
  return null
}

function collectSpecifiers(source) {
  const specs = []
  for (const m of source.matchAll(/\bimport\s+(?:type\s+)?[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
    specs.push(m[1])
  }
  for (const m of source.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) {
    specs.push(m[1])
  }
  for (const m of source.matchAll(/\bexport\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s*(?:as\s+\w+\s*)?from\s*['"]([^'"]+)['"]/g)) {
    specs.push(m[1])
  }
  for (const m of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(m[1])
  }
  for (const m of source.matchAll(/\bvi\.mock\s*\(\s*['"]([^'"]+)['"]/g)) {
    specs.push(m[1])
  }
  return specs
}

/**
 * 构建 runtime 源码导入图：Map<repoRel, Set<repoRel>>（file → 其导入的本地文件）。
 * 扫描 packages/runtime/{src,test} 下 .ts/.tsx/.js/.mjs（排除 test-results）；
 * 解析静态 import/export-from、动态 import()、vi.mock() 的字面量 specifier；
 * 相对路径解析扩展名与 /index 形态。所有节点键值均为 repo 相对排序后输出。
 */
export function buildRuntimeImportGraph() {
  const graph = new Map()
  const absFiles = []
  for (const dir of SCAN_DIRS) {
    const absDir = path.join(RUNTIME_DIR, dir)
    for (const full of walkFiles(absDir, {
      accept: (p) => SOURCE_EXTS.some((ext) => p.endsWith(ext)),
    })) {
      absFiles.push(full)
    }
  }
  for (const absFile of absFiles) {
    const fromRel = normalizeSlashes(path.relative(ROOT, absFile))
    if (!graph.has(fromRel)) graph.set(fromRel, new Set())
    let source
    try {
      source = fs.readFileSync(absFile, 'utf8')
    } catch {
      continue
    }
    const targets = graph.get(fromRel)
    for (const spec of collectSpecifiers(source)) {
      const resolved = resolveRelativeSpecifier(absFile, spec)
      if (resolved === null) continue
      targets.add(normalizeSlashes(path.relative(ROOT, resolved)))
    }
  }
  const sorted = new Map()
  for (const key of [...graph.keys()].sort()) {
    sorted.set(key, new Set([...graph.get(key)].sort()))
  }
  return sorted
}

const ISOLATED_IMPORT_RE = /^(?:node:)?(?:fs(?:\/promises)?|child_process|net|http|https|chokidar)$/

function hasIsolatedDependency(source) {
  const specs = collectSpecifiers(source)
  for (const m of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(m[1])
  }
  if (specs.some((spec) => ISOLATED_IMPORT_RE.test(spec))) return true
  if (/\bsetTimeout\s*\(/.test(source)) return true
  return false
}

/**
 * 扫描 packages/runtime/src/**\/*.ts（排除 __tests__ 目录与 *.test.ts），
 * 命中 fs / child_process / net / http(s) / chokidar 引入或 setTimeout( 调用的文件。
 * 返回 repo 相对排序数组。
 */
export function findIsolatedImplFiles() {
  const absDir = path.join(RUNTIME_DIR, 'src')
  const files = walkFiles(absDir, {
    accept: (p) => {
      if (!p.endsWith('.ts')) return false
      if (p.endsWith(TEST_FILE_SUFFIX)) return false
      return !p.split('/').includes('__tests__')
    },
  })
  const hits = []
  for (const absFile of files) {
    let source
    try {
      source = fs.readFileSync(absFile, 'utf8')
    } catch {
      continue
    }
    if (hasIsolatedDependency(source)) {
      hits.push(normalizeSlashes(path.relative(ROOT, absFile)))
    }
  }
  return [...new Set(hits)].sort()
}

/** 传递闭包：返回从 start 出发（含自身）沿有向边可达的全部节点。 */
export function computeTransitiveImports(graph, start) {
  const seen = new Set([start])
  const stack = [start]
  while (stack.length > 0) {
    const current = stack.pop()
    const next = graph.get(current)
    if (!next) continue
    for (const dep of next) {
      if (seen.has(dep)) continue
      seen.add(dep)
      stack.push(dep)
    }
  }
  return seen
}
