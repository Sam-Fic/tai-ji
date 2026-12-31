/**
 * HostBridgeServer —— runtime 侧 Host Bridge 本地 IPC 服务端。
 *
 * 结构（设计 §4 / §15.3）：本地 IPC listen（UDS / named pipe）、ticket/principal/
 * connection 注册表、双向 method router、事件驱动 handlers_ready 就绪、runtime→pi
 * 反向调用。GUI 队列（HostDialogQueue）与 pending UI 单表在外部注入，本文件只负责
 * 传输与身份。
 *
 * 可靠性语义（§12）：断连不重放未知结果的写请求（outcome:'unknown'）；无 ping /
 * heartbeat / hello timeout / 任务超时（ADR-0190）。
 */
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'
import {
  ChannelRpcError,
  HOST_BRIDGE_FEATURES,
  HOST_BRIDGE_PROTOCOL_VERSION,
  createNdjsonDecoder,
  decodeBridgeFrame,
  encodeBridgeFrame,
  type BridgeCallContext,
  type BridgeFrame,
  type BridgePrincipal,
  type HostBridgeFeature,
} from '@zhushanwen/extension-protocol/host-bridge'
import { OutboundQueue } from './outbound-queue'
import { PrincipalRegistry, type Binding } from './principal-registry'
import type { MethodRouter } from './method-router'

/** IPC unix domain socket 文件权限：owner 读写（防同机其他用户经 socket 直连桥）。 */
const IPC_ENDPOINT_FILE_MODE = 0o600

export type BridgeConnection = {
  connectionId: string
  processInstanceId: string
  binding: Binding
  socket: net.Socket
  queue: OutboundQueue
  /**
   * 握手协商的能力特性集（hello_ok 时冻结；MF-9 feature 策略校验输入——
   * 服务端回包即全量 HOST_BRIDGE_FEATURES，客户端按同闭集过滤，两端一致）。
   */
  features: readonly HostBridgeFeature[]
  pendingToPi: Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void; method: string; abort: AbortController }>
  /** 入站（pi → runtime）call 的取消句柄表（MF-5：cancel 帧按此 abort handler signal）。 */
  inboundCalls: Map<string, AbortController>
  /** MF-7 round2：单调水位 high-water mark（unready 清当前态但不清水位，防旧代际重放复活 ready）。 */
  lastGenerationWatermark: number
  handlersReadyGeneration: number | undefined
  readyWaiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>
  closed: boolean
}

export type BridgeCallIdentity = {
  ownerSessionId: string
  callerSessionId: string
  actor: BridgeCallContext['actor']
}

export type HostBridgeServerOptions = {
  address: string
  registry?: PrincipalRegistry
  router: MethodRouter
  /** 主体 → 会话身份（ownerSessionId / callerSessionId / actor），按请求受理时求值 */
  resolveIdentity: (binding: Binding) => BridgeCallIdentity
  /** 孙 pi 连接认证成功（child.ready 事实源） */
  onChildReady?: (parentProcessInstanceId: string, childProcessInstanceId: string) => void
  /** 孙 pi 在 READY 前断连/被撤销（child.ready_failed 事实源） */
  onChildReadyFailed?: (parentProcessInstanceId: string, childProcessInstanceId: string, reason: string) => void
  /** 连接断开/撤销（MF-5：组合根接 dialogQueue.cancelByOrigin + bridge dialog 收尸） */
  onConnectionClosed?: (processInstanceId: string, bindingKind: 'main' | 'subagent', binding?: Binding) => void
  onLog?: (msg: string, detail?: Record<string, unknown>) => void
}

export class HostBridgeServer {
  readonly registry: PrincipalRegistry
  private server: net.Server | null = null
  private connections = new Map<string, BridgeConnection>()
  private readonly address: string
  private readonly router: MethodRouter
  private readonly resolveIdentity: HostBridgeServerOptions['resolveIdentity']
  private readonly onChildReady: HostBridgeServerOptions['onChildReady']
  private readonly onChildReadyFailed: HostBridgeServerOptions['onChildReadyFailed']
  private readonly onConnectionClosed: HostBridgeServerOptions['onConnectionClosed']
  private readonly onLog: (msg: string, detail?: Record<string, unknown>) => void
  private closing = false

  constructor(options: HostBridgeServerOptions) {
    this.address = options.address
    this.registry = options.registry ?? new PrincipalRegistry(options.address)
    this.router = options.router
    this.resolveIdentity = options.resolveIdentity
    this.onChildReady = options.onChildReady
    this.onChildReadyFailed = options.onChildReadyFailed
    this.onConnectionClosed = options.onConnectionClosed
    this.onLog = options.onLog ?? (() => {})
  }

  get runtimeEpoch(): string {
    return this.registry.runtimeEpoch
  }

  get endpointAddress(): string {
    return this.address
  }

  /** 监听；run/ 目录 0700，socket 0600；只对 ENOENT/ECONNREFUSED 死残留清理。 */
  async listen(): Promise<void> {
    const ipc = getIpcEndpoint()
    ipc.assertAddressLength(this.address)
    const dir = path.dirname(this.address)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (ipc.leavesFileResidue && fs.existsSync(this.address)) {
      const alive = await ipc.probe(this.address)
      if (alive) {
        throw new Error(`host bridge endpoint already has a live listener: ${this.address}`)
      }
      fs.unlinkSync(this.address)
    }
    this.server = net.createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      const srv = this.server as net.Server
      srv.once('error', reject)
      srv.listen(this.address, () => {
        srv.removeListener('error', reject)
        if (ipc.leavesFileResidue) {
          try {
            fs.chmodSync(this.address, IPC_ENDPOINT_FILE_MODE)
          } catch (err) {
            this.onLog('host-bridge chmod failed', { error: String(err) })
          }
        }
        resolve()
      })
    })
  }

  async close(): Promise<void> {
    this.closing = true
    for (const conn of [...this.connections.values()]) conn.socket.destroy()
    this.connections.clear()
    const srv = this.server
    this.server = null
    if (srv !== null) {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    if (getIpcEndpoint().leavesFileResidue && fs.existsSync(this.address)) {
      try {
        fs.unlinkSync(this.address)
      } catch (err) {
        // 已删或权限问题：下次启动探活清理（best-effort，不阻断关闭流程）
        console.warn('[host-bridge] ipc endpoint residue cleanup failed:', err)
      }
    }
  }

  /** 当前连接（诊断/测试）。 */
  connectionOf(processInstanceId: string): BridgeConnection | undefined {
    return this.connections.get(processInstanceId)
  }

  private accept(socket: net.Socket): void {
    const decoder = createNdjsonDecoder()
    let conn: BridgeConnection | undefined
    const pendingFrames: BridgeFrame[] = []
    socket.on('data', (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        const frame = decodeBridgeFrame(line)
        if (frame === null) continue
        if (conn === undefined) {
          if (frame.type === 'hello') {
            conn = this.handleHello(socket, frame)
            if (conn === undefined) {
              socket.destroy()
              return
            }
            for (const f of pendingFrames.splice(0)) this.handleFrame(conn, f)
          } else {
            pendingFrames.push(frame)
          }
          continue
        }
        this.handleFrame(conn, frame)
      }
    })
    socket.on('error', () => {
      // close 事件统一结算
    })
    socket.on('close', () => {
      if (conn !== undefined) this.dropConnection(conn, 'transport_closed', 'socket closed')
    })
  }

  private handleHello(socket: net.Socket, frame: Extract<BridgeFrame, { type: 'hello' }>): BridgeConnection | undefined {
    if (frame.v !== HOST_BRIDGE_PROTOCOL_VERSION) {
      this.sendRaw(socket, { v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'result', id: '', ok: false, error: { code: 'invalid_params', message: 'protocol version mismatch' } })
      return undefined
    }
    const binding = this.registry.authenticate(frame.processInstanceId, frame.ticket, frame.runtimeEpoch)
    if (binding === undefined) {
      this.onLog('host-bridge hello rejected', { processInstanceId: frame.processInstanceId })
      return undefined
    }
    // 同主体新有效连接替代旧连接（旧连接 pending 按断连结算）
    const previous = this.connections.get(binding.processInstanceId)
    if (previous !== undefined) this.dropConnection(previous, 'transport_closed', 'replaced by new connection')
    const queue = new OutboundQueue(
      {
        write: (chunk) => {
          try {
            return socket.write(chunk)
          } catch (err) {
            // 半关闭/destroyed 流上的同步抛错：上抛给 OutboundQueue 关闭队列，挂起由 close 事件结算
            throw err instanceof Error ? err : new Error(String(err))
          }
        },
        once: (event, listener) => socket.once(event, listener),
      },
      (err) => this.onLog('host-bridge write failed', { error: String(err) }),
    )
    const conn: BridgeConnection = {
      connectionId: frame.connectionId,
      processInstanceId: binding.processInstanceId,
      binding,
      socket,
      queue,
      features: [...HOST_BRIDGE_FEATURES],
      pendingToPi: new Map(),
      inboundCalls: new Map(),
      lastGenerationWatermark: 0,
      handlersReadyGeneration: undefined,
      readyWaiters: [],
      closed: false,
    }
    this.connections.set(binding.processInstanceId, conn)
    queue.enqueue(
      encodeBridgeFrame({
        v: HOST_BRIDGE_PROTOCOL_VERSION,
        type: 'hello_ok',
        connectionId: frame.connectionId,
        features: [...HOST_BRIDGE_FEATURES],
      }),
    )
    if (binding.kind === 'subagent') {
      this.onChildReady?.(binding.parentProcessInstanceId, binding.processInstanceId)
    }
    return conn
  }

  private sendRaw(socket: net.Socket, frame: BridgeFrame): void {
    try {
      socket.write(encodeBridgeFrame(frame) + '\n')
    } catch (err) {
      // 写失败由 close 事件结算（best-effort：不在写路径上抛，避免中断帧循环）
      console.warn('[host-bridge] frame send failed:', err)
    }
  }

  private handleFrame(conn: BridgeConnection, frame: BridgeFrame): void {
    switch (frame.type) {
      case 'call': {
        void this.handleCall(conn, frame.id, frame.method, frame.params, frame.idempotencyKey)
        return
      }
      case 'result': {
        const pending = conn.pendingToPi.get(frame.id)
        if (pending === undefined) return
        conn.pendingToPi.delete(frame.id)
        if (frame.ok) {
          pending.resolve(frame.value)
        } else {
          pending.reject(
            new ChannelRpcError({
              code: frame.error.code,
              message: frame.error.message,
              hint: frame.error.hint,
              data: frame.error.data,
              method: pending.method,
              requestId: frame.id,
              outcome: 'answered',
            }),
          )
        }
        return
      }
      case 'cancel': {
        // MF-5：cancel 帧的发起方是 pi（取消它发起的 call）→ 查入站表 abort handler
        // signal；pendingToPi 表是 runtime→pi 方向的 pending（由 callPi 的 signal abort
        // 主动发 cancel 帧管理），两表方向不同不可混查（原实现误查 pendingToPi 恒 miss）。
        const inbound = conn.inboundCalls.get(frame.id)
        if (inbound !== undefined) {
          conn.inboundCalls.delete(frame.id)
          inbound.abort(new Error('cancelled by pi cancel frame'))
        }
        const pending = conn.pendingToPi.get(frame.id)
        if (pending !== undefined) pending.abort.abort()
        return
      }
      case 'event': {
        this.handleEvent(conn, frame.stream, frame.payload)
        return
      }
      default:
        return
    }
  }

  private handleEvent(conn: BridgeConnection, stream: string, payload: unknown): void {
    if (stream !== 'host.lifecycle') return
    const rec = payload as { type?: unknown; generation?: unknown; sessionId?: unknown } | null
    if (rec === null || typeof rec !== 'object') return
    // MF-7：session_shutdown → handlers_unready——清代际（isMainReady 转 false），已挂起
    // waiter 保留等待新代际 handlers_ready（switch 空窗语义：挂起而非失败）。
    if (rec.type === 'handlers_unready') {
      conn.handlersReadyGeneration = undefined
      return // lastGenerationWatermark 保留——空窗后旧代际重放不得复活 ready
    }
    if (rec.type !== 'handlers_ready') return
    // MF-7：handlers_ready 必须携带合法单调 generation（畸形/回退代际不置 ready），
    // 且 sessionId 与连接当前会话身份一致（main 绑定动态求值）。
    const generation = rec.generation
    // MF-7 round2：必须为正整数（Number.isInteger）——小数代际（如 1.5）被接受会污染
    // 单调门，随后到达的正常整数被误判 stale。
    if (typeof generation !== 'number' || !Number.isInteger(generation) || generation <= 0) {
      this.onLog('host-bridge handlers_ready rejected: malformed generation', {
        processInstanceId: conn.processInstanceId,
        generation: String(generation),
      })
      return
    }
    if (generation <= conn.lastGenerationWatermark) {
      this.onLog('host-bridge handlers_ready rejected: stale generation', {
        processInstanceId: conn.processInstanceId,
        generation: String(generation),
      })
      return
    }
    const currentSessionId = conn.binding.kind === 'main' ? conn.binding.resolveSessionId() : undefined
    if (currentSessionId !== undefined && rec.sessionId !== currentSessionId) {
      this.onLog('host-bridge handlers_ready rejected: session mismatch', {
        processInstanceId: conn.processInstanceId,
        eventSessionId: String(rec.sessionId),
        currentSessionId,
      })
      return
    }
    conn.handlersReadyGeneration = generation
    conn.lastGenerationWatermark = generation
    for (const waiter of conn.readyWaiters.splice(0)) waiter.resolve()
  }

  private async handleCall(
    conn: BridgeConnection,
    id: string,
    method: string,
    params: unknown,
    idempotencyKey: string | undefined,
  ): Promise<void> {
    const identity = this.resolveIdentity(conn.binding)
    const controller = new AbortController()
    conn.inboundCalls.set(id, controller)
    const ctx: BridgeCallContext = {
      principal: this.registry.principalOf(conn.binding),
      processInstanceId: conn.processInstanceId,
      ownerSessionId: identity.ownerSessionId,
      callerSessionId: identity.callerSessionId,
      actor: identity.actor,
      signal: controller.signal,
      // MF-9：协商 feature 集从连接握手事实注入（不可由调用方 payload 伪造）。
      features: conn.features,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    }
    let outcome: Awaited<ReturnType<MethodRouter['dispatch']>>
    try {
      outcome = await this.router.dispatch(method, params, ctx)
    } finally {
      conn.inboundCalls.delete(id)
    }
    if (conn.closed) return
    conn.queue.enqueue(
      outcome.ok
        ? encodeBridgeFrame({ v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'result', id, ok: true, value: outcome.value })
        : encodeBridgeFrame({ v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'result', id, ok: false, error: outcome.error }),
    )
  }

  private dropConnection(conn: BridgeConnection, code: string, message: string): void {
    if (conn.closed) return
    conn.closed = true
    if (!conn.socket.destroyed) conn.socket.destroy()
    conn.queue.close()
    // MF-5：断连结算全部入站 handler signal（pi→runtime 的 dispatch/对话框不随断连中止
    // 会残留挂起表与僵尸 present）。
    for (const [callId, controller] of conn.inboundCalls) {
      conn.inboundCalls.delete(callId)
      controller.abort(new Error('transport_closed: bridge connection dropped'))
    }
    if (this.connections.get(conn.processInstanceId) === conn) this.connections.delete(conn.processInstanceId)
    for (const [id, pending] of conn.pendingToPi) {
      conn.pendingToPi.delete(id)
      pending.reject(new ChannelRpcError({ code, message, method: pending.method, requestId: id, outcome: 'unknown' }))
    }
    const err = new ChannelRpcError({ code, message, method: '', requestId: '', outcome: 'not_sent' })
    for (const waiter of conn.readyWaiters.splice(0)) waiter.reject(err)
    if (conn.binding.kind === 'subagent' && conn.handlersReadyGeneration === undefined) {
      this.onChildReadyFailed?.(conn.binding.parentProcessInstanceId, conn.processInstanceId, message)
    }
    // MF-6：断连撤销子主体票据——旧票据可持续重连顶替当前连接（同 processInstanceId 新
    // hello 会 drop 旧连接，持旧票者可踢新连接）。撤销 = binding 删除，票据一次性。
    if (conn.binding.kind === 'subagent') {
      this.registry.revoke(conn.processInstanceId)
    }
    // MF-11：幂等缓存生命周期——断连清理该主体全部条目（settle 已解除大部分，此处
    // 承接在途/异常残留；撤销链路同口）。
    this.router.purgeProcess(conn.processInstanceId)
    this.onConnectionClosed?.(conn.processInstanceId, conn.binding.kind, conn.binding)
  }

  /** 撤销主体（进程退出 / 根会话销毁）：关连接 + 清票据 + 结算所有挂起 + 清幂等缓存。 */
  revoke(processInstanceId: string): string[] {
    this.router.purgeProcess(processInstanceId)
    const revoked = this.registry.revoke(processInstanceId)
    for (const id of revoked) {
      const conn = this.connections.get(id)
      if (conn !== undefined) {
        conn.socket.destroy()
        this.dropConnection(conn, 'transport_closed', 'principal revoked')
      }
    }
    return revoked
  }

  /**
   * 等待某主体完成 session 级 handler 注册（handlers_ready 事件驱动；不超时、不判死）。
   * 未到位挂起普通 pending promise，收到 handlers_ready 或进程退出/断连事件分别结算。
   */
  waitForHandlersReady(processInstanceId: string): Promise<void> {
    const conn = this.connections.get(processInstanceId)
    if (conn === undefined) {
      return Promise.reject(
        new ChannelRpcError({ code: 'not_connected', message: 'no active bridge connection', method: '', requestId: '', outcome: 'not_sent' }),
      )
    }
    if (conn.handlersReadyGeneration !== undefined) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      conn.readyWaiters.push({ resolve, reject })
    })
  }

  /** runtime → pi 反向调用。 */
  async callPi(
    processInstanceId: string,
    method: string,
    params?: unknown,
    options?: { signal?: AbortSignal; idempotencyKey?: string; waitReady?: boolean },
  ): Promise<unknown> {
    if (options?.waitReady !== false) await this.waitForHandlersReady(processInstanceId)
    const conn = this.connections.get(processInstanceId)
    if (conn === undefined || conn.closed) {
      throw new ChannelRpcError({ code: 'not_connected', message: 'pi connection not active', method, requestId: '', outcome: 'not_sent' })
    }
    const id = randomUUID()
    const abort = new AbortController()
    if (options?.signal !== undefined) {
      if (options.signal.aborted) {
        throw new ChannelRpcError({ code: 'cancelled', message: 'cancelled before send', method, requestId: id, outcome: 'not_sent' })
      }
      // MF-5：runtime→pi 取消——signal abort 时向 pi 发 cancel 帧（pi 侧 inbound 表
      // abort handler signal），并摘 pending、reject 调用（outcome=unknown，帧已写出）。
      options.signal.addEventListener('abort', () => {
        abort.abort()
        const live = this.connections.get(processInstanceId)
        if (live !== undefined && !live.closed) {
          this.sendRaw(live.socket, { v: HOST_BRIDGE_PROTOCOL_VERSION, type: 'cancel', id, reason: 'runtime aborted' })
        }
        const pending = live?.pendingToPi.get(id)
        if (pending !== undefined) {
          live?.pendingToPi.delete(id)
          pending.reject(new ChannelRpcError({ code: 'cancelled', message: 'runtime aborted call', method, requestId: id, outcome: 'unknown' }))
        }
      }, { once: true })
    }
    return new Promise<unknown>((resolve, reject) => {
      conn.pendingToPi.set(id, { resolve, reject, method, abort })
      conn.queue.enqueue(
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

  /** runtime → pi 事件（拉为主、推补充；可带 seq）。 */
  emitEvent(processInstanceId: string, stream: string, payload: unknown, seq?: number): boolean {
    const conn = this.connections.get(processInstanceId)
    if (conn === undefined || conn.closed) return false
    return conn.queue.enqueue(
      encodeBridgeFrame({
        v: HOST_BRIDGE_PROTOCOL_VERSION,
        type: 'event',
        stream,
        ...(seq !== undefined ? { seq } : {}),
        payload,
      }),
    )
  }
}

export type { BridgePrincipal, HostBridgeFeature }
