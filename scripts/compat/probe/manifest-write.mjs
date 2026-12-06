import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, readJson, runJudge } from './probe-lib.mjs'

const root = await mkdtemp(join(tmpdir(), 'compat-write-'))
try {
  const fixture = new URL('./chain-fixture-setup.mjs', import.meta.url)
  const setup = spawnSync(process.execPath, [fixture.pathname, root, 'write'], { encoding: 'utf8' })
  assert(setup.status === 0, setup.stderr)
  const path = join(root, 'releases/v0.14.1/manifest.json')
  const result = runJudge(['manifest', '--manifest', path, '--to', 'v0.14.1', '--json'], root)
  assert(result.code === 0, result.stdout + result.stderr)
  const document = await readJson(path)
  assert(document.compat.entries.length === 3, 'expected three entries')
  assert(document.compat.entries.some((entry) => entry.decision === 'compatible'), 'missing compatible')
  assert(document.compat.entries.some((entry) => entry.decision === 'incompatible'), 'missing incompatible')
  for (const entry of document.compat.entries) {
    assert(entry.faces.every((face) => face.fromHash && face.toHash), 'missing face hashes')
    assert(entry.chain.every((link) => link.source === 'computed'), 'missing computed chain')
  }
  console.log(JSON.stringify(document.compat))
} finally {
  await rm(root, { recursive: true, force: true })
}
