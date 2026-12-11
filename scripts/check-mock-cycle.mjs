#!/usr/bin/env node
/**
 * check-mock-cycle.mjs —— vi.mock 工厂求值环机器检查（pre-commit 拦截）。
 *
 * 拦什么：mock 工厂求值环——「vi.mock 工厂回调体内经 registry import 的本地模块，
 * 其（传递）模块顶层 import 又命中本文件 vi.mock 的模块 id」时，工厂求值与模块求值
 * 相互 await，vitest fork 无限挂死（2026-12-10 实测：rpc-server-bundle.test.ts 在
 * coverage-gate 全收集形态下 deterministic 挂死，修复 5acfa83f5；本检查防复发）。
 *
 * 挂死语义（vitest 4.1.9 实装核实，node_modules/vitest/dist/chunks/startVitestModuleRunner
 * 的 VitestMocker.requestWithMockedModule / cachedRequest）：
 * - 工厂求值期间 re-import「正在被本工厂 mock 的同一模块」（callstack 已含该 mockId）
 *   → 自导入旁路：绕过 mock 按真模块解析，环被结构性化解（rpc-client-bundle.test.ts 的
 *   「工厂导入 helper、helper 顶层 import 被 mock 的 node:os」即此安全形态，实测绿）；
 * - 工厂求值期间 re-import「另一被 mock 模块 B」→ callFunctionMock(B) 完整求值工厂 B，
 *   工厂 B 若再 import 一个「求值中（mid-eval）的本地模块」→ runner 按 ESM 语义 await
 *   该模块完成 → 模块在等工厂 B、工厂 B 在等模块 → 确定性死锁（零 CPU kevent 空等，
 *   runner 级，hook/test 超时全部失效）。
 * 因此判定不是「工厂导入的 helper 触达被 mock 模块即红」（那会把现行安全形态全部误报），
 * 而是「按 vitest 实际求值次序模拟，工厂链重入 mid-eval 本地模块即红」。
 *
 * 判定形态（对每个测试文件）：
 *   环① 求值模拟死锁：按测试文件顶层 import 次序模拟 vitest 求值——import 被 mock 的
 *       模块 → 求值其工厂体内的经 registry import（本地模块展开顶层静态 import 闭包，
 *       importActual/importOriginal 边绕过 mock 不算）；任一步 import 到「mid-eval 中的
 *       本地模块」→ 判红，报完整环链路（文件+行号）。
 *   环② 工厂导入 helper 的模块顶层副作用：被 vi.mock 工厂经 registry import 的本地模块，
 *       其模块顶层（非函数体内）存在建目录/写文件/起进程/注册进程钩子类调用
 *       （mkdtempSync/mkdirSync/writeFileSync/spawn/process.on 等）——顶层副作用把环从
 *       「可能」变「必然」（37516c62e 引入的顶层 mkdtempSync 正是 5acfa83f5 事故放大器），
 *       且让 helper 求值次序敏感。需要的资源放进工厂函数体内惰性创建。
 *
 * 范围与盲区（概率防线，与 check-test-extremes 同口径）：
 * - 只扫测试文件（TEST_FILE_RE，排除 e2e/ 与 node_modules）；vi.mock 首参非字面量
 *   （变量/模板串）无法静态解析 → 跳过（出声计数，不算红）；
 * - 本地 import 解析 = 相对路径 + .js→.ts 后缀展开（仓内惯例）；裸包名与 alias
 *   不解析为文件，按字面 id 参与 mock 命中比较（'@taiji/shared/paths' 字面量形态可命中）；
 * - .vue/.json 等不可解析目标按叶子处理（参与命中比较、不下钻）；npm 包内部不下钻；
 * - 反向扫描（staged helper → 引用它的测试文件）一阶，与 check-test-extremes 双向扫描
 *   同为先例口径。
 *
 * 用法：
 *   node scripts/check-mock-cycle.mjs <file...>   # pre-commit：staged 清单（测试文件直扫，
 *                                                 #   非测试文件反查引用它的测试文件）
 *   node scripts/check-mock-cycle.mjs --all       # 全仓扫描（校准 / CI / 手动）
 *
 * 白名单：RULE1_EXEMPT / RULE2_EXEMPT（下方登记表，唯一登记处，逐条附理由）——仅限
 * 既有边界形态；新增豁免须先确认不是真求值环。
 * 不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative, resolve, basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { TEST_FILE_RE } from './test-file-patterns.mjs'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const E2E_PATH_RE = /(^|\/)e2e\//
const MAX_REVERSE_CANDIDATES = 40
const MAX_FILES = 5000

/**
 * 环①豁免登记表（唯一登记处）：key = '<测试文件相对路径> -> <helper 相对路径>'。
 * 语义 = 该测试文件的工厂经 registry 导入该 helper 所在的求值环判定整条豁免。
 * 新增逐条附理由，禁止整类放宽。
 */
const RULE1_EXEMPT = {}

/**
 * 环②豁免登记表（唯一登记处）：key = helper 相对路径（模块顶层副作用豁免）。
 * 新增逐条附理由，禁止整类放宽。
 */
const RULE2_EXEMPT = {
  // 5acfa83f5 修复形态的既有边界：该 helper 顶层 mkdtempSync 建会话日志目录（fs-guard
  // 白名单 tmp、毫秒级一次性、非资源泄漏）。其顶层 import 集（node:fs/os/path/vitest +
  // type-only）与消费方文件唯一经 registry 的 mock（node:child_process）在求值模拟下
  // 走自导入旁路真模块解析，环①不成立；顶层副作用按本表登记为已知边界。
  'packages/runtime/test/helpers/rpc-client-mock.ts':
    '5acfa83f5 修复形态既有边界：顶层 mkdtempSync 建日志目录（一次性 tmp 建目录），顶层 import 集与消费方 mock 集（child_process）零交叉，求值模拟走自导入旁路',
}

// —— git 环境归一（worktree GIT_DIR 注入会让 rev-parse 解析错位，剥仓定位三变量）——

function realpathOrSelf(abs) {
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function repoDiscoveryEnv() {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  return env
}

// —— 文件清单 ——

/** staged / 指定模式：args 里挑测试文件（绝对路径口径）；非测试文件反查引用它的仓内测试文件 */
function collectTargetTestFiles(args) {
  const testFiles = []
  const helpers = []
  for (const a of args) {
    const abs = isAbsolute(a) ? realpathOrSelf(a) : resolve(PROJECT_ROOT, a)
    if (!existsSync(abs)) continue
    const relFromRoot = relative(PROJECT_ROOT, abs).replaceAll('\\', '/')
    const inRoot = !relFromRoot.startsWith('..')
    const relForTest = inRoot ? relFromRoot : basename(abs)
    if (TEST_FILE_RE.test(relForTest) && !E2E_PATH_RE.test(relForTest)) testFiles.push(abs)
    else helpers.push(abs)
    // 仓外非测试文件（自测 tmp helper）同样反查：findReferencingTests 用其所属 git 仓
    // （tmp 自建仓同判，check-test-extremes 先例）
  }
  for (const helperAbs of helpers) {
    for (const refAbs of findReferencingTests(helperAbs)) {
      if (!testFiles.includes(refAbs)) testFiles.push(refAbs)
    }
  }
  return dedupe(testFiles)
}

/** 全仓模式：git ls-files + 未跟踪（排除 e2e/、node_modules） */
function collectAllTestFiles() {
  let out = ''
  try {
    out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      env: repoDiscoveryEnv(),
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  return out
    .split('\n')
    .filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f) && !f.includes('node_modules'))
    .slice(0, MAX_FILES)
    .map((f) => join(PROJECT_ROOT, f))
}

/** 反向找一阶 import 引用 helperAbs 的仓内测试文件（git grep basename 候选 + import 精确过滤） */
function findReferencingTests(helperAbs) {
  const real = realpathOrSelf(helperAbs)
  let top = null
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dirname(real),
      encoding: 'utf8',
      env: repoDiscoveryEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return []
  }
  if (!top) return []
  const base = basename(real).replace(/\.[cm]?[jt]sx?$/, '')
  const pattern = `['\\"][^'\\"]*${escapeRegExp(base)}(\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs))?['\\"]`
  let grepOut = ''
  try {
    grepOut = execFileSync('git', ['grep', '--untracked', '-I', '-l', '-E', '-e', pattern], {
      cwd: top,
      encoding: 'utf8',
      env: repoDiscoveryEnv(),
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return [] // 无匹配（status 1）或 git 不可用 → 反向链不可用（尽力而为）
  }
  const candidates = grepOut
    .split('\n')
    .filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f) && !f.includes('node_modules'))
    .slice(0, MAX_REVERSE_CANDIDATES)
  // 返回绝对路径口径（collectTargetTestFiles 直推；显示层由 rel() 统一仓内相对化）
  const refs = []
  for (const cand of candidates) {
    const abs = join(top, cand)
    if (!existsSync(abs)) continue
    refs.push(abs)
  }
  return refs
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function dedupe(arr) {
  return [...new Set(arr)]
}

// —— TS 解析（单 sf 缓存跨文件复用）——

const PARSEABLE_RE = /\.(mts|cts|[cm]?[jt]sx?)$/
const sfCache = new Map()

function parseSource(abs) {
  const real = realpathOrSelf(abs)
  const cached = sfCache.get(real)
  if (cached !== undefined) return cached
  let sf = null
  if (PARSEABLE_RE.test(real) && existsSync(real)) {
    let text = null
    try {
      text = readFileSync(real, 'utf8')
    } catch {
      text = null
    }
    if (text != null) {
      const kind = /\.tsx$/.test(real) ? ts.ScriptKind.TSX : /\.jsx$/.test(real) ? ts.ScriptKind.JSX : ts.ScriptKind.TS
      sf = ts.createSourceFile(real, text, ts.ScriptTarget.Latest, /* setParentNodes */ true, kind)
    }
  }
  sfCache.set(real, sf)
  return sf
}

const RESOLVE_SUFFIXES = [
  '', '.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.cjs', '.jsx',
  '/index.ts', '/index.tsx', '/index.mts', '/index.cts', '/index.mjs', '/index.js', '/index.cjs', '/index.jsx',
]

function resolveLocalSpec(spec, importerAbs) {
  if (!spec.startsWith('.')) return null
  const base = resolve(dirname(importerAbs), spec)
  const stem = base.replace(/\.(js|mjs|cjs|jsx)$/, '')
  for (const p of [...new Set([base, stem])]) {
    for (const ext of RESOLVE_SUFFIXES) {
      const cand = p + ext
      if (PARSEABLE_RE.test(cand) && isParseableFile(cand)) return realpathOrSelf(cand)
    }
  }
  return null
}

/** 本地可解析文件 = 存在 + 可解析后缀 + 非 node_modules（仓外 tmp fixture 同判，自测依赖） */
function isParseableFile(abs) {
  if (abs.includes('node_modules')) return false
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

/** 规范化 id：node: 内建剥前缀（'os' ≡ 'node:os'）；本地可解析 → 绝对路径；其余字面量 */
function normalizeSpecId(spec, importerAbs) {
  if (/^node:/.test(spec)) return { kind: 'bare', id: spec.slice(5) }
  const local = resolveLocalSpec(spec, importerAbs)
  if (local) return { kind: 'local', id: local }
  return { kind: 'bare', id: spec }
}

function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1
}

// —— AST 抽取 ——

function isViMockCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  return ts.isPropertyAccessExpression(expr) && expr.name.text === 'mock' && expr.expression.getText() === 'vi'
}

/** 不下钻函数体的遍历（工厂体内嵌套箭头里的 import 是惰性的，不求值；顶层函数声明的体同样不求值） */
function walkNoFunctions(node, visit) {
  const walk = (n) => {
    visit(n)
    if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) return
    ts.forEachChild(n, walk)
  }
  walk(node)
}

/**
 * 工厂体内「经 registry 的 import」清单（环①求值模拟的边）。
 * 绕过 registry 的形态（vi.importActual / importOriginal）不算边——vitest 对它们的语义
 * 是按真模块解析，不进工厂求值链。
 * @returns {{spec: string, line: number}[]}
 */
function extractFactoryRegistryImports(sf, factory) {
  const body = factory.body
  if (!body) return []
  const imports = []
  const bypassedSpecs = new Set()
  walkNoFunctions(body, (node) => {
    if (!ts.isCallExpression(node)) return
    const expr = node.expression
    // vi.importActual('spec') —— 绕 mock 取真模块
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'importActual' && expr.expression.getText() === 'vi') {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg)) bypassedSpecs.add(arg.text)
      return
    }
    // importOriginal()（工厂首参）/ 任意标识符 importOriginal 调用 —— 同语义绕过
    if (ts.isIdentifier(expr) && expr.text === 'importOriginal') return
    // 动态 import('spec')
    if (expr.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg)) imports.push({ spec: arg.text, line: lineOf(sf, node.getStart(sf)) })
    }
  })
  return imports.filter((e) => !bypassedSpecs.has(e.spec))
}

/**
 * 模块顶层静态边 + 顶层副作用调用（不下钻函数体）。
 * @returns {{edges: {spec: string, line: number}[], sideEffects: {name: string, line: number}[]}}
 */
function extractModuleTopLevel(sf) {
  const edges = []
  const sideEffects = []
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) || (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier)) {
      // 语句级 type-only import 是纯类型擦除，无运行时边；export-from 是运行时边
      if (ts.isImportDeclaration(stmt) && stmt.importClause && stmt.importClause.isTypeOnly) continue
      const specNode = ts.isImportDeclaration(stmt) ? stmt.moduleSpecifier : stmt.moduleSpecifier
      if (specNode && ts.isStringLiteralLike(specNode)) edges.push({ spec: specNode.text, line: lineOf(sf, stmt.getStart(sf)) })
      continue
    }
    // 顶层表达式中的动态 import 与副作用调用（VariableStatement / ExpressionStatement 等）
    walkNoFunctions(stmt, (node) => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression
        if (expr.kind === ts.SyntaxKind.ImportKeyword) {
          const arg = node.arguments[0]
          if (arg && ts.isStringLiteralLike(arg)) edges.push({ spec: arg.text, line: lineOf(sf, node.getStart(sf)) })
          return
        }
        const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'process' ? `process.${expr.name.text}` : null
        if (name && SIDE_EFFECT_CALLS.has(name)) sideEffects.push({ name, line: lineOf(sf, node.getStart(sf)) })
      }
    })
  }
  return { edges, sideEffects }
}

/** 模块顶层副作用调用词表（环②判据；process.on/chdir 按 object.name 归一） */
const SIDE_EFFECT_CALLS = new Set([
  'mkdtempSync', 'mkdirSync', 'writeFileSync', 'appendFileSync', 'rmSync', 'unlinkSync', 'rmdirSync',
  'copyFileSync', 'renameSync', 'chmodSync', 'symlinkSync', 'openSync', 'mkdtemp', 'mkdir', 'writeFile',
  'appendFile', 'rm', 'unlink', 'rmdir', 'copyFile', 'rename', 'chmod', 'symlink',
  'spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'listen',
  'process.on', 'process.chdir',
])

// —— 求值模拟（环①核心）——

/**
 * 按 vitest 实际求值语义模拟单测试文件的模块求值：
 * - 测试文件顶层 static import 按源码次序求值；
 * - import 命中本文件 vi.mock 的 id → 求值其工厂体内的经 registry import（callstack 语义
 *   与 VitestMocker.requestWithMockedModule 一致：callstack 已含该 mockId = 自导入旁路，
 *   按真模块解析继续，不成环）；
 * - import 本地模块 → 展开其模块顶层静态边（次序同源码）。
 * 死锁判据（vite ModuleRunner.cachedRequest 语义，runner 代码实读核实）：
 * - 普通模块求值代码的 import 重入 mid-eval 模块 → isCircularRequest 命中 →
 *   返回部分导出（ESM 良性环），不判；
 * - 工厂体内代码的 import 重入 mid-eval 本地模块 → 工厂闭包携带的是测试文件的
 *   callstack（不含被引模块的求值链）→ 非环判定 → await mod.promise → 与等待链互等
 *   → runner 级确定性死锁（5acfa83f5 事故形态）。
 * @returns {hits: Array<{kind:1, chain: Array<{text: string, factoryImportSpec?: string, helperAbs?: string}>}>}
 */
function simulateEvaluation(entryModule, mockedMap) {
  const hits = []
  const completedModules = new Set()
  const midEvalModules = new Set()
  const completedFactories = new Set()
  const factoryCallstack = []

  const evalModule = (abs, chain, viaFactoryImport) => {
    if (completedModules.has(abs)) return
    if (midEvalModules.has(abs)) {
      if (!viaFactoryImport) {
        // 普通模块求值代码的环：runner isCircularRequest → 部分导出，环化解（ESM 语义）
        return
      }
      // 工厂体内代码重入求值中的模块：工厂闭包用测试文件 callstack，非环 → await → 互等死锁
      chain.push({ text: `${rel(abs)} 此刻求值中（mid-eval），工厂求值 await 其完成 → 互等 → vitest fork 挂死`, reentry: true })
      hits.push({ kind: 1, chain: chain.slice() })
      return
    }
    const sf = parseSource(abs)
    if (!sf) {
      completedModules.add(abs)
      return
    }
    midEvalModules.add(abs)
    const { edges } = extractModuleTopLevel(sf)
    for (const edge of edges) {
      const chainEntry = { text: `${rel(abs)}:${edge.line} 顶层 import '${edge.spec}'` }
      const nid = normalizeSpecId(edge.spec, abs)
      const chainNext = chain.concat([chainEntry])
      if (mockedMap.has(nid.id)) {
        const deadlocked = evalFactory(mockedMap.get(nid.id), chainNext)
        if (deadlocked) return
      } else if (nid.kind === 'local') {
        evalModule(nid.id, chainNext, false)
        if (hits.length > 0) return
      }
      // 未 mock 的裸包名/内建：无工厂可求值，继续
    }
    midEvalModules.delete(abs)
    completedModules.add(abs)
  }

  /** @returns {boolean} 是否已判死锁（短路上层遍历） */
  const evalFactory = (mockEntry, chain) => {
    if (factoryCallstack.includes(mockEntry.normId)) {
      // 自导入旁路（VitestMocker callstack.includes(mockId)）：按真模块解析，环被化解
      chain.push({ text: `mock '${mockEntry.rawSpec}' 工厂求值中 → 自导入旁路（按真模块解析，vitest callstack 语义），环化解` })
      return false
    }
    if (completedFactories.has(mockEntry.normId)) return false
    factoryCallstack.push(mockEntry.normId)
    chain.push({ text: `${rel(mockEntry.file)}:${mockEntry.line} vi.mock('${mockEntry.rawSpec}') 工厂求值`, line: mockEntry.line })
    let deadlocked = false
    for (const imp of mockEntry.registryImports) {
      const importStep = { text: `${rel(mockEntry.file)}:${imp.line} 工厂体内 import('${imp.spec}')`, factoryImportSpec: imp.spec }
      const chainNext = chain.concat([importStep])
      const nid = normalizeSpecId(imp.spec, mockEntry.file)
      if (nid.kind === 'local') {
        importStep.helperAbs = nid.id
        chainNext.push({ text: `${rel(nid.id)} 模块求值` })
        evalModule(nid.id, chainNext, true)
        if (hits.length > 0) {
          deadlocked = true
          break
        }
      } else if (mockedMap.has(nid.id)) {
        if (evalFactory(mockedMap.get(nid.id), chainNext)) {
          deadlocked = true
          break
        }
      }
    }
    factoryCallstack.pop()
    completedFactories.add(mockEntry.normId)
    return deadlocked
  }

  // 入口：测试文件顶层 static import 按源码次序（vi.mock hoist 只注册不执行，与 vitest 一致）
  const entrySf = parseSource(entryModule)
  if (!entrySf) return hits
  const { edges: entryEdges } = extractModuleTopLevel(entrySf)
  for (const edge of entryEdges) {
    const nid = normalizeSpecId(edge.spec, entryModule)
    if (mockedMap.has(nid.id)) {
      evalFactory(mockedMap.get(nid.id), [{ text: `${rel(entryModule)}:${edge.line} 顶层 import '${edge.spec}'（触发 mock 工厂）` }])
      if (hits.length > 0) break
    } else if (nid.kind === 'local') {
      evalModule(nid.id, [{ text: `${rel(entryModule)}:${edge.line} 顶层 import '${edge.spec}'` }], false)
      if (hits.length > 0) break
    }
  }
  return hits
}

function rel(abs) {
  const r = relative(PROJECT_ROOT, abs).replaceAll('\\', '/')
  return r.startsWith('..') ? abs : r
}

// —— 单文件分析 ——

/** 收集 vi.mock(id, factory)：全树扫描（vi.mock 常写在 describe 体内，hoist 语义仍指向
 * 文件顶层；工厂体内 import 与行号由 no-function walker 单独处理）。
 * @returns {{mockedMap: Map<string, {rawSpec: string, normId: string, line: number, file: string, registryImports: unknown[]}>, factoryImports: Array<{helperAbs: string, line: number}>}} */
function collectViMockRegistrations(sf, abs, result) {
  const mockedMap = new Map() // normId → { rawSpec, normId, line, file, registryImports }
  const factoryImports = [] // {helperAbs, line}
  const walkAll = (n) => {
    if (isViMockCall(n)) {
      const idArg = n.arguments[0]
      if (!idArg || !ts.isStringLiteralLike(idArg)) {
        result.skippedNonLiteral += 1
      } else {
        const factoryArg = n.arguments[1]
        if (factoryArg && (ts.isArrowFunction(factoryArg) || ts.isFunctionExpression(factoryArg))) {
          const norm = normalizeSpecId(idArg.text, abs)
          const registryImports = extractFactoryRegistryImports(sf, factoryArg)
          mockedMap.set(norm.id, { rawSpec: idArg.text, normId: norm.id, line: lineOf(sf, n.getStart(sf)), file: abs, registryImports })
          for (const imp of registryImports) {
            const resolved = resolveLocalSpec(imp.spec, abs)
            if (resolved) factoryImports.push({ helperAbs: resolved, line: imp.line })
          }
        }
      }
    }
    ts.forEachChild(n, walkAll)
  }
  walkAll(sf)
  return { mockedMap, factoryImports }
}

/** 环②：工厂导入的本地模块的顶层副作用（每 helper 至多报一处，豁免表优先）。 */
function reportRule2HelperSideEffects({ factoryImports, abs, fileRel, result }) {
  const rule2ReportedHelpers = new Set()
  for (const fi of factoryImports) {
    const helperRel = rel(fi.helperAbs)
    if (RULE2_EXEMPT[helperRel]) continue
    if (rule2ReportedHelpers.has(helperRel)) continue
    const helperSf = parseSource(fi.helperAbs)
    if (!helperSf) continue
    const { sideEffects } = extractModuleTopLevel(helperSf)
    for (const se of sideEffects) {
      rule2ReportedHelpers.add(helperRel)
      result.hits.push({
        rule: 2,
        file: helperRel,
        line: se.line,
        helperRel,
        message: `模块顶层副作用 ${se.name}(...)（被 ${fileRel}:${fi.line} 的 vi.mock 工厂经 registry import）——把求值环从「可能」变「必然」且使 helper 求值次序敏感；资源应放进工厂函数体内惰性创建`,
      })
      break
    }
  }
}

/** 环①：求值模拟（每命中链报一处；豁免键 = 测试文件 -> helper 相对路径）。 */
function reportRule1EvaluationCycles({ abs, mockedMap, fileRel, result }) {
  if (mockedMap.size === 0) return
  for (const hit of simulateEvaluation(abs, mockedMap)) {
    const reentry = hit.chain.find((s) => s.reentry)
    const chainLines = hit.chain.map((s) => `    ${s.text}`)
    // 环锚点 = 链上最早出现的 vi.mock 步骤（报错行）与首个工厂导入 helper 步骤（豁免键）
    let entryMock = null
    let helperAbs
    for (const s of hit.chain) {
      if (!entryMock && typeof s.line === 'number' && s.text.includes("vi.mock('")) entryMock = s
      if (helperAbs === undefined && s.helperAbs) helperAbs = s.helperAbs
    }
    const helperRel = helperAbs ? rel(helperAbs) : '?'
    const key = `${fileRel} -> ${helperRel}`
    if (RULE1_EXEMPT[key]) continue
    result.hits.push({
      rule: 1,
      file: fileRel,
      line: entryMock ? entryMock.line : 0,
      message: `vi.mock 工厂求值环（工厂求值重入 mid-eval 本地模块，runner 级确定性挂死；修复形态参照 5acfa83f5：工厂改 importActual/importOriginal，或删除构成互等的 mock）`,
      chain: [`  [求值环] 链路（自上而下 = 求值次序）:`, ...chainLines, `    命中点: ${reentry ? reentry.text : ''}`],
      helperRel,
    })
  }
}

/**
 * @param {string} abs 测试文件绝对路径
 * @returns {{hits: Array<{rule: 1|2, file: string, line: number, message: string, chain?: string[], helperRel?: string}>, skippedNonLiteral: number}}
 */
function analyzeTestFile(abs) {
  const fileRel = rel(abs)
  const sf = parseSource(abs)
  const result = { hits: [], skippedNonLiteral: 0 }
  if (!sf) return result
  const { mockedMap, factoryImports } = collectViMockRegistrations(sf, abs, result)
  reportRule2HelperSideEffects({ factoryImports, abs, fileRel, result })
  reportRule1EvaluationCycles({ abs, mockedMap, fileRel, result })
  return result
}

// —— 汇总输出 ——

function main() {
  const args = process.argv.slice(2)
  const isAll = args.includes('--all')
  const targets = isAll ? collectAllTestFiles() : collectTargetTestFiles(args.filter((a) => a !== '--all'))

  if (targets.length === 0) {
    console.log('[check-mock-cycle] 无测试文件目标，跳过（0 文件）')
    return
  }

  let totalHits = 0
  let skippedNonLiteral = 0
  const hitBlocks = []
  for (const file of targets) {
    const r = analyzeTestFile(file)
    skippedNonLiteral += r.skippedNonLiteral
    for (const hit of r.hits) {
      totalHits += 1
      hitBlocks.push([`[环${hit.rule}] ${hit.file}:${hit.line}`, hit.message, ...(hit.chain ?? [])].join('\n'))
    }
  }

  if (totalHits > 0) {
    console.error(`[check-mock-cycle] 发现 ${totalHits} 处 mock 求值环形态（扫描 ${targets.length} 个测试文件）：\n`)
    for (const block of hitBlocks) console.error(`${block}\n`)
    console.error(`[FIX]   环① 修复形态（5acfa83f5 先例）：工厂体内改 vi.importActual/importOriginal 绕过 registry，`)
    console.error(`        或删除构成互等的 vi.mock（配置层走真实现）；环② 把顶层副作用移进工厂函数体惰性创建。`)
    console.error(`[FIX]   确属既有边界形态 → 在本脚本 RULE1_EXEMPT / RULE2_EXEMPT 登记路径与理由后重试。`)
    process.exit(1)
  }
  console.log(`[check-mock-cycle] 通过（扫描 ${targets.length} 个测试文件，非字面量 vi.mock 跳过 ${skippedNonLiteral} 处，命中 0）`)
}

main()
