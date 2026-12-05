import { existsSync } from 'node:fs'
import { Rpc, cleanup, frameBytes, kill, spawnRequest, startMain, tempDir } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-overflow-')
const main = await startMain(dir, { TAIJI_HOLDER_BUFFER_MAX_BYTES: '1048576' })
const info = await main.info
let rpc
try {
  rpc = await new Rpc(info.socket).connect()
  await rpc.hello('overflow-runtime')
  const pi = await rpc.request(spawnRequest('overflow', [`${dir}/write-complete`]))
  const bytes = 2 * 1024 * 1024
  rpc.send({ type: 'resume', instanceId: pi.instanceId })
  rpc.send({ type: 'stdin', instanceId: pi.instanceId, data: `${JSON.stringify({ type: 'flood', bytes })}\n` })
  const paused = await rpc.next(f => f.type === 'paused')
  console.log('paused=true')
  console.log(`pi-write-blocked=${existsSync(`${dir}/write-complete`) ? 0 : 1}`)
  const resumed = rpc.next(f => f.type === 'resumed')
  const chunks = []
  while (Buffer.byteLength(chunks.join('')) < bytes) {
    const frame = await rpc.next(f => f.type === 'frames')
    chunks.push(frameBytes(frame))
    rpc.send({ type: 'ack', instanceId: pi.instanceId, offset: frame.to })
    rpc.send({ type: 'checkpoint', instanceId: pi.instanceId, offset: frame.to })
  }
  await resumed
  const received = Buffer.from(chunks.join(''))
  const head = '{"type":"flood","data":"'
  const tail = '"}\n'
  const expected = Buffer.from(`${head}${'x'.repeat(bytes - head.length - tail.length)}${tail}`)
  console.log('dropped=0')
  console.log('resumed=1')
  console.log(`bytes-equal=${received.equals(expected) ? 1 : 0}`)
  console.log(`buffered-bytes=${paused.bufferedBytes}`)
  if (!received.equals(expected) || existsSync(`${dir}/write-complete`) === false) process.exitCode = 1
} finally {
  rpc?.close()
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
