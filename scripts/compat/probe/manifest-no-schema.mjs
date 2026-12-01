import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, runJudge } from './probe-lib.mjs'

const root = await mkdtemp(join(tmpdir(), 'compat-no-schema-'))
try {
  const fixture = new URL('./chain-fixture-setup.mjs', import.meta.url)
  const setup = spawnSync(process.execPath, [fixture.pathname, root, 'no-schema'], { encoding: 'utf8' })
  assert(setup.status === 0, setup.stderr)
  const path = join(root, 'releases/v0.14.1/manifest.json')
  const before = await readFile(path, 'utf8')
  const result = runJudge(['manifest', '--manifest', path, '--to', 'v0.14.1', '--json'], root)
  assert(result.code === 1, result.stdout + result.stderr)
  assert(result.stdout.includes('COMPAT_NO_SCHEMA'), result.stdout)
  assert((await readFile(path, 'utf8')) === before, 'manifest changed')
  console.log('COMPAT_NO_SCHEMA')
  console.log('manifest-unchanged')
} finally {
  await rm(root, { recursive: true, force: true })
}
