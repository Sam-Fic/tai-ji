import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'holder-fd3-counterexample-'))
const fixture = join(dir, 'fixture.sh')
const childPidFile = join(dir, 'child.pid')
writeFileSync(fixture, '#!/bin/bash\nsleep 300 &\necho $! > "$1"\nexit 0\n')
let holder
let holderExited
let updater
try {
  holder = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write("eof\\n"); process.exit(0) })'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  holderExited = new Promise(resolve => holder.once('exit', resolve))
  let holderOutput = ''
  holder.stdout.on('data', chunk => { holderOutput += chunk.toString() })

  updater = spawn('bash', [fixture, childPidFile], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', holder.stdin._handle.fd],
  })
  holder.stdin.destroy()
  const updaterExited = new Promise(resolve => updater.once('exit', resolve))
  await updaterExited
  await new Promise(resolve => setImmediate(resolve))
  const eofAbsent = !holderOutput.includes('eof') && holder.exitCode === null
  console.log(`counterexample-eof-absent=${eofAbsent ? 1 : 0}`)
  assert(eofAbsent, 'background child must keep the inherited writer open after updater exit')
} finally {
  if (updater && updater.exitCode === null) updater.kill('SIGKILL')
  try {
    const pid = Number(readFileSync(childPidFile, 'utf8'))
    process.kill(pid, 'SIGKILL')
  } catch { /* fixture 未写出 PID 时无需清理 */ }
  if (holder) {
    await holderExited
  }
  rmSync(dir, { recursive: true, force: true })
}
