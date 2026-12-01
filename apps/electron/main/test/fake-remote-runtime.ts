/**
 * 测试辅助：假远端 runtime（真实 loopback WS server，模拟 auth 握手 / restart ack /
 * 帧广播）。仅测试文件消费（非 .test.ts，不进 vitest 收集）。
 *
 * 行为可注入（rejectAuth / silentAfterAuth / firstFrame / protocolVersion /
 * ackRestart），支撑 controller 与 proxy 测试的各失败分类场景。
 */
import { WebSocketServer, WebSocket } from 'ws'
import { REMOTE_PROTOCOL_VERSION } from '@taiji/shared'

export interface FakeRemoteRuntimeBehavior { // oe-exempt:20261201:test:假远端行为装配契约（多测试文件共用 mock 形状）
  /** auth 回拒（auth.result ok:false reason=bad_token）。 */
  rejectAuth?: boolean
  /** 收到 auth 后不回应（握手 timeout 场景）。 */
  silentAfterAuth?: boolean
  /** 收到 auth 后改发该帧（替代 auth.result；protocol-error 场景）。 */
  firstFrame?: unknown
  /** server 侧协议版本（缺省 REMOTE_PROTOCOL_VERSION；version-incompatible 场景给其他值）。 */
  protocolVersion?: number
  /** auth 回执 runtimeId（缺省 'remote-rt'）。 */
  runtimeId?: string
  /** auth 回执 hostname（缺省 'remote-host'）。 */
  hostname?: string
  /** runtime.restart 是否回 ack（缺省 true；false = ack 超时场景）。 */
  ackRestart?: boolean
}

export class FakeRemoteRuntime {
  /** 行为注入（start 可增量覆盖——同一 server 实例切换失败场景）。 */
  behavior: FakeRemoteRuntimeBehavior
  private wss: WebSocketServer | null = null
  private clients: WebSocket[] = []
  /** 监听端口（start 后有值；连接目标）。 */
  port = 0
  /** 最近一次收到的 auth 帧（断言 token 透传用）。 */
  lastAuthFrame: Record<string, unknown> | null = null
  /** 收到的 runtime.restart 帧列表。 */
  restartRequests: Array<{ id: string | undefined; payload: unknown }> = []
  /** 客户端（代理上游侧）发来的全部帧文本。 */
  forwardedFrames: string[] = []

  constructor(behavior: FakeRemoteRuntimeBehavior = {}) {
    this.behavior = behavior
  }

  start(behavior: FakeRemoteRuntimeBehavior = {}): Promise<number> {
    this.behavior = { ...this.behavior, ...behavior }
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      this.wss = wss
      wss.on('connection', (ws: WebSocket) => {
        this.clients.push(ws)
        ws.on('message', (data: Buffer) => {
          const text = data.toString()
          this.forwardedFrames.push(text)
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            return
          }
          if (parsed === null || typeof parsed !== 'object') return
          const frame = parsed as Record<string, unknown>
          if (frame.type === 'auth') {
            this.lastAuthFrame = frame
            if (this.behavior.silentAfterAuth) return
            if (this.behavior.firstFrame !== undefined) {
              ws.send(JSON.stringify(this.behavior.firstFrame))
              return
            }
            if (this.behavior.rejectAuth) {
              ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: false, reason: 'bad_token' } }))
              return
            }
            ws.send(JSON.stringify({
              type: 'auth.result',
              payload: {
                ok: true,
                runtimeId: this.behavior.runtimeId ?? 'remote-rt',
                // hostInfo 嵌套在 payload.hostInfo，对齐真 runtime 的 auth 回执构造
                // （connection-manager buildHostInfo）——契约漂移 F1 的对齐锚
                hostInfo: {
                  hostname: this.behavior.hostname ?? 'remote-host',
                  platform: 'darwin',
                  osVersion: '25.0.0',
                  appVersion: '0.13.7',
                  protocolVersion: this.behavior.protocolVersion ?? REMOTE_PROTOCOL_VERSION,
                  runtimeId: this.behavior.runtimeId ?? 'remote-rt',
                  startedAt: 1700000000000,
                },
              },
            }))
            return
          }
          if (frame.type === 'runtime.restart' && this.behavior.ackRestart !== false) {
            this.restartRequests.push({
              id: typeof frame.id === 'string' ? frame.id : undefined,
              payload: frame.payload,
            })
            ws.send(JSON.stringify({ type: 'runtime.restart.ack', id: frame.id, payload: {} }))
          }
          // 只读 RPC 同名回包（对齐真 runtime 的 session.list 语义，重连后透传断言用）
          if (frame.type === 'session.list' && typeof frame.id === 'string') {
            ws.send(JSON.stringify({ type: 'session.list', id: frame.id, payload: { groups: [] } }))
          }
        })
      })
      wss.on('error', (err: Error) => reject(err))
      wss.on('listening', () => {
        const address = wss.address()
        this.port = typeof address === 'object' && address !== null ? address.port : 0
        resolve(this.port)
      })
    })
  }

  /** 断开全部客户端连接（模拟远端 runtime 退出/断连；server 继续监听）。 */
  dropAllClients(): void {
    for (const ws of this.clients) ws.terminate()
    this.clients = []
  }

  /** server → client 广播一帧（JSON 文本）。 */
  broadcast(frame: unknown): void {
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
    }
  }

  async stop(): Promise<void> {
    const wss = this.wss
    this.wss = null
    if (wss === null) return
    this.dropAllClients()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }
}

/** 伪 safeStorage：前缀包裹伪加密（roundtrip 可逆；非本进程前缀 = 解密失败场景）。 */
export const fakeSafeStorage = {
  isEncryptionAvailable: (): boolean => true,
  encryptString: (plainText: string): Buffer => Buffer.from(`enc:${plainText}`, 'utf-8'),
  decryptString: (encrypted: Buffer): string => {
    const text = encrypted.toString('utf-8')
    if (!text.startsWith('enc:')) throw new Error('decryption key unavailable')
    return text.slice('enc:'.length)
  },
}

/** 条件等待（loopback 异步时序；默认 2s 上限对齐慢用例门禁）。 */
const WAIT_TIMEOUT_DEFAULT_MS = 2000
const WAIT_POLL_INTERVAL_MS = 10

export async function waitFor(condition: () => boolean, timeoutMs = WAIT_TIMEOUT_DEFAULT_MS): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout after ${timeoutMs}ms`)
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_INTERVAL_MS))
  }
}
