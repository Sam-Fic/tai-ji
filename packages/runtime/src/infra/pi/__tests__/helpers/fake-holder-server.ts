/**
 * fake holder server（pi holder 协议测试共享件）。
 *
 * 按 apps/electron/main/holder/protocol.ts 的线协议（LF 分帧 JSON）应答的最小 UDS 服务器：
 * hello → hello-ok（携带实例表）/ spawn → spawned（或注入的 error 应答）/ kill → exit 回执。
 * 服务端与被测 HolderSocket 同进程，'connect'/'data'/'close' 事件即确定性完成信号，无真实
 * 挂钟等待窗（transport-bundle-1 真实 listen 先例同判，主组可承载）。
 *
 * 线程模型：一个 mkdtemp 目录一个 socket 文件，用后 rm（fs-guard 白名单内自建自删）。
 */
import { createServer, type Server, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface FakeHolderConnection { // oe-exempt:20261205:test:测试共享件句柄形状，单实现 = 工厂返回字面量，Rule of Three 不适用
  /** 本连接收到的客户端帧（到达序）。 */
  frames: Array<Record<string, unknown>>
  socket: Socket
}

export interface FakeHolderServerOptions { // oe-exempt:20261205:test:测试注入参数形状，单实现 = 各用例字面量，Rule of Three 不适用
  /** hello-ok 携带的实例表（resumeViaHolder / listHolderInstances 消费）。 */
  instances?: Array<Record<string, unknown>>
  /** spawn 帧的自定义应答（缺省 spawned{instanceId:1, pid:4242}；error 应答传这里）。 */
  spawnReply?: Record<string, unknown> | ((frame: Record<string, unknown>) => Record<string, unknown>)
  /** 抑制 hello 自动应答（分帧边界用例手工推帧）。 */
  muteHello?: boolean
}

export interface FakeHolderServer { // oe-exempt:20261205:test:测试共享件句柄形状，单实现 = 工厂返回字面量，Rule of Three 不适用
  socketPath: string
  /** 已建立的连接（服务端视角，到达序）。 */
  connections: FakeHolderConnection[]
  /** 跨连接的全部客户端帧（到达序）。 */
  allFrames(): Array<Record<string, unknown>>
  /** 服务端 → 指定连接推帧。 */
  push(connectionIndex: number, frame: Record<string, unknown>): void
  /** 服务端 → 指定连接推原始字节（不自动补 \n；畸形帧 / 半帧用例自带换行语义）。 */
  pushRaw(connectionIndex: number, line: string): void
  /** 服务端强制断开指定连接（holder 意外死亡形态）。 */
  killConnection(connectionIndex: number): void
  /** 断开全部连接 + 关闭监听 + 删 socket 目录。 */
  close(): Promise<void>
}

export async function startFakeHolder(options: FakeHolderServerOptions = {}): Promise<FakeHolderServer> {
  const dir = await mkdtemp(join(tmpdir(), 'fake-holder-'))
  const socketPath = join(dir, 'holder.sock')
  const server: Server = createServer()
  const connections: FakeHolderConnection[] = []
  const allFrames: Array<Record<string, unknown>> = []

  function write(conn: FakeHolderConnection, frame: Record<string, unknown>): void {
    conn.socket.write(`${JSON.stringify(frame)}\n`)
  }

  function reply(conn: FakeHolderConnection, frame: Record<string, unknown>): void {
    const instanceId = typeof frame.instanceId === 'number' ? frame.instanceId : 1
    if (frame.type === 'hello') {
      if (!options.muteHello) write(conn, { type: 'hello-ok', holderPid: 31337, state: 'normal', instances: options.instances ?? [] })
    } else if (frame.type === 'spawn') {
      const reply = typeof options.spawnReply === 'function' ? options.spawnReply(frame) : options.spawnReply
      write(conn, reply ?? { type: 'spawned', instanceId: 1, sessionId: frame.sessionId, pid: 4242 })
    } else if (frame.type === 'kill') {
      // 杀令 → exit 回执：HolderChildProcess 的 exit 收尾路径（emit exit + holder.close）。
      write(conn, { type: 'exit', instanceId, code: null, signal: 'SIGKILL', stderrTail: '' })
    }
  }

  server.on('connection', (socket: Socket) => {
    const conn: FakeHolderConnection = { frames: [], socket }
    connections.push(conn)
    let buffered = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffered += chunk
      let newline = buffered.indexOf('\n')
      while (newline >= 0) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        if (!line.trim()) continue
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        conn.frames.push(frame)
        allFrames.push(frame)
        reply(conn, frame)
        newline = buffered.indexOf('\n')
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(socketPath, resolve))

  return {
    socketPath,
    connections,
    allFrames: () => allFrames,
    push: (connectionIndex, frame) => write(connections[connectionIndex]!, frame),
    pushRaw: (connectionIndex, line) => connections[connectionIndex]!.socket.write(line),
    killConnection: (connectionIndex) => connections[connectionIndex]!.socket.destroy(),
    close: async () => {
      for (const conn of connections.splice(0)) conn.socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}

/** 轮询等待条件成立（帧到达的跨 tick 时序；25ms 步进，预算对齐仓内 waitFor 口径）。 */
export async function waitFor(cond: () => boolean, what = 'condition', timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** HolderInstanceInfo 形状的测试实例（HolderInstanceInfo 必填字段全量）。 */
export function holderInstance(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    instanceId: 1,
    sessionId: 'sess-1',
    pid: 4242,
    checkpoint: 0,
    head: 0,
    paused: false,
    attached: false,
    ...overrides,
  }
}
