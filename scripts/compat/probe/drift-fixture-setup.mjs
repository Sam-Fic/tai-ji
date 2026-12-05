import { execFileSync } from 'node:child_process'
import { writeTree } from '../fixture-lib.mjs'

const root = process.argv[2]
if (!root) throw new Error('usage: drift-fixture-setup.mjs <dir>')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
git('init', '-q')
git('config', 'user.email', 'compat@example.invalid')
git('config', 'user.name', 'Compat Fixture')
const schema = (value) => ({ status: { type: 'string', const: value } })
const contract = (value) => ({ id: 'sample', name: 'Sample', producer: `Type.Object(${JSON.stringify(schema(value))}, { required: ['status'], additionalProperties: false })`, consumer: `Type.Object(${JSON.stringify(schema(value))}, { required: ['status'], additionalProperties: false })` })
await writeTree(root, [contract('open')])
git('add', '-A')
git('commit', '-q', '-m', 'old schema')
git('tag', 'v0.14.0')
await writeTree(root, [contract('done')])
git('add', '-A')
git('commit', '-q', '-m', 'new schema')
git('tag', 'v0.14.1', 'HEAD~1')
