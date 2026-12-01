import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFileMatch } from './lib.mjs'

const [bundle, dir] = process.argv.slice(2)
mkdirSync(join(dir, 'run'), { recursive: true })
const socket = join(dir, 'run', 'pi-holder.sock')
const pidFile = join(dir, 'run', 'pi-holder.json')
const holder = spawn(process.execPath, [bundle, '--socket', socket, '--pid-file', pidFile, '--data-dir', dir], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, TAIJI_APP_VERSION: process.env.TAIJI_APP_VERSION ?? '1.0.0' },
})
holder.stderr.pipe(process.stderr)
holder.stdout.pipe(process.stdout)
process.stdin.pipe(holder.stdin)
writeFileSync(join(dir, 'holder.pid'), String(holder.pid))
await waitFileMatch(pidFile, text => {
  try { return JSON.parse(text).holderPid === holder.pid } catch { return false }
})
process.stdout.write(`${JSON.stringify({ mainPid: process.pid, holderPid: holder.pid, socket, pidFile, dir })}\n`)
