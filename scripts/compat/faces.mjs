import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { tsImport } from 'tsx/esm/api'

import { CANONICAL_VERSION, consumerHash, producerHash } from './canonical.mjs'

export class CompatError extends Error {
  constructor(code, exitCode = 3, details = []) {
    super(code)
    this.code = code
    this.exitCode = exitCode
    this.details = details
  }
}

export const CONTRACTS_PATH = 'packages/extension-protocol/src/contracts'
const temporaryTrees = new Map()
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function git(args, cwd = process.cwd()) {
  // stderr 留空：探测性调用（remote get-url / rev-parse 试错）失败是预期分支，
  // 由调用点翻译成 CompatError；git 自身的错误文案混进人读输出会伪造行（P3 同类）。
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
}

export function isGitRef(input) {
  return !existsSync(resolve(input))
}

export function resolveCommit(ref) {
  try {
    return git(['rev-parse', '--verify', `${ref}^{commit}`])
  } catch {
    throw new CompatError('COMPAT_REF_MISSING', 1, [ref])
  }
}

function assertCleanSchema(ref) {
  try {
    execFileSync('git', ['diff', '--quiet', ref, '--', CONTRACTS_PATH], { stdio: 'pipe' })
  } catch {
    throw new CompatError('COMPAT_SCHEMA_DRIFT', 3, [ref])
  }
}

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(path)
  }
  return files.sort()
}

function put(directory, relative, content) {
  const target = join(directory, relative)
  return mkdir(dirname(target), { recursive: true }).then(() => writeFile(target, content))
}

async function exportContracts(ref) {
  if (temporaryTrees.has(ref)) return temporaryTrees.get(ref)
  let commit
  try {
    commit = git(['rev-parse', '--verify', `${ref}^{commit}`])
  } catch {
    throw new CompatError('COMPAT_REF_MISSING', 1, [ref])
  }
  const prefix = `${CONTRACTS_PATH}/`
  let names
  try {
    names = git(['ls-tree', '-r', '--name-only', commit, '--', CONTRACTS_PATH]).split('\n').filter(Boolean)
  } catch {
    throw new CompatError('COMPAT_SCHEMA_UNLOADABLE', 3, [ref])
  }
  if (!names.includes(`${prefix}index.ts`)) throw new CompatError('COMPAT_SCHEMA_UNLOADABLE', 3, [ref])
  const directory = await mkdtemp(join(tmpdir(), 'taiji-compat-'))
  const root = fileURLToPath(new URL('../../', import.meta.url))
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  await put(directory, 'package.json', '{"type":"module"}\n')
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.ts')) continue
    const source = git(['show', `${commit}:${name}`])
    await put(directory, name, name === `${prefix}index.ts` ? source.replace(/(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g, (_, before, target, after) => `${before}${target}.ts${after}`) : source)
  }
  const realDirectory = await realpath(directory)
  temporaryTrees.set(ref, realDirectory)
  return realDirectory
}

async function loadDirectory(tree) {
  // 目录形态两种输入都合法：仓库根（含 packages/extension-protocol/src/contracts）与
  // 契约目录本身（docs 的 `faces --tree <contracts dir>` / `selftest --contracts <dir>`）。
  // 旧实现只认前者，传真实契约目录会拼出 `<dir>/packages/...` 必 ENOENT（G3-C7-7）。
  const direct = resolve(tree, 'index.ts')
  const contracts = existsSync(direct) ? resolve(tree) : resolve(tree, CONTRACTS_PATH)
  const files = await sourceFiles(contracts)
  if (!files.some((file) => file.endsWith('/index.ts'))) throw new Error('index missing')
  const module = await tsImport(pathToFileURL(join(contracts, 'index.ts')).href, import.meta.url)
  if (!isRecord(module.CONTRACTS)) throw new Error('CONTRACTS invalid')
  return module
}

function buildFaces(module) {
  return Object.keys(module.CONTRACTS).sort().map((id) => {
    const contract = module.CONTRACTS[id]
    if (!isRecord(contract) || contract.id !== id || typeof contract.customType !== 'string' || !isRecord(contract.producerSchema) || !isRecord(contract.schema)) {
      throw new Error(`invalid contract ${id}`)
    }
    if (contract.payload !== undefined && contract.payload !== 'details' && contract.payload !== 'data') throw new Error(`invalid payload ${id}`)
    if (contract.stripUnknown !== undefined && typeof contract.stripUnknown !== 'boolean') throw new Error(`invalid stripUnknown ${id}`)
    const stripUnknown = contract.stripUnknown === true
    return {
      id,
      payload: contract.payload ?? 'details',
      stripUnknown,
      producerSchema: contract.producerSchema,
      schema: contract.schema,
      fromHash: producerHash(contract.producerSchema, stripUnknown),
      toHash: consumerHash(contract.schema, stripUnknown),
    }
  })
}

export async function loadTree(input) {
  const gitRef = isGitRef(input)
  let tree
  try {
    tree = gitRef ? await exportContracts(input) : resolve(input)
    const module = await loadDirectory(tree)
    return { tree, gitRef, ref: gitRef ? input : undefined, faces: buildFaces(module), contracts: module.CONTRACTS, toContractFileName: module.toContractFileName }
  } catch (error) {
    if (error instanceof CompatError) throw error
    throw new CompatError('COMPAT_SCHEMA_UNLOADABLE', 3, [error instanceof Error ? error.stack : String(error)])
  }
}

export function safeContractName(id) {
  return id.split('/').map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '__')).join('/')
}

function unregisteredFromSources(ids, sources) {
  const missing = new Set()
  for (const [file, source] of sources) {
    if (file.includes('/__tests__/') || file.endsWith('.test.ts')) continue
    for (const match of source.matchAll(/(?:customType\s*:\s*|appendEntry\(\s*)['"]([^'"]+)['"]/g)) {
      if (!ids.has(match[1])) missing.add(`${match[1]} -> ${CONTRACTS_PATH}/${safeContractName(match[1])}.ts`)
    }
  }
  return [...missing].sort()
}

export async function assertNoUnregisteredFaces(treeInput) {
  const tree = await loadTree(treeInput)
  const ids = new Set(tree.faces.map((face) => face.id))
  const sources = []
  if (tree.gitRef) {
    const commit = resolveCommit(tree.ref)
    const names = git(['ls-tree', '-r', '--name-only', commit, '--', 'extensions', 'packages', 'apps']).split('\n')
    for (const file of names.filter((name) => /\.ts$/.test(name) && !name.includes('/__tests__/') && !name.endsWith('.test.ts'))) {
      sources.push([file, git(['show', `${commit}:${file}`])])
    }
  } else {
    for (const root of ['extensions', 'packages', 'apps']) {
      let files
      try {
        files = await sourceFiles(join(tree.tree, root))
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      for (const file of files) sources.push([file, await readFile(file, 'utf8')])
    }
  }
  const missing = unregisteredFromSources(ids, sources)
  if (missing.length > 0) throw new CompatError('COMPAT_NO_SCHEMA', 1, missing)
  return tree
}

export async function changedSchemaPaths(base, head = 'HEAD') {
  const output = git(['diff', '--name-only', `${base}...${head}`, '--', CONTRACTS_PATH])
  return output.split('\n').filter(Boolean)
}

export function faceTable(tree) {
  return {
    canonicalVersion: CANONICAL_VERSION,
    faces: tree.faces.map(({ id, payload, fromHash }) => ({ id, payload, sha1: fromHash })),
  }
}

export async function cleanupTemporaryTrees() {
  await Promise.all([...temporaryTrees.values()].map((directory) => rm(directory, { recursive: true, force: true })))
  temporaryTrees.clear()
}

export { assertCleanSchema, git }
