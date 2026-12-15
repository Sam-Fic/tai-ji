/**
 * L3 判定核心：引用 provider-instances.json 路径的生产文件是否全部在角色登记表内、写方是否
 * 只有一个、组合根是否只把路径喂给写方构造器、extensions/ 侧引用者是否零写入调用且路径不出
 * 读侧模块。守护的不变量 = provider-instances 设计方案骨架第 1 条（runtime 唯一写方、pi
 * 扩展进程只读）与约束 C-ext-32（注册表注入调用点白名单）。
 * 命令行入口与三条扫描的总览见同目录 pi-files-hygiene-scan.mjs 头注释。
 *
 * 输入文件集合（仓库相对路径 + 源文本），输出违规清单与引用统计；纯计算、零 fs。
 */
import {
  loadTypeScript, parseSource, parseProblemsOf, isTemplateFile, calleeOf, receiverEndName, positionOf,
  boundIdentifiers, isNamePosition, visitAllNodes,
} from './source-ast.mjs'

// ─── L3：单写方 + extensions 只读 ────────────────────────────────────────────

/** provider-instances.json 路径的代码级指称形态：路径公式函数名、文件名常量名、路径形态字面量（见 isPathLiteral）。 */
export const INSTANCES_PATH_SYMBOLS = Object.freeze({
  functionNames: Object.freeze(['getProviderInstancesPath']),
  constantNames: Object.freeze(['PROVIDER_INSTANCES_FILENAME']),
  fileName: 'provider-instances.json',
})

/**
 * 字面量是不是「路径」：整串就是文件名，前面可带目录、后面可带点分后缀（.tmp / .lock）。
 * 含空白或其他文字的句子（界面文案、日志、报错提示）只是提到文件名，不是路径。
 */
/**
 * 原文里的路径指称计数（文本级，注释也算）：模板文件与解析失败的文件不做语法树分析，
 * 用它保证「引用者必登记」的闭合——语法树拿不到的文件不能成为登记表之外的盲区。
 */
export function countTextPathReferences(text) {
  const pattern = new RegExp([...INSTANCES_PATH_SYMBOLS.functionNames, ...INSTANCES_PATH_SYMBOLS.constantNames, INSTANCES_PATH_SYMBOLS.fileName].join('|'), 'g')
  return (text.match(pattern) ?? []).length
}

export function isPathLiteral(text) {
  return /^(?:.*\/)?provider-instances\.json(?:\.[A-Za-z0-9_-]+)*$/.test(text)
}

/**
 * 路径角色登记表（仓库相对路径 → 角色）。引用实例路径的生产文件必须在此登记，未登记即红——
 * 新增引用者必须先定性角色再登记，这是「非单点文件新增写路径」的拦截点。
 *   definition  路径公式 SSOT（纯公式模块：零变更调用，须声明登记的函数与常量）
 *   writer      唯一写方（恰一个文件；路径经构造器注入，文件内不出现路径字面量——须声明写方类且真有变更调用）
 *   composition 组合根（路径公式调用只能作为实参直接喂给写方构造器，不得落变量、不得自行拼路径）
 *   reader      读侧（零变更调用；路径只进读原语 / 本文件内函数 / 日志行；extensions/ 下的读侧还须位于注册表注入白名单的实例桥包内）
 */
export const PATH_ROLE_REGISTRY = Object.freeze({
  'packages/extension-protocol/src/provider-store-paths.ts': Object.freeze({ role: 'definition' }),
  'packages/runtime/src/services/provider-instances-store.ts': Object.freeze({ role: 'writer' }),
  'packages/runtime/src/index.ts': Object.freeze({ role: 'composition' }),
  'extensions/universal/provider-live-sync/src/instances-bridge.ts': Object.freeze({ role: 'reader' }),
})

/** provider-instances.json 的唯一写方类（组合根把路径喂给它的构造器）。 */
export const WRITER_CLASS_NAME = 'ProviderInstancesStore'

/**
 * extensions/ 下允许引用实例路径的包前缀 = 注册表注入调用点白名单（约束 C-ext-32）的实例桥包
 * （同 .githooks/check_register_allowlist.py 白名单首项）。读侧出现在别的扩展包 = 第二注入点。
 */
export const EXTENSION_FEED_PACKAGE_PREFIX = 'extensions/universal/provider-live-sync/'

/** fs 变更原语（含目录级：建目录 / 删目录 / 改名 / 改权限 / 建链接 / 写句柄）；open / openSync 另按 flag 判。 */
const FS_MUTATOR_NAMES = new Set([
  'writeFileSync', 'writeFile', 'writeFiles', 'writeSync', 'writevSync', 'appendFileSync', 'appendFile',
  'renameSync', 'rename', 'unlinkSync', 'unlink', 'rmSync', 'rm', 'rmdirSync', 'rmdir',
  'mkdirSync', 'mkdir', 'mkdtempSync', 'mkdtemp',
  'chmodSync', 'chmod', 'chownSync', 'chown', 'fchmodSync', 'fchmod', 'fchownSync', 'fchown',
  'copyFileSync', 'copyFile', 'cpSync', 'cp', 'createWriteStream',
  'truncateSync', 'truncate', 'ftruncateSync', 'ftruncate',
  'symlinkSync', 'symlink', 'linkSync', 'link',
  'utimesSync', 'utimes', 'lutimesSync', 'lutimes',
  'openSync', 'open',
])

/** 子进程逃逸：能起进程的调用等于什么都可能写，读侧文件里一律不许出现。 */
const PROCESS_MUTATOR_NAMES = new Set(['execSync', 'execFileSync', 'execFile', 'spawnSync', 'spawn', 'fork', 'exec'])
const CHILD_PROCESS_LIKE_RECEIVER_RE = /child_process|^cp$|shell|bash|sh$/

/** 只读打开的 flag（字面量与常量名两种形态）；其余 flag（含变量形态）按写入处理。 */
const READ_ONLY_OPEN_FLAGS = new Set(['r', 'rs', 'sr'])
const READ_ONLY_OPEN_FLAG_IDENTIFIERS = new Set(['O_RDONLY'])

/** 读原语：读侧文件里路径可以作为实参进入的调用。 */
const READ_PRIMITIVE_NAMES = new Set([
  'readFileSync', 'readFile', 'existsSync', 'statSync', 'lstatSync', 'accessSync', 'realpathSync', 'readSync', 'openSync', 'open',
])

/** 日志方法名：路径出现在日志行实参里不算外流。 */
const LOG_METHOD_NAMES = new Set(['debug', 'info', 'warn', 'error', 'log', 'trace', 'verbose', 'fatal'])

function isOpenForWrite(ts, call) {
  const flags = call.arguments.length >= 2 ? call.arguments[1] : undefined
  if (flags === undefined) return false
  if (ts.isStringLiteralLike(flags)) return !READ_ONLY_OPEN_FLAGS.has(flags.text)
  if (ts.isIdentifier(flags)) return !READ_ONLY_OPEN_FLAG_IDENTIFIERS.has(flags.text)
  return true
}

function isProcessEscape(ts, callee) {
  if (callee.name === 'exec' || callee.name === 'execSync' || callee.name === 'fork') {
    if (callee.receiver === null) return true
    const end = receiverEndName(ts, callee.receiver)
    return end !== null && CHILD_PROCESS_LIKE_RECEIVER_RE.test(end)
  }
  return true
}

function mutatorNameOf(ts, call) {
  const callee = calleeOf(ts, call)
  if (callee === null) return null
  if (callee.name === 'open' || callee.name === 'openSync') return isOpenForWrite(ts, call) ? callee.name : null
  if (FS_MUTATOR_NAMES.has(callee.name)) return callee.name
  if (PROCESS_MUTATOR_NAMES.has(callee.name)) return isProcessEscape(ts, callee) ? callee.name : null
  return null
}

/** 文件内全部变更调用（fs 变更原语 + 子进程逃逸）。 */
function listMutatorCalls(ts, sf) {
  const out = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = mutatorNameOf(ts, node)
      if (name !== null) out.push({ name, ...positionOf(ts, sf, node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

const formulaNamesCache = new WeakMap()

/**
 * 文件内「路径公式函数」的全部名字：登记的函数名 + import 别名（`import { f as p }`）+
 * 赋给变量的函数引用（`const p = f`）。改名导入或转存到变量不改变「调用它得到路径」，
 * 按名识别时必须跟上，否则别名调用成了识别盲区。
 */
function formulaFunctionNames(ts, sf) {
  let names = formulaNamesCache.get(sf)
  if (names !== undefined) return names
  names = new Set(INSTANCES_PATH_SYMBOLS.functionNames)
  for (let grew = true; grew;) {
    grew = false
    const add = (name) => {
      if (!names.has(name)) {
        names.add(name)
        grew = true
      }
    }
    visitAllNodes(ts, sf, (node) => {
      if (ts.isImportSpecifier(node) && node.propertyName !== undefined && names.has(node.propertyName.text)) add(node.name.text)
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
        && ts.isIdentifier(node.initializer) && names.has(node.initializer.text)) {
        add(node.name.text)
      }
    })
  }
  formulaNamesCache.set(sf, names)
  return names
}

/** 路径公式调用（含别名调用）。 */
function isPathFormulaCall(ts, node) {
  if (!ts.isCallExpression(node)) return false
  const callee = calleeOf(ts, node)
  return callee !== null && formulaFunctionNames(ts, node.getSourceFile()).has(callee.name)
}

/** 文件内对实例路径的代码级指称：标识符（import 子句 / 调用 / 属性名全算）与路径形态字面量。 */
function findPathReferences(ts, sf) {
  const refs = []
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      if (INSTANCES_PATH_SYMBOLS.functionNames.includes(node.text) || INSTANCES_PATH_SYMBOLS.constantNames.includes(node.text)) {
        refs.push({ kind: node.text, ...positionOf(ts, sf, node) })
      }
    } else if (ts.isStringLiteralLike(node)) {
      if (isPathLiteral(node.text)) refs.push({ kind: 'literal', ...positionOf(ts, sf, node) })
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (isPathLiteral(node.text)) refs.push({ kind: 'literal', ...positionOf(ts, sf, node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return refs
}

/** 文件内声明的函数名 → 形参表（function 声明与赋给变量的箭头函数 / 函数表达式）。 */
function collectLocalFunctions(ts, sf) {
  const locals = new Map()
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) locals.set(node.name.text, node.parameters)
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && ts.isIdentifier(node.name)
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      locals.set(node.name.text, node.initializer.parameters)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return locals
}

/**
 * 表达式子树里是否出现路径值：路径公式调用，或对路径名的值引用（经括号 / 拼接 / 模板串 /
 * 三元分支透传）。函数调用的返回值不算路径值——路径作为实参进入函数后，函数返回的是内容
 * 还是路径无从得知，按「不是」处理才不会把读到的内容全链染成路径；实参本身的外流在调用
 * 处单独判。内嵌函数体不进入，函数体内的路径使用在函数体处单独判。
 */
function expressionContainsPathValue(ts, node, taintedNames) {
  let hit = false
  const visit = (current) => {
    if (hit) return
    if (isPathFormulaCall(ts, current)) {
      hit = true
      return
    }
    if (ts.isCallExpression(current) || ts.isNewExpression(current)) return
    if (ts.isIdentifier(current) && taintedNames.has(current.text) && !isNamePosition(ts, current)) {
      hit = true
      return
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current) || ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) return
    ts.forEachChild(current, visit)
  }
  visit(node)
  return hit
}

/** 模块对外导出的具名绑定（export 修饰的顶层声明 + `export { … }` 子句）；路径名在其中 = 其他模块可经它拿到路径。 */
function collectExportedNames(ts, sf) {
  const exported = new Set()
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) exported.add(element.name.text)
      }
      continue
    }
    if (!ts.canHaveModifiers(statement)) continue
    const modifiers = ts.getModifiers(statement)
    if (modifiers === undefined || !modifiers.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) for (const name of boundIdentifiers(ts, declaration.name)) exported.add(name)
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) {
      exported.add(statement.name.text)
    }
  }
  return exported
}

/** 透明包装（括号 / 断言族）：路径值只是被包了一层， climbing 穿过后语义不变。 */
function isTransparentWrapper(ts, p) {
  return ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p)
}

/** 终点判定：值直接被消费的两种去处（调用实参 / 变量初始化式）。返回 null = 不是终点。 */
function directUseResult(ts, p, current) {
  if (ts.isCallExpression(p) && p.arguments.includes(current)) return { kind: 'call-argument', call: p }
  if (ts.isVariableDeclaration(p) && p.initializer === current) return { kind: 'binding' }
  return null
}

/** 穿透判定：值只是流经（模板串 / 字符串拼接 / 三元分支），返回继续向上爬的节点或 null。 */
function climbThroughParent(ts, p, current) {
  if (ts.isTemplateSpan(p) && p.expression === current) return p.parent
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken && (p.left === current || p.right === current)) return p
  if (ts.isConditionalExpression(p) && (p.whenTrue === current || p.whenFalse === current)) return p
  return null
}

/** 单步爬升判定：返回 { result } = 终点（终点语义）；{ next } = 继续向上爬的节点；{} = 不是可识别去处。 */
function climbStep(ts, current) {
  const p = current.parent
  if (p === undefined || p === null) return { result: { kind: 'other' } }
  const direct = directUseResult(ts, p, current)
  if (direct !== null) return { result: direct }
  const through = climbThroughParent(ts, p, current)
  if (through !== null) return { next: through }
  if (isTransparentWrapper(ts, p)) {
    if (p.expression !== current) return { result: { kind: 'other' } }
    return { next: p }
  }
  return {}
}

/**
 * 从路径值所在节点向上穿过透明包装（括号 / 断言 / 模板串 / 字符串拼接 / 三元分支），返回它
 * 最终被放进了什么：某个调用的实参、某个变量声明的初始化式，或其他位置。
 */
function climbToUse(ts, node) {
  let current = node
  for (;;) {
    const step = climbStep(ts, current)
    if (step.result !== undefined) return step.result
    if (step.next === undefined) return { kind: 'other' }
    current = step.next
  }
}

/**
 * 读侧文件内的路径约束：绑定到路径的名字（及路径公式的直接调用结果）只能进入读原语调用、
 * 本文件内声明的函数（其形参递归受同一约束）或日志行；流向其他调用 / 返回值 / 对象字面量
 * 即外流——读侧模块若把路径交给别的函数，写不写就取决于那个函数了，「只读」不再由本文件
 * 决定。名级追踪（同名即视为路径），偏保守。
 */
function findReaderPathEscapes(ts, sf) {
  const locals = collectLocalFunctions(ts, sf)
  const exportedNames = collectExportedNames(ts, sf)
  const taintedNames = new Set()
  const taintedDeclarations = new Map()
  // 不动点：初始化式含路径值的变量、以及路径值作为实参进入本文件函数时的对应形参，名字入集合，直到不再增长
  for (let grew = true; grew;) {
    grew = false
    const add = (names, declaredAt) => {
      for (const name of names) {
        if (!taintedNames.has(name)) {
          taintedNames.add(name)
          if (declaredAt !== undefined && !taintedDeclarations.has(name)) taintedDeclarations.set(name, declaredAt)
          grew = true
        }
      }
    }
    visitAllNodes(ts, sf, (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined && expressionContainsPathValue(ts, node.initializer, taintedNames)) {
        add(boundIdentifiers(ts, node.name), node)
      }
      if (ts.isCallExpression(node)) {
        const callee = calleeOf(ts, node)
        if (callee === null || callee.receiver !== null || !locals.has(callee.name)) return
        node.arguments.forEach((arg, index) => {
          if (!expressionContainsPathValue(ts, arg, taintedNames)) return
          const param = locals.get(callee.name)[index]
          if (param !== undefined) add(boundIdentifiers(ts, param.name))
        })
      }
    })
  }
  const escapes = []
  const report = (at, detail) => escapes.push({ detail, ...positionOf(ts, sf, at) })
  for (const [name, declaration] of taintedDeclarations) {
    if (exportedNames.has(name)) report(declaration, `路径名 ${name} 被模块导出——其他模块可经它拿到路径，读侧不得外传路径`)
  }
  reportReaderUses(ts, sf, locals, taintedNames, report)
  return escapes
}

/** 路径值使用点报告：路径公式调用结果 / 被污染名的非名位使用，流向非法去处即 report。 */
function reportReaderUses(ts, sf, locals, taintedNames, report) {
  const checkUse = (use, what, at) => {
    const callee = calleeOf(ts, use.call)
    if (callee !== null) {
      if (READ_PRIMITIVE_NAMES.has(callee.name)) return
      if (callee.receiver !== null && LOG_METHOD_NAMES.has(callee.name)) return
      if (callee.receiver === null && locals.has(callee.name)) return
    }
    const callText = use.call.getText(sf).split('\n')[0].slice(0, 60)
    report(at, `${what} 流入调用 ${callText}（读侧只许读原语 / 本文件函数 / 日志行）`)
  }
  visitAllNodes(ts, sf, (node) => {
    if (ts.isCallExpression(node) && isPathFormulaCall(ts, node)) {
      const use = climbToUse(ts, node)
      if (use.kind === 'call-argument') checkUse(use, '路径公式调用结果', node)
      else if (use.kind === 'other') report(node, '路径公式调用结果未进入读原语 / 本文件函数 / 日志行')
    } else if (ts.isIdentifier(node) && taintedNames.has(node.text) && !isNamePosition(ts, node)) {
      reportTaintedIdentifierUse(ts, node, checkUse, report)
    }
  })
}

/** 单个被污染标识符的使用点判读：被调用 / 成员访问对象不算外流，其余按去处判。 */
function reportTaintedIdentifierUse(ts, node, checkUse, report) {
  // 被调用（路径不是函数）与作为成员访问的对象（filePath.endsWith(…) 之类字符串方法）都不是把路径交出去
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) return
  if (ts.isElementAccessExpression(node.parent) && node.parent.expression === node) return
  const use = climbToUse(ts, node)
  if (use.kind === 'call-argument') checkUse(use, `路径变量 ${node.text}`, node)
  else if (use.kind === 'other') report(node, `路径变量 ${node.text} 未进入读原语 / 本文件函数 / 日志行`)
}

/** 路径公式模块须声明全部登记的函数与常量（防登记表指向只剩转出口的空壳）。 */
function declaredDefinitionSymbols(ts, sf) {
  const declared = new Set()
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) declared.add(node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declared.add(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return declared
}

/**
 * L3 判定（单写方 + extensions 只读）。registry 可注入——夹具登记表可逐条验证规则；
 * 缺省 = PATH_ROLE_REGISTRY。返回 violations（rule + file + detail + 行号）与引用统计。
 *
 * 规则：
 *   unregistered-reference       引用了实例路径的生产文件不在登记表
 *   registry-file-absent         登记表指向的文件不在扫描集合内
 *   registry-entry-stale         登记的组合根不再调用路径公式 / 登记的读侧不再引用实例路径
 *   writer-count                 登记的写方不是恰好一个
 *   writer-class-missing         写方文件未声明写方类
 *   writer-inert                 写方文件内零变更调用
 *   definition-mutates           路径公式模块出现变更调用
 *   definition-incomplete        路径公式模块未声明登记的函数或常量
 *   composition-path-escaped    组合根把路径公式调用放在写方构造器实参之外的位置
 *   composition-rebuilds-path    组合根引用文件名常量或路径形态字面量（第二条产出路径）
 *   reader-mutates               读侧文件出现变更调用
 *   reader-path-escapes          读侧文件把路径交给读原语 / 本文件函数 / 日志行之外的去处
 *   reader-outside-feed-package  extensions/ 下引用者不在白名单实例桥包内
 */
/** 逐文件解析 + 路径指称收集（模板只做文本级指称；解析失败文件以文本级指称兜底防盲区）。 */
function collectParseAndReferences(ts, files, parseProblems) {
  const present = new Map()
  const references = new Map()
  for (const file of files) {
    const textRefCount = countTextPathReferences(file.text)
    if (isTemplateFile(file.rel)) {
      // 模板按设计不可解析：只做文本级指称检查，不计解析问题
      if (textRefCount > 0) references.set(file.rel, [{ kind: 'literal', line: 0 }])
      continue
    }
    const sf = parseSource(ts, file.rel, file.text)
    const problems = parseProblemsOf(ts, file.rel, sf)
    parseProblems.push(...problems)
    present.set(file.rel, sf)
    const refs = findPathReferences(ts, sf)
    if (refs.length > 0) {
      references.set(file.rel, refs)
    } else if (problems.length > 0 && textRefCount > 0) {
      // 解析失败的文件语法树不完整：文本级指称（注释也算，是语法树指称的超集）顶上，不让它成为盲区
      references.set(file.rel, [{ kind: 'literal', line: 0 }])
    }
  }
  return { present, references }
}

/** 登记表对账：未登记引用者 / 登记文件缺席 / 登记角色失效（写方除外）。 */
function checkRegistryReconciliation(ts, registry, present, references, push) {
  for (const rel of references.keys()) {
    if (!(rel in registry)) push('unregistered-reference', rel, `引用 provider-instances.json 路径的生产文件未登记角色（指称 ${references.get(rel).length} 处）`)
  }
  for (const [rel, entry] of Object.entries(registry)) {
    if (!present.has(rel)) {
      push('registry-file-absent', rel, `登记为 ${entry.role} 的文件不在扫描集合内（改名 / 移动后未同步登记表）`)
      continue
    }
    const referencesPath = references.has(rel) || containsPathFormulaCall(ts, present.get(rel))
    if (entry.role !== 'writer' && !referencesPath) push('registry-entry-stale', rel, `登记为 ${entry.role} 的文件已不引用 provider-instances.json 路径`)
  }
}

/** 写方角色判定：恰一个写方 + 写方类在 + 真有变更调用。 */
function checkWriterRole(ts, registry, present, push) {
  const writers = Object.entries(registry).filter(([, entry]) => entry.role === 'writer')
  if (writers.length !== 1) push('writer-count', writers.map(([rel]) => rel).join(', ') || '(无)', `登记的写方共 ${writers.length} 个，必须恰好一个`)
  for (const [rel, entry] of Object.entries(registry)) {
    const sf = present.get(rel)
    if (sf === undefined || entry.role !== 'writer') continue
    const mutators = listMutatorCalls(ts, sf)
    if (!declaresClass(ts, sf, WRITER_CLASS_NAME)) push('writer-class-missing', rel, `写方文件未声明 class ${WRITER_CLASS_NAME}`)
    if (mutators.length === 0) push('writer-inert', rel, '写方文件内没有任何 fs 变更调用——登记表指向的名字已不写文件')
  }
}

/** 组合根逃逸判定：路径公式调用必须直接喂给写方构造器；公式名被当值传递也红。 */
function checkCompositionRole(ts, registry, present, references, push) {
  for (const [rel, entry] of Object.entries(registry)) {
    const sf = present.get(rel)
    if (sf === undefined || entry.role !== 'composition') continue
    const reportedKinds = new Set()
    for (const r of references.get(rel) ?? []) {
      if (INSTANCES_PATH_SYMBOLS.functionNames.includes(r.kind) || reportedKinds.has(r.kind)) continue
      reportedKinds.add(r.kind)
      push('composition-rebuilds-path', rel, `组合根引用 ${r.kind === 'literal' ? '路径字面量' : r.kind}——路径只能由公式函数产出并直接喂给 ${WRITER_CLASS_NAME} 构造器`, r)
    }
    reportCompositionEscapes(ts, sf, rel, push)
  }
}

/** 组合根语法树走查（composition-rebuilds-path 之外的第二个逃逸通道：公式调用落错位 / 公式名被传值）。 */
function reportCompositionEscapes(ts, sf, rel, push) {
  visitAllNodes(ts, sf, (node) => {
    if (ts.isCallExpression(node) && isPathFormulaCall(ts, node)) {
      if (!feedsWriterConstructor(ts, node)) push('composition-path-escaped', rel, `路径公式调用未直接作为 new ${WRITER_CLASS_NAME}(…) 的实参`, positionOf(ts, sf, node))
    } else if (isFormulaNameValueUse(ts, sf, node)) {
      push('composition-path-escaped', rel, `路径公式被当作值传递，未直接调用并喂给 new ${WRITER_CLASS_NAME}(…)`, positionOf(ts, sf, node))
    }
  })
}

/** 公式调用是否直接作为 new <写方类>(…) 的实参。 */
function feedsWriterConstructor(ts, call) {
  const parent = call.parent
  return parent !== undefined && parent !== null && ts.isNewExpression(parent)
    && ts.isIdentifier(parent.expression) && parent.expression.text === WRITER_CLASS_NAME
    && parent.arguments !== undefined && parent.arguments.includes(call)
}

/** 公式函数名的非调用 / 非 import / 非名位出现 = 被当值传递。 */
function isFormulaNameValueUse(ts, sf, node) {
  return ts.isIdentifier(node) && formulaFunctionNames(ts, sf).has(node.text)
    && !(ts.isCallExpression(node.parent) && node.parent.expression === node) && !ts.isImportSpecifier(node.parent) && !isNamePosition(ts, node)
}

/** 定义 / 读侧角色判定（变更调用与路径外流）。 */
function checkDefinitionAndReaderRoles(ts, registry, present, push) {
  for (const [rel, entry] of Object.entries(registry)) {
    const sf = present.get(rel)
    if (sf === undefined) continue
    if (entry.role === 'definition') {
      for (const m of listMutatorCalls(ts, sf)) push('definition-mutates', rel, `路径公式模块出现变更调用 ${m.name}`, m)
      const declared = declaredDefinitionSymbols(ts, sf)
      for (const name of [...INSTANCES_PATH_SYMBOLS.functionNames, ...INSTANCES_PATH_SYMBOLS.constantNames]) {
        if (!declared.has(name)) push('definition-incomplete', rel, `未声明 "${name}"`)
      }
      continue
    }
    if (entry.role === 'reader') {
      for (const m of listMutatorCalls(ts, sf)) push('reader-mutates', rel, `读侧文件出现变更调用 ${m.name}`, m)
      for (const e of findReaderPathEscapes(ts, sf)) push('reader-path-escapes', rel, e.detail, e)
    }
  }
}

/** extensions/ 下引用者必须在白名单实例桥包内（第二注入点拦截）。 */
function checkFeedPackageClosure(registry, push) {
  for (const [rel, entry] of Object.entries(registry)) {
    if (rel.startsWith('extensions/') && !rel.startsWith(EXTENSION_FEED_PACKAGE_PREFIX)) {
      push('reader-outside-feed-package', rel, `extensions/ 下引用实例路径的文件（${entry.role}）不在注册表注入调用点白名单的实例桥包 ${EXTENSION_FEED_PACKAGE_PREFIX} 内`)
    }
  }
}

export function scanSingleWriter(files, registry = PATH_ROLE_REGISTRY) {
  const ts = loadTypeScript()
  const parseProblems = []
  const { present, references } = collectParseAndReferences(ts, files, parseProblems)
  const violations = []
  const push = (rule, file, detail, at) => violations.push({ rule, file, detail, ...(at ?? {}) })

  checkRegistryReconciliation(ts, registry, present, references, push)
  checkWriterRole(ts, registry, present, push)
  checkCompositionRole(ts, registry, present, references, push)
  checkDefinitionAndReaderRoles(ts, registry, present, push)
  checkFeedPackageClosure(registry, push)

  return {
    violations,
    parseProblems,
    references: [...references].map(([rel, refs]) => ({ rel, count: refs.length })).sort((a, b) => a.rel.localeCompare(b.rel)),
  }
}

function containsPathFormulaCall(ts, sf) {
  let hit = false
  visitAllNodes(ts, sf, (node) => {
    if (isPathFormulaCall(ts, node)) hit = true
  })
  return hit
}

function declaresClass(ts, sf, className) {
  let hit = false
  const visit = (node) => {
    if (ts.isClassDeclaration(node) && node.name !== undefined && node.name.text === className) hit = true
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hit
}

// ─── 金丝雀自检 ─────────────────────────────────────────────────────────────

const CANARY_FEED_READER = `${EXTENSION_FEED_PACKAGE_PREFIX}src/canary-bridge.ts`
const CANARY_REGISTRY = Object.freeze({
  'canary/paths.ts': Object.freeze({ role: 'definition' }),
  'canary/store.ts': Object.freeze({ role: 'writer' }),
  'canary/index.ts': Object.freeze({ role: 'composition' }),
  [CANARY_FEED_READER]: Object.freeze({ role: 'reader' }),
})
const canaryLines = (...rows) => rows.join('\n')
const CANARY_DEFINITION = canaryLines(
  "export const PROVIDER_INSTANCES_FILENAME = 'provider-instances.json'",
  "export function getProviderInstancesPath(dataDir: string): string { return dataDir + '/' + PROVIDER_INSTANCES_FILENAME }",
)
const CANARY_WRITER = canaryLines(
  "import { writeFileSync } from 'node:fs'",
  'export class ProviderInstancesStore {',
  '  constructor(private readonly filePath: string) {}',
  "  save(): void { writeFileSync(this.filePath, '{}') }",
  '}',
)
const CANARY_COMPOSITION = canaryLines(
  "import { getProviderInstancesPath } from './paths.js'",
  "export const store = new ProviderInstancesStore(getProviderInstancesPath('/data'))",
)
/** 内建失效样本：语法错误的文件必须按解析问题上报。 */
const CANARY_SYNTAX_ERROR = 'export function broken( {\n  writeFileSync("x", "{}")\n'

const CANARY_READER = canaryLines(
  "import { readFileSync } from 'node:fs'",
  "import { getProviderInstancesPath } from 'canary/paths'",
  "export const read = (dataDir: string): string => readFileSync(getProviderInstancesPath(dataDir), 'utf8')",
)
const canaryBase = (composition, reader) => [
  { rel: 'canary/paths.ts', text: CANARY_DEFINITION },
  { rel: 'canary/store.ts', text: CANARY_WRITER },
  { rel: 'canary/index.ts', text: composition },
  { rel: CANARY_FEED_READER, text: reader },
]

/**
 * 金丝雀自检：用内建样本验证检测器灵敏度——四角色各司其职的合法样本必须零违规；
 * 组合根落路径、读侧写文件、未登记引用者三个违规样本必须各被检出。
 * 任一不满足 = 扫描器自身失效（检测器逻辑漂移），调用方不得出通过结论。
 *
 * @returns {string[]} 问题清单；空数组 = 自检通过
 */
export function singleWriterCanaryProblems() {
  const problems = []
  const clean = scanSingleWriter(canaryBase(CANARY_COMPOSITION, CANARY_READER), CANARY_REGISTRY)
  if (clean.violations.length > 0) {
    problems.push(`合法样本被误报：${clean.violations.map(v => `${v.rule} ${v.file}`).join('、')}`)
  }
  const bad = scanSingleWriter([
    ...canaryBase(
      CANARY_COMPOSITION + "const leaked = getProviderInstancesPath('/data')\n",
      `${CANARY_READER}\nwriteFileSync(getProviderInstancesPath('/data'), '{}')\n`,
    ),
    { rel: 'canary/unregistered.ts', text: "export const name = 'provider-instances.json'\n" },
  ], CANARY_REGISTRY)
  const rules = new Set(bad.violations.map(v => v.rule))
  for (const rule of ['composition-path-escaped', 'reader-mutates', 'reader-path-escapes', 'unregistered-reference']) {
    if (!rules.has(rule)) problems.push(`违规样本未被检出：${rule}`)
  }
  if (scanSingleWriter([{ rel: 'canary/syntax-error.ts', text: CANARY_SYNTAX_ERROR }], {}).parseProblems.length === 0) {
    problems.push('失效样本未被上报：语法错误的非模板文件没有产生解析问题')
  }
  const template = scanSingleWriter([{ rel: 'canary/workflow.tpl.js', text: "const p = '{{ dir }}/provider-instances.json'\n" }], {})
  if (template.parseProblems.length > 0) {
    problems.push('合法样本被误报：模板文件被报成解析问题（模板按设计不可解析，只做文本级指称检查）')
  }
  if (!template.violations.some(v => v.rule === 'unregistered-reference' && v.file === 'canary/workflow.tpl.js')) {
    problems.push('违规样本未被检出：模板文件里的路径字面量引用未登记')
  }
  return problems
}
