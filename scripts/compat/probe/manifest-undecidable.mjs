import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, runJudge } from './probe-lib.mjs'

const root = await mkdtemp(join(tmpdir(), 'compat-undecidable-'))
try {
const { spawnSync } = await import('node:child_process')
const fixture = new URL('./chain-fixture-setup.mjs', import.meta.url)
const created = spawnSync(process.execPath, [fixture.pathname, root, 'undecidable'], { encoding: 'utf8' })
assert(created.status === 0, created.stderr)
const path = join(root, 'releases/v0.14.1/manifest.json')
const before = await readFile(path, 'utf8')
const result = runJudge(['manifest', '--manifest', path, '--to', 'v0.14.1', '--json'], root)
assert(result.code === 3, result.stdout + result.stderr)
assert(result.stdout.includes('COMPAT_UNDECIDABLE'), result.stdout)
assert((await readFile(path, 'utf8')) === before, 'manifest changed')
console.log('COMPAT_UNDECIDABLE')
console.log('manifest-unchanged')
} finally {
  await rm(root, { recursive: true, force: true })
}
