/**
 * 桌面端远程互连契约 SSOT（desktop-remote-connect 设计，M1 共享契约骨架）：
 * Electron main 的 RuntimeLink（WS 客户端）作为唯一连接持有方，renderer 永远只连
 * 本机 gateway（IPC），不接触裸 token。main / runtime / renderer 三条开发流共同
 * import 本模块，禁止本地重抄形状——形状分叉会造成「main 产出、renderer 读缺
 * 字段」或「客户端发帧、server 端不识别」的静默断裂。
 *
 * 帧类型说明：runtime.restart / runtime.restart.ack 是 runtime WS 协议帧（request 走
 * ClientMessageType 通道、ack 走 ServerMessageType 通道），type 字面量已登记进
 * protocol.ts 两侧联合 + CLIENT_MESSAGE_TYPES 清单（runtime.restart 由 connection-manager
 * 传输层拦截处理，route-coverage 门禁以豁免登记）。下方常量经 `satisfies` 锁定联合成员
 * 资格——协议侧删改成员名时本处编译期断裂，帧字面量不会静默漂移。
 *
 * 职责边界：本模块只声明契约（类型 + 常量 + 连接串编解码纯函数），不实现连接
 * 生命周期——WS 客户端、keychain 读写、重连编排归 main 的 RuntimeLink 组件
 * （设计文档 §2 方案 B），server 端受控重启归 runtime / supervisor。
 *
 * 纯类型/常量/纯函数无 node 依赖，barrel 安全（renderer 可整包 import）。
 */

import { MAX_PORT } from './constants'
import { REMOTE_TOKEN_HEX64 } from './remote-access'
import type { ClientMessageType, ServerMessageType } from './protocol'

/**
 * wire 上的远程互连协议版本。客户端校验 major 相等（当前只有一位版本，即整值
 * 相等）——两端版本漂移是常态场景（server 升级先于 client 或反之），握手期
 * fail-fast 给「版本不兼容」分类错误，不进重连退避（重连不可能收敛）。
 */
export const REMOTE_PROTOCOL_VERSION = 1

/**
 * runtime 受控重启的约定退出码：客户端 main 发 restart 帧后，server 端 runtime
 * 以此码 exit，server 侧 supervisor 按「请求重启」分类重新拉起（与 crash /
 * suppressed 并列的第三类）——无此约定，supervisor 无法区分用户请求重启与真崩溃，
 * 会把重启误报为 runtime-failed。
 */
export const REMOTE_RESTART_EXIT_CODE = 193

/**
 * 远程重启 RPC 的帧 type 字面量（协议登记见 protocol.ts ClientMessageType，成员资格
 * 由 satisfies 锁定，见文件头「帧类型说明」）。request/reply 同名是本仓 WS 协议惯用
 * 模式（reply 经 id 关联，见 protocol.ts ClientMessage 派生注释）。
 */
export const REMOTE_RESTART_FRAME_TYPE = 'runtime.restart' as const satisfies ClientMessageType

/**
 * 远程重启 RPC 的回执帧 type 字面量（协议登记见 protocol.ts ServerMessageType /
 * ServerMessageMapBase）。ack 只表示「server 已受理重启请求」，不表示重启完成——
 * 重启完成经重连后的 auth 握手 + hostInfo.runtimeId 变化感知。
 */
export const REMOTE_RESTART_ACK_FRAME_TYPE = 'runtime.restart.ack' as const satisfies ServerMessageType

/**
 * 远程访问开关免重启示换绑 RPC 的帧 type 字面量（desktop-remote-connect M2，协议登记见
 * protocol.ts ClientMessageType，成员资格由 satisfies 锁定，见文件头「帧类型说明」）。
 * 换绑成败以 ack 为准（ADR-0122）；开关权威态在 remote-access.json，帧只是换绑指令通道。
 */
export const REMOTE_REMOTE_ACCESS_FRAME_TYPE = 'runtime.remoteAccess' as const satisfies ClientMessageType

/**
 * 远程访问开关换绑 RPC 的结果回执帧 type 字面量（协议登记见 protocol.ts
 * ServerMessageType / ServerMessageMapBase）。ack 携换绑终态（ok/bound/detail）：ok=true
 * 时 bound = 换绑后的实际绑定面；ok=false 时 bound = 失败当时的实际绑定面（in-flight /
 * 回滚后为原绑定面，非法载荷为当前实际面），main 按 detail 的机器标记四分派处置（面板跟
 * 事实走，ADR-0122）。
 */
export const REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE = 'runtime.remoteAccess.ack' as const satisfies ServerMessageType

/**
 * 远程访问换绑 ack 的 detail 机器标记：另一帧换绑在途（本帧未受理、监听态未变）。
 *
 * 跨进程契约串：runtime（connection-manager）生产 detail、main（gateway/bridge-handlers）
 * 按它分派「恢复点击前开关值 + 可重试错误」分支——两侧 import 同一常量，不再各自手抄
 * 字面量（拼错一个字符的后果是分支静默走错，不报错）。值登记在
 * scripts/check-cross-process-literals.mjs（改值 = 契约变更，须与两侧消费同 commit）。
 */
export const REMOTE_ACCESS_DETAIL_IN_FLIGHT = 'in-flight'

/**
 * 远程访问换绑 ack 的 detail 机器标记前缀：listen 失败后已回滚到原绑定面（后缀 = 恢复
 * 到的绑定地址）。main 凭它区分「server 已回滚」与 fatal——前者点击前文件值即实际态，
 * 后者回查 /health 绑定面后再落盘（不可知才按最严态）。跨进程契约串，登记同
 * REMOTE_ACCESS_DETAIL_IN_FLIGHT。
 */
export const REMOTE_ACCESS_DETAIL_REVERTED_TO = 'reverted-to:'

/**
 * /health 响应体字节数上界（防御性载荷预算，跨进程契约值）。
 *
 * 跨进程契约值：生产方是 runtime 的 /health（百字节量级定形 JSON），消费方是 main 的
 * 两处读取——局域网扫描探针（remote-link/lan-discovery）与绑定面反查
 *（remote-link/server-binding）。两侧 import 同一常量，不各写一份数字：上界是防御性
 * 预算（超界即拒判，不进 JSON.parse / 字符串驻留），分叉会让一处放宽另一处收紧。
 * 64 KiB 对定形载荷已是千倍冗余。
 */
export const HEALTH_BODY_MAX_BYTES = 65_536

/**
 * /health 开态自报的 app 标识（`app === 'taiji'` = 「当前监听面是 LAN」的确定事实）。
 *
 * 跨进程契约串，三处消费：runtime connection-manager（生产，开态才写该字段）+ main 的
 * lan-discovery（局域网扫描判定是不是 taiji 主机）+ server-binding（换绑失败后反查
 * server 实际绑定面）。固定成常量而非就地字面量：三侧任一处拼错都不报错，只会静默
 * 判成「不是 taiji」——把契约值收成单源，值变更只剩一个定义点。
 */
export const HEALTH_LAN_BOUND_APP_ID = 'taiji'

/**
 * 远程 runtime 主机信息（auth ack 扩展载荷，连接确认页与已连接 chip 的数据源）。
 * protocolVersion 同时是版本协商的 server 侧回答（客户端比对 REMOTE_PROTOCOL_VERSION）；
 * runtimeId 与 RuntimeTargetSnapshot.runtimeId 同源（spawn 时签发），客户端重启感知
 * 靠它变化，不靠 startedAt（墙钟跨机不可比）。
 */
export interface RuntimeHostInfo { // oe-exempt:20261201:framework:跨机 wire 契约（auth ack 载荷），单实现是契约先行常态
  /** server 主机名（展示用，已连接 chip 的主文案） */
  hostname: string
  /** server 操作系统平台（os.platform()，展示用） */
  platform: string
  /** server 系统版本（os.release()，展示用） */
  osVersion: string
  /** taiji 应用版本号（展示用 + 版本兼容问题的用户可见归因） */
  appVersion: string
  /** server 侧协议版本（客户端与 REMOTE_PROTOCOL_VERSION 比对做版本协商） */
  protocolVersion: number
  /** runtime 实例标识（重启感知锚：值变化 = 远端 runtime 已换实例） */
  runtimeId: string
  /** server 端 runtime 启动时间（epoch ms，展示用；不做跨机时序判定） */
  startedAt: number
  /** server 进程已运行秒数（process.uptime()，单调计时无跨机时钟差，展示用） */
  uptime: number
}

/**
 * 远程连接生命周期相位（连接对话框四步进度与标题栏远程 chip 的状态源）。
 * resolving → connecting → authenticating → loading 是设计文档 §5 的连接四步；
 * reconnecting 是已连接后断线的重连退避等待态（renderer 现有 onRuntimeRestarting
 * 事件的远程对应物）；failed 是终态（恢复动作按 failure.kind 分类给出）。
 */
export type RemoteLinkPhase =
  | 'idle'
  | 'resolving'
  | 'connecting'
  | 'authenticating'
  | 'loading'
  | 'connected'
  | 'reconnecting'
  | 'failed'

/**
 * 连接失败分类闭集（错误态三屏的归因键，每类对应不同恢复动作文案）。
 * version-incompatible 特意从 timeout 里分出来：重连不可能收敛，UI 不提供重试入口
 * 而是提示升级；closed 是对端主动断开（区别于网络超时），提示检查 server 状态。
 */
export type RemoteLinkFailureKind =
  /** 网络超时（连接/握手无响应）——远程网络调用超时是 ADR-0190 白名单内合法形态 */
  | 'timeout'
  /** token 被拒（鉴权失败）——提示轮换/重抄连接串 */
  | 'auth-rejected'
  /** 协议版本不兼容——提示升级两端，不给重试入口 */
  | 'version-incompatible'
  /** 帧形态违反协议（未知 type / payload 缺字段）——提示两端版本问题 */
  | 'protocol-error'
  /** 对端主动断开（本端未发起断开的前提下连接关闭） */
  | 'closed'
  /** 存档中无该记录 id（可能已被删除）——提示刷新主机列表后重连 */
  | 'record-not-found'

/**
 * 远程连接状态快照（rl:get-status 返回与 rl:status-updated 推送的同形载荷）。
 * target/hostInfo/rttMs/reconnectAttempt 随相位可选：idle/failed 无连接目标，
 * connected 后才有 hostInfo——消费方按 phase 判读，不用字段缺省猜状态。
 */
export interface RemoteLinkStatus { // oe-exempt:20261201:framework:跨进程 IPC 快照契约（main→renderer），单实现是契约先行常态
  /** 当前生命周期相位（RemoteLinkPhase 词表） */
  phase: RemoteLinkPhase
  /** 连接目标（resolving 起有值；idle 无） */
  target?: { host: string; port: number }
  /** server 主机信息（auth 握手成功后有值） */
  hostInfo?: RuntimeHostInfo
  /** 最近一次心跳往返延迟（ws ping/pong，已连接态展示用） */
  rttMs?: number
  /** 当前重连退避轮次（reconnecting 态展示「第 N 次重试」） */
  reconnectAttempt?: number
  /** 失败归因（仅 failed 态有值） */
  failure?: { kind: RemoteLinkFailureKind; detail: string }
}

/**
 * 已保存的远程主机记录（持久化形态，含 token）。token 不离开 main 进程（keychain
 * 语义见设计文档 §4），renderer 列表消费 RemoteHostView。
 */
export interface RemoteHostRecord { // oe-exempt:20261201:framework:keychain 存档与连接入参的存储契约，单实现是契约先行常态
  /** 记录 id（main 侧生成，hosts:remove / 编辑定位键） */
  id: string
  /** 用户可读名称（主机列表展示） */
  name: string
  /** server 主机（域名或 IPv4，与连接串 host 同判据） */
  host: string
  /** runtime WS 端口 */
  port: number
  /** remote token（64 位 hex，判据 = REMOTE_TOKEN_HEX64，与 server 侧 remote-access.json 同一凭据） */
  token: string
  /** 最后成功连接时间（epoch ms，列表「最后连接」展示） */
  lastConnectedAt?: number
  /** 记录创建时间（epoch ms） */
  createdAt: number
}

/**
 * renderer 可见的主机视图：RemoteHostRecord 剥离 token。渲染层列表/确认页一律消费
 * 本形态——裸 token 出 main 进程即破坏方案 B 的 keychain 边界（设计文档 §2 裁决
 * 核心之一），preload 方法面签名也以此收窄。
 */
export type RemoteHostView = Omit<RemoteHostRecord, 'token'> & {
  /**
   * 当前远程会话所连记录标记（rl:hosts:list 装饰）：按存档连与直连 save=true 落档
   * 成功的记录在连接期（connected / reconnecting）标 true；直连未保存（save=false）
   * 或落档失败（无记录可标）时全部记录都不带此标记。
   */
  connected?: boolean
}

/**
 * 连接串拆解部件（parseConnectionString 返回 / formatConnectionString 入参的同形
 * 载荷）。字段判据见 parseConnectionString。
 */
export interface RemoteConnectParts { // oe-exempt:20261201:framework:连接串解析的 wire 部件契约，单实现是契约先行常态
  /** server 主机（域名或 IPv4；IPv6 括号形式不支持，见 parseConnectionString 注） */
  host: string
  /** runtime WS 端口（1-65535） */
  port: number
  /** remote token（64 位 hex 小写） */
  token: string
}

/**
 * 连接串前缀：`taiji-connect://<host>:<port>/<token>`（设计文档 §4 已裁决连接串内嵌
 * token 明文，兜底 = server 端轮换 token 令旧串即刻失效）。
 */
const CONNECT_SCHEME_PREFIX = 'taiji-connect://'

/**
 * 连接目标 host 长度上界：RFC 1035 域名最大表示长度（IPv4 / IPv6 字面量与 .local 名
 * 都远小于此）。renderer 可控串无上界时，超长 host 的失败 detail 会整串回显进错误面板
 * （连接串 / 表单 / IPC 校验三入口共用此值）。
 */
export const REMOTE_HOST_MAX_LENGTH = 253

/**
 * 标识与展示类字符串上界：id（UUID 36 字符）与 name（列表展示标签）共用，超长串不落
 * 存档、不整串回 renderer（存档读侧按同一判据复检，超长记录按损坏降级）。
 */
export const REMOTE_LABEL_MAX_LENGTH = 100

/**
 * 连接串 → 部件拆解。任一段不合法整体返回 null（不抛错、不部分放行）——剪贴板
 * 粘贴是唯一入口，静默容忍半截串会把「连错目标」推迟到 auth 失败才暴露。
 * host 判据从宽（非空且不含冒号/斜杠/空白即放行）：.local mDNS 名与 hosts 文件名
 * 都是合法局域网目标，按域名 RFC 收紧会误拒；端口必须纯数字且落 1-65535；token
 * 判据直接复用 REMOTE_TOKEN_HEX64（与 server 侧生成判据同源，防止「能保存、连不上」
 * 的判据分叉）。IPv6 括号形式刻意不支持：host 段用 ':' 定界，支持它会引入转义歧义，
 * 远程场景主机名形态已够用（需要时先扩此处并同步 formatConnectionString）。
 */
export function parseConnectionString(s: string): RemoteConnectParts | null {
  if (!s.startsWith(CONNECT_SCHEME_PREFIX)) return null
  const rest = s.slice(CONNECT_SCHEME_PREFIX.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx === -1) return null
  const hostPort = rest.slice(0, slashIdx)
  const token = rest.slice(slashIdx + 1)
  const colonIdx = hostPort.indexOf(':')
  if (colonIdx === -1) return null
  const host = hostPort.slice(0, colonIdx)
  const portRaw = hostPort.slice(colonIdx + 1)
  if (host === '' || host.length > REMOTE_HOST_MAX_LENGTH || /[\s/]/.test(host)) return null
  if (!/^\d+$/.test(portRaw)) return null
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return null
  if (!REMOTE_TOKEN_HEX64.test(token)) return null
  return { host, port, token }
}

/**
 * 部件 → 连接串（parseConnectionString 的逆运算）。纯拼接不做校验：合法性裁判归
 * parse（计算器/裁判分层——records 在保存侧已验证，format 的输入不可能非法，校验
 * 只会制造永远走不到的错误分支）。
 */
export function formatConnectionString(p: RemoteConnectParts): string {
  return `${CONNECT_SCHEME_PREFIX}${p.host}:${p.port}/${p.token}`
}

// ── 局域网扫描（desktop-remote-connect M2 B 期：用户触发一次性 /health 探针）───────

/**
 * 扫描发现的一台 taiji 主机（rl:discover IPC 结果行 / rl:discover-result 渐进推送载荷）。
 * 字段全部来自远端 /health 自报（不可信输入：局域网任意主机可伪造 taiji 响应——误标
 * 「taiji 主机」无权限提升，后续连接仍需 token 鉴权，取舍已在设计声明）。本机命中
 *（host ∈ 本机非回环 IPv4 集合）标 isSelf，UI 不可连。
 */
export interface DiscoveredHost {
  /** 主机 IPv4 地址（探针命中的目标地址，连接表单预填值） */
  host: string
  /** runtime WS 端口（命中端口，连接表单预填值） */
  port: number
  /** 远端自报主机名（展示用） */
  hostname: string
  /** 远端自报 taiji 版本（展示用） */
  appVersion: string
  /** 远端自报协议版本（与 REMOTE_PROTOCOL_VERSION 比对做版本协商） */
  protocolVersion: number
  /** 本机命中标记（true = 就是这台机器，UI 标「本机」且不可连） */
  isSelf: boolean
  /**
   * 远端自报操作系统平台（/health 的 os.platform() 值，展示用）。可选：老版本主机
   * 的 /health 没有该字段，缺失不是判定失败——渲染侧按「无系统列」降级。
   */
  platform?: string
  /**
   * 远端自报系统版本（/health 的 os.release() 值，展示用）。可选语义同 platform：
   * 老版本主机缺字段即跳过该列，不拒判、不补造。
   */
  osVersion?: string
}

/**
 * rl:discover invoke 返回。完成 = 全量结果 + 耗时（权威快照，渲染侧以它对账渐进推送；
 * ADR-0097 拉为主——推送只是渐进渲染的性能提示，丢失由终态快照收敛）；进行中重复触发
 * 被拒（无并发第二扫描，S3 语义），reason 固定 in-flight。
 */
export type RemoteDiscoverResult =
  | { ok: true; hosts: DiscoveredHost[]; durationMs: number }
  | { ok: false; reason: 'in-flight' }

/**
 * 扫描结果行是否可发起连接。需升级（协议版本不等）与本机命中两类不可连：版本未知
 *（非有限数，判定函数入参前已归一）按不可连安全侧处理——无法确认兼容就不提供连接。
 */
export function discoveredHostConnectable(h: DiscoveredHost): boolean {
  return !h.isSelf && h.protocolVersion === REMOTE_PROTOCOL_VERSION
}

/** 扫描结果行是否标「需升级」（协议版本不等；本机行不标，另有「本机」标签） */
export function discoveredHostNeedsUpgrade(h: DiscoveredHost): boolean {
  return !h.isSelf && h.protocolVersion !== REMOTE_PROTOCOL_VERSION
}
