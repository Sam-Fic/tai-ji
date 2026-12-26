/**
 * ConnectionManager — WS 连接生命周期 + 认证握手 + 连接池管理（C2 从 server.ts 抽出）。
 *
 * 职责：
 * - 持有 clients 连接池（Set<WebSocket>），供 broker.broadcast 遍历。
 * - WS 服务器生命周期：start（listen 绑定地址参数化，默认 127.0.0.1——remote-access D1；
 *   注册 connection 回调）/ stop（关闭 wss + http）。
 * - auth 握手（S1-W1，spec §3.3 D4）：连接建立后首条消息必须是 {type:'auth', payload:{token}}，
 *   校验通过（unauthed → authed）前不受理任何其他消息（静默丢弃）、
 *   失败以 close 1008。token 校验是集合成员比较（remote-access D2）：{spawn token} ∪
 *   {remote token（双态恒装配、每次握手热读 provider）}；两个通道都缺失时 fail-closed
 *   （拒绝全部连接——组合根 env 与 token 文件都缺失且无 remote 通道的场景，见 index.ts
 *   resolveRuntimeToken 与 remoteTokenProvider 装配）。auth 成功应答回传实例标识
 *   runtimeId（connection-datasync-ssot §6.1，env 经组合根注入；缺失容忍置 null）+
 *   server 主机信息 hostInfo（desktop-remote-connect M1，RuntimeHostInfo；runtimeId /
 *   hostEnvironment 注入数据源齐备才回传，裸跑缺省）。
 * - 远程受控重启受理（desktop-remote-connect M1）：authed 连接的 runtime.restart 帧在
 *   路由分发之前拦截（与 auth 同位），回 ack 帧后受控退出（退出码 REMOTE_RESTART_EXIT_CODE，
 *   server 侧 supervisor 按退出码分类「请求重启」重新拉起）；退出动作经 onRestartRequested
 *   注入口交给组合根（接 graceful shutdown 链），未注入时直接 process.exit；pre-auth 帧走
 *   既有丢弃策略。
 * - 远程访问开关免重启示换绑受理（desktop-remote-connect M2）：authed 连接的
 *   runtime.remoteAccess 帧在路由分发之前拦截（与 runtime.restart 同位）：关态先对已认证
 *   非回环连接 close(1008)，再 close 当前监听 socket → 重 listen（'0.0.0.0' / '127.0.0.1'）
 *   ——已升级 WS 连接全部存活（探针/单测锚定）；结果以 ack 回执（ok/bound/detail），换绑
 *   失败不猜不补（main 侧凭 ack 的 detail 机器标记分派回写：in-flight/reverted-to 恢复
 *   点击前值，其余回查 /health 后按事实或最严态落盘，ADR-0122）。换绑经模块级在途标志串行化
 *   （C1-F1/C3-F1：close→listen 非原子，双帧交错会拆掉对方刚 bind 的 handle），在途期间
 *   后续帧直接拒（ack ok:false detail=rebind in-flight），终态 = 先到帧的语义；listen
 *   失败立即回绑原绑定面（C1-F3/C3-F2/C6-1：失败不留无监听残态）。鉴权、hostInfo、心跳零改动。
 * - WS 心跳保活（desktop-remote-connect M1）：server 侧协议层 ping（ws 库原生），固定
 *   间隔、连续 2 次无 pong 断开——僵尸连接终结通道（ADR-0190 白名单①：远程网络 ws 超时）。
 * - HTTP /health 端点（与 WS 同端口，简单存活探针；不要求 token——CI 冒烟消费（build.yml
 *   curl 断言 ok）与局域网扫描绑定面反查用；supervisor 不读 /health——就绪信号走子进程
 *   IPC runtime-ready，启动成败由 exit 事件上报，关态只有 status/uptime，开态额外自报
 *   app/hostname/platform/osVersion/appVersion/
 *   protocolVersion，无敏感数据）。
 * - 移动壳静态托管分派（remote-access D3/E5，S3 拆分后）：静态实现与开态判定均在
 *   infra/mobile-static.ts + 组合根，本类只持一个可空 handler 引用——注入时非 /health 请求
 *   委托 handler 服务，未注入（null）时 /health 之外一律 404，与无远程访问形态
 *   逐字节一致。
 * - maxPayload：单条消息上限（超限连接被 close 1009，见 shared MAX_WS_PAYLOAD_BYTES 校准注释）。
 *
 * 不含：消息路由（server.ts handleMessage）、消息发送（broker）、业务逻辑（handlers）。
 * 连接 auth 成功后把 ws + 解析出的 msg 通过注入的回调交给上层（RuntimeServer）处理。
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { WebSocketServer, WebSocket, type WebSocket as WsType } from 'ws'
import {
  HEALTH_LAN_BOUND_APP_ID,
  MAX_WS_PAYLOAD_BYTES,
  REMOTE_ACCESS_DETAIL_IN_FLIGHT,
  REMOTE_ACCESS_DETAIL_REVERTED_TO,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE,
  REMOTE_REMOTE_ACCESS_FRAME_TYPE,
  REMOTE_RESTART_ACK_FRAME_TYPE,
  REMOTE_RESTART_EXIT_CODE,
  REMOTE_RESTART_FRAME_TYPE,
  type ClientMessage,
  type RuntimeHostInfo,
} from '@taiji/shared'
import { toErrorMessage } from '../utils/errors.js'
import type { ErrorDetails } from './message-context.js'

const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
/** WS 1001 Going Away（RFC 6455）——服务端计划内关停时发给全部存量连接的 close 码。 */
const WS_CLOSE_GOING_AWAY = 1001
/** WS policy violation 关闭码（RFC 6455）——auth 失败 / fail-closed 拒绝统一用它。 */
const WS_CLOSE_POLICY_VIOLATION = 1008

/**
 * WS 心跳间隔（desktop-remote-connect M1）：server 侧协议层 ping 的固定节拍。pong 的
 * 接受窗口 = 一个间隔（下一个 ping 之前到即可），对局域网远程远宽于 RTT 量级。
 */
const HEARTBEAT_INTERVAL_MS = 10_000
/**
 * 连续无 pong 断开阈值：连续 2 次 ping 无 pong → terminate。比单次丢 ping 容忍一次
 * 偶发抖动，又不给僵尸连接留长窗。机制归属 ADR-0190 白名单①（远程网络 ws 超时）。
 */
const HEARTBEAT_MAX_MISSES = 2
/**
 * runtime.restart 受理到受控退出的延迟：只为 ack 帧落线（ws.send 是异步缓冲写），
 * 取最小可行值——不是宽限窗，延迟届满即执行退出，不等任何回调。
 */
const RESTART_EXIT_DELAY_MS = 100
/**
 * 裸跑形态 appVersion 缺省值（options.appVersion 未注入：脚本/测试直起 runtime）。
 * 正常装配由组合根注入 getAppVersion() 真实值（tsup define 构建期 env 优先）。
 */
const BARE_APP_VERSION = '0.0.0-dev'
/** 秒 → 毫秒换算（startedAt 由 uptime 推进程启动时刻用）。 */
const MS_PER_SECOND = 1000

/** 默认监听绑定地址（remote-access D1）：纯回环，与参数化前现状逐字节一致。 */
const DEFAULT_LISTEN_HOST = '127.0.0.1'
/** 远程访问开态监听绑定地址（desktop-remote-connect M2 开关换绑）：全部网卡接口。 */
const LAN_LISTEN_HOST = '0.0.0.0'

/**
 * 换绑在途标志（C1-F1/C3-F1 修复）：runtime.remoteAccess 的 close→listen 换绑序列非
 * 原子，同 tick 双帧交错时后帧 close() 会拆掉前帧刚 bind 的 handle——前帧 promise 永久
 * pending，server 进入「半死监听」态（listening 标志 true 但内核层无 socket，新连接全拒）。
 * 这是唯一允许一帧换绑进行的串行点：在途期间后续帧直接拒绝（监听态与连接池不动），
 * 换绑终态（成功或失败回滚完成）后清标志——终态 = 先到帧的语义（design 开关与状态
 * 转移表并发行）。单 runtime 进程单 ConnectionManager 实例，模块级即进程级串行点；
 * finally 清理保证失败路径不卡死后续帧受理。
 */
let rebindInFlight = false

/**
 * 回环远端地址判定（desktop-remote-connect M2 关态踢非回环）：覆盖 IPv4 回环、IPv6 回环
 * 与 IPv4-mapped IPv6 形态（双栈 listen 下 IPv4 对端可能以 ::ffff:127.0.0.1 呈现）。
 * 判定对象是 TCP 对端地址（进程内本机连接恒回环），无需更宽的回环段覆盖。
 */
function isLoopbackAddress(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/** 常量比较（抗时序攻击）：长度不等直接 false（token 长度非秘密）。 */
function tokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8')
  const bb = Buffer.from(b, 'utf-8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

// ── 移动壳静态托管（remote-access D3/E4/E5）────────────────────────────────
// 实现已抽至 infra/mobile-static.ts（S3 拆分：静态托管与连接生命周期是正交变化原因；
// 文件 IO 属 infra 领地——runtime-layering.md §2 transport 层不碰 node:fs）。
// 开态判定（remote-access flag → dist 探测 → handler 构造）归组合根（index.ts），
// 本模块只消费注入的 handler（见 ConnectionManagerOptions.mobileStaticHandler）。

/**
 * 移动壳静态 handler 注入形态（remote-access D3/S3）：实现居 infra/mobile-static.ts
 * （createMobileStaticHandler 返回值与其结构兼容）。transport 不 import infra——边界
 * 类型在消费侧本地声明，组合根装配点把 infra 实现注入本选项，签名失配由装配处
 * typecheck 拦截（结构化类型系统的编译期对账）。
 */
export type MobileStaticHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/**
 * 产物端点 handler 注入形态（remote-host-parity E3）：实现居 infra/artifact-http.ts
 *（createArtifactHttpHandler 返回值与其结构兼容），与 MobileStaticHandler 同款「边界类型
 * 本地声明 + 装配处结构对账」模式。URL 前缀判定字面量 '/artifact/' 与 infra/artifact-http.ts
 * 的 ARTIFACT_PATH_PREFIX 是同一 HTTP 协议事实的两处引用（transport 不 import infra；
 * 漂移由 EP 探针拒绝矩阵立即暴露）。
 */
export type ArtifactHttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/** 产物端点 URL 前缀（与 infra/artifact-http.ts 同一协议事实；见 ArtifactHttpHandler 注释）。 */
const ARTIFACT_URL_PREFIX = '/artifact/'

/** 产物端点 URL 判定（前缀匹配；/artifactology 类相邻路径不误判进端点）。 */
function isArtifactUrl(url: string | undefined): boolean {
  if (url === undefined) return false
  return url.startsWith(ARTIFACT_URL_PREFIX)
}

/**
 * server 主机环境只读快照（desktop-remote-connect M1，RuntimeHostInfo.hostname/platform/
 * osVersion 三字段的数据源形状）：组合根以 node:os 的 hostname()/platform()/release()
 * 解析填充。transport 层不 import node:os——环境读留组合根，本类型只承载注入值；
 * 字段语义 SSOT 在 shared RuntimeHostInfo。
 */
export interface HostEnvironment {
  /** server 主机名（os.hostname()，展示用，已连接 chip 的主文案） */
  hostname: string
  /** server 操作系统平台（os.platform()，展示用） */
  platform: string
  /** server 系统版本（os.release()，展示用） */
  osVersion: string
}

/**
 * 连接事件回调（由 RuntimeServer 注入）。
 * - onConnect：新连接**通过 auth 后**建立，交 broker 推送 initial state。
 * - onMessage：收到合法 ClientMessage（必然来自 authed 连接），交 server 路由（返回 Promise，错误由调用方 catch）。
 * - sendError：连接级解析/兜底错误回复（注入 broker.sendError，避免 ConnectionManager 依赖 broker）。
 * - onDisconnect：连接关闭（wave:runtime-wiring）：交 server 调 bus.unsubscribeAll(ws) 清理该 ws
 *   的所有 session 订阅。仅对 authed 连接触发（未认证连接不可能持有订阅）。可选：未注入时只做连接池清理。
 */
export interface ConnectionCallbacks {
  onConnect(ws: WsType): void
  onMessage(msg: ClientMessage, ws: WsType): Promise<void>
  sendError(ws: WsType, code: string, message: string, id?: string, details?: ErrorDetails): void
  /** ws 断开回调（wave:runtime-wiring）：触发 MessageBus.unsubscribeAll 清理订阅。 */
  onDisconnect?(ws: WsType): void
}

/**
 * 远程访问服务形态选项（remote-access U0.1）：组合根经 parseArgs（argv，D9）解析并
 * 做完开态判定后经 RuntimeServer 透传注入。全部可选——缺省即现状形态（纯回环 + 单
 * spawn token，零静态挂载）。
 */
export interface ConnectionManagerOptions {
  /**
   * 移动壳静态 handler（remote-access D3，S3 拆分后形态）：由 infra/mobile-static.ts 的
   * createMobileStaticHandler 构造，组合根在 --mobile-dist 在场且探测通过
   *（resolveMobileStaticRoot 非空）时注入（M2 E14：与 --remote-access flag 解耦——开关
   * 免重启后关态启动的 runtime 也持有 handler，开关切开即时可用）。本类不感知静态
   * 细节，只按「是否注入」分派：读路径双态恒存（注入则非 /health 请求委托它），
   * 是否对外可达由监听绑定面决定。
   */
  mobileStaticHandler?: MobileStaticHandler
  /**
   * 产物端点 handler（remote-host-parity E3）：组合根在 ArtifactService 就绪后经
   * setArtifactHttpHandler 回填（构造期 sessionService 未就绪，注入走 setter——
   * configService.setCredentialWriter 同款「回填前无请求处理窗口」先例：server.start
   * 在全部装配后，回填完成前不存在可命中本端点的连接）。未注入（null）= 端点关闭，
   * /artifact/ 请求走 mobileStatic → 404 原路径，与无产物端点形态逐字节一致。
   */
  artifactHandler?: ArtifactHttpHandler
  /**
   * remote token 热读 provider（remote-access D2）：**每次 auth 握手时调用**，
   * 返回值非 null 时作为集合第二成员参与校验（逐成员 tokenEquals）。
   * 生产组合根**双态恒装配**（见 remote-access-wiring）：关态不是靠不装配，而是
   * 文件里 enabled=false 让 provider 返回 null——关态启动的 runtime 被 UI 打开时第一次
   * 握手即读得到 token，无需重启补装。未注入 = 裸跑/单测裸装配的非生产形态：不调用、
   * remote 集合恒空、零文件 IO。返回 null = E10（文件缺失/损坏，读侧已响亮日志），
   * 该次握手 remote 通道为空。
   */
  remoteTokenProvider?: () => string | null
  /**
   * 本进程实例标识（connection-datasync-ssot §6.1）：auth 成功应答回传字段的数据源。
   * 组合根经 env TAIJI_RUNTIME_ID（RUNTIME_ID_ENV）解析注入（supervisor spawn 时与
   * token 同点签发）；null / 未注入 = 裸跑形态（脚本/测试直起 runtime，env 缺失），
   * 应答以 runtimeId: null 回传——运行时侧容忍缺失（fail-closed 只对 token，见
   * resolveRuntimeId），实例核对的 fail-fast 消费侧在 renderer 连接控制器。
   */
  runtimeId?: string | null
  /**
   * taiji 应用版本（desktop-remote-connect M1，RuntimeHostInfo.appVersion 数据源）：
   * 组合根经 getAppVersion()（plugin-version-checker，构建期 tsup define env 优先、
   * dev 回退读 package.json）注入——fs 读取留组合根，transport 层零 fs。未注入
   * （裸跑）回退 '0.0.0-dev'（无版本可考的显式标注）。
   */
  appVersion?: string
  /**
   * server 主机环境快照（desktop-remote-connect M1，RuntimeHostInfo.hostname/platform/
   * osVersion 三字段数据源）：组合根经 node:os 解析注入——环境读留组合根，transport
   * 层零 node:os 直用（对齐 appVersion/runtimeId 注入形态；hostname/platform/release
   * 进程生命周期内不变，解析一次静态注入即可）。未注入（裸跑）= hostInfo 整体不回传
   * （注入数据源缺失不造残缺形态，与 runtimeId 缺省语义一致）。
   */
  hostEnvironment?: HostEnvironment
  /**
   * WS 心跳间隔毫秒（desktop-remote-connect M1）：server 侧 ping 保活的唯一时间参数，
   * 生产恒缺省（HEARTBEAT_INTERVAL_MS 10s）。仅供测试注入最小可行值（时序等待取最小，
   * 项目测试规约）——业务代码不得传此参数放大或缩小节拍。
   */
  heartbeatIntervalMs?: number
  /**
   * 远程受控重启的退出执行口（desktop-remote-connect M1）：runtime.restart 受理并回 ack 后
   * 经由此口退出。组合根注入「跑完 graceful shutdown 链、再以 REMOTE_RESTART_EXIT_CODE
   * 退出」的回调——与 SIGTERM 同一条链（flush / 子进程收尾 / 日志落盘），协议帧重启与
   * 本机重启的退出路径由此同质。未注入（裸跑 / 探针 / 测试）= 直接
   * process.exit(REMOTE_RESTART_EXIT_CODE)。传输层不认识 shutdown 链（进程生命周期归
   * 组合根），只把「该退出了」交出去。
   */
  onRestartRequested?: () => void
}

export class ConnectionManager {
  private httpServer: HttpServer
  private wss: WebSocketServer
  /** 连接池（仅 authed 连接）——broker.broadcast 遍历此集合向所有客户端推送。 */
  readonly clients = new Set<WsType>()
  /** 每连接的 TCP 对端地址（desktop-remote-connect M2 关态踢非回环的判定源；连接建立时捕获）。 */
  private readonly remoteAddresses = new Map<WsType, string>()
  /** 已通过 auth 的连接集合（与 clients 池同步维护）。 */
  private authedConnections = new Set<WsType>()
  /**
   * 已对 pre-auth 丢弃告警过的连接（code-harden P2 连接级频控）：每连接只 warn 首条
   * 非 auth 消息，后续静默丢弃——防认证前窗口（连接建立到 auth 消息之间，由连接生命
   * 周期界定、无定时器）内逐条刷屏；连接清理时随之删除。
   */
  private preAuthWarned = new Set<WsType>()
  /**
   * 移动壳静态 handler（remote-access D3/E5，S3 拆分后）：组合根在 --mobile-dist 在场且
   * dist 探测通过时注入（M2 E14：与开关解耦），实现与生命周期在 infra/mobile-static.ts。
   * null = 未传 dist / 探测失败，HTTP 分派不进静态分支（此时只有 /health 与 404 两条路径）。
   */
  private readonly mobileStaticHandler: MobileStaticHandler | null
  /**
   * 产物端点 handler（remote-host-parity E3）：构造期恒 null，组合根经 setArtifactHttpHandler
   * 回填（见 ConnectionManagerOptions.artifactHandler 注释）。
   */
  private artifactHandler: ArtifactHttpHandler | null
  /**
   * 本进程实例标识（connection-datasync-ssot §6.1）：auth 成功应答回传（见
   * handleUnauthedMessage 的 auth.result）；null = env 未注入的裸跑形态。
   */
  private readonly runtimeId: string | null
  /** taiji 应用版本（RuntimeHostInfo.appVersion 数据源）；裸跑缺省见 BARE_APP_VERSION。 */
  private readonly appVersion: string
  /** server 主机环境快照（RuntimeHostInfo 环境三字段数据源）；null = 裸跑未注入。 */
  private readonly hostEnvironment: HostEnvironment | null
  /** WS 心跳节拍（生产恒 HEARTBEAT_INTERVAL_MS；测试可注入最小值）。 */
  private readonly heartbeatIntervalMs: number
  /** 远程受控重启的退出执行口（见 ConnectionManagerOptions.onRestartRequested）；null = 直接退出。 */
  private readonly onRestartRequested: (() => void) | null
  /**
   * 最近一次成功 listen 的绑定面（DR-4）：ack bound 字段的事实源——换绑在途窗口
   *（close 已执行、listen 未落定）address() 为 null，无法从 server 读「当前实际绑定
   * 面」；本成员在每次 listen 成功时更新（start / 主尝试 / 回滚共用）。null = 本实例
   * 尚未 listen 过（此时由 currentBoundSurface 回退 address() 实测）。
   */
  private lastBoundHost: string | null = null
  /**
   * 每连接心跳计时器的清理函数（连接池全生命周期管理）：连接关闭即清，stop() 全量清，
   * 防关停路径残留 setInterval 阻断进程退出。
   */
  private readonly heartbeatCleanups = new Map<WsType, () => void>()
  /**
   * 已踢除的连接（C1-F2）：踢除是意图声明，不是立即生效——ws 的 close() 只置
   * readyState=CLOSING 并发关闭帧，socket 的 message 监听不移除，直到 TCP 关闭握手
   * 往返结束。该窗口内到达的业务帧仍会进 handleRawMessage 全程处理（含写盘副作用），
   * 已被拒绝的连接不该享有这个残留处理权；故按已拒处理（丢弃帧，不解析不路由不写盘）。
   * WeakSet：标记随连接对象消亡，无需显式删（避免踢除簿记泄漏）。
   */
  private readonly kickingClients = new WeakSet<WsType>()

  constructor(
    private port: number,
    private callbacks: ConnectionCallbacks,
    /** auth token（spawn 通道）；null = 该通道缺失（集合语义下是否 fail-closed 见 handleConnection）。 */
    private authToken: string | null,
    /** 远程访问服务形态选项（remote-access U0.1）；缺省 = 现状形态（纯回环 + 单 spawn token）。 */
    private options: ConnectionManagerOptions = {},
  ) {
    this.mobileStaticHandler = options.mobileStaticHandler ?? null
    this.artifactHandler = options.artifactHandler ?? null
    this.runtimeId = options.runtimeId ?? null
    this.appVersion = options.appVersion ?? BARE_APP_VERSION
    this.hostEnvironment = options.hostEnvironment ?? null
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS
    this.onRestartRequested = options.onRestartRequested ?? null
    // HTTP 超时依赖登记（code-harden P2：消除未定义性，显式声明依赖的 Node 默认值，
    // 本服务不自设值）：
    // - requestTimeout 默认 300s、headersTimeout 默认 60s（Node ≥18 引入；本机 Node
    //   v24.11 探针实测 300000/60000，仓库 engines 要求 node>=24）。静态托管（mobile-static）
    //   与 /health 均为毫秒级本地 GET/HEAD，远低于上界；slowloris 类慢请求由
    //   headersTimeout 60s 兜住——默认值对本服务合理，不另设。
    // - keepAliveTimeout 默认 5s：仅回收无活跃请求的空闲 keep-alive 连接，不影响在途请求。
    // - WS 连接不受上述值影响：upgrade 完成后 socket 由 ws 库接管，已脱离 HTTP 请求
    //   解析器（requestTimeout/headersTimeout 只作用于 HTTP 请求接收阶段）；WS 存活
    //   由协议层心跳保活承担（desktop-remote-connect M1：连续 2 次无 pong terminate，
    //   ADR-0190 白名单① 远程网络 ws 超时——僵尸 TCP 连接无 OS 断连信号，心跳是唯一
    //   终结信号源）。
    this.httpServer = createServer((req, res) => {
      // 分派顺序固定：/health 探针先于静态托管（开态行为不变）；handler 未注入
      // （关态/E5 禁用）只有 /health 与 404 两条路径，与远程访问引入前逐字节一致。
      if (req.url === '/health') {
        res.writeHead(HTTP_OK, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.buildHealthPayload()))
      } else if (this.artifactHandler !== null && isArtifactUrl(req.url)) {
        // 产物端点（remote-host-parity E3）：分派顺序固定在 /health 之后、mobileStatic
        // 之前（R14：排 mobileStatic 后会被移动壳 index.html 回退吞掉 /artifact/ 请求）。
        // 状态码语义 / 鉴权 / 归属校验全部在 handler 内（infra/artifact-http.ts），
        // 内部错误自兜底，不抛崩进程。
        void this.artifactHandler(req, res)
      } else if (this.mobileStaticHandler !== null) {
        // 静态实现委托注入的 handler（infra/mobile-static.ts）；handler 所有分支都写完响应。
        void this.mobileStaticHandler(req, res)
      } else {
        res.writeHead(HTTP_NOT_FOUND)
        res.end()
      }
    })
    this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: MAX_WS_PAYLOAD_BYTES })
    // ws 库会把 httpServer 的 'error' 转发到 wss 上再 emit（websocket-server.js 的
    // addListeners）。EventEmitter 语义下 wss 无 error listener 时 emit('error') 直接
    // throw 成 uncaughtException，并中断 httpServer listeners 的后续执行——start()
    // 注册的 reject listener 永远跑不到，Promise 悬挂（TOCTOU 撞端口事故的放大器）。
    // 这里接住转发通道；错误的权威处理在 httpServer 侧（start 的 reject）。
    this.wss.on('error', (err) => {
      console.warn(`[runtime] wss error (forwarded, handled by http server error path): ${String((err as NodeJS.ErrnoException).code ?? err.message)}`)
    })
  }

  /** 组合根回填产物端点 handler（ArtifactService 就绪后；见 ConnectionManagerOptions.artifactHandler）。 */
  setArtifactHandler(handler: ArtifactHttpHandler): void {
    this.artifactHandler = handler
  }

  /**
   * 实际监听端口：listen(0) 时由内核分配（address().port 是唯一真值），生产固定端口恒等于
   * 构造端口；尚未 listen（address() null）时回退构造端口。测试据此免去「先探测空闲端口再
   * 绑定」的 TOCTOU 竞态（直接 listen(0) + 读本 getter）。
   */
  get listeningPort(): number {
    const addr = this.httpServer.address()
    if (addr !== null && typeof addr === 'object') return addr.port
    return this.port
  }

  /**
   * 启动 HTTP + WS 监听；注册 connection 回调。
   * 绑定地址参数化（remote-access D1）：默认 127.0.0.1 纯回环（与参数化前现状逐字节一致），
   * 远程访问开态由组合根传 '0.0.0.0'。仍是同一个 HTTP+WS server、同一份连接池。
   */
  start(host: string = DEFAULT_LISTEN_HOST): Promise<void> {
    return new Promise((resolve, reject) => {
      // TCP 对端地址在连接建立时捕获（desktop-remote-connect M2：关态踢非回环的判定源）。
      this.wss.on('connection', (ws, req) => this.handleConnection(ws, req.socket.remoteAddress))
      this.httpServer.on('error', (err: NodeJS.ErrnoException) => {
        // 传输层不决定进程生死（对齐 callback-server.ts 先例）：EADDRINUSE 只 reject，
        // 进程退出决策上移到组合根（index.ts）。直接终止进程会杀掉测试 worker、
        // 剥夺调用方换端口重试的机会。文案按错误信息可操作规范指向恢复动作。
        if (err.code === 'EADDRINUSE') {
          err.message = `${err.message} — 端口 ${this.port} 被占用（EADDRINUSE）：可能已有另一个 taiji 实例在运行，请关闭其他实例后重试；可用 lsof -i :${this.port} 查看占用进程`
        }
        reject(err)
      })
      this.httpServer.listen(this.port, host, () => {
        this.lastBoundHost = host
        console.log(`[runtime] listening on ${host}:${this.port}`)
        resolve()
      })
    })
  }

  // ── Connection ────────────────────────────────────────────────

  private handleConnection(ws: WsType, remoteAddress: string | undefined): void {
    // 对端地址登记（关态踢非回环判定源；undefined = 无地址可考，踢除判定按非回环安全侧
    // 不可达——地址未知时不踢，避免误杀本机连接）。
    if (remoteAddress !== undefined) this.remoteAddresses.set(ws, remoteAddress)
    // 连接数日志两个口径分开输出（review findings-confirmation #5）：旧 `total: clients.size + 1`
    // 把未 auth 新连接混进 authed 池计数——重连风暴期（pre-auth drop 443 条现场）半开旧连接 +
    // 未 auth 新连接堆积时 total 虚高误导排查。authenticated = 已认证池（clients，同
    // authedConnections 同步维护）；认证墙钟已退役（ADR-0122），未认证连接不入本计数。
    console.log(`[runtime] client connected (authenticated: ${this.authedConnections.size})`)
    // fail-closed：两个凭据通道（spawn token / remote token 热读）都缺失时拒绝全部连接
    // （组合根已落 warning，这里只拒绝）。开态 spawn token 缺失但 remote 通道在时仍走
    // 正常握手——集合校验时 remote 也为空则 bad_token 拒绝，fail-closed 语义不破。
    if (this.authToken === null && !this.options.remoteTokenProvider) {
      this.rejectAuth(ws, 'no_token_configured')
      return
    }
    ws.on('message', (data) => this.handleRawMessage(ws, data))
    ws.on('close', () => this.handleClose(ws))
    ws.on('error', (err) => {
      console.error('[runtime] ws error:', err)
      this.handleClose(ws)
    })
    // WS 心跳保活（desktop-remote-connect M1，ADR-0190 白名单① 远程网络 ws 超时）：
    // server 侧 ping + 连续 2 次无 pong terminate。pre-auth 连接同样覆盖——认证墙钟已
    // 退役，僵尸连接的终结通道统一归心跳（close/error 事件之外的兜底信号源）。
    this.heartbeatCleanups.set(ws, this.startHeartbeat(ws))
  }

  private handleRawMessage(ws: WsType, data: unknown): void {
    // C1-F2：关态踢除后的关闭握手窗口里，被踢连接的残留帧必须按已拒处理——门禁放在
    // JSON.parse 之前，不进任何路由（含写盘副作用）。踢除的判定理由是「对端已失去访问权」，
    // 该理由与 close 帧是否已送达无关。
    if (this.kickingClients.has(ws)) return
    let msg: ClientMessage
    try {
      msg = JSON.parse(String(data)) as ClientMessage
    } catch {
      // 未认证连接不消耗任何处理资源：直接断开（parse 失败的 auth 消息无法认证）。
      if (!this.authedConnections.has(ws)) {
        ws.close(WS_CLOSE_POLICY_VIOLATION, 'Malformed message before auth')
        return
      }
      this.callbacks.sendError(ws, 'parse_error', 'Invalid JSON')
      return
    }
    // JSON 合法但不是对象（字面 null / 标量）没有可读的 type，不得按消息对象读字段：
    // 读 null.type 的 TypeError 会逃逸成 uncaughtException，未认证连接一个 4 字节帧即可打停进程
    if (msg === null || typeof msg !== 'object') return this.handleNonObjectFrame(ws)
    if (!this.authedConnections.has(ws)) {
      this.handleUnauthedMessage(ws, msg)
      return
    }
    // authed：auth 消息重复发送属协议错误，静默忽略（不进 handleMessage 路由）。
    if (msg.type === 'auth') return
    // 远程受控重启（desktop-remote-connect M1）：传输层拦截（与 auth 同位），不进业务
    // 路由——进程退出码语义归连接生命周期，业务 handler 层不应感知进程生死。
    if (msg.type === REMOTE_RESTART_FRAME_TYPE) {
      this.handleRuntimeRestart(ws, msg)
      return
    }
    // 远程访问开关免重启示换绑（desktop-remote-connect M2）：传输层拦截（与 restart 同位），
    // 不进业务路由——监听 socket 拓扑是传输层职责，业务 handler 层不感知。
    if (msg.type === REMOTE_REMOTE_ACCESS_FRAME_TYPE) {
      this.handleRuntimeRemoteAccess(ws, msg)
      return
    }
    this.callbacks.onMessage(msg, ws).catch((err) => {
      console.error('[runtime] unhandled error in handleMessage:', err)
      // RT-1#3：兜底信封补 sessionId（裁决 7：错误消息必须可归属 session）——server 主漏斗
      // 二次抛（error envelope 发送失败）落到这里时，缺 sessionId 的信封会让前端按
      // session 隔离规则丢弃该错误。可选链提取 + typeof 检查（畸形帧 payload 不可信）。
      const rawSessionId = (msg.payload as { sessionId?: unknown } | undefined)?.sessionId
      const details = typeof rawSessionId === 'string' && rawSessionId ? { sessionId: rawSessionId } : undefined
      try {
        this.callbacks.sendError(ws, 'handler_error', toErrorMessage(err), msg.id, details)
      // eslint-disable-next-line taste/no-silent-catch -- ws may have already closed
      } catch { /* ws 可能已关闭 */ }
    })
  }

  /**
   * unauthed 状态机：只受理首条 auth 消息；其他消息每连接首条 warn、后续静默丢弃
   * （spec §3.3 D4 丢弃语义不变 + code-harden P2 连接级频控防刷屏）。
   */
  private handleUnauthedMessage(ws: WsType, msg: ClientMessage): void {
    if (msg.type !== 'auth') {
      this.warnPreAuthDropOnce(ws, String(msg.type))
      return
    }
    const token = (msg.payload as { token?: unknown } | undefined)?.token
    if (typeof token !== 'string' || !this.isAcceptedToken(token)) {
      console.warn('[runtime] auth failed: bad token')
      this.rejectAuth(ws, 'bad_token')
      return
    }
    // unauthed → authed：入池、回执、推 initial state。
    // 应答回传 runtimeId（connection-datasync-ssot §6.1）：客户端连接控制器与目标快照
    // 核对「连的是谁」；旧客户端只读 payload.ok 不受影响（P-1）。null = env 未注入形态。
    // hostInfo（desktop-remote-connect M1）：server 主机信息随应答回传（连接确认页 /
    // 已连接 chip 数据源 + 版本协商 server 侧回答）。runtimeId 与 hostEnvironment 都是
    // RuntimeHostInfo 的注入数据源——任一缺失（裸跑）不回传 hostInfo，不造残缺形态。
    this.authedConnections.add(ws)
    this.clients.add(ws)
    ws.send(JSON.stringify({
      type: 'auth.result',
      payload: {
        ok: true,
        runtimeId: this.runtimeId,
        hostInfo: this.hostEnvironment !== null && this.runtimeId !== null ? this.buildHostInfo() : undefined,
      },
    }))
    this.callbacks.onConnect(ws)
    // 口径对齐上方 handleConnection：authenticated 只计已认证池（旧文案 total 同值但语义混用）
    console.log(`[runtime] client authenticated (authenticated: ${this.clients.size})`)
  }

  /**
   * JSON 合法但不是对象（字面 null / 标量）的帧：没有可读的 type，按畸形帧处理——
   * 未认证连接沿用 pre-auth 丢弃策略（连接不断开，后续合法 auth 照常受理）；
   * 已认证连接回 parse_error（与非法 JSON 同出口）。
   */
  private handleNonObjectFrame(ws: WsType): void {
    if (!this.authedConnections.has(ws)) {
      this.warnPreAuthDropOnce(ws, 'non-object')
      return
    }
    this.callbacks.sendError(ws, 'parse_error', 'Invalid message: expected a JSON object')
  }

  /** pre-auth 非 auth 消息的丢弃告警：每连接只 warn 首条，后续静默丢弃（连接级频控）。 */
  private warnPreAuthDropOnce(ws: WsType, type: string): void {
    if (this.preAuthWarned.has(ws)) return
    this.preAuthWarned.add(ws)
    console.warn(`[runtime] dropping pre-auth message (type=${type})；该连接后续 pre-auth 消息静默丢弃、不再告警`)
  }

  /**
   * token 集合成员校验（remote-access D2）：{spawn token} ∪ {remote token}，逐成员
   * 走 tokenEquals（timingSafeEqual）——单值扩集合不退化抗时序属性，禁 includes/Set.has。
   * remote 通道每次握手热读（provider 调用点唯一在此，保证轮换文件即生效）；关态
   * provider 未装配时短路返回（不调用、零文件 IO）。
   * **不记录单条连接由哪个通道认证**：认证后即同一准入面（无通道级 capability）——
   * 明文凭据通道（config.revealProviderApiKey）的远程可达性裁决与重审触发见 ADR-0144。
   */
  private isAcceptedToken(token: string): boolean {
    if (this.authToken !== null && tokenEquals(token, this.authToken)) return true
    const provider = this.options.remoteTokenProvider
    if (!provider) return false
    const remote = provider()
    return remote !== null && tokenEquals(token, remote)
  }

  /**
   * /health 载荷（desktop-remote-connect M2 局域网扫描 B 期）：关态恰 {status, uptime}
   *（CI 冒烟消费方只读 status，形状逐字节不变；supervisor 不读 /health——就绪信号走
   * 子进程 IPC runtime-ready）；开态（监听绑定面 = LAN）
   * 额外自报 {app, hostname, platform, osVersion, appVersion, protocolVersion} —— 局域网
   * 扫描探针识别 taiji 主机与版本协商的数据源。字段与 buildHostInfo 同源（组合根注入，
   * 无秘密：token / runtimeId 不进 /health——该端点不要求鉴权，任何内网主机可读）。
   *
   * platform/osVersion（B-④「系统」列）：与 buildHostInfo 同源透传 hostEnvironment；
   * 裸跑未注入 hostEnvironment 时缺省（undefined），本地扫描侧按「无系统列」降级。
   *
   * 开态判定锚定确定性事实（ADR-0122）：httpServer 当前绑定地址 === LAN_LISTEN_HOST
   *（spawn 开态与 runtime.remoteAccess 换绑两条路径都落在同一事实源），不另设布尔镜像。
   * close→listen 换绑窗口内 address() 为 null，按关态响应（此刻新连接本就不被接受）。
   */
  private buildHealthPayload(): Record<string, unknown> {
    const base: Record<string, unknown> = { status: 'ok', uptime: process.uptime() }
    if (!this.isLanBound()) return base
    return {
      ...base,
      app: HEALTH_LAN_BOUND_APP_ID,
      hostname: this.hostEnvironment?.hostname,
      appVersion: this.appVersion,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      platform: this.hostEnvironment?.platform,
      osVersion: this.hostEnvironment?.osVersion,
    }
  }

  /** 当前监听绑定面是否为 LAN（0.0.0.0）；未 listen（address() null）按关态。 */
  private isLanBound(): boolean {
    const addr = this.httpServer.address()
    return addr !== null && typeof addr === 'object' && addr.address === LAN_LISTEN_HOST
  }

  /**
   * 当前实际绑定面（ack bound 字段的唯一判定源）：优先「最近一次成功 listen 的绑定面」
   *（DR-4——换绑在途窗口 address() 为 null，最近成功态才是消费者要的当前实际面）；
   * 尚未 listen 过（lastBoundHost null）时回退 address() 实测；两者都不可得按关态
   *（fail-closed：不虚报对外可达）。
   */
  private currentBoundSurface(): 'lan' | 'loopback' {
    const addr = this.httpServer.address()
    const liveHost = addr !== null && typeof addr === 'object' ? addr.address : null
    const host = this.lastBoundHost ?? liveHost
    return host === LAN_LISTEN_HOST ? 'lan' : 'loopback'
  }

  /**
   * 组装 auth ack 的 server 主机信息（desktop-remote-connect M1，RuntimeHostInfo）。
   * 字段来源：hostname/platform/osVersion = 组合根注入 hostEnvironment（node:os 环境读
   * 留组合根，transport 层零 node:os 直用）；protocolVersion = shared 契约常量（版本协商
   * server 侧回答）；appVersion / runtimeId = 组合根注入（见 ConnectionManagerOptions）；
   * startedAt = 进程启动时刻（Date.now() - process.uptime()，展示用，不做跨机时序判定）。
   * 调用约束：仅 runtimeId 与 hostEnvironment 双双注入时调用（裸跑不造残缺 hostInfo，
   * 见 auth 成功路径）。
   */
  private buildHostInfo(): RuntimeHostInfo {
    if (this.runtimeId === null || this.hostEnvironment === null) {
      throw new Error('[runtime] buildHostInfo called without runtimeId/hostEnvironment (bare form must omit hostInfo)')
    }
    return {
      hostname: this.hostEnvironment.hostname,
      platform: this.hostEnvironment.platform,
      osVersion: this.hostEnvironment.osVersion,
      appVersion: this.appVersion,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      runtimeId: this.runtimeId,
      startedAt: Date.now() - Math.round(process.uptime() * MS_PER_SECOND),
      uptime: Math.round(process.uptime()),
    }
  }

  /**
   * WS 心跳保活（desktop-remote-connect M1）：每连接一个计时器，固定节拍发协议层
   * ping（ws 库原生，非 JSON 应用帧）；pong 到达即复位。连续 HEARTBEAT_MAX_MISSES 次
   * ping 无 pong → terminate（不写 close 帧——对端已无响应，帧语义无意义）。
   * 机制归属 ADR-0190 白名单①（远程网络 ws 超时）：这里的时间参数不是判死猜测，是
   * 网络层存活探测——僵尸 TCP 连接没有 OS 断连信号，心跳是唯一的终结信号源。
   * @returns 清理函数（清计时器；连接关闭 / stop() 时调用，防残留 interval）
   */
  private startHeartbeat(ws: WsType): () => void {
    let answered = true
    let misses = 0
    ws.on('pong', () => {
      answered = true
      misses = 0
    })
    const timer = setInterval(() => {
      if (!answered) {
        misses += 1
        if (misses >= HEARTBEAT_MAX_MISSES) {
          console.warn(`[runtime] heartbeat: ${HEARTBEAT_MAX_MISSES} consecutive pings unanswered — terminating connection`)
          ws.terminate()
          return
        }
      } else {
        misses = 0
      }
      answered = false
      // readyState 复查：对已关 socket ping 会触发 error 事件（无监听升级
      // uncaughtException 风险由 handleConnection 的 error handler 兜住，复查消掉噪音）。
      if (ws.readyState === WS_OPEN) ws.ping()
    }, this.heartbeatIntervalMs)
    return () => clearInterval(timer)
  }

  /**
   * 远程受控重启受理（desktop-remote-connect M1）：先回 ack 帧（受理语义，不表示重启
   * 完成），RESTART_EXIT_DELAY_MS 后受控退出——经 onRestartRequested 交给组合根（组合根
   * 跑完 graceful shutdown 链以 REMOTE_RESTART_EXIT_CODE 退出），未注入时直接退出。退出码是
   * server 侧 supervisor 的分类锚（classifyRuntimeExit → requested-restart → 立即重新
   * spawn，不走 crash 告警路径）。调用约束：仅 authed 连接到达（handleRawMessage 拦截位）。
   */
  private handleRuntimeRestart(ws: WsType, msg: ClientMessage): void {
    // 受理回执先行：id 原样回填（RPC 关联惯例）。send 失败不阻断退出——请求方断连时
    // 重启意图仍执行，客户端重连后经 hostInfo.runtimeId 变化感知完成。
    try {
      ws.send(JSON.stringify({ type: REMOTE_RESTART_ACK_FRAME_TYPE, id: msg.id, payload: {} }))
    } catch (e) {
      // best-effort 降级：ack 送达不是重启执行的依赖（请求方断连即收不到，退出流程照走），
      // 仅留痕不传播——重启语义由受控退出码承载，不取决于本帧。
      console.warn(`[runtime] restart ack send failed (socket likely closed): ${e instanceof Error ? e.message : String(e)}`)
    }
    console.log(`[runtime] runtime.restart accepted — exiting with code ${REMOTE_RESTART_EXIT_CODE} in ${RESTART_EXIT_DELAY_MS}ms (supervisor respawns by exit-code classification)`)
    // 延迟只为 ack 帧落线（ws.send 异步缓冲写），届满即退不等回调；其余存量连接随
    // 进程退出断开，由各自客户端的断连恢复路径收敛（本机 renderer 经 supervisor 的
    // runtime-restarting 广播进重启态）。
    setTimeout(() => {
      if (this.onRestartRequested !== null) this.onRestartRequested()
      else process.exit(REMOTE_RESTART_EXIT_CODE)
    }, RESTART_EXIT_DELAY_MS)
  }

  /**
   * 远程访问开关免重启示换绑受理（desktop-remote-connect M2）：关态先踢非回环已认证连接
   *（close 1008），再重 listen 目标绑定面（enabled ? 0.0.0.0 : 127.0.0.1），结果以 ack 回执
   *（换绑成败以 ack 为准，ADR-0122：listen 成功才 ok=true；失败携 detail，main 侧凭它回写
   * 开关文件并上抛，面板跟事实走）。调用约束：仅 authed 连接到达（handleRawMessage 拦截位）。
   * 鉴权 / hostInfo / 心跳零改动；换绑不触碰 wss（upgrade 监听保留，已升级连接全部存活）。
   * 串行化（C1-F1/C3-F1）：在途换绑期间后续帧直接拒绝（不排队不改监听态不踢连接），
   * 终态 = 先到帧的语义；rebindInFlight 经 finally 清理，失败路径不卡死后续受理。
   */
  private handleRuntimeRemoteAccess(ws: WsType, msg: ClientMessage): void {
    // 换绑串行点：在途换绑期间后续帧直接拒（ack ok:false 携 in-flight detail）——不排队
    //（排队会把终态变成「后到帧覆盖」）、不改监听态、不踢连接。bound = 失败当时的实际
    // 绑定面（此刻是原绑定面，DR-4：currentBoundSurface 非占位值）。
    if (rebindInFlight) {
      this.sendRemoteAccessAck(ws, msg.id, {
        ok: false,
        bound: this.currentBoundSurface(),
        detail: `rebind ${REMOTE_ACCESS_DETAIL_IN_FLIGHT}`,
      })
      return
    }
    // wire 载荷不可信（JSON.parse 只判形不判型）：enabled 非 boolean 不换绑，ack ok:false
    // 携 detail（fail-visible，无机器标记 → main 侧按 (d) 回查 /health 后回写开关文件）
    // ——监听态不变，bound 报当前实际面
    // （不写死 'loopback'：LAN 起始的 runtime 收到非法载荷时如实报 lan）。
    const enabled = (msg.payload as { enabled?: unknown } | undefined)?.enabled
    if (typeof enabled !== 'boolean') {
      this.sendRemoteAccessAck(ws, msg.id, {
        ok: false,
        bound: this.currentBoundSurface(),
        detail: 'invalid payload: enabled must be a boolean',
      })
      return
    }
    const bound = enabled ? 'lan' : 'loopback'
    const targetHost = enabled ? LAN_LISTEN_HOST : DEFAULT_LISTEN_HOST
    if (!enabled) this.kickNonLoopbackClients()
    rebindInFlight = true
    this.rebindListen(targetHost)
      .then(() => {
        console.log(`[runtime] remote access ${enabled ? 'enabled' : 'disabled'} — rebound to ${targetHost}:${this.port}`)
        this.sendRemoteAccessAck(ws, msg.id, { ok: true, bound })
      })
      .catch((err: unknown) => {
        console.error(`[runtime] remote access rebind to ${targetHost} failed: ${toErrorMessage(err)}`)
        // bound = 失败当时的实际绑定面（回滚成功 = 原绑定面；回滚也失败 = 最近成功态），
        // 与 ack 契约一致（ok=false 不报请求的目标面）。
        this.sendRemoteAccessAck(ws, msg.id, { ok: false, bound: this.currentBoundSurface(), detail: toErrorMessage(err) })
      })
      .finally(() => {
        rebindInFlight = false
      })
  }

  /**
   * 重 listen 换绑原语（desktop-remote-connect M2）：close 只停新连接接受（监听 socket），
   * 已升级 WS 连接全部存活；刻意不 await close 回调——存量连接未断它不会触发，立即重
   * listen 即换绑语义本身（探针/单测锚定，Node v24 双口径）。换绑不触碰 wss：upgrade
   * 监听保留，新连接照常进入握手。
   *
   * 失败回滚（C1-F3/C3-F2/C6-1）：close 已执行而 listen 失败（EADDRINUSE 等）时，监听
   * socket 已拆、新连接面全灭且无自恢复通道——立即重绑回原绑定面（换绑前快照）对冲，
   * 监听拓扑恢复原态后原始失败才上抛（ack ok:false 携 detail 注明已回滚）；回滚也失败时
   * console.error 响亮（不可恢复残态显形，detail 注明需重启恢复），不吞原始错误。
   */
  private rebindListen(targetHost: string): Promise<void> {
    // 换绑端口取当前实际绑定端口：port=0 配置（测试）下真值在 address().port，生产固定端口恒等于
    // this.port；close() 会把 address() 打回 null，先取后关。原绑定面同步快照（回滚目标）：
    // close 之前判 isLanBound（address() 随 close 失效）。
    const addr = this.httpServer.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : this.port
    const previousHost = this.httpServer.listening ? (this.isLanBound() ? LAN_LISTEN_HOST : DEFAULT_LISTEN_HOST) : null
    if (previousHost !== null) this.httpServer.close()
    return this.listenOn(port, targetHost).catch((err: NodeJS.ErrnoException) => {
      if (previousHost === null) throw err
      return this.listenOn(port, previousHost).then(
        () => {
          console.warn(`[runtime] rebind to ${targetHost} failed (${err.code ?? err.message}) — listener rolled back to ${previousHost}:${port}`)
          // reverted-to 标记（DR-2）：main 侧凭它区分「server 已回滚到原绑定面」与 fatal——
          // 前者点击前文件值即实际态（恢复点击前值），后者回查 /health 绑定面后再落盘
          //（不可知才按最严态）。
          err.message = `${err.message} (rebind failed; listener rolled back to ${previousHost}:${port}, ${REMOTE_ACCESS_DETAIL_REVERTED_TO}${previousHost})`
          throw err
        },
        (rollbackErr: NodeJS.ErrnoException) => {
          console.error(`[runtime] rebind to ${targetHost} failed AND rollback to ${previousHost}:${port} also failed — runtime listener is DOWN, restart required (original: ${err.code ?? err.message}; rollback: ${rollbackErr.code ?? rollbackErr.message})`)
          err.message = `${err.message} (rebind failed; rollback to ${previousHost} also failed — listener down, restart runtime to recover)`
          throw err
        },
      )
    })
  }

  /**
   * 裸 listen 原语（rebindListen 主尝试与失败回滚共用）：bind port@host，listening 即
   * resolve、error 即 reject；listener 触发后即清（once + 显式 removeListener），串行的
   * 前后两次调用互不偷事件。
   */
  private listenOn(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const onListening = (): void => {
        cleanup()
        this.lastBoundHost = host
        resolve()
      }
      const onError = (err: NodeJS.ErrnoException): void => {
        cleanup()
        reject(err)
      }
      const cleanup = (): void => {
        this.httpServer.removeListener('listening', onListening)
        this.httpServer.removeListener('error', onError)
      }
      this.httpServer.once('listening', onListening)
      this.httpServer.once('error', onError)
      this.httpServer.listen(port, host)
    })
  }

  /**
   * 关态踢非回环已认证连接（desktop-remote-connect M2）：close 1008（policy violation，
   * 与 auth 拒绝同码——对客户端是同一类「服务端主动拒绝」语义）。重启时代的隐式全杀，
   * 免重启后显式化；回环连接（本机 renderer / main 控制连接）不在踢除范围。
   */
  private kickNonLoopbackClients(): void {
    for (const client of this.clients) {
      const addr = this.remoteAddresses.get(client)
      if (addr === undefined || isLoopbackAddress(addr)) continue
      console.log(`[runtime] remote access disabled — kicking non-loopback client (${addr})`)
      // 先记「已拒」再发关闭帧：close() 只把 readyState 推到 CLOSING，此后到 TCP 断开之间
      // 的残留业务帧必须被丢弃（C1-F2），记在 close 之前才不会留下处理窗口。
      this.kickingClients.add(client)
      client.close(WS_CLOSE_POLICY_VIOLATION, 'remote access disabled')
    }
  }

  /** runtime.remoteAccess ack 帧回执（id 原样回填；send 失败仅留痕，换绑结果已落地）。 */
  private sendRemoteAccessAck(ws: WsType, id: string | undefined, payload: { ok: boolean; bound: 'lan' | 'loopback'; detail?: string }): void {
    try {
      ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, id, payload }))
    } catch (e) {
      // best-effort 降级：ack 送达不是换绑的依赖（请求方断连时换绑已落地，客户端重连后
      // 经开关态重新对齐），仅留痕不传播。
      console.warn(`[runtime] remoteAccess ack send failed (socket likely closed): ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 认证失败路径：回执结果 + close 1008。 */
  private rejectAuth(ws: WsType, reason: string): void {
    try {
      ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: false, reason } }))
    // eslint-disable-next-line taste/no-silent-catch -- socket may already be closed
    } catch { /* send 失败时直接走 close */ }
    ws.close(WS_CLOSE_POLICY_VIOLATION, 'Unauthorized')
    // close 事件不一定触发（对端先断），主动清理本侧簿记。
    this.cleanupConnection(ws)
  }

  private handleClose(ws: WsType): void {
    const wasAuthed = this.authedConnections.has(ws)
    this.cleanupConnection(ws)
    if (wasAuthed) {
      this.callbacks.onDisconnect?.(ws)
      console.log(`[runtime] client disconnected (total: ${this.clients.size})`)
    }
  }

  private cleanupConnection(ws: WsType): void {
    // kickingClients 不在这里删：标记随连接对象消亡，无需显式删（连接已不可达时无需再
    // 判拒）——这是选 WeakSet 而非 Set 的原因，避免踢除簿记泄漏。
    this.clients.delete(ws)
    this.authedConnections.delete(ws)
    this.preAuthWarned.delete(ws)
    this.remoteAddresses.delete(ws)
    this.heartbeatCleanups.get(ws)?.()
    this.heartbeatCleanups.delete(ws)
  }

  /**
   * 关闭：清理全部计时器 + 优雅关闭全部存量 WS 连接 + 关闭 WS / HTTP。
   *
   * [A4 挂死从根源修复]（2026-09-12，crash-forensics Gate B A4 复验）：旧实现直接
   * `httpServer.close(callback)` 等回调——Node 语义是回调在**全部存量连接结束**后才触发，
   * 而本服务 ws 库 8.21 以 external-server 模式（`{ server }` 注入）创建，其 `close()`
   * 对存量连接只摘 upgrade 监听、不主动关闭（websocket-server.js 的 noServer||server
   * 分支仅 _removeListeners + _shouldEmitClose）。于是存量连接的关闭全靠对端自觉：
   * 滚动重启是唯一「main + renderer 都存活、仅 runtime 退出」的路径，renderer 的 WS
   * 连接保持、无人发 close 帧 → close 回调永不触发 → shutdown 序列停在 conn.stop →
   * runtime 不退出（退出码 86 不可达）→ LivenessMonitor 3 连败判死强杀，计划内零退避
   * 路径退化成崩溃退避。SIGTERM 全 app 退出路径 renderer 进程先亡、连接随之断开，缺陷
 * 因此从未暴露。从根源修复 = 服务端主动逐连接发 close 帧（滚动重启后 renderer 重连新 runtime
 * 正是设计预期恢复路径——快照推送驱动的断旧连新）。
   */
  async stop(): Promise<void> {
    // 全部存量连接的快照（已认证 + 未认证）先于心跳清理取：heartbeatCleanups 是唯一按连接
    // 登记全量的簿记
    const connections = [...this.heartbeatCleanups.keys()]
    // 心跳计时器全量清理：关停后不再有节拍来源（close 事件逐连接清理之外的兜底，防
    // 残留 interval 阻断进程退出）。
    for (const cleanup of this.heartbeatCleanups.values()) cleanup()
    this.heartbeatCleanups.clear()
    // 1001 Going Away（RFC 6455）：计划内服务端关停语义。ws 库 close 对已关闭连接均为
    // 安全 no-op。未认证连接一并关：下方 httpServer.close 要等全部连接结束，只关 authed
    // 的话一条未认证连接（扫描器 / 握手中的客户端）就让进程永不退出，而它原依赖的心跳
    // 兜底已在上一行清掉。
    for (const ws of connections) ws.close(WS_CLOSE_GOING_AWAY, 'Server shutting down')
    // 摘 wss upgrade 监听 + httpServer 停止接受新连接。
    this.wss.close()
    // /health 探针的 keep-alive 空闲连接不经 WS close 帧路径，显式清（探针已验证：本方法
    // 只清无活跃请求的连接，不触碰 upgrade 后的 WS socket）。
    this.httpServer.closeIdleConnections()
    // 等待全部连接结束（close 回调即真值）。关停 linger 强断兜底
    //（STOP_LINGER_GRACE_MS 2s）已随 ADR-0122 防御机制清查退役。
    return new Promise((resolve) => {
      this.httpServer.close(() => resolve())
    })
  }
}

/** WS OPEN 状态码——broker.send 检测连接态用。 */
export const WS_OPEN = WebSocket.OPEN
