/**
 * 上游握手与帧解析纯助手（controller 的提取件）。
 *
 * 职责：wire 帧解析（JSON 对象判形）、auth.result 载荷的 hostInfo 提取与判据、
 * WS open / 首帧等待（超时分类：timeout / closed）、RemoteLinkError 分类异常、
 * socket 静默终止与在途握手登记簿（InFlightHandshake）。除登记簿持有一个 socket
 * 引用外全部无 this 依赖（await* 的代数失效检查由调用方以 stale 布尔传入——判定
 * 时点与原实现一致：listener 注册后同步判定）。
 *
 * 超时语义：connect/auth 等待窗均为远程网络调用超时（ADR-0190 白名单①），时长由
 * controller 注入（CONNECT_TIMEOUT_MS / AUTH_TIMEOUT_MS 缺省值在 controller）。
 *
 * 依赖方向：frames → ws + @taiji/shared。controller 消费。
 */
import type { RawData } from 'ws'
import type { RemoteLinkFailureKind, RuntimeHostInfo } from '@taiji/shared'

/** 握手期分类失败（kind ∈ RemoteLinkFailureKind 闭集；detail 面向 renderer 错误屏）。 */
export class RemoteLinkError extends Error {
  constructor(
    readonly kind: RemoteLinkFailureKind,
    message: string,
  ) {
    super(message)
    this.name = 'RemoteLinkError'
  }
}

/** 上游 auth.result 帧的已解析形态（首帧观察用）。 */
export interface UpstreamAuthResultFrame { // oe-exempt:20261201:framework:上游 auth.result 帧形状契约（remote-link 侧 wire 解析锚）
  type: unknown
  id?: unknown
  payload: unknown
}

/**
 * auth.result 载荷 → RuntimeHostInfo（shared 契约形态）。server 侧（runtime 流）把
 * hostInfo 嵌套在 payload.hostInfo（auth 回执构造：{ ok, runtimeId, hostInfo }）；
 * 客户端读该嵌套对象并按字段逐一校验，任何必填字段缺失/形态不符返回 hostInfo=null
 * （调用方按 protocol-error 处理）。serverProtocolVersion = 嵌套对象里的协议版本
 * （null = hostInfo 整体缺失或该字段缺失——旧版 server 的判别锚，调用方按
 * version-incompatible 处理）。
 */
export function extractHostInfo(payload: unknown): { hostInfo: RuntimeHostInfo | null; serverProtocolVersion: number | null } {
  if (payload === null || typeof payload !== 'object') return { hostInfo: null, serverProtocolVersion: null }
  const record = payload as Record<string, unknown>
  const hostInfoSource = record.hostInfo
  if (hostInfoSource === null || typeof hostInfoSource !== 'object') {
    return { hostInfo: null, serverProtocolVersion: null }
  }
  const hi = hostInfoSource as Record<string, unknown>
  const hasProtocolVersion = typeof hi.protocolVersion === 'number'
  const serverProtocolVersion = hasProtocolVersion ? (hi.protocolVersion as number) : null
  const hostname = hi.hostname
  const platform = hi.platform
  const osVersion = hi.osVersion
  const appVersion = hi.appVersion
  const runtimeId = hi.runtimeId
  const startedAt = hi.startedAt
  const uptime = hi.uptime
  if (
    typeof hostname !== 'string' ||
    typeof platform !== 'string' ||
    typeof osVersion !== 'string' ||
    typeof appVersion !== 'string' ||
    typeof runtimeId !== 'string' ||
    typeof startedAt !== 'number' ||
    typeof uptime !== 'number'
  ) {
    return { hostInfo: null, serverProtocolVersion }
  }
  if (!hasProtocolVersion) return { hostInfo: null, serverProtocolVersion: null }
  const protocolVersion = serverProtocolVersion
  return {
    hostInfo: {
      hostname,
      platform,
      osVersion,
      appVersion,
      protocolVersion,
      runtimeId,
      startedAt,
      uptime,
    },
    serverProtocolVersion: protocolVersion,
  }
}

/** 文本帧解析（JSON 对象才认；非 JSON / 非对象 = 协议错误面）。 */
export function parseFrame(raw: string): { type: unknown; id?: unknown; payload: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    return { type: record.type, id: typeof record.id === 'string' ? record.id : undefined, payload: record.payload }
  } catch {
    return null
  }
}

export function rawDataToText(data: RawData): string {
  return typeof data === 'string' ? data : data.toString()
}

/** 静默终止 socket（作废/清场路径）。摘除业务监听后必须挂一个常驻 no-op 'error'
 * 消费者：ws 库在 CONNECTING 态 terminate() 走 process.nextTick 异步 emit 'error'
 * （abortHandshake），无监听时该异步错误成为 uncaught exception 崩掉进程——F2 实证。 */
export function terminateQuietly(ws: import('ws').WebSocket): void {
  ws.removeAllListeners()
  ws.on('error', () => {})
  try {
    // 一律 terminate 而非 close：close() 要等对端回关闭帧，期间挂一个 ws closeTimeout（30s）
    // 兜底定时器——握手超时的对端正是不应答的形态，作废的握手不得把这个定时器带进 idle 态
    ws.terminate()
  } catch (e) {
    // best-effort 降级：监听已摘除、传输层已死，吞掉收尾异常不影响任何调用方语义
    console.warn(`[remote-link] terminateQuietly swallow: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * 在途握手 socket 登记簿（P3-7 取消即时性）：handshakeOnce 创建 socket 即登记、握手
 * 终态清空；取消/清场路径经 terminate 主动终止——裸 terminate、不摘监听，awaitOpen/
 * awaitFirstFrame 仍挂在 socket 上，error/close 事件让握手立即以 closed 分类收敛
 * （最长不等 connect+auth 各 10s 超时）；监听摘除与 no-op error 兜底归握手收尾的
 * terminateQuietly（时机 = 握手 promise 已 settle 之后，摘监听不再吞掉等待事件）。
 */
export class InFlightHandshake { // oe-exempt:20261201:framework:在途握手 socket 登记簿（取消即时性端口），单实现是契约先行常态
  private ws: import('ws').WebSocket | null = null

  /** 握手开始时登记（创建即登记，覆盖 open 等待与 auth 等待全程）。 */
  register(ws: import('ws').WebSocket): void {
    this.ws = ws
  }

  /** 握手终态清空（判等防迟到清空误伤新会话已登记的新 socket）。 */
  release(ws: import('ws').WebSocket): void {
    if (this.ws === ws) this.ws = null
  }

  /** 主动终止在途 socket；已终态（无登记）no-op。 */
  terminate(): void {
    const ws = this.ws
    if (ws === null) return
    this.ws = null
    try {
      ws.terminate()
    } catch (e) {
      // best-effort 降级：await* 的监听仍挂着消费后续事件，吞掉收尾异常不影响调用方
      console.warn(`[remote-link] in-flight handshake terminate swallow: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

/**
 * WS open 等待（超时 → timeout；error → closed；stale=true → closed 短路）。
 * stale 判定时点 = listener 注册后同步一次（与在 controller 内联时的代数检查一致）。
 */
export function awaitOpen(ws: import('ws').WebSocket, timeoutMs: number, stale: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error: RemoteLinkError | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeListener('open', onOpen)
      ws.removeListener('error', onError)
      if (error === null) resolve()
      else reject(error)
    }
    const onOpen = () => finish(null)
    const onError = (err: Error) => finish(new RemoteLinkError('closed', `无法连接远端（${err.message}）`))
    const timer = setTimeout(() => finish(new RemoteLinkError('timeout', '连接超时：远端无响应，请检查主机地址与网络')), timeoutMs)
    ws.once('open', onOpen)
    ws.once('error', onError)
    if (stale) finish(new RemoteLinkError('closed', '连接已被取消'))
  })
}

/** 首帧等待（auth.result 观察窗；超时 → timeout；close/error → closed）。 */
export function awaitFirstFrame(ws: import('ws').WebSocket, timeoutMs: number, stale: boolean): Promise<UpstreamAuthResultFrame | null> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error: RemoteLinkError | null, frame: UpstreamAuthResultFrame | null = null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeListener('message', onMessage)
      ws.removeListener('close', onClose)
      ws.removeListener('error', onError)
      if (error === null) resolve(frame)
      else reject(error)
    }
    const onMessage = (data: RawData) => {
      finish(null, parseFrame(rawDataToText(data)))
    }
    const onClose = () => finish(new RemoteLinkError('closed', '远端在握手完成前关闭了连接'))
    const onError = (err: Error) => finish(new RemoteLinkError('closed', `连接错误（${err.message}）`))
    const timer = setTimeout(() => finish(new RemoteLinkError('timeout', '握手超时：远端未回应 auth')), timeoutMs)
    ws.on('message', onMessage)
    ws.once('close', onClose)
    ws.once('error', onError)
    if (stale) finish(new RemoteLinkError('closed', '连接已被取消'))
  })
}
