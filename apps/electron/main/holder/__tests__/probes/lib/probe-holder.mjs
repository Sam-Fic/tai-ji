/**
 * 探针 holder 进程层：Electron 二进制 spawn holder bundle + socket 帧 RPC。
 * spawn env 复刻真实 main 的 spawn 面（supervisor.ts）：ELECTRON_RUN_AS_NODE=1 +
 * TAIJI_APP_VERSION / TAIJI_PI_BINARY_SHA256 / TAIJI_MAIN_PID / TAIJI_AGENT_DATA_DIR。
 * stdio 形态 = 旧 main 形态（pre-fix）：['pipe','ignore','pipe']——stderr 管道读端在
 * 探针（等价旧 main），T1 由探针 destroy 读端复现「读者随旧 main 消失」。
 */
import { spawn } from 'node:child_process'
import net from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from './probe-env.mjs'

export const PI_SIM_PATH = join(import.meta.dirname, 'pi-sim.mjs')

export function spawnHolder({ bundle, socketPath, pidFilePath, dataDir, electronBin, appVersion = '0.13.15', stdio = ['pipe', 'ignore', 'pipe'] }) {
  const child = spawn(electronBin,
    [bundle, '--socket', socketPath, '--pid-file', pidFilePath, '--data-dir', dataDir],
    {
      stdio,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        TAIJI_APP_VERSION: process.env.TAIJI_APP_VERSION ?? appVersion,
        TAIJI_PI_BINARY_SHA256: 'a'.repeat(64),
        TAIJI_MAIN_PID: String(process.pid),
        TAIJI_AGENT_DATA_DIR: dataDir,
      },
    })
  return child
}

/** 就绪事实 = pid 文件在位且 holderPid === child.pid（复刻 supervisor.waitForHolderReady 判据）。 */
export function waitHolderReady(child, pidFilePath, { timeoutMs = 20_000 } = {}) {
  return until(() => {
    if (!existsSync(pidFilePath)) return false
    try {
      const parsed = JSON.parse(readFileSync(pidFilePath, 'utf8'))
      return parsed.holderPid === child.pid
    } catch {
      return false
    }
  }, { timeoutMs, label: `holder ready (pid file ${pidFilePath})` })
}

/**
 * holder 控制通道客户端：JSON 行帧（与 runtime connectHolder 同面）。帧收发经 socket，
 * nextFrame 按谓词取帧（无谓词匹配帧在队列跨调用保留——spawn 与 stderr/exit 帧可交错等待）。
 */
export class HolderRpc {
  #socket
  #buffer = ''
  #queue = []
  #waiters = []

  static connect(socketPath, { timeoutMs = 10_000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`probe wait exceeded ${timeoutMs}ms: holder socket connect ${socketPath}`))
      }, timeoutMs)
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(new HolderRpc(socket))
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  constructor(socket) {
    this.#socket = socket
    socket.on('data', (chunk) => {
      this.#buffer += chunk.toString('utf8')
      let newline = this.#buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.#buffer.slice(0, newline)
        this.#buffer = this.#buffer.slice(newline + 1)
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        this.#dispatch(frame)
        newline = this.#buffer.indexOf('\n')
      }
    })
  }

  #dispatch(frame) {
    const waiter = this.#waiters.shift()
    if (waiter) waiter(frame)
    else this.#queue.push(frame)
  }

  send(frame) {
    this.#socket.write(`${JSON.stringify(frame)}\n`)
  }

  nextFrame(predicate = () => true, { timeoutMs = 15_000, label = 'frame' } = {}) {
    const index = this.#queue.findIndex(predicate)
    if (index >= 0) return Promise.resolve(this.#queue.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const position = this.#waiters.indexOf(waiter)
        if (position >= 0) this.#waiters.splice(position, 1)
        reject(new Error(`probe wait exceeded ${timeoutMs}ms: ${label}`))
      }, timeoutMs)
      const waiter = (frame) => {
        clearTimeout(timer)
        resolve(frame)
      }
      this.#waiters.push(waiter)
      // 谓词在等待注册后对存量队列重放一次（防注册与 dispatch 交叠丢帧）。
      const buffered = this.#queue.findIndex(predicate)
      if (buffered >= 0) {
        clearTimeout(timer)
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1)
        resolve(this.#queue.splice(buffered, 1)[0])
      }
    })
  }

  /** 请求-应答便捷形态：发一帧、等一个匹配应答。 */
  async request(frame, responsePredicate, options = {}) {
    this.send(frame)
    return this.nextFrame(responsePredicate, options)
  }

  hello(options) {
    return this.request({ type: 'hello', runtimeId: 'probe' }, (f) => f.type === 'hello-ok',
      { label: 'hello-ok', ...options })
  }

  close() {
    this.#socket.destroy()
  }
}
