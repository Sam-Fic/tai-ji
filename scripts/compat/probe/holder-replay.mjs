import { Rpc, cleanup, kill, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-replay-')
const main = await startMain(dir)
const info = await main.info
let rpc
try {
  rpc = await new Rpc(info.socket).connect()
  await rpc.hello('replay-runtime')
  const pi = await rpc.request(spawnRequest('replay', ['marker']))
  const sessionLog = `${dir}/session.jsonl`
  // spawn 的 sessionLogPath 由请求给定；另一个实例用于 live 衔接。
  rpc.send({ type: 'resume', instanceId: pi.instanceId })
  rpc.send({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'emit', count: 200 })}\n` })
  const seqs = []
  let delivered = 0
  while (seqs.length < 200) {
    const frame = await rpc.next(f => f.type === 'frames')
    for (const line of frame.lines.filter(Boolean)) seqs.push(JSON.parse(line).seq)
    delivered = frame.to
    rpc.send({ type: 'ack', instanceId: pi.instanceId, offset: frame.to })
    rpc.send({ type: 'checkpoint', instanceId: pi.instanceId, offset: frame.to })
  }
  rpc.send({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'echo', value: 'live' })}\n` })
  const live = await rpc.next(f => f.type === 'frames' && f.lines.join('').includes('live'))
  rpc.send({ type: 'ack', instanceId: pi.instanceId, offset: live.to })
  const inOrder = seqs.every((seq, index) => seq === index + 1)
  const duplicates = seqs.length - new Set(seqs).size
  console.log(`frames=${seqs.length}`)
  console.log(`in-order=${inOrder ? 1 : 0}`)
  console.log(`duplicates=${duplicates}`)
  console.log(`live-after-replay=${live.lines.join('').includes('live') ? 'ok' : 'failed'}`)
  console.log(`session-log-fixture=${sessionLog}`)
  if (seqs.length !== 200 || !inOrder || duplicates !== 0) process.exitCode = 1
} finally {
  rpc?.close()
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
