import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { Rpc, alive, cleanup, fixtures, kill, onceLine, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-topology-')
const main = await startMain(dir)
const info = await main.info
let rpc
let runtime
try {
  runtime = spawn(process.execPath, [join(fixtures, 'runtime-sim.mjs'), info.socket, 'topology-runtime'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await onceLine(runtime.stdout)
  const runtimePid = runtime.pid
  rpc = await new Rpc(info.socket).connect()
  await rpc.hello('topology-runtime')
  const a = await rpc.request(spawnRequest('a'))
  const b = await rpc.request(spawnRequest('b'))
  const ppid = pid => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
  const piPids = [a.pid, b.pid]
  const ok = piPids.every(pid => ppid(pid) === info.holderPid && ppid(pid) !== runtimePid)
  const queue = [runtimePid]
  const tree = []
  while (queue.length) {
    let children = []
    try { children = execFileSync('pgrep', ['-P', String(queue.shift())], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number) } catch { /* 无子进程 */ }
    tree.push(...children)
    queue.push(...children)
  }
  console.log(`pi-ppid=holder=${ok ? 1 : 0}`)
  console.log(`pi-count=${piPids.length}`)
  console.log(`runtime-tree-has-pi=${piPids.some(pid => tree.includes(pid)) ? 1 : 0}`)
  if (!ok || piPids.length !== 2 || tree.some(pid => piPids.includes(pid))) process.exitCode = 1
} finally {
  rpc?.close()
  if (runtime) kill(runtime.pid)
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
