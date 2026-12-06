import { readFileSync, writeFileSync } from 'node:fs'
import { Rpc, cleanup, kill, readJson, startMain, tempDir } from '../fixtures/holder/lib.mjs'
import { disposeStale } from '../fixtures/holder/startup-disposition.mjs'

const dir = tempDir('holder-ferry-guard-')
const main = await startMain(dir)
const info = await main.info
let rpc
try {
  rpc = await new Rpc(info.socket).connect()
  await rpc.hello('runtime-guard')
  const rejected = await rpc.request({ type: 'enter-ferry', appVersion: '2.0.0' })
  const hello = await rpc.hello('runtime-guard')
  console.log(rejected.code)
  console.log(`holder-state=${hello.state}`)
  const forged = { ...readJson(info.pidFile), mode: 'ferry' }
  writeFileSync(info.pidFile, JSON.stringify(forged))
  console.log(readFileSync(info.pidFile, 'utf8').includes('ferry') ? 'forged-pidfile-written=1' : 'forged-pidfile-written=0')
  const disposition = await disposeStale(info)
  console.log(`forged-pidfile-disposition=${disposition}`)
  if (rejected.code !== 'HOLDER_UNKNOWN_FRAME' || hello.state !== 'normal' || !disposition.startsWith('stale-kill')) process.exitCode = 1
} finally {
  rpc?.close()
  kill(info.holderPid)
  kill(main.child.pid)
  await main.exited
  cleanup(dir)
}
