import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { Rpc, cleanup, fixtures, kill, onceLine, spawnRequest, startMain, tempDir, waitFileMatch } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-socket-fatal-')
const main = await startMain(dir)
const info = await main.info
let rpc
try {
  rpc = await new Rpc(info.socket).connect()
  await rpc.hello('runtime-fatal')
  await rpc.request({ ...spawnRequest('fatal'), env: { HOLDER_PROBE_EOF_MARKER: `${dir}/pi-eof` } })
  const runtime = spawn(process.execPath, [join(fixtures, 'runtime-sim.mjs'), info.socket, 'runtime-fatal'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await onceLine(runtime.stdout)
  kill(info.holderPid)
  await rpc.closed
  await waitFileMatch(`${dir}/pi-eof`, text => text.includes('exit'))
  const [code] = await Promise.race([runtime.exitCode !== null ? Promise.resolve([runtime.exitCode]) : new Promise(resolve => runtime.once('exit', c => resolve([c]))), main.exited.then(() => [null])])
  console.log(`runtime-exit-on-holder-death=${code === 1 ? 1 : 0}`)
  console.log('pi-eof-exit=1')
  if (code !== 1) process.exitCode = 1

  const second = await startMain(dir)
  const next = await second.info
  rmSync(next.socket, { force: true })
  const unavailable = spawn(process.execPath, [join(fixtures, 'runtime-sim.mjs'), next.socket, 'runtime-unavailable'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const line = await onceLine(unavailable.stdout)
  console.log(line.split(' ')[0])
  if (!line.startsWith('HOLDER_SOCKET_UNAVAILABLE')) process.exitCode = 1
  unavailable.kill('SIGKILL')
  kill(next.holderPid)
  kill(second.child.pid)
  await second.exited
} finally {
  rpc?.close()
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
