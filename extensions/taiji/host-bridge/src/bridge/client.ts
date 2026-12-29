/**
 * PiBridgeClient —— pi 进程内 Host Bridge 客户端（进程级单例）。
 *
 * 职责边界（设计 §4）：一条进程级 socket、帧编解码与出站 FIFO、pending call、
 * AbortSignal、方法注册、READY / DEGRADED 状态、runtime 明确重新 bootstrap 后的
 * 重连。不 spawn、不持有业务 sessionId、不决定权限。
 *
 * 单例槽：globalThis[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)] 存 { version, channel }，
 * 跨 bundle 共享同一实例（esbuild 把非 pi 依赖 inline 进各扩展 bundle，模块级单例
 * 会各自建 socket）。version 不一致显式失败（曾发生 Symbol.for 槽跨版本错配事故）。
 */
import * as net from 'node:net'
import { randomUUID } from 'node:crypto'
import { getLogger } from '@zhushanwen/pi-ext-kit/logger'
import {
  ChannelRpcError,
  createNdjsonDecoder,
  decodeBridgeFrame,
  encodeBridgeFrame,
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_FEATURES,
  HOST_BRIDGE_PROTOCOL_VERSION,
  setHostBridgeChannel,
  type BridgeBootstrapPayload,
  type BridgeFrame,
  type HostBridgeCallOptions,
  type HostBridgeChannel,
  type HostBridgeFeature,
  type HostBridgeSlot,
  type HostBridgeState,
} from '@zhushanwen/extension-protocol/host-bridge'

const logger = getLogger('pi-host-bridge')

/** hello 后自帧回读：call 帧的 id 抽取（结构守卫，无 as 断言）。 */
function readCallIdFromFrame(parsed: unknown): string | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const type: unknown = Reflect.get(parsed, 'type')
  const id: unknown = Reflect.get(parsed, 'id')
  return type === 'call' && typeof id === 'string' ? id : undefined
}

/** pi 侧 handler 错误的业务码抽取（结构守卫；无 code 归 invalid_params）。 */
function errorCodeOfHandlerError(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'invalid_params'
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' && code !== '' ? code : 'invalid_params'
}

type PendingCall = {
  id: string
  method: string
  resolve: (value: unknown) => void
  reject: (err: ChannelRpcError) => void
  written: boolean
  cleanup: () => void
}

type RegisteredMethod = {
  owner: string
  handler: (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown
}

/** 入站（runtime → pi）call 的取消句柄表项（MF-5：cancel 帧据此 abort handler signal）。 */
type InboundCall = {
  controller: AbortController
  settle: (err: Error) => void
}

export type PiBridgeClientOptions = {
  payload: BridgeBootstrapPayload
  connectionId?: string
}

export class PiBridgeClient implements HostBridgeChannel {
  private socket: net.Socket | null = null
  private _state: HostBridgeState = 'connecting'
  private _features: HostBridgeFeature[] = []
  private pending = new Map<string, PendingCall>()
  private inbound = new Map<string, InboundCall>()
  private methods = new Map<string, RegisteredMethod>()
  private eventListeners = new Map<string, Set<(payload: unknown) => void>>()
  private outbound: string[] = []
  private draining = false
  private decoder = createNdjsonDecoder()
  private connectionId: string
  private readonly payload: BridgeBootstrapPayload

  constructor(options: PiBridgeClientOptions) {
    this.payload = options.payload
    this.connectionId = options.connectionId ?? randomUUID()
  }

  get state(): HostBridgeState {
    return this._state
  }

  get processInstanceId(): string {
    return this.payload.processInstanceId
  }

  /** 向 runtime 发事件帧（pi → runtime，如 host.lifecycle handlers_ready）。 */
  emitEvent(stream: string, payload: unknown, seq?: number): boolean {
    if (this.socket === null || this._state !== 'ready') return false
    this.enqueue(
      encodeBridgeFrame({
        v: HOST_BRIDGE_PROTOCOL_VERSION,
        type: 'event',
        stream,
        ...(seq !== undefined ? { seq } : {}),
        payload,
      }),
    )
    return true
  }

  features(): readonly HostBridgeFeature[] {
    return this._features
  }

  /** 连接 + hello/hello_ok 握手。唯一 READY 事实 = hello_ok（disposition handled 不算）。 */
  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = net.connect({ path: this.payload.address })
      this.socket = socket
      let settled = false
      const settleOk = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      const settleErr = (err: Error): void => {
        if (settled) return
        settled = true
        reject(err)
      }
      socket.once('connect', () => {
        this._state = 'connecting'
        this.enqueue(
          encodeBridgeFrame({
            v: HOST_BRIDGE_PROTOCOL_VERSION,
            type: 'hello',
            connectionId: this.connectionId,
            runtimeEpoch: this.payload.runtimeEpoch,
            processInstanceId: this.payload.processInstanceId,
            ticket: this.payload.ticket,
          }),
        )
      })
      socket.on('data', (chunk: Buffer) => {
        for (const line of this.decoder.push(chunk)) {
          const frame = decodeBridgeFrame(line)
          if (frame === null) continue
          if (frame.type === 'hello_ok' && !settled) {
            this._state = 'ready'
            // feature 白名单复用协议闭集常量（S-1：手抄数组会随闭集演化漂移）。
            const negotiated = new Set<string>(HOST_BRIDGE_FEATURES)
            this._features = frame.features.filter((f): f is HostBridgeFeature =>
              negotiated.has(f),
            )
            settleOk()
            continue
          }
          this.handleFrame(frame)
        }
      })
      socket.on('error', (err: Error) => {
        this.failAll('transport_closed', err.message)
        settleErr(err)
      })
      socket.on('close', () => {
        if (this._state === 'ready') this._state = 'degraded'
        this.failAll('transport_closed', 'host bridge socket closed')
        // connect 阶段 server 干净 FIN（无 hello_ok）→ settleErr 结算（原实现只 failAll
        // 不 settle，connect 永挂且 state 卡 connecting——检查报告 §2.1 缺陷）。
        settleErr(new Error('host bridge socket closed before hello_ok'))
      })
    })
  }

  call(method: string, params?: unknown, options?: HostBridgeCallOptions): Promise<unknown> {
    if (this._state !== 'ready' || this.socket === null) {
      return Promise.reject(
        new ChannelRpcError({
          code: 'not_connected',
          message: `host bridge is not ready (state=${this._state})`,
          method,
          requestId: '',
          outcome: 'not_sent',
        }),
      )
    }
    if (options?.signal?.aborted === true) {
      return Promise.reject(
        new ChannelRpcError({ code: 'cancelled', message: 'cancelled before send', method, requestId: '', outcome: 'not_sent' }),
      )
    }
    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const signal = options?.signal
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        entry.cleanup()
        if (entry.written) {
          this.enqueue(encodeBridgeFrame({ v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'cancel', id, reason: 'aborted' }))
        }
        reject(
          new ChannelRpcError({
            code: 'cancelled',
            message: 'call cancelled locally',
            method,
            requestId: id,
            outcome: entry.written ? 'unknown' : 'not_sent',
          }),
        )
      }
      const cleanup = (): void => signal?.removeEventListener('abort', onAbort)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { id, method, resolve, reject, written: false, cleanup })
      this.enqueue(
        encodeBridgeFrame({
          v: HOST_BRIDGE_PROTOCOL_VERSION,
          type: 'call',
          id,
          method,
          params: params ?? {},
          ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        }),
      )
    })
  }

  on(stream: string, listener: (payload: unknown) => void): () => void {
    let set = this.eventListeners.get(stream)
    if (set === undefined) {
      set = new Set()
      this.eventListeners.set(stream, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  }

  registerMethod(
    owner: string,
    method: string,
    handler: (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown,
  ): () => void {
    const existing = this.methods.get(method)
    if (existing !== undefined && existing.owner !== owner) {
      throw new Error(`host bridge method "${method}" already registered by owner "${existing.owner}" (owner "${owner}" rejected)`)
    }
    this.methods.set(method, { owner, handler })
    return () => {
      const cur = this.methods.get(method)
      if (cur !== undefined && cur.owner === owner) this.methods.delete(method)
    }
  }

  /** 主动断开（进程退出 / 测试 teardown）。 */
  close(): void {
    this.socket?.destroy()
    this.socket = null
    this._state = 'degraded'
    this.failAll('transport_closed', 'client closed')
  }

  // ── 内部 ──

  private enqueue(line: string): void {
    this.outbound.push(line + '\n')
    if (!this.draining) this.drain()
  }

  private drain(): void {
    const socket = this.socket
    if (socket === null || socket.destroyed) {
      this.draining = false
      return
    }
    while (this.outbound.length > 0) {
      const chunk = this.outbound.shift() as string
      if (chunk.includes('"type":"call"')) {
        this.markNextCallWritten(chunk)
      }
      const ok = socket.write(chunk)
      if (!ok) {
        this.draining = true
        socket.once('drain', () => {
          this.draining = false
          this.drain()
        })
        return
      }
    }
    this.draining = false
  }

  /** 帧已进入 socket 写缓冲 → pending.written=true（断连后 outcome 归 unknown 的依据）。 */
  private markNextCallWritten(chunk: string): void {
    try {
      const callId = readCallIdFromFrame(JSON.parse(chunk))
      if (callId !== undefined) {
        const entry = this.pending.get(callId)
        if (entry !== undefined) entry.written = true
      }
    } catch (error) {
      // 帧由本类 encodeBridgeFrame 产出，解析失败不可达；留痕防静默
      logger.warn('markNextCallWritten parse failed', { reason: error instanceof Error ? error.message : String(error) })
    }
  }

  private handleFrame(frame: BridgeFrame): void {
    switch (frame.type) {
      case 'result': {
        const entry = this.pending.get(frame.id)
        if (entry === undefined) return
        this.pending.delete(frame.id)
        entry.cleanup()
        if (frame.ok) {
          entry.resolve(frame.value)
        } else {
          entry.reject(
            new ChannelRpcError({
              code: frame.error.code,
              message: frame.error.message,
              hint: frame.error.hint,
              data: frame.error.data,
              method: entry.method,
              requestId: frame.id,
              outcome: 'answered',
            }),
          )
        }
        return
      }
      case 'call': {
        void this.handleIncomingCall(frame.id, frame.method, frame.params)
        return
      }
      case 'cancel': {
        // MF-5：runtime → pi 的取消帧——按入站表 abort handler signal 并 reject 原始
        // 等待（handleIncomingCall 的 settle 经 inbound.settle 同步解绑）。
        const inbound = this.inbound.get(frame.id)
        if (inbound !== undefined) {
          this.inbound.delete(frame.id)
          inbound.controller.abort(new Error('cancelled by runtime cancel frame'))
          inbound.settle(new Error('cancelled by runtime'))
        }
        return
      }
      case 'event': {
        const listeners = this.eventListeners.get(frame.stream)
        if (listeners !== undefined) {
          for (const l of listeners) {
            try {
              l(frame.payload)
            } catch (error) {
              // listener 异常隔离：不影响其它订阅者；留痕防静默
              logger.warn('event listener threw', { reason: error instanceof Error ? error.message : String(error) })
            }
          }
        }
        return
      }
      default:
        return
    }
  }

  private async handleIncomingCall(id: string, method: string, params: unknown): Promise<void> {
    const registered = this.methods.get(method)
    if (registered === undefined) {
      this.enqueue(
        encodeBridgeFrame({
          v: HOST_BRIDGE_PROTOCOL_VERSION,
          type: 'result',
          id,
          ok: false,
          error: { code: 'method_unavailable', message: `pi method not registered: ${method}` },
        }),
      )
      return
    }
    const controller = new AbortController()
    const inbound: InboundCall = {
      controller,
      settle: (err: Error) => {
        this.inbound.delete(id)
        this.enqueue(
          encodeBridgeFrame({
            v: HOST_BRIDGE_PROTOCOL_VERSION,
            type: 'result',
            id,
            ok: false,
            error: { code: 'cancelled', message: err.message },
          }),
        )
      },
    }
    this.inbound.set(id, inbound)
    try {
      const value = await registered.handler(params, controller.signal)
      this.inbound.delete(id)
      this.enqueue(encodeBridgeFrame({ v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'result', id, ok: true, value }))
    } catch (error) {
      const code = errorCodeOfHandlerError(error)
      this.inbound.delete(id)
      this.enqueue(
        encodeBridgeFrame({
          v: HOST_BRIDGE_PROTOCOL_VERSION,
          type: 'result',
          id,
          ok: false,
          error: { code, message: error instanceof Error ? error.message : String(error) },
        }),
      )
    }
  }

  private failAll(code: string, message: string): void {
    for (const [, inbound] of this.inbound) {
      inbound.controller.abort(new Error(message))
    }
    this.inbound.clear()
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(
        new ChannelRpcError({
          code,
          message,
          method: entry.method,
          requestId: id,
          outcome: entry.written ? 'unknown' : 'not_sent',
        }),
      )
    }
  }
}

/**
 * 进程级单例装配：槽已有同版本、READY 且同一 processInstanceId 的实例 → 复用
 * （重复 bootstrap 幂等）；槽 version 不一致 → 显式抛错（跨版本槽污染，禁止静默共享）；
 * 非 READY 或 processInstanceId 不等（新 runtime 进程实例下发的新票据）→ 旧实例先 close
 * 再重建（新票据不能被旧连接吞掉，否则 runtime 侧 bridgeReady 永挂）。
 */
export function installPiBridgeClient(payload: BridgeBootstrapPayload): PiBridgeClient { // oe-exempt:20261228:wip:WP-B bootstrap command consumes this entry
  const slot = (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
  if (typeof slot === 'object' && slot !== null) {
    const rec = slot as Partial<HostBridgeSlot>
    if (rec.version !== HOST_BRIDGE_CLIENT_SLOT_VERSION) {
      throw new Error(
        `host bridge client slot version mismatch (slot=${String(rec.version)} expected=${HOST_BRIDGE_CLIENT_SLOT_VERSION}); ` +
          'a different pi-host-bridge build already claimed this process slot',
      )
    }
    if (
      rec.channel instanceof PiBridgeClient &&
      rec.channel.state === 'ready' &&
      rec.channel.processInstanceId === payload.processInstanceId
    ) {
      return rec.channel
    }
    // 非 READY 旧实例（connecting 卡死 / degraded）或跨 processInstanceId 的旧实例
    // 替换前 close——不泄漏旧 socket 与 pending。
    if (rec.channel instanceof PiBridgeClient) rec.channel.close()
  }
  const client = new PiBridgeClient({ payload })
  setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: client })
  return client
}
