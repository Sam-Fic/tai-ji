/**
 * select-real-tests.mjs —— 按改动面从 real-tests-map.json 选真测（runtime 相对路径输出）。
 *
 * 用法：node scripts/select-real-tests.mjs --base <ref> [--json]
 * 选中规则：① testFile 本身 changed；② changed 命中条目 impl（文件或目录前缀）；
 * ③ 反向依赖闭包（import 图反转，changed 的传递导入者含 testFile）；
 * ④ 接口 / 基建 / 共享配置变动兜底全选；⑤ changed 为空 → 0 条。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  ROOT,
  MAP_PATH,
  RUNTIME_PREFIX,
  loadRealTestsMap,
  buildRuntimeImportGraph,
  toRepoRel,
  toRuntimeRel,
} from './lib/real-tests-core.mjs'

const FALLBACK_EXACT = new Set([
  'packages/runtime/src/interfaces.ts',
  'packages/runtime/vitest.config.ts',
])
const FALLBACK_PREFIXES = [
  'packages/runtime/src/services/ports/',
  'packages/runtime/test-guard/',
  'packages/shared/src/',
]
const REPO_TOP_DIRS = /^(?:packages|apps|extensions|scripts|docs|configs|e2e)\//

function normalizeSlashes(p) {
  return String(p).replace(/\\/g, '/')
}

function normalizeChangedPath(p, root) {
  let s = normalizeSlashes(p).trim()
  if (s === '') return ''
  if (path.isAbsolute(s)) s = normalizeSlashes(path.relative(root, s))
  s = s.replace(/^\.\//, '')
  if (REPO_TOP_DIRS.test(s)) return s
  return root === ROOT ? toRepoRel(s) : RUNTIME_PREFIX + s.replace(/^\/+/, '')
}

function toRuntimeRelForRoot(repoRel, root) {
  if (root === ROOT) return toRuntimeRel(repoRel)
  return repoRel.startsWith(RUNTIME_PREFIX) ? repoRel.slice(RUNTIME_PREFIX.length) : repoRel
}

function isFallbackPath(changed) {
  if (FALLBACK_EXACT.has(changed)) return true
  return FALLBACK_PREFIXES.some((prefix) => changed.startsWith(prefix))
}

function implHitsChanged(implList, changedSet) {
  for (const rawImpl of implList ?? []) {
    const impl = normalizeSlashes(String(rawImpl)).trim()
    if (impl === '') continue
    if (impl.endsWith('/')) {
      for (const changed of changedSet) {
        if (changed.startsWith(impl)) return true
      }
    } else {
      if (changedSet.has(impl)) return true
      const prefix = impl + '/'
      for (const changed of changedSet) {
        if (changed.startsWith(prefix)) return true
      }
    }
  }
  return false
}

function buildReverseGraph(graph) {
  const reverse = new Map()
  for (const [from, deps] of graph) {
    for (const dep of deps) {
      if (!reverse.has(dep)) reverse.set(dep, new Set())
      reverse.get(dep).add(from)
    }
  }
  return reverse
}

function reverseClosure(reverse, start) {
  const seen = new Set([start])
  const stack = [start]
  while (stack.length > 0) {
    const current = stack.pop()
    const importers = reverse.get(current)
    if (!importers) continue
    for (const importer of importers) {
      if (seen.has(importer)) continue
      seen.add(importer)
      stack.push(importer)
    }
  }
  return seen
}

function normalizeChangedFiles(changedFiles, root) {
  const normalized = []
  for (const file of changedFiles ?? []) {
    const rel = normalizeChangedPath(file, root)
    if (rel !== '') normalized.push(rel)
  }
  return normalized
}

/** 将全部条目选中（兑底路径：接口 / 基建 / 共享配置变动）。 */
function selectAllEntries(entries, root) {
  const selected = new Set()
  for (const entry of entries) {
    selected.add(toRuntimeRelForRoot(normalizeSlashes(entry.testFile), root))
  }
  return [...selected].sort()
}

/** 拆分直接命中的条目（testFile / impl）与待走反向闭包的条目。 */
function splitChangedEntries(entries, changedSet, root) {
  const selected = new Set()
  const pendingGraph = []
  for (const entry of entries) {
    const testFile = normalizeSlashes(entry.testFile)
    if (changedSet.has(testFile) || implHitsChanged(entry.impl, changedSet)) {
      selected.add(toRuntimeRelForRoot(testFile, root))
      continue
    }
    pendingGraph.push(entry)
  }
  return { selected, pendingGraph }
}

/** 反向依赖闭包选测：changed 的传递导入者命中 pendingGraph 的 testFile 即选中。 */
function selectByReverseClosure(pendingGraph, changedSet, graph, root, selected) {
  const importGraph = graph ?? (root === ROOT ? buildRuntimeImportGraph() : new Map())
  const reverse = buildReverseGraph(importGraph)
  const closure = new Set()
  for (const changed of changedSet) {
    if (!importGraph.has(changed) && !reverse.has(changed)) continue
    for (const node of reverseClosure(reverse, changed)) closure.add(node)
  }
  for (const entry of pendingGraph) {
    const testFile = normalizeSlashes(entry.testFile)
    if (closure.has(testFile)) selected.add(toRuntimeRelForRoot(testFile, root))
  }
}

/**
 * 纯函数选测入口。
 * @param {{ base?: string|null, changedFiles: string[], root?: string, map?: {files: Array<{testFile: string, impl: string[]}>}, graph?: Map<string, Set<string>> }} params
 * @returns {string[]} runtime 相对路径（排序）
 */
export function selectRealTests({ base = null, changedFiles, root = ROOT, map = null, graph = null } = {}) {
  void base
  const entries = map ?? loadRealTestsMap()
  const normalized = normalizeChangedFiles(changedFiles, root)
  if (normalized.length === 0 || entries.files.length === 0) return []

  const changedSet = new Set(normalized)
  if (normalized.some(isFallbackPath)) return selectAllEntries(entries.files, root)

  const { selected, pendingGraph } = splitChangedEntries(entries.files, changedSet, root)
  if (pendingGraph.length > 0) {
    selectByReverseClosure(pendingGraph, changedSet, graph, root, selected)
  }

  return [...selected].sort()
}

function printUsage() {
  process.stderr.write('usage: node scripts/select-real-tests.mjs --base <ref> [--json]\n')
}

function gitChangedFiles(base) {
  const mergeBase = execFileSync('git', ['-C', ROOT, 'merge-base', base, 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (mergeBase === '') throw new Error(`git merge-base ${base} HEAD returned empty`)
  const out = execFileSync('git', ['-C', ROOT, 'diff', '--name-only', mergeBase], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function parseArgs(argv) {
  let base = null
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--base') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        printUsage()
        return { error: 2 }
      }
      base = value
      i += 1
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length)
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      printUsage()
      return { error: 2 }
    }
  }
  if (base === null || base === '') {
    printUsage()
    return { error: 2 }
  }
  return { base, json }
}

export function runCli(argv) {
  const parsed = parseArgs(argv)
  if (parsed.error) return parsed.error

  if (!fs.existsSync(MAP_PATH)) {
    process.stderr.write(
      'docs/testing/real-tests-map.json not found. Run: node scripts/gen-real-tests-map.mjs\n',
    )
    return 1
  }

  let changedFiles
  try {
    changedFiles = gitChangedFiles(parsed.base)
  } catch (err) {
    const detail = err && err.stderr ? String(err.stderr).trim() : String(err && err.message ? err.message : err)
    process.stderr.write(`git diff failed for --base ${parsed.base}: ${detail}\n`)
    return 1
  }

  const map = loadRealTestsMap()
  const selected = selectRealTests({ base: parsed.base, changedFiles, map })
  if (parsed.json) {
    process.stdout.write(JSON.stringify(selected) + '\n')
  } else if (selected.length > 0) {
    process.stdout.write(selected.join('\n') + '\n')
  }
  return 0
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
const modulePath = fileURLToPath(import.meta.url)
const isMain = invokedPath !== '' && (invokedPath === modulePath || (() => {
  try {
    return fs.realpathSync(invokedPath) === fs.realpathSync(modulePath)
  } catch {
    return false
  }
})())

if (isMain) {
  process.exitCode = runCli(process.argv.slice(2))
}
