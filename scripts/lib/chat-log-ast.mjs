import path from 'node:path'
import ts from 'typescript'

/** .vue 只取 script；模板由 Vue 编译器负责，不能当 TypeScript 语法扫描。 */
export function scriptContent(source, fileName) {
  if (!fileName.endsWith('.vue')) return source
  return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]).join('\n')
}

export function parseScript(source, fileName = 'fixture.ts') {
  const content = scriptContent(source, fileName)
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fileName.replace(/\.vue$/, '.ts'), content, ts.ScriptTarget.Latest, true, kind)
}

function unwrap(expression) {
  let current = expression
  while (current !== undefined && (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
  )) current = current.expression
  return current
}

function propertyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  return undefined
}

function accessName(expression) {
  const value = unwrap(expression)
  if (value === undefined) return undefined
  if (ts.isPropertyAccessExpression(value)) return value.name.text
  if (ts.isElementAccessExpression(value) && value.argumentExpression !== undefined) return propertyName(unwrap(value.argumentExpression))
  return undefined
}

function bindingsOf(sourceFile) {
  const bindings = new Map()
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      bindings.set(node.name.text, { initializer: node.initializer })
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          bindings.set(element.name.text, {
            imported: true,
            module: node.moduleSpecifier.text,
            importedName: propertyName(element.propertyName ?? element.name),
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return bindings
}

function stringValue(expression, sourceFile, resolveImport, seen = new Set()) {
  const value = unwrap(expression)
  if (value === undefined) return undefined
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text
  if (!ts.isIdentifier(value)) return undefined
  const key = `${sourceFile.fileName}:${value.text}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const binding = bindingsOf(sourceFile).get(value.text)
  if (binding === undefined) return undefined
  if (!binding.imported) return stringValue(binding.initializer, sourceFile, resolveImport, seen)
  const importedSource = resolveImport?.(sourceFile.fileName, binding.module)
  if (importedSource === undefined) return undefined
  const importedBinding = bindingsOf(importedSource).get(binding.importedName)
  return importedBinding === undefined ? undefined : stringValue(importedBinding.initializer, importedSource, resolveImport, seen)
}

function booleanValue(expression, sourceFile, seen = new Set()) {
  const value = unwrap(expression)
  if (value === undefined) return undefined
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false
  if (!ts.isIdentifier(value) || seen.has(value.text)) return undefined
  seen.add(value.text)
  const binding = bindingsOf(sourceFile).get(value.text)
  return binding === undefined || binding.imported ? undefined : booleanValue(binding.initializer, sourceFile, seen)
}

/** 识别直接、方括号、可选调用，以及同一文件内指向同名方法的别名。 */
export function findNamedCalls(source, name, fileName = 'fixture.ts') {
  const sourceFile = parseScript(source, fileName)
  const bindings = bindingsOf(sourceFile)
  const calls = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      let calledName = accessName(callee)
      if (calledName === undefined && callee !== undefined && ts.isIdentifier(callee)) {
        const binding = bindings.get(callee.text)
        calledName = binding === undefined || binding.imported ? undefined : accessName(binding.initializer)
      }
      if (calledName === name) {
        const lineAndCharacter = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
        calls.push({ line: lineAndCharacter.line + 1, firstArgument: node.arguments[0] })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return calls
}

/** 导入常量参数由调用方提供的模块解析器展开；无解析器时只解析本文件常量。 */
export function findAppendEntryCalls(source, fileName = 'fixture.ts', resolveImport) {
  const sourceFile = parseScript(source, fileName)
  return findNamedCalls(source, 'appendEntry', fileName).map((call) => ({
    line: call.line,
    value: call.firstArgument === undefined ? undefined : stringValue(call.firstArgument, sourceFile, resolveImport),
  }))
}

export function hasTruthyProperty(source, name, fileName = 'fixture.ts') {
  const sourceFile = parseScript(source, fileName)
  let found = false
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property) && propertyName(property.name) === name
          && booleanValue(property.initializer, sourceFile) === true) found = true
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === name
          && booleanValue(property.name, sourceFile) === true) found = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/** static-scan 专用：按相对导入读取被扫描模块的导出常量。 */
export function createImportResolver(readSource) {
  const cache = new Map()
  const sourceAt = (absolute) => {
    if (!cache.has(absolute)) {
      const source = readSource(absolute)
      if (source === undefined) return undefined
      cache.set(absolute, parseScript(source, absolute))
    }
    return cache.get(absolute)
  }
  return (fromFile, moduleSpecifier) => {
    if (!moduleSpecifier.startsWith('.')) return undefined
    const base = path.resolve(path.dirname(fromFile), moduleSpecifier)
    const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, path.join(base, 'index.ts')]
    if (base.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'))
    for (const candidate of candidates) {
      const source = sourceAt(candidate)
      if (source !== undefined) return source
    }
    return undefined
  }
}
