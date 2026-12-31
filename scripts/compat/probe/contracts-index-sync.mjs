import { readdir, readFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { tsImport } from 'tsx/esm/api'

const root = resolve(process.argv[2] ?? '.')
const contractDir = join(root, 'packages/extension-protocol/src/contracts')
const { CONTRACTS, toContractFileName } = await tsImport(pathToFileURL(join(contractDir, 'index.ts')).href, import.meta.url)
if (CONTRACTS === null || typeof CONTRACTS !== 'object' || Array.isArray(CONTRACTS)) throw new Error('CONTRACTS invalid')
const ids = new Set(Object.keys(CONTRACTS))
const contractIds = new Set()
const productionIds = new Set()
const unsafePaths = []
for (const [id, contract] of Object.entries(CONTRACTS)) {
  if (contract === null || typeof contract !== 'object' || Array.isArray(contract) || contract.id !== id || typeof contract.customType !== 'string') {
    throw new Error(`invalid contract ${id}`)
  }
  for (const key of ['producerSchema', 'schema']) {
    if (contract[key] === null || typeof contract[key] !== 'object' || Array.isArray(contract[key])) throw new Error(`invalid ${key} ${id}`)
  }
  contractIds.add(contract.id)
}
const unsynced = []
for (const id of ids) if (toContractFileName(id).split('/').some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment))) unsafePaths.push('encoded-name:' + toContractFileName(id))
for (const id of contractIds) if (!ids.has(id)) unsynced.push('contract-id-unindexed:' + id)
async function contractFiles(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await contractFiles(path))
    else out.push(path)
  }
  return out
}
const files = (await contractFiles(contractDir)).map((file) => relative(contractDir, file).split(sep).join('/'))
for (const file of files) if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(file)) unsafePaths.push(file)
const indexSource = ts.createSourceFile(join(contractDir, 'index.ts'), await readFile(join(contractDir, 'index.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
const indexedFiles = new Set()
for (const statement of indexSource.statements) {
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith('.')) continue
  const imported = resolve(dirname(join(contractDir, 'index.ts')), statement.moduleSpecifier.text)
  indexedFiles.add(relative(contractDir, extname(imported) === '.ts' ? imported : imported + '.ts').split(sep).join('/'))
}
for (const file of files) {
  if (file === 'index.ts' || file === 'assert.ts' || file.endsWith('.test.ts')) continue
  if (!indexedFiles.has(file)) unsynced.push('file-unindexed:' + file)
}
// [HISTORICAL] 2026-12-12：walk 原未排除 node_modules 与构建/staged 产物目录，pnpm install
// 落子包 node_modules（如 packages/ui/node_modules/@vueuse/core/index.mjs）或打包产物时，
// 第三方库/压缩 chunk 里的 `customType: 'vueuse-storage'` 等字面量会被误扫成 production-unindexed。
// 本门对账对象严格为仓内生产源码，跳过第三方依赖与 gitignored 构建/staged 输出目录。
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-electron',
  'dist.bundle',
  'out',
  'coverage',
  'release',
  '.vite',
  '.vite-temp',
])
async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const rel = relative(root, path).split(sep).join('/')
      // resources/extensions 与 resources/engines 均为 bundle 构建产物目录（gitignored）：跳过本地旧构建残留
      if (rel === 'apps/electron/resources/extensions' || rel === 'apps/electron/resources/engines') continue
      out.push(...await walk(path))
    } else if (/\.(ts|js|mjs)$/.test(entry.name) && !/__(tests|test)__|\.test\.|\/test\//.test(path)) {
      out.push(path)
    }
  }
  return out
}
// 常量表全局收集：写点与常量声明常分居两文件（const X = 'id' 在 A 文件、appendEntry(X)
// 在 B 文件经 import 引用），per-file 收集会把 import 绑定漏成 production-missing 假阳。
const globalConstants = new Map()
const productionSources = []
for (const tree of ['extensions', 'packages', 'apps']) {
  for (const file of await walk(join(root, tree))) {
    if (file.startsWith(contractDir)) continue
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
    productionSources.push(source)
    collectStringConstants(source, globalConstants)
  }
}
for (const source of productionSources) visit(source, source, globalConstants)
// 命名常量值即契约 id：const X = 'pending:register'（值形态覆盖 emit 事件名 / 读侧比较
// 标识等非 appendEntry/customType 形态——字面量存在于生产码即视为生产面）
for (const value of globalConstants.values()) if (ids.has(value)) productionIds.add(value)

// 字符串字面量常量表（customType 标识符引用处的解析源）：`const X = 'id'` → appendEntry(X)。
function collectStringConstants(source, constants) {
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && !constants.has(node.name.text)) {
      // 剥 `as const` / 括号包装（'id' as const 是常态声明形态）
      let init = node.initializer
      while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression
      if (ts.isStringLiteralLike(init)) constants.set(node.name.text, init.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(source)
}

// 属性赋值形态：`{ customType: 'literal' }` 与 `{ customType: CONST }`（标识符经全局
// 常量表解析——写点与常量声明跨文件 import 是常态）。
function visitCustomTypeAssignment(node, source, constants) {
  if (!(ts.isPropertyAssignment(node) && node.name.getText(source) === 'customType' && node.initializer)) return
  let init = node.initializer
  while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression
  const id = ts.isStringLiteralLike(init)
    ? init.text
    : ts.isIdentifier(init)
      ? constants.get(init.text)
      : undefined
  if (!id) return
  productionIds.add(id)
  if (!ids.has(id)) unsynced.push('production-unindexed:' + id)
}

// 调用形态：appendEntry('literal' | IDENT)（IDENT 经常量表解析）。裸调用与成员调用
// （pi.appendEntry / host.appendEntry 等）同义——只认裸调用会把经端口转发的写点全漏检
// （production-missing 假阳，18 条存量红灯的根因）。
function visitAppendEntryCall(node, source, constants) {
  if (!ts.isCallExpression(node) || !node.arguments[0]) return
  const calleeText = node.expression.getText(source)
  if (!(calleeText === 'appendEntry' || calleeText.endsWith('.appendEntry'))) return
  const arg = node.arguments[0]
  const id = ts.isStringLiteralLike(arg) ? arg.text : ts.isIdentifier(arg) ? constants.get(arg.text) : undefined
  if (!id) return
  productionIds.add(id)
  if (!ids.has(id)) unsynced.push(id)
}

// 调用形态：getLogger('x') / createLogger('x') → 'x:log'。
function visitLoggerCall(node, source) {
  if (!(ts.isCallExpression(node) && ['getLogger', 'createLogger'].includes(node.expression.getText(source)) && ts.isStringLiteralLike(node.arguments[0]))) return
  const id = node.arguments[0].text + ':log'
  productionIds.add(id)
  if (!ids.has(id)) unsynced.push(id)
}

function visit(node, source, constants) {
  visitCustomTypeAssignment(node, source, constants)
  visitAppendEntryCall(node, source, constants)
  visitLoggerCall(node, source)
  ts.forEachChild(node, (child) => visit(child, source, constants))
}
for (const id of ids) if (!productionIds.has(id)) unsynced.push('production-missing:' + id)
console.log('faces=' + ids.size)
console.log('unsynced=' + new Set(unsynced).size)
console.log('unsafe-paths=' + new Set(unsafePaths).size)
if (unsafePaths.length) console.log([...new Set(unsafePaths)].sort().join('\n'))
if (unsynced.length) { console.log([...new Set(unsynced)].sort().join('\n')); process.exitCode = 1 }
if (unsafePaths.length) process.exitCode = 1
