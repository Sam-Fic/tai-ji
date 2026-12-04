/**
 * 本地代理 server（remote 模式的 renderer 侧端点，desktop-remote-connect 设计 §2 方案 B）。
 *
 * renderer 永远连 `ws://localhost:<port>`；remote 模式下该端口是本代理（绑 127.0.0.1
 * 临时端口），代理把本机 renderer 与远程 runtime WS 桥接：
 *
 * - 下游（renderer → 代理）：复刻 runtime 的 auth 握手（首帧 `{type:'auth',
 *   payload:{token}}`，比对当前 spawn token；通过回 `{type:'auth.result',
 *   payload:{ok:true, runtimeId}}`——与 runtime connection-manager 的回执逐字段同形，
 *   renderer 的「连的是谁」核对锚保持一致）。信任本机 renderer：token 是唯一判据，
 *   回环绑定（127.0.0.1）是信任边界——本机其他用户进程本就可信面（与 renderer 同级）。
 * - 上游（代理 → 远程 runtime）：由 RemoteLinkController 持有（attachUpstream 注入）；
 *   上游就绪后双向透传 JSON 帧（text 原样转发，不做协议理解——协议理解的唯一消费点
 *   是 controller 的观察回调）。
 * - 断线策略：上游断开（本端未发起断开）→ 下游保持连接不关，代理 server 本身不停
 *   （下游重连目标稳定），仅回调通知 controller 进 reconnecting——关下游会让 renderer
 *   的 core ws-client 停在 failed 终态无法自愈（任何关闭码都不自动重连的既有裁决）。
 * - 上游未就绪窗口内的下游 RPC 帧（带 id）：回 error envelope（code=upstream_unavailable，
 *   id 原样回填）——renderer 的 pending RPC 得到显式失败而不是永久悬挂（对齐「失败
 *   显式上报」原则）；无 id 帧（订阅类）静默丢弃（对齐 runtime pre-auth drop 语义）。
 *   上游 CLOSING 窗口（关闭帧已到、TCP 未断）按未就绪处理：此时 send 必败。
 * - 订阅意图登记：authed 下游的 session.subscribe / session.unsubscribe 帧按 payload
 *   .sessionId 维护每连接订阅集合（透传行为不变）；上游挂接（attachUpstream，controller
 *   首连与重连成功的唯一接线点）即按集合并集代发 session.subscribe 补建远端侧订阅——
 *   远端对断开的上游 ws 已 unsubscribeAll，而下游不掉线（renderer 无自身重连触发器），
 *   不代发则活跃会话的会话级推送（bus.publish 只推订阅者）静默停流。
 *
 * 多 renderer：代理持下游连接池，支持任意个 renderer 同时连（每个独立 auth）；上游
 * 单连接共享，reply 按 id 回填由 renderer 侧自行匹配，非匹配 id 被 renderer 丢弃。
 *
 * 依赖方向：proxy-server → ws + node:http + @taiji/shared（常量）。无 electron 依赖。
 */
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { MAX_WS_PAYLOAD_BYTES } from '@taiji/shared'

/** auth 失败关闭码（RFC 6455 policy violation；对齐 runtime connection-manager 同值）。 */
const WS_CLOSE_POLICY_VIOLATION = 1008

/** 上游断开时下游关闭码（normal closure——下游按普通断连处理，走自身重连机制）。 */
const WS_CLOSE_NORMAL = 1000

/** 非 upgrade 的普通 HTTP 请求响应码（纯 WS upgrade 通道，无 HTTP 面）。 */
const HTTP_NOT_FOUND = 404

/**
 * 下游 auth 凭据源（controller 注入，每次下游握手热读）：token = 当前 spawn token
 * （renderer 从快照拿到并随首帧携带）；runtimeId = auth 回执的「连的是谁」锚——
 * 必须与 renderer 持有的快照 runtimeId 一致，否则 renderer fail-fast。null =
 * 本机 runtime 未启动（无 spawn 凭据），fail-closed 拒绝下游 auth。
 */
export interface ProxySpawnAuthSource { // oe-exempt:20261201:framework:代理下游 spawn-token 来源端口（DI 解耦 supervisor 直依）
  getSpawnAuth(): { token: string; runtimeId: string | null } | null
}

/** 最小帧解析（JSON 文本帧 → {type, id?, sessionId?}；用于 error envelope 的 id 回填与订阅意图登记，不做协议校验）。 */
interface ParsedFrameHead { // oe-exempt:20261201:framework:代理帧头解析形状契约（透传协议的内部 wire 形状）
  type: unknown
  id?: unknown
  /** payload.sessionId（存在且为非空字符串时登记；session.subscribe/unsubscribe 意图判定用）。 */
  sessionId?: unknown
}

function parseFrameHead(raw: string): ParsedFrameHead | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    const head: ParsedFrameHead = { type: record.type }
    if (typeof record.id === 'string') head.id = record.id
    const payload = record.payload
    if (payload !== null && typeof payload === 'object') {
      const sessionId = (payload as Record<string, unknown>).sessionId
      if (typeof sessionId === 'string' && sessionId.length > 0) head.sessionId = sessionId
    }
    return head
  } catch {
    return null
  }
}

/** 下游连接登记项（authed = 已通过本地 auth；未 auth 连接只受理 auth 帧）。 */
interface DownstreamConnection { // oe-exempt:20261201:framework:代理下游连接池条目契约（连接池管理内部端口）
  ws: WebSocket
  authed: boolean
  /** 该连接已登记订阅意图的 sessionId 集合（session.subscribe/unsubscribe 帧维护；连接关闭随条目一并消失）。 */
  readonly subscriptions: Set<string>
}

/**
 * 本地代理 server。生命周期归 RemoteLinkController：connect 时 start + attachUpstream，
 * teardown 时 stop（一并关全部下游）。上游断开不 stop server（下游重连目标保持稳定）。
 */
export class LocalProxyServer {
  private readonly httpServer: Server
  private wss: WebSocketServer | null = null
  private readonly downstreams = new Map<WebSocket, DownstreamConnection>()
  /** 上游连接（controller attach；ready = auth 握手已完成、可双向透传）。 */
  private upstream: WebSocket | null = null
  private upstreamReady = false
  /** 上游断开回调（controller 据此进 reconnecting）。 */
  private onUpstreamClosed: (() => void) | null = null
  /** 上游帧观察回调（controller 据此解析 auth.result / runtime.restart.ack）。 */
  private onUpstreamFrame: ((raw: string) => void) | null = null

  constructor(
    private readonly spawnAuthSource: ProxySpawnAuthSource,
    /** 下游 auth 被拒时的告警出口（mainLogger 注入；缺省 console）。 */
    private readonly warn: (message: string) => void = (message) => console.warn(message),
  ) {
    // 纯 WS upgrade 通道：非 upgrade 的普通 HTTP 请求一律 404（无 /health——本代理是
    // 私有端点，健康面归 controller 状态，不暴露 HTTP 口）
    this.httpServer = createServer((_req, res) => {
      res.writeHead(HTTP_NOT_FOUND)
      res.end()
    })
  }

  /** 监听端口（未启动为 null；127.0.0.1 临时端口，start 由内核分配）。 */
  get listeningPort(): number | null {
    const address = this.httpServer.address()
    return address !== null && typeof address === 'object' ? address.port : null
  }

  /** 当前 authed 下游连接数（观测用）。 */
  get downstreamCount(): number {
    let count = 0
    for (const connection of this.downstreams.values()) {
      if (connection.authed) count += 1
    }
    return count
  }

  /**
   * 全部 authed 下游已订阅 sessionId 的并集（restoreSubscribedSessions 的恢复数据源）。
   * 登记含上游未就绪窗口内到达的订阅帧——该窗口的 RPC 已回 upstream_unavailable，
   * 但下游的订阅意图真实存在（renderer 侧订阅处理器同步注册、不随 RPC 失败撤销），
   * 上游恢复后须补建远端订阅。只统计 authed 连接；session.unsubscribe 即删；下游
   * 断开其条目随连接登记一并消失。
   */
  getSubscribedSessionIds(): string[] {
    const union = new Set<string>()
    for (const connection of this.downstreams.values()) {
      if (!connection.authed) continue
      for (const sessionId of connection.subscriptions) union.add(sessionId)
    }
    return [...union]
  }

  /**
   * 按登记集合经上游代发 session.subscribe，补建远端侧订阅。触发点 = attachUpstream
   * （controller 首连与重连成功的唯一接线点）：上游断开时远端 runtime 经
   * ConnectionManager onDisconnect → bus.unsubscribeAll 清掉了旧上游 ws 的全部
   * session 订阅，而代理断线策略保持下游不掉线——renderer 不经历自身断开/重连、
   * resubscribeAll 无触发点，活跃会话的流式 delta / occupancy / 队列推送会静默停流。
   * 首连时集合为空 = no-op；重连场景即订阅恢复。
   * 代发帧 id 由代理新发：reply 广播回下游时 renderer pending 表无此 id，路由按未知
   * 全局帧丢弃，不污染 renderer 侧 RPC 簿记（session 级单通道，对齐 C-comm-06）。
   * 发送失败仅告警不抛错：调用方是上游刚接通的路径，残余缺口由下一轮断线重连自愈。
   */
  private restoreSubscribedSessions(): void {
    for (const sessionId of this.getSubscribedSessionIds()) {
      const sent = this.sendUpstream(JSON.stringify({ type: 'session.subscribe', id: randomUUID(), payload: { sessionId } }))
      if (!sent) this.warn(`[remote-link] proxy resubscribe send failed (upstream not ready): session=${sessionId}`)
    }
  }

  /** 上游就绪态（controller 的 auth 握手完成后置位；透传与下游转发的闸门）。 */
  get isUpstreamReady(): boolean {
    return this.upstreamReady
  }

  /**
   * 启动监听（127.0.0.1 临时端口）。重复 start 是编程错误（controller 串行编排下
   * 不会发生）——throw 让问题显形。
   */
  start(): Promise<number> {
    if (this.wss !== null) throw new Error('[remote-link] proxy already started')
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ server: this.httpServer, maxPayload: MAX_WS_PAYLOAD_BYTES })
      this.wss = wss
      wss.on('connection', (ws: WebSocket) => this.handleDownstreamConnection(ws))
      wss.on('error', (err: Error) => {
        // ws 库会把 httpServer 的 error 转发到 wss（对齐 runtime connection-manager 注释）；
        // 权威处理在 httpServer 侧（下方 reject），此处接住防 uncaughtException
        this.warn(`[remote-link] proxy wss error: ${err.message}`)
      })
      const onError = (err: Error) => reject(err)
      this.httpServer.once('error', onError)
      this.httpServer.listen(0, '127.0.0.1', () => {
        this.httpServer.removeListener('error', onError)
        const address = this.httpServer.address()
        if (address === null || typeof address !== 'object') {
          reject(new Error('[remote-link] proxy listen returned no address'))
          return
        }
        resolve(address.port)
      })
    })
  }

  /**
   * 停止：关全部下游 + 断上游 + 关监听。幂等（未启动直接 resolve）。
   * 错误吞掉不掩盖主流程（teardown 是清理动作，socket 已死时 close 报错属常态）。
   */
  stop(): Promise<void> {
    const wss = this.wss
    if (wss === null) return Promise.resolve()
    this.wss = null
    return new Promise((resolve) => {
      this.detachUpstream()
      for (const connection of this.downstreams.keys()) {
        this.closeDownstream(connection, WS_CLOSE_NORMAL, 'proxy stopped')
      }
      this.downstreams.clear()
      this.httpServer.close(() => resolve())
      wss.close(() => undefined)
    })
  }

  /**
   * 挂上游连接（controller 的 auth 握手成功后调用；此前上游帧/下游转发均不流通）。
   * 上游断开 → 下游保持连接不关（断线策略）+ 回调 controller。挂接即恢复下游已登记
   * 的会话订阅（首连集合为空 no-op；重连场景补建被远端 unsubscribeAll 清掉的订阅，
   * 见 restoreSubscribedSessions）。
   */
  attachUpstream(ws: WebSocket, hooks: { onClosed: () => void; onFrame: (raw: string) => void }): void {
    this.upstream = ws
    this.upstreamReady = true
    this.onUpstreamClosed = hooks.onClosed
    this.onUpstreamFrame = hooks.onFrame
    ws.on('message', (data: RawData) => {
      const text = typeof data === 'string' ? data : data.toString()
      // 观察回调先行（controller 解析 auth.result / restart.ack——不消费帧，只观察）
      this.onUpstreamFrame?.(text)
      // 透传给全部 authed 下游（广播语义：initial state / seq 推送天然多路）
      for (const connection of this.downstreams.values()) {
        if (connection.authed && connection.ws.readyState === WebSocket.OPEN) {
          connection.ws.send(text)
        }
      }
    })
    ws.on('close', () => {
      const notifyClosed = this.onUpstreamClosed
      this.upstream = null
      this.upstreamReady = false
      this.onUpstreamClosed = null
      this.onUpstreamFrame = null
      // 断线策略：上游断开（本端未发起——发起路径先 detachUpstream 置空回调）→
      // 下游保持连接不关。为什么：renderer 的 core ws-client 对任何关闭码都置 failed
      // 终态且不自动重连（断线恢复时间机制删除裁决），关下游会让「远端重启→重连成功」
      // 的会话在 renderer 一腿永久停摆；保持连接后 outage 期带 id 请求回
      // upstream_unavailable 信封、无 id 帧静默丢弃，上游重连后透传自然续接。
      notifyClosed?.()
    })
    ws.on('error', (err: Error) => {
      this.warn(`[remote-link] upstream error: ${err.message}`)
    })
    this.restoreSubscribedSessions()
  }

  /** 摘上游（本端主动断开路径：先摘再 terminate——作废 socket 不做关闭握手，'close' 回调不再触发断线策略）。 */
  detachUpstream(): void {
    const ws = this.upstream
    this.upstream = null
    this.upstreamReady = false
    this.onUpstreamClosed = null
    this.onUpstreamFrame = null
    if (ws) {
      ws.removeAllListeners()
      // 摘除业务监听后挂常驻 no-op 'error' 消费者：terminate 的异步 error 走 nextTick
      // emit（同 controller terminateQuietly 的 F2 机制）
      ws.on('error', () => {})
      try {
        // 作废 socket 一律 terminate（同 terminateQuietly 不变量）：close() 对不应答
        // 关闭帧的远端会挂 30s closeTimeout，disconnect 后 idle 态残留半开 socket 与
        // 定时器（定向复审 R-复审-4）
        ws.terminate() // R-复审-4 变异锚：摘行 → detach 退回 close()
      } catch (e) {
        this.warn(`[remote-link] detachUpstream swallow: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  /** controller → 上游发送（restart 帧等）。返回 false = 上游未就绪（调用方决定语义）。 */
  sendUpstream(raw: string): boolean {
    if (!this.upstreamReady || this.upstream === null || this.upstream.readyState !== WebSocket.OPEN) {
      return false
    }
    this.upstream.send(raw)
    return true
  }

  // ── 下游连接处理 ──────────────────────────────────────────────

  private handleDownstreamConnection(ws: WebSocket): void {
    this.downstreams.set(ws, { ws, authed: false, subscriptions: new Set() })
    ws.on('message', (data: RawData) => {
      this.handleDownstreamMessage(ws, data)
    })
    ws.on('close', () => {
      this.downstreams.delete(ws)
    })
    ws.on('error', () => {
      // 下游 socket 错误（renderer 崩溃等）：close 事件随后到达清理簿记，此处仅防抛
    })
  }

  private handleDownstreamMessage(ws: WebSocket, data: RawData): void {
    const connection = this.downstreams.get(ws)
    if (!connection) return
    const text = typeof data === 'string' ? data : data.toString()
    const head = parseFrameHead(text)
    if (!connection.authed) {
      this.handleDownstreamAuth(ws, connection, head, text)
      return
    }
    // authed：auth 帧重复发送静默忽略（对齐 runtime connection-manager 同语义）
    if (head?.type === 'auth') return
    this.trackSubscriptionIntent(connection, head)
    this.forwardWhenUpstreamReady(ws, head, text)
  }

  /** 订阅意图登记（重连恢复链，见 getSubscribedSessionIds）：透传与否都登记——上游
   *  未就绪窗口的订阅 RPC 已回 upstream_unavailable，意图帧不得随之丢失。 */
  private trackSubscriptionIntent(connection: DownstreamConnection, head: ParsedFrameHead | null): void {
    if (head?.type === 'session.subscribe' && typeof head.sessionId === 'string') {
      connection.subscriptions.add(head.sessionId)
    } else if (head?.type === 'session.unsubscribe' && typeof head.sessionId === 'string') {
      connection.subscriptions.delete(head.sessionId)
    }
  }

  /** 透传闸门 = ready 标志开 且 socket 仍在 OPEN。上游 CLOSING 窗口（对端关闭帧已到、
   *  TCP 未断）ready 标志仍是 true 但 send 必败：不开闸，带 id 的 RPC 落到显式失败出口
   *  ——否则被静默丢弃，renderer 的 pending 悬挂到上游 'close' 才有回音。 */
  private forwardWhenUpstreamReady(ws: WebSocket, head: ParsedFrameHead | null, text: string): void {
    let forwardable = this.upstreamReady
    if (this.upstream?.readyState !== WebSocket.OPEN) forwardable = false
    if (forwardable) {
      this.sendUpstream(text)
      return
    }
    // 上游未就绪窗口：带 id 的 RPC 帧回显式失败（防 renderer pending 悬挂）；
    // 无 id 帧（订阅/控制类）静默丢弃（pre-auth drop 同语义）
    if (typeof head?.id === 'string') {
      this.replyUpstreamUnavailable(ws, head.id)
    }
  }

  /** 下游 auth 握手（首帧必须 auth；判据 = 当前 spawn token，热读）。 */
  private handleDownstreamAuth(ws: WebSocket, connection: DownstreamConnection, head: ParsedFrameHead | null, text: string): void {
    if (head?.type !== 'auth') {
      // 非 auth 首帧：协议错误，直接断（runtime 侧是静默丢弃；代理是私有端点，
      // 唯一合法客户端是本机 renderer——畸形首帧没有等待恢复的价值）
      this.closeDownstream(ws, WS_CLOSE_POLICY_VIOLATION, 'auth first frame expected')
      return
    }
    const spawnAuth = this.spawnAuthSource.getSpawnAuth()
    let presentedToken: unknown
    try {
      const parsed: unknown = JSON.parse(text)
      presentedToken = (parsed as { payload?: { token?: unknown } }).payload?.token
    } catch (parseError) {
      this.warn(`[remote-link] proxy downstream frame unparseable: ${parseError instanceof Error ? parseError.message : String(parseError)}`)
      presentedToken = undefined
    }
    if (spawnAuth === null || typeof presentedToken !== 'string' || presentedToken !== spawnAuth.token) {
      this.warn('[remote-link] proxy rejected downstream auth (bad token or no spawn credentials)')
      try {
        ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: false, reason: 'bad_token' } }))
      } catch (sendError) {
        this.warn(`[remote-link] proxy auth-reject send failed (socket likely dead): ${sendError instanceof Error ? sendError.message : String(sendError)}`)
      }
      this.closeDownstream(ws, WS_CLOSE_POLICY_VIOLATION, 'Unauthorized')
      return
    }
    connection.authed = true
    // auth 回执与 runtime 逐字段同形（ok + runtimeId）；hostInfo 不经此通道——
    // 远端 hostInfo 归快照装饰面（RuntimeTargetSnapshot.hostInfo），防 renderer 把
    // 远端 runtimeId 当本机实例核对锚（会 fail-fast mismatch）
    ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: spawnAuth.runtimeId } }))
  }

  /** 上游未就绪时对带 id 的下游 RPC 回 error envelope（id 原样回填，renderer 侧按 id 匹配 pending）。 */
  private replyUpstreamUnavailable(ws: WebSocket, requestId: string): void {
    try {
      ws.send(JSON.stringify({
        type: 'error',
        id: requestId,
        payload: { code: 'upstream_unavailable', message: '远程连接未就绪，请求未送达（重连中）' },
      }))
    } catch (sendError) {
      this.warn(`[remote-link] proxy upstream-unavailable reply failed (socket likely dead): ${sendError instanceof Error ? sendError.message : String(sendError)}`)
    }
  }

  private closeDownstream(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason)
    } catch (closeError) {
      // close 失败（socket 已死/半开）→ terminate 强杀（ws 库对已死 socket 安全）
      this.warn(`[remote-link] proxy downstream close failed, terminating: ${closeError instanceof Error ? closeError.message : String(closeError)}`)
      ws.terminate()
    }
  }
}
