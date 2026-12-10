/**
 * runtime 监听绑定面的只读反查（C2-F2 / DR-9）：对回环 /health 发一次 GET，读
 * server 自报的实际绑定事实。
 *
 * 为什么需要它：换绑帧的 ack 超时不等于失败——server 可能已经完成换绑、ack 在回程
 * 丢失/对端在应答前断连。未知态不直接按关态落盘（那会在 server 实际已开时制造
 * 「文件=关、server 实际 LAN 开」的漂移），先回查事实；回查仍不可知才按最严态
 *（关）落盘并在错误消息显式标注不可知（ADR-0122 ⑨）。
 *
 * 事实源（runtime 侧 connection-manager 的 buildHealthPayload）：/health 在同一端口、
 * 不要求 token；**开态（监听 0.0.0.0）才**额外自报 {app:'taiji', hostname, appVersion,
 * protocolVersion, platform, osVersion}（共八字段），关态（127.0.0.1 或未 listen）恰
 * {status, uptime}。即 `app === 'taiji'`
 * 是「server 当前处于 LAN 开态」的确定事实，不是启发式。
 *
 * 超时语义：3000ms 只是这次回环 HTTP 读取的等待窗上界——事件驱动等待（响应 / error
 * 事件驱动，超界只把本次读取判为「不可知」交调用方分派），非时间判死，不在 ADR-0190
 * 禁区；不参与任何判死/判活决策——超时的结论是「不可知（null）」，不是「关」。
 *
 * 依赖方向：本模块只依赖 node:http + @taiji/shared（契约常量：/health 载荷上界与开态
 * app 标识，与 runtime 生产侧同源；无 electron）——gateway 消费，不回指 gateway；与
 * loopback-control（同端口的 WS 控制连接）并列，同属「问本机 runtime 事实」的一族。
 */
import { request, type ClientRequest } from 'node:http'
import { HEALTH_BODY_MAX_BYTES, HEALTH_LAN_BOUND_APP_ID } from '@taiji/shared'

/** /health 读取窗（单次回环 GET 的等待上界，事件驱动等待非时间判死；回环 GET 的毫秒级响应远低于此上界）。 */
const HEALTH_PROBE_TIMEOUT_MS = 3_000

/** /health 正常应答状态码。 */
const HTTP_OK = 200

/**
 * 读 server 是否处于 LAN 开态（0.0.0.0 绑定）。
 *
 * @param port runtime 监听端口（supervisor 目标快照的 port，非 remote 代理端口）
 * @returns true = 已绑定 LAN；false = 明确处于关态；null = 不可知（连接失败 / 超时 /
 *          非 200 / 非法 JSON / 载荷形态不认识）——调用方不得把 null 冒充确定事实：
 *          失败回写路径按最严态（关）落盘并在错误消息显式标注「不可知」（ADR-0122 ⑨），
 *          同向对齐路径（DR-9）显式失败不落盘不发展，让用户重试
 */
export function readServerLanBound(port: number): Promise<boolean | null> {
  return new Promise<boolean | null>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const finish = (value: boolean | null): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(value)
    }
    // agent: false + Connection: close：一次性读取，不复用 keep-alive 连接（探测不该在
    // 进程里留下空闲 socket，也不让服务端因连接池挂住）
    let req: ClientRequest
    try {
      req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/health',
          method: 'GET',
          agent: false,
          headers: { connection: 'close' },
        },
        (res) => {
          if (res.statusCode !== HTTP_OK) {
            res.resume() // 排空响应体，让 socket 干净关闭
            finish(null)
            return
          }
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
            // 上界按字节而非 body.length（UTF-16 码元）判定：与生产方 / 扫描探针同一口径
            // （shared HEALTH_BODY_MAX_BYTES）。超界视为非法响应（不猜、不无限缓存）。
            if (Buffer.byteLength(body, 'utf8') > HEALTH_BODY_MAX_BYTES) {
              res.destroy()
              finish(null)
            }
          })
          res.on('end', () => {
            let parsed: unknown
            try {
              parsed = JSON.parse(body)
            } catch {
              finish(null) // 非法 JSON：读不到事实，不是关态证据
              return
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              finish(null)
              return
            }
            finish((parsed as Record<string, unknown>).app === HEALTH_LAN_BOUND_APP_ID)
          })
          res.on('error', () => finish(null))
        },
      )
    } catch {
      // 端口非法等同步抛错：结论仍是「不可知」（不把探针故障当成关态证据）
      finish(null)
      return
    }
    timer = setTimeout(() => {
      req.destroy()
      finish(null)
    }, HEALTH_PROBE_TIMEOUT_MS)
    req.on('error', () => finish(null))
    req.end()
  })
}
