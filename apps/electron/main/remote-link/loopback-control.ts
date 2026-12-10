/**
 * 回环控制连接（desktop-remote-connect M2 E11）：main 开关处理器发
 * runtime.remoteAccess 换绑帧的一次性 WS 客户端。
 *
 * 连接目标 = 本机 runtime 监听端口（127.0.0.1），凭据 = spawn token（supervisor 签发，
 * main 经目标快照持有）——与 renderer 的回环连接同准入面，不经 remote token 通道
 *（关态 remote 通道为空，帧必须走 spawn token 才能开关双态都可用）。握手与帧收发
 * 复用 remote-link 家族既有件（handshakeOnce / frames 纯助手）：协议形态（auth 首帧、
 * id 关联回执、版本协商）与远端互连链路同源，不另造第二套帧解析。
 *
 * 一次性语义：握手 → 发帧 → 等 ack（按 id 过滤，auth 后 initial state 广播先行属
 * 常态，跳过非目标帧）→ 即关。不持重连、不持状态——开关处理器的失败回写分派
 *（(b)/(c)/(d) 处置 + 上抛）在调用方（bridge-handlers），本模块只把 wire 结果或失败原因带回去。
 *
 * 超时语义：connect / auth / ack 三个等待窗是单次网络操作的等待上界——事件驱动等待
 *（握手 / 帧事件驱动，超界只把本次操作判失败并上抛给调用方分派），非时间判死，
 * 不在 ADR-0190 禁区；时长与 controller 既有常数同档。
 *
 * 依赖方向：本模块 → handshake.ts + frames.ts + @taiji/shared。gateway 消费，
 * 不回指 gateway（remote-link 家族单向依赖边界不变）。
 */
import { randomUUID } from 'node:crypto'
import { REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, REMOTE_REMOTE_ACCESS_FRAME_TYPE } from '@taiji/shared'
import { awaitFirstFrame, InFlightHandshake, parseFrame, rawDataToText, RemoteLinkError, terminateQuietly } from './frames.js'
import { handshakeOnce, type HandshakeDeps } from './handshake.js'

/** connect / auth 握手等待窗（与 controller 同档；单次网络等待上界，事件驱动等待非时间判死）。 */
const CONNECT_TIMEOUT_MS = 10_000
const AUTH_TIMEOUT_MS = 10_000
/** ack 等待窗（与 controller RESTART_ACK_TIMEOUT_MS 同档；单次网络等待上界，事件驱动等待非时间判死；换绑在 server 侧是毫秒级 close→listen）。 */
const ACK_TIMEOUT_MS = 10_000

/** runtime.remoteAccess.ack 载荷（shared ServerMessageMap 契约，本地形状锚）。 */
export interface RemoteAccessRebindAck { // oe-exempt:20261210:framework:wire ack 载荷的消费侧形状锚（契约 SSOT 在 shared protocol.ts）
  ok: boolean
  bound: 'lan' | 'loopback'
  detail?: string
}

/**
 * 向本机 runtime 发送换绑帧并等待 ack（一次性连接）。
 *
 * @param port runtime 监听端口（supervisor 目标快照）
 * @param token spawn token（supervisor 签发，main 持有）
 * @param enabled 开关目标态（true 重绑 0.0.0.0 / false 重绑 127.0.0.1 并踢非回环）
 * @returns ack 载荷原样（ok:false 时 detail 携 server 侧失败原因）
 * @throws 传输链路任一环失败（连接 / auth / 发送 / ack 超时 / 对端先断）——调用方凭
 *         异常消息上抛并按四分派回写（(b)/(c) 恢复点击前值，(d) 回查 /health 后按
 *         事实或最严态落盘）；ok 判定不猜不补（ack 是唯一成败信号，ADR-0122）
 */
export async function sendRuntimeRemoteAccessFrame(port: number, token: string, enabled: boolean): Promise<RemoteAccessRebindAck> {
  // announce=false：本连接无相位推进消费方（回环控制通道不进 UI 相位机），握手三步
  // 进度不外发；hostInfo 校验保留（版本协商与实例形态对齐远端互连链路，差异早暴露）。
  const deps: HandshakeDeps = {
    setPhase: () => undefined,
    handshake: new InFlightHandshake(),
    generation: () => 0,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    authTimeoutMs: AUTH_TIMEOUT_MS,
  }
  const requestId = randomUUID()
  const { ws } = await handshakeOnce(deps, '127.0.0.1', port, token, false, 0)
  try {
    ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_FRAME_TYPE, id: requestId, payload: { enabled } }))
    const ack = await awaitRebindAck(ws, requestId)
    return ack
  } finally {
    // ack 已到手（或等待已失败）：控制连接使命完成，静默清杀不留给进程生命周期
    terminateQuietly(ws)
  }
}

/**
 * 等换绑 ack（按 requestId 过滤）：auth 成功后 runtime 会立即推 initial state 广播，
 * ack 可能非首帧——非目标帧跳过继续等；目标 id 的非 ack 帧按协议错误处置。
 * 等待窗（ACK_TIMEOUT_MS）内无 ack / 连接先断 / socket 错误 → RemoteLinkError 分类抛出。
 */
function awaitRebindAck(ws: import('ws').WebSocket, requestId: string): Promise<RemoteAccessRebindAck> {
  return new Promise<RemoteAccessRebindAck>((resolve, reject) => {
    let settled = false
    const finish = (error: RemoteLinkError | null, ack?: RemoteAccessRebindAck): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeListener('message', onMessage)
      ws.removeListener('close', onClose)
      ws.removeListener('error', onError)
      if (error !== null) reject(error)
      else resolve(ack as RemoteAccessRebindAck)
    }
    const onMessage = (data: import('ws').RawData): void => {
      const frame = parseFrame(rawDataToText(data))
      // 广播帧（无 id 或 id 不同）跳过：initial state 推送与本请求无关联
      if (frame === null || frame.id !== requestId) return
      if (frame.type !== REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE) {
        finish(new RemoteLinkError('protocol-error', `换绑回执帧类型异常（type=${String(frame.type)}）`))
        return
      }
      const payload = frame.payload as Record<string, unknown> | null
      if (
        payload === null || typeof payload !== 'object' ||
        typeof payload.ok !== 'boolean' ||
        (payload.bound !== 'lan' && payload.bound !== 'loopback')
      ) {
        finish(new RemoteLinkError('protocol-error', '换绑回执载荷形态异常（缺 ok/bound）'))
        return
      }
      const detail = typeof payload.detail === 'string' ? payload.detail : undefined
      finish(null, detail === undefined ? { ok: payload.ok, bound: payload.bound } : { ok: payload.ok, bound: payload.bound, detail })
    }
    const onClose = (): void => finish(new RemoteLinkError('closed', '本机 runtime 在回执前关闭了控制连接'))
    const onError = (err: Error): void => finish(new RemoteLinkError('closed', `控制连接错误（${err.message}）`))
    const timer = setTimeout(() => finish(new RemoteLinkError('timeout', '换绑回执超时：本机 runtime 未回应 ack')), ACK_TIMEOUT_MS)
    ws.on('message', onMessage)
    ws.once('close', onClose)
    ws.once('error', onError)
  })
}
