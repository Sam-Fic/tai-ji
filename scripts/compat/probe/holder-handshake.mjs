import { spawn, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { Rpc, cleanup, fixtures, kill, onceLine, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-handshake-')
const main = await startMain(dir)
const info = await main.info
let first
let runtime
try {
  runtime = spawn(process.execPath, [join(fixtures, 'runtime-sim.mjs'), info.socket, 'runtime-new'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await onceLine(runtime.stdout)
  first = await new Rpc(info.socket).connect()
  await first.hello('runtime-old')
  const a = await first.request({ ...spawnRequest('a'), sessionLogPath: `${dir}/a.jsonl` })
  const b = await first.request({ ...spawnRequest('b'), sessionLogPath: `${dir}/b.jsonl` })
  first.send({ type: 'resume', instanceId: a.instanceId })
  first.send({ type: 'stdin', instanceId: a.instanceId, data: `${JSON.stringify({ type: 'echo', value: 'checkpoint' })}\n` })
  const initial = await first.next(f => f.type === 'frames' && f.instanceId === a.instanceId)
  first.send({ type: 'ack', instanceId: a.instanceId, offset: initial.to })
  first.send({ type: 'checkpoint', instanceId: a.instanceId, offset: initial.to })
  first.send({ type: 'stdin', instanceId: a.instanceId, data: `${JSON.stringify({ type: 'emit', count: 3 })}\n` })
  first.close()
  first = undefined
  const second = await new Rpc(info.socket).connect()
  const hello = await second.hello('runtime-new')
  await second.hello('runtime-new-barrier')
  second.send({ type: 'resume', instanceId: a.instanceId })
  let replay = await second.next(frame => frame.type === 'frames' || frame.type === 'detached' || frame.type === 'error')
  while (replay.type !== 'frames') {
    if (replay.type === 'error') throw new Error(replay.message)
    replay = await second.next(frame => frame.type === 'frames' || frame.type === 'detached' || frame.type === 'error')
  }
  second.send({ type: 'ack', instanceId: a.instanceId, offset: replay.to })
  second.close()
  let fdOutput = ''
  try { fdOutput = execFileSync('lsof', ['-p', String(runtime.pid)], { encoding: 'utf8' }) } catch { /* 进程刚退出 */ }
  const required = ['holderPid', 'state', 'instances', 'instanceId', 'sessionId', 'pid', 'spawnedAt', 'checkpoint', 'head', 'paused', 'attached']
  const shapeOk = required.every(key => JSON.stringify(hello).includes(`"${key}"`))
  console.log('hello-ok')
  console.log(`instances=${hello.instances.length}`)
  console.log(`replayed-from-checkpoint=${replay.from === initial.to ? 'ok' : 'failed'}`)
  console.log(`runtime-holds-pi-fd=${/pi-sim|a\.jsonl|b\.jsonl/.test(fdOutput) ? 1 : 0}`)
  if (hello.instances.length !== 2 || !shapeOk || replay.from !== initial.to || /pi-sim|a\.jsonl|b\.jsonl/.test(fdOutput)) process.exitCode = 1
} finally {
  first?.close()
  if (runtime) kill(runtime.pid)
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
