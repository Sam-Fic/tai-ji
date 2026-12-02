/**
 * 单次上游握手流程（desktop-remote-connect M1，从 controller 提取的模块级自由函数）。
 *
 * WS open → auth 帧 → 等 auth.result → hostInfo/版本校验。首连（announce=true，推进
 * connecting/authenticating/loading 三步相位）与重连循环（announce=false，进度由
 * attempt 计数承载）共用；hostInfo 只随返回值带出、不写状态单点：写点归调用方，且
 * 必须在代数复查通过之后——握手在途时可能已被断开 / 改连作废，作废尝试的结果不得
 * 落到新会话的状态上。任何失败 throw RemoteLinkError（kind 已分类），ws 一律就地
 * 清杀不外漏。
 *
 * 依赖经 HandshakeDeps 注入（controller → handshake 单向）：controller 持有依赖面，
 * 本模块不回指。
 */
import { WebSocket } from 'ws'
import { MAX_WS_PAYLOAD_BYTES, REMOTE_PROTOCOL_VERSION } from '@taiji/shared'
import type { RemoteLinkPhase, RuntimeHostInfo } from '@taiji/shared'
import { InFlightHandshake, RemoteLinkError, awaitFirstFrame, awaitOpen, extractHostInfo, terminateQuietly } from './frames.js'
import type { UpstreamAuthResultFrame } from './frames.js'

export interface HandshakeDeps { // oe-exempt:20261202:framework:ports 注入门面（controller 单消费方，测试缝按架构偏好「ports 接口先立、单实现常态」）
  /** 相位推进出口（announce=true 时的 connecting/authenticating/loading 三步）。 */
  setPhase: (phase: RemoteLinkPhase) => void
  /** 在途握手 socket 登记簿（创建至握手终态；取消/清场经 terminate 主动终止）。 */
  handshake: InFlightHandshake
  /** 当前代数读取器：awaitOpen/awaitFirstFrame 的 stale 失效判据（登记时判一次）。 */
  generation: () => number
  connectTimeoutMs: number
  authTimeoutMs: number
}

export async function handshakeOnce(
  deps: HandshakeDeps,
  host: string,
  port: number,
  token: string,
  announce: boolean,
  generation: number,
): Promise<{ ws: WebSocket; hostInfo: RuntimeHostInfo }> {
  if (announce) deps.setPhase('connecting')
  // 入站帧上限与代理下游 server 同标尺（MAX_WS_PAYLOAD_BYTES 16 MiB）：ws 缺省 100 MiB，
  // 远端可推超尺单帧并整帧透传到 renderer——入站上限在远端方向同样生效
  const ws = new WebSocket(`ws://${host}:${port}`, { maxPayload: MAX_WS_PAYLOAD_BYTES })
  // 登记在途握手 socket（创建至握手终态）：awaitOpen/awaitFirstFrame 的 stale 失效只在
  // 监听注册时判一次，取消/清场要主动终止只能经登记簿（见 InFlightHandshake）
  deps.handshake.register(ws)
  try {
    await awaitOpen(ws, deps.connectTimeoutMs, generation !== deps.generation())
    if (announce) deps.setPhase('authenticating')
    ws.send(JSON.stringify({ type: 'auth', payload: { token } }))
    const frame: UpstreamAuthResultFrame | null = await awaitFirstFrame(ws, deps.authTimeoutMs, generation !== deps.generation())
    if (frame === null) throw new RemoteLinkError('protocol-error', '远端返回了无法解析的首帧（非 JSON 对象）')
    if (frame.type !== 'auth.result') {
      throw new RemoteLinkError('protocol-error', `远端首帧类型异常（type=${String(frame.type)}）`)
    }
    const payload = frame.payload
    if (payload === null || typeof payload !== 'object') {
      throw new RemoteLinkError('protocol-error', 'auth.result 载荷形态异常')
    }
    const record = payload as Record<string, unknown>
    if (record.ok !== true) {
      const reason = typeof record.reason === 'string' ? record.reason : 'unknown'
      throw new RemoteLinkError('auth-rejected', `远端拒绝了凭据（reason=${reason}），请检查 token 是否已被轮换`)
    }
    const { hostInfo, serverProtocolVersion } = extractHostInfo(record)
    // 版本协商先于 hostInfo 形态判定：protocolVersion 缺失（旧 server）或不等 →
    // version-incompatible（重连不可能收敛，契约 fail-fast 不进退避）
    if (serverProtocolVersion === null || serverProtocolVersion !== REMOTE_PROTOCOL_VERSION) {
      throw new RemoteLinkError(
        'version-incompatible',
        `远端协议版本不兼容（server=${String(serverProtocolVersion ?? 'missing')}，client=${REMOTE_PROTOCOL_VERSION}），请升级两端 taiji`,
      )
    }
    if (hostInfo === null) {
      throw new RemoteLinkError('protocol-error', 'auth.result 的 hostInfo 字段不完整，两端版本可能不一致')
    }
    if (announce) deps.setPhase('loading')
    return { ws, hostInfo }
  } catch (error) {
    terminateQuietly(ws)
    throw error
  } finally {
    deps.handshake.release(ws)
  }
}
