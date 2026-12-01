import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { tsImport } from 'tsx/esm/api'

const root = resolve(process.argv[2] ?? '.')
const contractDir = join(root, 'packages/extension-protocol/src/contracts')
const { CONTRACTS } = await tsImport(pathToFileURL(join(contractDir, 'index.ts')).href, import.meta.url)
const ids = new Set(Object.keys(CONTRACTS))
const unsynced = []
async function contractFiles(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await contractFiles(path))
    else out.push(path)
  }
  return out
}
const files = (await contractFiles(contractDir)).map((file) => file.slice(contractDir.length + 1))
for (const id of ids) if (!files.includes(id + '.ts')) unsynced.push('file-missing:' + id)
for (const file of files) if (file.endsWith('.ts') && file !== 'index.ts' && file !== 'assert.ts' && !file.endsWith('.test.ts') && !ids.has(file.slice(0, -3))) unsynced.push('file-unindexed:' + file)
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
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'customType' && ts.isStringLiteralLike(node.initializer) && !ids.has(node.initializer.text)) unsynced.push(node.initializer.text)
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'appendEntry' && node.arguments[0]) {
        const arg = node.arguments[0]
        const id = ts.isStringLiteralLike(arg) ? arg.text : ts.isIdentifier(arg) ? constants.get(arg.text) : undefined
        if (id && !ids.has(id)) unsynced.push(id)
      }
      if (ts.isCallExpression(node) && ['getLogger', 'createLogger'].includes(node.expression.getText(source)) && ts.isStringLiteralLike(node.arguments[0])) {
        const id = node.arguments[0].text + ':log'
        if (!ids.has(id)) unsynced.push(id)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}
console.log('faces=' + ids.size)
console.log('unsynced=' + new Set(unsynced).size)
if (unsynced.length) { console.log([...new Set(unsynced)].sort().join('\n')); process.exitCode = 1 }
