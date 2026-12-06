import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

export const fixtures = dirname(fileURLToPath(import.meta.url))
export const repo = join(fixtures, '../../../..')
export const holderBundle = join(repo, 'apps/electron/dist/pi-holder/index.cjs')
const sessionLogRoot = mkdtempSync(join(tmpdir(), 'holder-session-logs-'))
process.on('exit', () => rmSync(sessionLogRoot, { recursive: true, force: true }))

export function tempDir(prefix = 'holder-probe-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true })
}

export function waitEvent(emitter, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const onEvent = (...args) => {
      if (!predicate(...args)) return
      emitter.off(event, onEvent)
      resolve(args[0])
    }
    emitter.on(event, onEvent)
  })
}

export function waitFile(path) {
  if (existsSync(path)) return Promise.resolve()
  return new Promise(resolve => {
    const watcher = watch(dirname(path), () => {
      if (existsSync(path)) { watcher.close(); resolve() }
    })
  })
}

export function waitFileMatch(path, predicate = () => true) {
  const check = () => {
    if (!existsSync(path)) return false
    try { return predicate(readFileSync(path, 'utf8')) } catch { return false }
  }
  if (check()) return Promise.resolve()
  return new Promise(resolve => {
    const watcher = watch(dirname(path), { persistent: true }, () => {
      if (check()) { watcher.close(); resolve() }
      else setImmediate(() => { if (check()) { watcher.close(); resolve() } })
    })
    if (check()) { watcher.close(); resolve() }
  })
}

export function onceLine(stream) {
  return new Promise(resolve => {
    let buf = ''
    const onData = chunk => {
      buf += chunk.toString()
      const index = buf.indexOf('\n')
      if (index >= 0) {
        stream.off('data', onData)
        resolve(buf.slice(0, index))
      }
    }
    stream.on('data', onData)
  })
}

export function onceData(stream) {
  return onceLine(stream).then(line => JSON.parse(line))
}

export function startMain(dir, extraEnv = {}) {
  mkdirSync(dir, { recursive: true })
  const child = spawn(process.execPath, [join(fixtures, 'main-sim.mjs'), holderBundle, dir], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...extraEnv },
  })
  const info = onceData(child.stdout)
  const exited = waitEvent(child, 'exit').then(code => ({ code, signal: null }))
  return { child, info: info.then(value => ({ ...value, dir })), exited }
}

export function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

export function kill(pid, signal = 'SIGKILL') {
  if (!alive(pid)) return
  try { process.kill(pid, signal) } catch { /* 已退出 */ }
}

export class Rpc {
  constructor(path) { this.path = path; this.pending = []; this.frames = [] }
  async connect() {
    this.socket = net.connect(this.path)
    this.closed = waitEvent(this.socket, 'close')
    await waitEvent(this.socket, 'connect')
    let buf = ''
    this.socket.on('data', chunk => {
      buf += chunk.toString()
      let index = buf.indexOf('\n')
      while (index >= 0) {
        const frame = JSON.parse(buf.slice(0, index))
        buf = buf.slice(index + 1)
        this.frames.push(frame)
        for (const waiter of [...this.pending]) {
          if (waiter.predicate(frame)) {
            this.pending.splice(this.pending.indexOf(waiter), 1)
            const queued = this.frames.lastIndexOf(frame)
            if (queued >= 0) this.frames.splice(queued, 1)
            waiter.resolve(frame)
          }
        }
        index = buf.indexOf('\n')
      }
    })
    return this
  }
  next(predicate = () => true) {
    const index = this.frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0])
    return new Promise(resolve => this.pending.push({ predicate, resolve }))
  }
  send(frame) { this.socket.write(`${JSON.stringify(frame)}\n`) }
  async request(frame) {
    this.send(frame)
    const expected = frame.type === 'spawn' ? 'spawned' : frame.type === 'attach' ? 'attach-' : undefined
    return this.next(reply => expected ? reply.type.startsWith(expected) : reply.type !== 'hello-ok')
  }
  async hello(runtimeId = 'probe-runtime') { this.send({ type: 'hello', runtimeId }); return this.next(frame => frame.type === 'hello-ok') }
  close() { this.socket.destroy() }
}

export function spawnRequest(sessionId, args = [], env = {}) {
  return { type: 'spawn', sessionId, cmd: process.execPath,
    args: [join(fixtures, 'pi-sim.mjs'), ...args], cwd: dirname(holderBundle),
    env: { ...process.env, ...env }, sessionLogPath: join(sessionLogRoot, `${sessionId}.jsonl`) }
}

export function frameBytes(frame) {
  const joined = frame.lines.join('\n')
  return Buffer.byteLength(joined) === frame.to - frame.from ? joined : frame.lines.join('')
}

export function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')) }
