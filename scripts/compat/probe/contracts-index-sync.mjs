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
async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(path))
    else if (/\.(ts|js|mjs)$/.test(entry.name) && !/__(tests|test)__|\.test\.|\/test\//.test(path)) out.push(path)
  }
  return out
}
for (const tree of ['extensions', 'packages', 'apps']) {
  for (const file of await walk(join(root, tree))) {
    if (file.startsWith(contractDir)) continue
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const constants = new Map()
    function collect(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) constants.set(node.name.text, node.initializer.text)
      ts.forEachChild(node, collect)
    }
    collect(source)
    function visit(node) {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'customType' && ts.isStringLiteralLike(node.initializer)) {
        const id = node.initializer.text
        productionIds.add(id)
        if (!ids.has(id)) unsynced.push('production-unindexed:' + id)
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'appendEntry' && node.arguments[0]) {
        const arg = node.arguments[0]
        const id = ts.isStringLiteralLike(arg) ? arg.text : ts.isIdentifier(arg) ? constants.get(arg.text) : undefined
        if (id) {
          productionIds.add(id)
          if (!ids.has(id)) unsynced.push(id)
        }
      }
      if (ts.isCallExpression(node) && ['getLogger', 'createLogger'].includes(node.expression.getText(source)) && ts.isStringLiteralLike(node.arguments[0])) {
        const id = node.arguments[0].text + ':log'
        productionIds.add(id)
        if (!ids.has(id)) unsynced.push(id)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}
for (const id of ids) if (!productionIds.has(id)) unsynced.push('production-missing:' + id)
console.log('faces=' + ids.size)
console.log('unsynced=' + new Set(unsynced).size)
console.log('unsafe-paths=' + new Set(unsafePaths).size)
if (unsafePaths.length) console.log([...new Set(unsafePaths)].sort().join('\n'))
if (unsynced.length) { console.log([...new Set(unsynced)].sort().join('\n')); process.exitCode = 1 }
if (unsafePaths.length) process.exitCode = 1
