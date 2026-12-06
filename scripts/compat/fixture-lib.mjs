import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const CONTRACTS_DIR = 'packages/extension-protocol/src/contracts'

export function contractSource({ id = 'sample', producer, consumer, stripUnknown = false, name = 'Sample' }) {
  return `import { Type } from "typebox"

export const ${name}ProducerSchema = ${producer}
export const ${name}Schema = ${consumer}
export const ${name}Contract = {
  id: ${JSON.stringify(id)},
  customType: ${JSON.stringify(id)},
  payload: "details",
  stripUnknown: ${stripUnknown},
  producerSchema: ${name}ProducerSchema,
  schema: ${name}Schema,
}
`
}

export function indexSource(contracts) {
  const imports = contracts.map(({ id, name }, index) => `import { ${name}Contract as Contract${index + 1} } from ${JSON.stringify(`./${id.replace(/[^A-Za-z0-9._-]/g, '__')}`)}`).join('\n')
  const entries = contracts.map(({ id }, index) => `  ${JSON.stringify(id)}: Contract${index + 1},`).join('\n')
  return `${imports}

export function toContractFileName(customType: string): string {
  return customType.split('/').map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '__')).join('/') + '.ts'
}

export const CONTRACTS = {
${entries}
}
`
}

export async function put(root, relative, content) {
  const target = join(root, relative)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
}

export async function writeTree(root, contracts, extra = {}) {
  await put(root, 'package.json', `${JSON.stringify({ name: 'compat-fixture', private: true, type: 'module' }, null, 2)}\n`)
  for (const contract of contracts) {
    await put(root, `${CONTRACTS_DIR}/${contract.id.replace(/[^A-Za-z0-9._-]/g, '__')}.ts`, contractSource(contract))
  }
  await put(root, `${CONTRACTS_DIR}/index.ts`, indexSource(contracts))
  for (const [path, content] of Object.entries(extra)) await put(root, path, content)
}
