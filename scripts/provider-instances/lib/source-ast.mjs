/**
 * 源码文件与语法树基础工具（provider-instances 阴性静态扫描 L1 / L2 / L3 共用）。
 *
 * 两类东西：① 文件口径与磁盘收集——哪些文件算生产代码；② TypeScript 语法级 AST 的取点
 * 工具——被调用者名、接收者名、绑定名、声明名位置、节点遍历。本模块只做机械取点，不含
 * 判定规则；规则分别在同目录 pi-file-write-scan.mjs（L1 / L2）与 single-writer-scan.mjs（L3），
 * 命令行入口在 pi-files-hygiene-scan.mjs。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

let tsModule = null
export function loadTypeScript() {
  if (tsModule === null) {
    try {
      tsModule = require('typescript')
    } catch (err) {
      throw new Error(`无法加载 typescript 模块（扫描器依赖其语法级 AST 解析）: ${err instanceof Error ? err.message : String(err)}。恢复动作：在仓库根执行依赖安装后重试`)
    }
  }
  return tsModule
}

export function messageOf(err) {
  return err instanceof Error ? err.message : String(err)
}


// ─── 文件口径 ───────────────────────────────────────────────────────────────

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const DECLARATION_RE = /\.d\.[cm]?ts$/
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|e2e)\//

/** 源码文件（含测试；排除 .d.ts 声明文件）。 */
export function isSourceFile(rel) {
  return SOURCE_EXT_RE.test(rel) && !DECLARATION_RE.test(rel)
}

/** 测试文件：按文件名后缀或所在目录判定。 */
export function isTestFile(rel) {
  return TEST_FILE_RE.test(rel) || TEST_DIR_RE.test(rel)
}

/**
 * 生产代码 = 会进产物的源码。测试文件排除：测试允许引用符号做防回归断言
 * （先例 scripts/check-provider-credential-reads.mjs「扫描范围」）。
 */
export function isProductionSource(rel) {
  return isSourceFile(rel) && !isTestFile(rel)
}

const TEMPLATE_FILE_RE = /\.tpl\.[cm]?[jt]sx?$/

/** 模板文件（.tpl.js / .tpl.ts 这类带占位语法、按设计不能直接解析的源模板）：不做语法树分析，只做文本级指称检查。 */
export function isTemplateFile(rel) {
  return TEMPLATE_FILE_RE.test(rel)
}

const PRUNED_DIR_NAMES = new Set(['node_modules', 'dist', 'build', 'resources', 'test-results', '.git'])

/** 递归收集目录下的生产源码文件，返回仓库相对 POSIX 路径。 */
export function listProductionSourceFiles(absRoot, repoRoot) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (PRUNED_DIR_NAMES.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = path.relative(repoRoot, full).split(path.sep).join('/')
        if (isProductionSource(rel)) out.push(rel)
      }
    }
  }
  walk(absRoot)
  return out.sort()
}

/** 读一组文件为扫描输入；读不到的文件不入集合（登记表指向缺失文件由扫描判定报违规）。 */
export function readSourceSet(repoRoot, rels) {
  const out = []
  for (const rel of rels) {
    try {
      out.push({ rel, text: readFileSync(path.join(repoRoot, rel), 'utf-8') })
    } catch {
      // 不存在或不可读：留给扫描判定按「登记文件缺席」报出
    }
  }
  return out
}

/**
 * 文件的语法解析问题。有语法错误的文件，语法树不完整——没解析出来的调用点对扫描器等于不存在，
 * 按问题上报而不是当作「没有」：解析不完整时阴性结论不可信。
 */
export function parseProblemsOf(ts, rel, sf) {
  return sf.parseDiagnostics.slice(0, 3).map(diagnostic => ({
    file: rel,
    line: diagnostic.start === undefined ? 0 : sf.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  }))
}

export function parseSource(ts, rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.getScriptKindFromFileName(rel))
}


// ─── 调用点识别（三条扫描共用）─────────────────────────────────────────────

/** 被调用者名：标识符调用 `f()` 与成员调用 `a.b.f()` 同名同算；receiver 为 null 表示标识符调用。 */
export function calleeOf(ts, call) {
  const callee = call.expression
  if (ts.isIdentifier(callee)) return { name: callee.text, receiver: null }
  if (ts.isPropertyAccessExpression(callee)) return { name: callee.name.text, receiver: callee.expression }
  if (ts.isElementAccessExpression(callee) && callee.argumentExpression !== undefined && ts.isStringLiteralLike(callee.argumentExpression)) {
    return { name: callee.argumentExpression.text, receiver: callee.expression }
  }
  return null
}

/** 接收者表达式的末段名字（`this.deps.authStorage` → authStorage；`authStorage` → authStorage）。 */
export function receiverEndName(ts, receiver) {
  let node = receiver
  while (node !== undefined && node !== null) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isIdentifier(node)) return node.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isCallExpression(node)) {
      node = node.expression
      continue
    }
    return null
  }
  return null
}

export function positionOf(ts, sf, node) {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
  return { line: line + 1, column: character + 1 }
}

export function identifierAtName(ts, node) {
  if (node === undefined || node === null) return null
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text
  return null
}

/** 绑定模式里全部被绑定的标识符名（解构参数 / 变量同样算）。 */
export function boundIdentifiers(ts, nameNode) {
  if (ts.isIdentifier(nameNode)) return [nameNode.text]
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    return nameNode.elements.flatMap(element => ts.isBindingElement(element) ? boundIdentifiers(ts, element.name) : [])
  }
  return []
}

/** 绑定名父节点（变量 / 参数 / 绑定元素 / import 子句族）：名可带 propertyName 别名。 */
function isBindingNameParent(ts, p) {
  return ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)
}

/** 成员名父节点（属性访问 / 限定名 / 属性与方法面）：名固定取 name 位。 */
function isMemberNameParent(ts, p) {
  return ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p)
    || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)
}

/** 声明名父节点（函数 / 类 / 接口 / 类型别名 / 枚举）：名固定取 name 位。 */
function isDeclarationNameParent(ts, p) {
  return ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p)
}

/** 类型位父节点（类型引用 / type query / 谓词 / 带实参类型表达式）：整个子树都是类型位。 */
function isTypePositionParent(ts, p) {
  return ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isTypePredicateNode(p) || ts.isExpressionWithTypeArguments(p)
}

/** 标识符处在声明名位置（变量名 / 参数名 / import 子句 / 属性名 / 类型引用）时不代表对变量的值引用。 */
export function isNamePosition(ts, node) {
  const p = node.parent
  if (p === undefined || p === null) return false
  if (isBindingNameParent(ts, p)) {
    return p.name === node || p.propertyName === node
  }
  if (isMemberNameParent(ts, p) || isDeclarationNameParent(ts, p)) {
    return p.name === node
  }
  return isTypePositionParent(ts, p)
}


export function visitAllNodes(ts, sf, fn) {
  const visit = (node) => {
    fn(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
}
