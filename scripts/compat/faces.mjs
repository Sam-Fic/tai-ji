import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { tsImport } from 'tsx/esm/api'

import { sha1 } from './canonical.mjs'

export class CompatError extends Error {
  constructor(code, exitCode = 3, details = []) {
    super(code)
    this.code = code
    this.exitCode = exitCode
    this.details = details
  }
}

const CONTRACTS_PATH = 'packages/extension-protocol/src/contracts'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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

export async function loadTree(input) {
  const tree = resolve(input)
  let contracts
  try {
    contracts = resolve(tree, CONTRACTS_PATH)
    const files = await sourceFiles(contracts)
    if (!files.some((file) => file.endsWith('/index.ts'))) throw new Error('index missing')
    const module = await tsImport(pathToFileURL(join(contracts, 'index.ts')).href, import.meta.url)
    if (!isRecord(module.CONTRACTS)) throw new Error('CONTRACTS invalid')
    const ids = Object.keys(module.CONTRACTS).sort()
    const schemaFiles = files.filter((file) => !file.endsWith('/index.ts') && !file.endsWith('/assert.ts') && !file.endsWith('.test.ts'))
    const expectedFiles = ids.map((id) => `${id}.ts`).sort()
    const actualFiles = schemaFiles.map((file) => file.slice(contracts.length + 1)).sort()
    if (JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles)) throw new Error('index/files mismatch')
    const faces = ids.map((id) => {
      const contract = module.CONTRACTS[id]
      if (!isRecord(contract) || contract.id !== id || typeof contract.customType !== 'string' || !isRecord(contract.schema)) {
        throw new Error(`invalid contract ${id}`)
      }
      if (contract.payload !== undefined && contract.payload !== 'details' && contract.payload !== 'data') {
        throw new Error(`invalid payload ${id}`)
      }
      if (contract.stripUnknown !== undefined && typeof contract.stripUnknown !== 'boolean') {
        throw new Error(`invalid stripUnknown ${id}`)
      }
      return {
        id,
        payload: contract.payload ?? 'details',
        stripUnknown: contract.stripUnknown === true,
        schema: contract.schema,
        sha1: sha1({ schema: contract.schema, stripUnknown: contract.stripUnknown === true }),
      }
    })
    return { tree, faces, contracts }
  } catch (error) {
    if (error instanceof CompatError) throw error
    throw new CompatError('COMPAT_SCHEMA_UNLOADABLE', 3, [error instanceof Error ? error.message : String(error)])
  }
}

export async function assertNoUnregisteredFaces(tree) {
  const ids = new Set((await loadTree(tree)).faces.map((face) => face.id))
  const missing = new Set()
  const roots = ['extensions', 'packages', 'apps']
  for (const root of roots) {
    let files
    try {
      const directory = join(tree, root)
      files = (await sourceFiles(directory)).filter((file) => !file.includes('/__tests__/') && !file.endsWith('.test.ts'))
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    for (const file of files) {
      const source = await readFile(file, 'utf8')
      for (const match of source.matchAll(/(?:customType\s*:\s*|appendEntry\(\s*)['"]([^'"]+)['"]/g)) {
        if (!ids.has(match[1])) missing.add(`${match[1]} -> ${CONTRACTS_PATH}/${match[1]}.ts`)
      }
    }
  }
  if (missing.size > 0) {
    throw new CompatError('COMPAT_NO_SCHEMA', 1, [...missing].sort())
  }
}

export function faceTable(tree) {
  return {
    canonicalVersion: 1,
    faces: tree.faces.map(({ id, payload, sha1 }) => ({ id, payload, sha1 })),
  }
}
