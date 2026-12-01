import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { alive, cleanup, kill, startMain, tempDir, waitEvent } from '../fixtures/holder/lib.mjs'

const dir = tempDir('holder-stale-')
const holderDir = join(dir, 'pi-holder')
mkdirSync(holderDir, { recursive: true })
const holderEntry = join(holderDir, 'index.cjs')
const socketPath = join(dir, 'run', 'holder.sock')
const pidFile = join(dir, 'run', 'pi-holder.json')
mkdirSync(dirname(socketPath), { recursive: true })
const staleSource = `
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { writeFileSync } = require('node:fs')
process.on('SIGTERM', () => {})
process.stdin.resume()
const pi = spawn(process.execPath, [${JSON.stringify(join(dir, 'pi-sim.mjs'))}, '--ignore-term'], { stdio: ['pipe', 'pipe', 'pipe'] })
pi.on('error', () => {})
let peers = 0
const server = createServer(socket => {
  peers++
  let buf = ''
  socket.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\\n')) >= 0) {
      const frame = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
      if (frame.type === 'hello') socket.write(JSON.stringify({ type: 'hello-ok', holderPid: process.pid, state: 'shutting-down', instances: [{ instanceId: 1, sessionId: 'stale', pid: pi.pid }] }) + '\\n')
    }
  })
})
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ holderPid: process.pid, socketPath: ${JSON.stringify(socketPath)}, mode: 'normal', appVersion: '1.0.0', piBinarySha256: 'a'.repeat(64), instances: [{ instanceId: 1, sessionId: 'stale', pid: pi.pid }] }))
server.listen(${JSON.stringify(socketPath)}, () => console.log('ready'))
`
writeFileSync(holderEntry, staleSource)
writeFileSync(join(dir, 'pi-sim.mjs'), `process.on('SIGTERM', () => {})\nprocess.stdin.resume()\nsetInterval(() => {}, 1000)\n`)
const stale = spawn(process.execPath, [holderEntry], { stdio: ['pipe', 'pipe', 'pipe'] })
let fresh
try {
  await new Promise((resolve, reject) => {
    stale.stdout.once('data', resolve)
    stale.once('error', reject)
    stale.once('exit', code => reject(new Error(`stale holder exited early: ${code}`)))
  })
  const stalePid = stale.pid
  const info = JSON.parse(readFileSync(pidFile, 'utf8'))
  const stalePiPid = info.instances[0].pid
  const staleExited = waitEvent(stale, 'exit')
  const { tsImport } = await import('tsx/esm/api')
  const { disposeHolderAtStartup } = await tsImport('../../../apps/electron/main/holder/startup-disposition.ts', import.meta.url)
  const killed = []
  const disposition = await disposeHolderAtStartup({
    pidFilePath: pidFile,
    socketPath,
    appVersion: '1.0.0',
    piBinarySha256: 'a'.repeat(64),
    updateResultPath: join(dir, 'update-result.json'),
    ackFifo: join(dir, 'ack.fifo'),
    connect: async address => {
      const net = await import('node:net')
      const socket = net.createConnection(address)
      await waitEvent(socket, 'connect')
      let buffer = ''
      const pending = []
      socket.on('data', chunk => {
        buffer += chunk
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const frame = JSON.parse(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          pending.splice(0).forEach(waiter => waiter(frame))
        }
      })
      const request = frame => new Promise(resolve => {
        pending.push(resolve)
        socket.write(`${JSON.stringify(frame)}\n`)
      })
      return { socket, hello: () => request({ type: 'hello', runtimeId: 'stale-probe' }), attach: async () => ({}), close: () => socket.destroy() }
    },
    processIdentity: pid => pid === stalePid ? `${process.execPath} ${holderEntry}` : '',
    kill: pid => { killed.push(pid); kill(pid) },
  })
  await staleExited
  const staleHolderKilled = killed.includes(stalePid) && !alive(stalePid)
  const stalePiKilled = killed.includes(stalePiPid) && !alive(stalePiPid)
  fresh = await startMain(join(dir, 'fresh'))
  const freshInfo = await fresh.info
  const newHolderListening = freshInfo.holderPid !== stalePid
  console.log(`stale-holder-killed=${staleHolderKilled ? 1 : 0}`)
  console.log(`stale-pi-killed=${stalePiKilled ? 1 : 0}`)
  console.log(`new-holder-listening=${newHolderListening ? 1 : 0}`)
  console.log(`disposition=${disposition}`)
  if (disposition !== 'stale-killed' || !staleHolderKilled || !stalePiKilled || !newHolderListening) process.exitCode = 1
} finally {
  kill(stale.pid)
  if (fresh) {
    kill((await fresh.info).holderPid)
    kill(fresh.child.pid)
    await fresh.exited
  }
  cleanup(dir)
}
