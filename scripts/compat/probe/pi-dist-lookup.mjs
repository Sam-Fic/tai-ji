import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPiExecutable } from '../../../packages/runtime/src/infra/pi/find-pi-executable.ts'
import { PI_VERSION } from '../../../packages/shared/src/pi-distribution.ts'
const dataDir = mkdtempSync(join(tmpdir(), 'pd-lookup-'))
const oldData = process.env.TAIJI_AGENT_DATA_DIR
const oldPackaged = process.env.TAIJI_AGENT_PACKAGED
const oldPath = process.env.PATH
try {
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  process.env.TAIJI_AGENT_PACKAGED = '1'
  const binary = process.platform === 'win32' ? 'pi-windows-arm64.exe' : 'pi-darwin-arm64'
  const cached = join(dataDir, 'runtime-cache', `pi-${PI_VERSION}`, binary)
  mkdirSync(join(dataDir, 'runtime-cache', `pi-${PI_VERSION}`), { recursive: true })
  writeFileSync(cached, 'fixture')
  assert.equal(findPiExecutable(process.cwd()), cached)
  console.log('resolved=runtime-cache')
  rmSync(cached)
  const binDir = join(dataDir, 'bin')
  mkdirSync(binDir)
  writeFileSync(join(binDir, 'pi'), 'fixture', { mode: 0o755 })
  writeFileSync(join(binDir, 'which'), '#!/bin/sh\ncommand -v "$1"\n', { mode: 0o755 })
  process.env.PATH = `${binDir}:/usr/bin:/bin`
  assert.equal(findPiExecutable(process.cwd()), join(binDir, 'pi'))
  console.log('fallback=path')
  rmSync(join(binDir, 'pi'))
  assert.throws(() => findPiExecutable(process.cwd()), (error) => /runtime-cache/.test(error.message) && /PATH/.test(error.message))
  console.log('explicit-error-when-missing=1')
  void existsSync
} finally {
  if (oldData === undefined) delete process.env.TAIJI_AGENT_DATA_DIR; else process.env.TAIJI_AGENT_DATA_DIR = oldData
  if (oldPackaged === undefined) delete process.env.TAIJI_AGENT_PACKAGED; else process.env.TAIJI_AGENT_PACKAGED = oldPackaged
  process.env.PATH = oldPath
  rmSync(dataDir, { recursive: true, force: true })
}
