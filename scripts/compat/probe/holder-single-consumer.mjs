import { Rpc, cleanup, kill, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-consumer-')
const main = await startMain(dir)
const info = await main.info
let first
let second
try {
  first = await new Rpc(info.socket).connect()
  await first.hello('runtime-first')
  const pi = await first.request(spawnRequest('consumer'))
  first.send({ type: 'resume', instanceId: pi.instanceId })
  await first.hello('runtime-first-barrier')
  second = await new Rpc(info.socket).connect()
  await second.hello('runtime-second')
  const busy = await second.request({ type: 'resume', instanceId: pi.instanceId })
  console.log(busy.code)
  first.send({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'emit', count: 5 })}\n` })
  const frames = []
  let count = 0
  while (count < 5) {
    const frame = await first.next(f => f.type === 'frames')
    frames.push(frame.lines.join(''))
    count += frame.lines.filter(Boolean).length
    first.send({ type: 'ack', instanceId: pi.instanceId, offset: frame.to })
  }
  console.log(`first-consumer-frames=${frames.join('').includes('"seq":5') ? 'continuous' : 'broken'}`)
  if (busy.code !== 'HOLDER_INSTANCE_BUSY' || !frames.join('').includes('"seq":5')) process.exitCode = 1
} finally {
  first?.close()
  second?.close()
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
