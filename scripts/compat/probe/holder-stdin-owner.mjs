import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { join } from 'node:path'
import { Rpc, alive, cleanup, fixtures, kill, onceLine, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-stdin-')
const main = await startMain(dir)
const info = await main.info
const runtimeFrames = []
const frameWaiters = []
let runtime
let watcher
try {
  runtime = spawn(process.execPath, [join(fixtures, 'runtime-sim.mjs'), info.socket, 'runtime-1'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = readline.createInterface({ input: runtime.stdout })
  lines.on('line', line => {
    if (!line.startsWith('frame ')) return
    const frame = JSON.parse(line.slice('frame '.length))
    const index = frameWaiters.findIndex(w => w.predicate(frame))
    if (index >= 0) frameWaiters.splice(index, 1)[0].resolve(frame)
    else runtimeFrames.push(frame)
  })
  const nextFrame = predicate => {
    const index = runtimeFrames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(runtimeFrames.splice(index, 1)[0])
    return new Promise(resolve => frameWaiters.push({ predicate, resolve }))
  }
  await onceLine(runtime.stdout)
  runtime.stdin.write(`${JSON.stringify(spawnRequest('stdin-owner'))}\n`)
  const pi = await nextFrame(frame => frame.type === 'spawned')
  runtime.stdin.write(`${JSON.stringify({ type: 'resume', instanceId: pi.instanceId })}\n`)
  runtime.stdin.write(`${JSON.stringify({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'echo', value: 'before' })}\n` })}\n`)
  await nextFrame(frame => frame.type === 'frames' && frame.lines.join('').includes('before'))

  watcher = await new Rpc(info.socket).connect()
  await watcher.hello('runtime-watcher')
  kill(runtime.pid)
  await watcher.next(frame => frame.type === 'detached' && frame.instanceId === pi.instanceId)
  console.log(`pi-alive-after-runtime-kill=${alive(pi.pid) ? 1 : 0}`)

  const replay = await watcher.request({ type: 'resume', instanceId: pi.instanceId })
  if (replay.type === 'frames') watcher.send({ type: 'ack', instanceId: pi.instanceId, offset: replay.to })
  watcher.send({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'echo', value: 'after' })}\n` })
  const echo = await watcher.next(frame => frame.type === 'frames' && frame.lines.join('').includes('after'))
  console.log(`echo-after-resume=${echo.lines.join('').includes('"after"') ? 'ok' : 'failed'}`)
  if (!alive(pi.pid) || !echo.lines.join('').includes('"after"')) process.exitCode = 1
} finally {
  watcher?.close()
  if (runtime) kill(runtime.pid)
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
