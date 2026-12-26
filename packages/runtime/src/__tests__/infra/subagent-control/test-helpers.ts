/**
 * subagent-control 测试共享件：socket 客户端（讲 control 协议的伪 extension 侧）+
 * 公共等待/装配工具。 fixture 引擎 CLI = __tests__/fixtures/fake-engine-cli.mjs。
 */
import * as net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { expect } from 'vitest'
import { SUBAGENT_CONTROL_PROTOCOL_VERSION, SUBAGENT_CONTROL_FRAME_KINDS } from '@zhushanwen/subagent-engine-sdk'
import { SubagentControlServer, type ControlServerOptions } from '../../../infra/subagent-control/control-server.js'
import { type DownStdin } from '../../../infra/subagent-control/down-queue.js'

export const FAKE_ENGINE_CLI = resolve(process.cwd(), 'src/__tests__/fixtures/fake-engine-cli.mjs')

/**
 * 通用条件等待（跨进程存活 / 外部 fs 状态等无确定性事件源的条件）。
 * TestAgent 的帧到达等待走事件驱动（socket data/close 触发检查），此处仅兜底
 * 进程存亡 / 消费进展这类只能轮询观测的外部状态（30s 预算对齐跨进程 CI 调度噪声）。
 */
export async function waitFor(cond: () => boolean, what = 'condition', timeoutMs = 30_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

export async function makeTmpDir(prefix = 'ctl-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

export async function rmTmpDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

/** 测试 server 装配（dataDir 隔离 + 执行器走当前 node；时间窗/上限按用例覆盖）。 */
export function makeServer(dataDir: string, overrides: ControlServerOptions = {}): SubagentControlServer {
  return new SubagentControlServer({
    dataDir,
    projectRoot: process.cwd(),
    piCommand: process.execPath,
    piAgentDir: join(dataDir, 'agent'),
    engineNodeEnv: {},
    runtimeEnv: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
    },
    ...overrides,
  })
}

// 模块级清理表：本目录多个测试文件曾各自复制同一份 setupServer + afterEach（克隆告警源）。
// vitest 每测试文件独立模块图，表按文件天然隔离；消费方 afterEach 调 cleanupTestServers。
const tmpDirs: string[] = []
const servers: SubagentControlServer[] = []

/**
 * 测试 server 装配 + 登记清理表（dataDir 隔离；时间窗/上限按用例覆盖）。
 * beforeInit = init 前的 dataDir 预处理钩子（权限形态用例：先 chmod 再 init）。
 */
export async function setupServer(
  overrides: ControlServerOptions = {},
  beforeInit?: (dataDir: string) => void,
): Promise<{ server: SubagentControlServer; dataDir: string }> {
  const dataDir = await makeTmpDir()
  tmpDirs.push(dataDir)
  beforeInit?.(dataDir)
  const server = makeServer(dataDir, overrides)
  servers.push(server)
  await server.init()
  return { server, dataDir }
}

/** 只建 dataDir 不建 server（sweep 等无服务用例）；同样登记 afterEach 清理。 */
export async function makeRegisteredTmpDir(prefix?: string): Promise<string> {
  const dataDir = await makeTmpDir(prefix)
  tmpDirs.push(dataDir)
  return dataDir
}

/** afterEach 清理：销毁全部 server + 删全部登记目录（幂等，反复调用安全）。 */
export async function cleanupTestServers(): Promise<void> {
  for (const server of servers.splice(0)) {
    await server.destroy()
  }
  await Promise.all(tmpDirs.splice(0).map((d) => rmTmpDir(d)))
}

/** 标准前导：起 server + 连 agent + hello（hello 后即可 open 的用例同构入口）。 */
export async function connectAgent(overrides: ControlServerOptions = {}): Promise<{ server: SubagentControlServer; agent: TestAgent; dataDir: string }> {
  const { server, dataDir } = await setupServer(overrides)
  const agent = new TestAgent(server.listeningSocketPath)
  await agent.opened
  agent.hello()
  return { server, agent, dataDir }
}

/** 发退出帧并等 engine_closed，断言退出码（fixture 见 bye 即退；失败语义同 expectOpened）。 */
export async function byeAndExpectClosed(agent: TestAgent, channelId: string, code: number): Promise<Record<string, unknown>> {
  agent.sendFrame(channelId, 'bye')
  const closed = await agent.waitForFrame(
    (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
    'engine_closed',
  )
  expect(closed.code).toBe(code)
  return closed
}

/** 永远背压的 fake stdin（write 恒 false、drain 永不触发）：背压用例注入，绕开平台内核缓冲差异。 */
export function fakeBackpressuredStdin(): DownStdin {
  return {
    destroyed: false,
    write: () => false,
    once: () => undefined,
  }
}

/** 合法 engine_open 的 launch 载荷（fixture CLI；用例按需覆盖字段）。 */
export function launchSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    engineId: 'fake-engine',
    entryPath: FAKE_ENGINE_CLI,
    args: [],
    cwd: tmpdir(),
    envPrefixes: [],
    mainSessionId: 'sess-root-1',
    ...overrides,
  }
}

/**
 * control socket 客户端：hello + 收集 runtime → 客户端方向的所有帧行。
 * sendOpen 封装 engine_open（launch 权威形态）并等待 engine_opened。
 */
export class TestAgent {
  readonly frames: Array<Record<string, unknown>> = []
  private conn!: net.Socket
  private buffer = ''
  /** 帧/连接活动监听器（ControlHost 等侧挂 responder：收到新帧即同步处理）。 */
  private readonly activityListeners = new Set<() => void>()
  /** waitFor 挂起的条件等待者（每次新帧/close 事件触发复检，满足即 resolve）。 */
  private readonly waiters = new Set<{ pred: () => boolean; resolve: () => void }>()
  /** 客户端侧同样流式解码（否则测试客户端自身会把跨 chunk 的 CJK 撕成 U+FFFD）*/
  private readonly decoder = new StringDecoder('utf8')
  readonly opened: Promise<void>
  readonly closed: Promise<void>

  constructor(socketPath: string) {
    this.opened = new Promise((resolveOpen, rejectOpen) => {
      this.conn = net.connect({ path: socketPath })
      this.conn.once('connect', resolveOpen)
      this.conn.once('error', rejectOpen)
    })
    this.closed = new Promise((resolveClose) => {
      this.conn.once('close', resolveClose)
    })
    this.conn.on('data', (d: Buffer) => {
      const before = this.frames.length
      this.buffer += this.decoder.write(d)
      let nl = this.buffer.indexOf('\n')
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl)
        this.buffer = this.buffer.slice(nl + 1)
        if (line.trim()) this.frames.push(JSON.parse(line) as Record<string, unknown>)
        nl = this.buffer.indexOf('\n')
      }
      if (this.frames.length !== before) this.notifyActivity()
    })
    this.conn.on('close', () => this.notifyActivity())
  }

  /** 订阅帧/连接活动（每批新帧解析完成后同步回调；返回取消订阅函数）。 */
  onActivity(listener: () => void): () => void {
    this.activityListeners.add(listener)
    return () => { this.activityListeners.delete(listener) }
  }

  /** 先通知活动监听器（让 responder 先处理新帧），再复检条件等待者（满足即 resolve）。 */
  private notifyActivity(): void {
    for (const listener of [...this.activityListeners]) listener()
    for (const waiter of [...this.waiters]) {
      let met = false
      try { met = waiter.pred() } catch { met = false }
      if (met) waiter.resolve()
    }
  }

  send(frame: Record<string, unknown>): void {
    this.conn.write(`${JSON.stringify(frame)}\n`)
  }

  /** 发送任意原始行（畸形帧/超长帧用例）。 */
  sendRaw(line: string): void {
    this.conn.write(`${line}\n`)
  }

  /**
   * 发送原始字节块（UTF-8 跨 chunk 边界用例）：每块之间留 gap，保证服务端确实按
   * 两个 chunk 收到（同一次 write 的切片可能被内核合并）。
   */
  async sendBuffers(chunks: Buffer[], gapMs = 50): Promise<void> {
    for (let i = 0; i < chunks.length; i++) {
      this.conn.write(chunks[i])
      if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, gapMs))
    }
  }

  /** 暂停读取（背压下控制帧/数据帧顺序用例：让服务端 socket.write 返回 false）。 */
  pause(): void {
    this.conn.pause()
  }

  resume(): void {
    this.conn.resume()
  }

  hello(id: string | number = 'h1', overrides: Record<string, unknown> = {}): void {
    this.send({ v: SUBAGENT_CONTROL_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.hello, id, hostPid: process.pid, hostKind: 'test', ...overrides })
  }

  /**
   * engine_open（launch 权威形态：engineId/mainSessionId/... 在 launch 内）+ 等待
   * engine_opened / engine_open_failed。
   */
  async open(
    launch: Record<string, unknown>,
    id: string | number = 1,
  ): Promise<{ channelId?: string; pid?: number; failed?: Record<string, unknown> }> {
    this.send({ v: SUBAGENT_CONTROL_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id, launch })
    // 按 requestId 过滤应答（同连接多次 open 时旧 engine_opened 不得冒充本次应答）
    const isReplyForThisOpen = (f: Record<string, unknown>): boolean =>
      (f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpened || f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpenFailed)
      && String(f.id) === String(id)
    await this.waitFor(isReplyForThisOpen, `engine_open reply id=${String(id)}`)
    const reply = [...this.frames].reverse().find(isReplyForThisOpen) as Record<string, unknown>
    if (reply.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpened) {
      return { channelId: String(reply.channelId), pid: Number(reply.pid) }
    }
    return { failed: reply }
  }

  /** engine_open 且只等 engine_open_failed（同 id 已有成功 open 的重复用例——open() 会被旧 engine_opened 帧抢先满足）。 */
  async openExpectFailed(launch: Record<string, unknown>, id: string | number): Promise<Record<string, unknown>> {
    this.send({ v: SUBAGENT_CONTROL_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id, launch })
    const isFailReply = (f: Record<string, unknown>): boolean =>
      f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpenFailed && String(f.id) === String(id)
    await this.waitFor(isFailReply, `engine_open_failed id=${String(id)}`)
    return [...this.frames].reverse().find(isFailReply) as Record<string, unknown>
  }

  sendFrame(channelId: string, line: string): void {
    this.send({ v: SUBAGENT_CONTROL_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineFrame, channelId, line })
  }

  engineFrameLines(): string[] {
    return this.frames
      .filter((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame)
      .map((f) => String(f.line))
  }

  /** 帧序列中某 kind 的最后位置（顺序断言用）。 */
  lastIndexOfKind(kind: string, channelId?: string): number {
    let index = -1
    for (let i = 0; i < this.frames.length; i++) {
      const frame = this.frames[i]
      if (frame.kind !== kind) continue
      if (channelId !== undefined && frame.channelId !== channelId) continue
      index = i
    }
    return index
  }

  closedFrames(): Array<Record<string, unknown>> {
    return this.frames.filter((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed)
  }

  errorFrames(): Array<Record<string, unknown>> {
    return this.frames.filter((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error)
  }

  async waitForFrame(pred: (f: Record<string, unknown>) => boolean, what: string, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    await this.waitFor(pred, what, timeoutMs)
    return this.frames.find(pred) as Record<string, unknown>
  }

  /**
   * 等帧条件成立：立即检查一次；未满足则挂 waiters，之后每次新帧到达 / 连接 close
   * 由 notifyActivity 复检，满足即 resolve。超时只是失败兜底 deadline（不参与成功路径）。
   */
  waitFor(pred: (f: Record<string, unknown>) => boolean, what: string, timeoutMs = 30_000): Promise<void> {
    if (this.frames.some(pred)) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`timeout waiting for ${what}`))
      }, timeoutMs)
      const waiter = {
        pred: () => this.frames.some(pred),
        resolve: () => {
          clearTimeout(timer)
          this.waiters.delete(waiter)
          resolve()
        },
      }
      this.waiters.add(waiter)
    })
  }

  destroy(): void {
    this.conn.destroy()
  }
}

/** 从 fixture 的 childPid 事件行取假 pi 子进程 pid（组杀收割对象）。 */
export function parseChildPid(lines: string[]): number | null {
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object' && (parsed as Record<string, unknown>).childPid !== undefined) {
        return Number((parsed as Record<string, unknown>).childPid)
      }
    } catch {
      // 非 JSON 行跳过
    }
  }
  return null
}

/** engine_open 结果断言：opened 则收窄非空类型；failed 则用失败载荷抛错（失败面用例自行断言 failed）。 */
export function expectOpened(
  result: { channelId?: string; pid?: number; failed?: Record<string, unknown> },
): { channelId: string; pid: number } {
  if (result.channelId === undefined || result.pid === undefined) {
    throw new Error(`engine_open failed: ${JSON.stringify(result.failed)}`)
  }
  return { channelId: result.channelId, pid: result.pid }
}
