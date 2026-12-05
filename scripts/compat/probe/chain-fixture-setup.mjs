import { execFileSync } from 'node:child_process'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { CONTRACTS_DIR, put, writeTree } from '../fixture-lib.mjs'

const root = process.argv[2]
const mode = process.argv[3]
if (!root || !mode) throw new Error('usage: chain-fixture-setup.mjs <dir> <mode>')
for (const entry of await readdir(root)) {
  if (!entry.startsWith('releases')) await rm(join(root, entry), { recursive: true, force: true })
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
git('init', '-q')
git('config', 'user.email', 'compat@example.invalid')
git('config', 'user.name', 'Compat Fixture')
const base = { status: { type: 'string', anyOf: ['open', 'done', 'failed'].map((value) => ({ type: 'string', const: value })) } }
const narrow = { status: { type: 'string', anyOf: ['open', 'done'].map((value) => ({ type: 'string', const: value })) } }
const contract = (schema, extra = {}) => ({ id: 'sample', name: 'Sample', producer: `Type.Object(${JSON.stringify(schema)}, { required: ['status'], additionalProperties: false })`, consumer: `Type.Object(${JSON.stringify(schema)}, { required: ['status'], additionalProperties: false })`, ...extra })

async function commit(tag, schema, options = {}) {
  if (options.removeTree) await rm(join(root, CONTRACTS_DIR), { recursive: true, force: true })
  else {
    const contracts = [contract(schema)]
    if (schema.cost) contracts[0].producer = `Type.Object(${JSON.stringify(schema)}, { required: ['status'], additionalProperties: false })`
    if (options.consumer) contracts[0].consumer = `Type.Object(${JSON.stringify(options.consumer)}, { required: ['status'], additionalProperties: false })`
    if (options.producer) contracts[0].producer = `Type.Object(${JSON.stringify(options.producer)}, { required: ['status'], additionalProperties: false })`
    await writeTree(root, contracts)
  }
  if (options.noSchema) await put(root, 'packages/producer.ts', "export const event = { customType: 'unregistered' }\n")
  git('add', '-A')
  git('commit', '-q', '--allow-empty', '-m', `fixture ${tag}`)
  git('tag', tag)
  return git('rev-parse', 'HEAD')
}

const firstCommit = await commit('v0.13.0', base)
if (mode === 'missing-tag') await commit('v0.13.7', base, { removeTree: true })
else await commit('v0.13.6', mode === 'missing-tree' ? base : { ...base, cost: { type: 'number' } }, mode === 'missing-tree' ? { removeTree: true } : mode === 'all-links-git-only' ? { producer: base } : {})
await commit('v0.14.0', base, mode === 'middle-incompatible' || mode === 'write' ? { consumer: narrow } : {})
const finalCommit = await commit('v0.14.1', base, {
  consumer: mode === 'undecidable' ? { status: { type: 'string', pattern: '^open$' } } : mode === 'no-schema' ? narrow : base,
  noSchema: mode === 'no-schema',
})

async function anchor(directory, tag, commitSha) {
  await mkdir(join(root, directory, tag), { recursive: true })
  await writeFile(join(root, directory, tag, 'manifest.json'), `${JSON.stringify({ version: tag.slice(1), commit: commitSha }, null, 2)}\n`)
}
if (mode === 'missing-tag') {
  await mkdir(join(root, 'releases-missing-tag/v0.13.6'), { recursive: true })
  await writeFile(join(root, 'releases-missing-tag/v0.13.6/manifest.json'), '{"version":"0.13.6"}\n')
  await anchor('releases-missing-tag', 'v0.14.1', finalCommit)
}
if (mode === 'missing-tree' || mode === 'missing-tag') await anchor('releases-missing-tree', 'v0.14.1', finalCommit)
if (['all-links-git-only', 'middle-incompatible', 'write', 'undecidable', 'no-schema'].includes(mode)) await anchor('releases', 'v0.14.1', finalCommit)
if (mode === 'all-links-git-only') await anchor('releases', 'v0.13.0', firstCommit)
if (mode === 'anchor-tampered') {
  await anchor('releases-anchor', 'v0.13.6', '0'.repeat(40))
  await anchor('releases-anchor', 'v0.14.1', finalCommit)
}
