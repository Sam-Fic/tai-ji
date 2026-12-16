/**
 * use-connection —— 连接控制器（core 版，connection-datasync-ssot §6.2/§6.3 重构）。
 *
 * 职责：以 runtime 目标快照（RuntimeTargetSnapshot {seq, runtimeId, port, token}，
 * supervisor 单一权威源）为唯一连接目标来源，维护「期望快照 × 实际连接」两个状态并按
 * §6.3 裁决表决定连接动作：
 * - seq ≤ 期望 seq（幂等重复广播 / 拉取响应晚于推送的旧代快照）→ 不动作（重复不拆连、
 *   旧代丢弃防目标回退）
 * - seq 更高或期望未建立 + 已认证 → 断旧连新（携新快照凭据）
 * - seq 更高或期望未建立 + 未认证（等待/连接中）→ 转向新目标重新发起
 * - init 拉取快照为 null → waiting-runtime 等待态（不发起连接；快照到达——拉取或
 *   推送——才连接，§6.2「权威目标确认前不连接」）
 *
 * 实现顺序约束（§6.2 采用段尾）：init 先安装快照推送监听、后执行快照拉取——消除
 * 「拉取返回 null 与推送到达」交错间的丢失窗口（推送先到则拉取必非 null，两路汇合于
 * applyTargetSnapshot 同一裁决入口）。
 *
 * auth 应答实例核对（§6.1/§6.3）：auth.result ok 且应答 runtimeId ≠ 期望快照
 * runtimeId = 连到非预期进程 → fail-fast 断开、重拉快照重连；连续 2 次不一致置 failed
 * （失败呈现 + 手动重试入口，不无报错挂死）。
 *
 * auth 拒绝重拉换凭据（§6.3）：本地形态 auth 被拒时重拉快照取新凭据（拒绝后旧凭据
 * 重连必再拒）；仅本地形态（remote 形态走壳层 D8 凭据重摄，§6.10）。
 *
 * 连接目标从第一刻起就是权威快照值（§6.2）——不存在端口公式猜连「抢先连上又被
 * 自己人拆掉」的时序。
 *
 * 迁移沿革（架构审计 §10.2 D-1）与 headless 化端口面（visibility/env/effects 经壳层
 * 注入，本文件零 DOM / 零构建环境读取 / 零 store import）不变；入站 dispatcher 经
 * configureRouteInbound() 安装。
 *
 * 依赖方向：use-connection → ws-client + transport/api/pending + coordination/route-inbound
 *   + shared（快照类型）。
 */
import { ref, watch } from 'vue'
import type { RuntimeTargetSnapshot, ServerMessage } from '@taiji/shared'
import {
  connect,
  disconnect,
  getState,
  isAuthRejectedSuppressed,
  onAuthAccepted,
  onAuthRejected,
  onMessage,
  onQueueDrop,
  setFailed,
  setRestarting,
  setWaitingRuntime,
  type ConnectCredentials,
} from './ws-client'
import {
  configureRouteInbound,
  type InboundEffects,
} from '../coordination/route-inbound'
import { resubscribeAll } from '../coordination/subscription-state'
import { lastUnavailableReason, noteConnectionUnavailable } from '../coordination/resync-trigger'
import * as pendingApi from './api/pending'
import { transportUnavailableError, notDeliveredError } from './errors'

/**
 * 本地形态 runtime WS 地址（renderer-package-topology §2.4「连接发现策略收敛」）。
 * 本函数是连接发现链路上该 URL 形态的唯一拼接点（收敛单点）——新增连接发起路径
 * 一律经连接控制器的快照分支取得连接目标，禁止在分支外内联重拼。
 */
function localRuntimeUrl(port: number): string {
  return 'ws://localhost:' + port
}

/**
 * mock 形态连接地址（与 localRuntimeUrl 同款收敛单点）。URL 只是 platform factory
 * 的路由标识（'mock:' 前缀判别不再跨模块约定，S4），拼接点收在本函数内。
 */
function mockRuntimeUrl(): string {
  return 'mock://localhost'
}

// ── 端口契约（§10.2 D-1：renderer 装配点注入实现） ─────────────────

/**
 * 远程形态 profile 解析结果：WS 连接目标 + 可选凭据。
 * token 省略时走空串 token 强制握手探测（runtime 拒绝 → onAuthRejected → D8 恢复链），
 * 不跳过握手。
 */
export interface ResolvedConnectionProfile {
  url: string
  token?: string
}

/**
 * 远程形态连接 profile 端口（topology §2.4「远程 = profile」；移动壳装配点注入实现）。
 * core 零 location / 零 storage 直读（headless 约束），URL 与凭据的解析全部委托壳层——
 * profile 策略的凭据来源分支（URL query 验身落 storage / storage 兜底 / 皆无落 token
 * 输入视图）在壳层实现内完成，core 只消费解析结果。
 */
export interface ConnectionProfilePort {
  resolve(): Promise<ResolvedConnectionProfile>
}

/**
 * use-connection 的壳层端口面（D3 收窄后：全部是真随壳变化的端口）。
 *
 * renderer（composables/useConnection.ts 装配点）注入实现：
 * - ipc → lib/ipc（getRuntimeTargetSnapshot/onRuntimePort/restartRuntime 等）。
 *   可选字段 = 形态判别的一半（init 收敛点）：有值 = 本地形态，无值 = 远程形态。
 *   electron 装配恒注入（含 VITE_MOCK 构建——mock 由 env.isMock 优先分流，与 ipc 正交）
 * - visibility → visibilityState + visibilitychange 监听（壳层 DOM 实现）
 * - pageEvents → 可选；bfcache 恢复（pageshow persisted）/ 网络恢复（online）事件入口
 *   + navigator.onLine 同步事实查询（离线守卫），桌面装配不注入 = 无此两入口、行为不变
 * - env → VITE_MOCK / DEV（core 不能读构建环境标志，由壳读）
 * - connectionProfile → 远程形态专用（本地/mock 形态忽略）；移动壳装配注入
 * - effects → useMessageEffects（renderer 层 store 副作用，§11.4）
 * - t → 壳层 i18n
 * - onRuntimeUnavailable → runtime 崩溃/重启用尽时的对话流清理
 *
 * pending/events/subscribe 三件套已删除（D3）：入站分发与 pending 清理直连
 * core transport/api 真实模块，不再经壳注入。
 */
export interface ConnectionPorts {
  ipc?: {
    /**
     * 拉取当前连接目标快照（connection-datasync-ssot §6.1 单一权威连接目标）：
     * {seq, runtimeId, port, token} 并置读取。null = supervisor 尚无目标（runtime 未
     * 启动）→ 控制器进 waiting-runtime 等待推送；undefined = 无 IPC（web/mock 环境，
     * 本地形态装配下不发生）。
     */
    getRuntimeTargetSnapshot(): Promise<RuntimeTargetSnapshot | null | undefined>
    /**
     * 快照变更通知（§6.3：channel 沿用 runtime-port，载荷升级为快照对象）。4 广播点
     * （spawn 成功 / 重启成功 / 幂等重播 / 配置变更重启）统一推快照，控制器按 seq
     * 裁决表消化——重复广播不拆连，新 seq 才迁移目标。
     */
    onRuntimePort(cb: (snapshot: RuntimeTargetSnapshot) => void): () => void
    onRuntimeRestarting(cb: () => void): () => void
    onRuntimeFailed(cb: () => void): () => void
    /**
     * 监听 runtime 启动失败（RD-3#2：main supervisor startAndNotify 失败 → runtime-error
     * 推送，payload { message }）。失败后 main 不会自动重试——收到即停徒劳自动重连。
     */
    onRuntimeError(cb: (error: { message: string }) => void): () => void
    /**
     * 拉取最近一次启动失败原因（RD-3#2 boot 竞态兜底）：runtime-error 推送可能早于本
     * 编排的监听安装（main whenReady 发事件时 renderer 尚未挂载，webContents.send 静默
     * 丢失），init 时主动拉取对齐「时序竞争必须主动拉取」规则。null = 无已知失败。
     */
    getRuntimeStartError(): Promise<string | null>
    restartRuntime(): Promise<void>
  }
  visibility: {
    isVisible(): boolean
    onVisibilityChange(handler: () => void): () => void
  }
  /**
   * 页面事件恢复端口（F 连接失败恢复：bfcache 恢复 / 网络恢复两个事件驱动重连入口的
   * 注入面）。可选——桌面装配不注入 = 不安装监听，行为不变；core 零 window / navigator
   * 直读（headless 约束），DOM 事实经本端口进。移动壳装配注入（bootstrap ← platform
   * adapter 的 window 监听实装）。
   */
  pageEvents?: {
    /** 同步事实查询：网络可用性（navigator.onLine）。离线守卫输入；false = 不发起注定失败的重连。 */
    isOnline(): boolean
    /**
     * bfcache 恢复监听（window 'pageshow' 且 persisted=true 才回调——persisted 过滤在
     * 壳层完成，core 不感知 DOM 事件类型）。
     */
    onPersistedPageShow(handler: () => void): () => void
    /** 网络恢复事件监听（window 'online'）。 */
    onOnline(handler: () => void): () => void
  }
  env: {
    isMock: boolean
    isDev: boolean
  }
  /** 远程形态连接 profile 端口（ipc 无值时必须注入，见 connectRemoteProfile；U1.3 移动壳消费点） */
  connectionProfile?: ConnectionProfilePort
  /**
   * auth 被拒回调（remote-use D8）：远程形态由 use-connection 注册 ws-client onAuthRejected
   * 转发至此（移动壳实现 = 落 token 输入视图 + D4 凭据来源分支处置）。本地形态不注册
   * 转发、改走快照重拉换凭据（§6.3，见 installLocalAuthVerification）；mock 形态无拒绝路径。
   */
  onAuthRejected?: () => void
  effects: InboundEffects
  t(key: string, params?: Record<string, unknown>): string
  /** runtime 崩溃/重启用尽清理（renderer 实现：chat finalize + extension UI pending 清理） */
  onRuntimeUnavailable(reason: 'restart' | 'disconnect'): void
}

/** 本地形态 IPC 端口面（ipc 存在性判别收敛后，本地分支内部使用的必有视图）。 */
type RuntimeIpcPorts = NonNullable<ConnectionPorts['ipc']>

// ── 端口注入（C1 范式：模块级实现变量 + 注入函数 + 未注入 warn 降级） ──

let portsImpl: ConnectionPorts | null = null

/** 注入壳层端口（renderer 装配点调用；幂等，重复注入用最新实现）。 */
export function setConnectionPorts(ports: ConnectionPorts): void {
  portsImpl = ports
}

/** 读取端口；未注入时 warn 并返回 null（调用方 return 降级，不抛不挂起，对齐 subscription-state）。 */
function requirePorts(): ConnectionPorts | null {
  if (!portsImpl) {
    console.warn(
      '[core/use-connection] ConnectionPorts not injected — call setConnectionPorts() (renderer assembly) before useConnection().init()',
    )
  }
  return portsImpl
}

// ── 模块级单例状态（W4/幂等检查） ─────────────────────────────────

let dispatcherInstalled = false
let removeTransportListener: (() => void) | null = null
let initialised = false
let removeRuntimePortListener: (() => void) | null = null
let removeRuntimeRestartingListener: (() => void) | null = null
let removeRuntimeFailedListener: (() => void) | null = null
let removeRuntimeErrorListener: (() => void) | null = null
let removeStateWatch: (() => void) | null = null
/** pre-auth 队列丢弃监听的取消函数（ws-client onQueueDrop 单槽；teardown 时调用；非空即已安装） */
let removeQueueDropListener: (() => void) | null = null
/** visibility 监听的取消函数（teardown 时调用；非空即已安装） */
let removeVisibilityListener: (() => void) | null = null
/** bfcache 恢复（pageshow persisted）监听的取消函数（teardown 时调用；非空即已安装） */
let removePageShowListener: (() => void) | null = null
/** 网络恢复（online）监听的取消函数（teardown 时调用；非空即已安装） */
let removeOnlineListener: (() => void) | null = null
/** auth 接受（实例核对）监听的取消函数（本地形态安装；teardown 时调用） */
let removeAuthAcceptedListener: (() => void) | null = null
/** 本地形态 auth 拒绝（快照重拉换凭据）监听的取消函数；远程形态的 D8 转发监听见 installAuthRejectionSignal */
let removeAuthRejectedLocalListener: (() => void) | null = null
/** 远程形态 auth 拒绝转发监听的取消函数（D8；teardown 时调用；非空即已安装） */
let removeAuthRejectedListener: (() => void) | null = null
/**
 * 最近一次 connect 使用的 url + 凭据（W4 visibility 重连复用；mock/remote 形态的主
 * 簿记、本地形态的「从未连过」判定输入）。本地形态切前台重连的目标与凭据改从期望快照
 * 取（§7 副作用归属表），本簿记退居「有无连过」的判定依据。
 */
let lastConnectedUrl: string | null = null
let lastCredentials: ConnectCredentials | null = null

// ── 连接控制器状态（connection-datasync-ssot §6.3）────────────────────────

/**
 * 期望快照：控制器裁决的唯一基准（seq 单调推进，seq 以 supervisor 进程生命周期为界）。
 * null = 期望未建立（首连拉取前 / 拉取为 null 的等待期）。teardown 复位。
 */
let expectedSnapshot: RuntimeTargetSnapshot | null = null

/**
 * 当前连接目标是否远程代理（remote-host-parity E19：快照 mode 消费口，登记 #127）。
 * 声明处注解：@data-owner #127（data-source-registry.md 主表——唯一写口 applyTargetSnapshot）。
 */
// @data-owner #127
const remoteProxyActive = ref(false)

/**
 * 当前连接目标是否远程代理（remote-host-parity F1/F5 模式分流判据）。
 *
 * 判据 = 快照 `mode === 'remote-proxy'`（协议字段已存在，本 helper 只补消费读口）；
 * local/移动 profile 形态恒 false——移动壳无「本机模式」，分流语义由移动壳自管。
 * 远程连接建立走窗口重载（onTargetMigration），重载后首拉快照即装饰值，无需额外同步通道。
 */
export function isRemoteProxyMode(): boolean {
  return remoteProxyActive.value
}
/**
 * auth 应答 runtimeId 连续不一致的停止阈值（§6.3：连续 2 次不一致停止自动重连，
 * 按连接失败呈现原因与重试入口——避免无报错的永久挂死）。
 */
const RUNTIME_ID_MISMATCH_STOP_LIMIT = 2

/**
 * auth 应答 runtimeId 连续不一致计数（§6.3 fail-fast 防护）：每次不一致 +1、一致清零；
 * 达上限置 failed（「seq ≤ 期望且 runtimeId 变化」等前提失效形态的有界后果——
 * 最多退化为需手动重试，不静默连错目标、不无报错挂死）。
 */
let runtimeIdMismatchStreak = 0

/**
 * 安装入站分发器（幂等：仅安装一次）。onMessage 占用 ws-client 单槽。
 *
 * configureRouteInbound 缺省直连 transport/api 真实模块（D3：pending/events/subscribe
 * 三件套不再经壳注入）+ 注入 effect 回调（session.exited/message.complete/
 * session.subagents/session.workflowUpdate/全局 error），内部 setSubscriptionPorts 把
 * subscribe RPC + replay dispatcher 灌入 core subscription-state（gap 检测副作用依赖）。
 *
 * dispatcher 可选注入（D9）——core 内部测试 seam，与 configureRouteInbound 的可选 ports
 * 同体例，不出现在壳装配侧（壳装配仍只调 useConnection().init()）：注入时直接安装
 * （不调 configureRouteInbound，defaultPorts 不参与），测试可经真实 configureRouteInbound
 * 的 TransportPorts 显式传参替换三件套，消 vi.mock 模块内部；缺省按现状构造，生产行为不变。
 */
export function ensureDispatcher(
  ports: ConnectionPorts,
  dispatcher?: (msg: ServerMessage) => void,
): void {
  if (dispatcherInstalled) return
  dispatcherInstalled = true
  // route-inbound 是消息分发单一真相源（ADR-0060：raw-message-tap 旁路已移除）。
  // ExtensionHost 经 events.onCrossSession/onGlobal 正规通道订阅。
  removeTransportListener = onMessage(dispatcher ?? configureRouteInbound(undefined, ports.effects))
}

/**
 * 连接 WS 并记录 url + 凭据（W4 visibility 重连复用簿记）。
 * 包装 ws-client connect：调前把 url/credentials 存入 lastConnectedUrl/lastCredentials。
 */
function connectWs(url: string, credentials: ConnectCredentials): void {
  lastConnectedUrl = url
  lastCredentials = credentials
  connect(url, credentials)
}

/**
 * 前台恢复重连编排（三入口共享检查链，单点演化）：visibility 切回可见（W4）/ bfcache
 * 恢复（pageshow persisted）/ 网络恢复（online）三个「用户在场信号」共用同一检查顺序——
 * 语义 = 「回到可交互场景且当前未连接时，用最近一次连接目标主动重试一次」。自动重连
 * 机制已删（时间机制删除裁决）：断连恢复 = 本链三入口 / 用户手动重试 / 快照推送。
 */
function attemptForegroundReconnect(ports: ConnectionPorts): void {
  // 检查 1：只有回到可见（visible）才重连；后台触发的页面/网络事件不发起
  if (!ports.visibility.isVisible()) return
  // 检查 2：已连接就不重连（避免无谓连接触发）。
  if (getState().value === 'connected') return
  // 检查 3：从未连过（无 url/凭据复用）则不触发——重连分支簿记前提。
  if (!lastConnectedUrl || !lastCredentials) return
  // 检查 4：auth 拒绝抑制位生效（remote-use D8）→ 不自动重连，等 token 重试路径
  // （本地形态的快照重拉在 recoverAfterAuthRejection 内自行驱动，不经本链）。
  if (isAuthRejectedSuppressed()) return
  // 检查 5：离线守卫（同步事实查询）——onLine === false 时发起重连注定失败（回前台时
  // WiFi 未恢复 / 已切蜂窝），不发起、等 online 事件携带网络恢复事实再入本链。
  // 端口未注入（桌面装配）= 无守卫信息，按在线放行。
  if (ports.pageEvents && !ports.pageEvents.isOnline()) return
  // 本地形态：凭据从当前期望快照取（§7 副作用归属表「visibility 切前台重连保留，
  // 凭据改为从连接控制器取当前快照凭据」）——期望快照必有（本链前提 = 连过，本地形态
  // 连过 ⇔ 快照已建立；快照若已推进则 connect 的目标正是新快照端口/凭据）。
  if (resolveConnectionMode(ports).kind === 'local') {
    if (expectedSnapshot) {
      connectWs(localRuntimeUrl(expectedSnapshot.port), {
        auth: 'token',
        token: expectedSnapshot.token,
      })
    }
    return
  }
  connectWs(lastConnectedUrl, lastCredentials)
}

// ── 快照裁决（§6.3 裁决表——推送与拉取两路汇合的唯一入口）──────────────────

/**
 * 快照裁决入口（§6.3 五行裁决表）：
 * - seq ≤ 期望 seq → 不动作（幂等重复广播不拆连；拉取响应晚于推送被消费的旧代快照
 *   丢弃，防目标回退）。期望未建立时不适用本行（任何快照都是首建立）。
 *   **failed 态豁免**（2026-11-05 hotfix）：幂等的目的是防重复广播拆掉已建立的连接
 *   （connected 态），failed 态无连接可拆、重连正是所需——不豁免则「runtime 活着但
 *   renderer 停在 failed」时（启动竞争首败 / 用户手动重试的幂等广播）同 seq 快照被拒，
 *   恢复入口全部失效。**auth 拒绝抑制态除外**（isAuthRejectedSuppressed）：D8 拒绝
 *   路径靠「快照推进才重连、未推进保持 failed 不盲试」收尾（recoverAfterAuthRejection
 *   以 applyTargetSnapshot 的 false 返回作失败信号），豁免会破坏该契约。
 *   restarting / waiting-runtime / connecting / disconnected 态不豁免（那些态本就有
 *   各自的事件驱动恢复路径，豁免只会徒增重连）。
 * - seq 更高或期望未建立 → 期望推进为新快照：已认证（connected）→ 断旧连新（携新
 *   凭据）；未认证（waiting-runtime/connecting/disconnected/failed）→ 转向新
 *   目标重新发起。
 *
 * 「断旧连新」与「转向」统一为先 disconnect 再 connect：disconnect 摘除旧 socket 回调
 * （connect 的单飞检查会拦截并存连接，「转向」语义必须先清场）；connected 态 disconnect
 * 触发 stateWatch 的断连汇合分支（pending rejectAll + 在途流收尾）。
 *
 * @returns true = 目标推进（或 failed 态重连）且已发起连接动作；false = 幂等/过期快照（不动作）
 */
function applyTargetSnapshot(ipc: RuntimeIpcPorts, snapshot: RuntimeTargetSnapshot): boolean {
  void ipc // 当前实现未用 ipc（重连目标全部取自快照自身）；保留参数锚定「推送回调与拉取共用此入口」的调用形态
  if (expectedSnapshot && snapshot.seq <= expectedSnapshot.seq && getState().value !== 'failed') {
    return false
  }
  // auth 拒绝抑制态：D8 路径以本函数的 false 返回作「快照未推进 → 保持 failed」信号，
  // 豁免必须让位（否则拒绝后未推进的重拉会发起旧凭据重连，必再拒——「盲试」）
  if (expectedSnapshot && snapshot.seq <= expectedSnapshot.seq && isAuthRejectedSuppressed()) {
    return false
  }
  expectedSnapshot = snapshot
  remoteProxyActive.value = snapshot.mode === 'remote-proxy'
  disconnect()
  connectWs(localRuntimeUrl(snapshot.port), { auth: 'token', token: snapshot.token })
  return true
}

/**
 * 拉取快照（容错）：IPC 抛错 / null / undefined 一律归一为 null（等待态输入）。
 * 拉取失败不抛出——等待推送监听（init 先装）兜底，广播到达即恢复。
 */
async function pullSnapshotQuietly(ipc: RuntimeIpcPorts): Promise<RuntimeTargetSnapshot | null> {
  try {
    return (await ipc.getRuntimeTargetSnapshot()) ?? null
  } catch (e) {
    console.warn('[core/use-connection] getRuntimeTargetSnapshot failed:', e)
    return null
  }
}

/**
 * 幂等连接确保（HMR 重连路径，§7 副作用归属表：「HMR 重连改为重拉快照连接」）。
 * 重连是连接状态机的职责、与快照比较正交（§6.3 不采用②）——已连接则不动；未连接
 * 则重拉快照：拉到更高 seq 按裁决表推进（断旧连新），否则连向当前期望快照目标；
 * 无目标（拉取 null 且期望未建立）落等待态。
 */
async function ensureConnectedToTarget(ipc: RuntimeIpcPorts): Promise<void> {
  if (getState().value === 'connected') return
  const pulled = await pullSnapshotQuietly(ipc)
  if (pulled) applyTargetSnapshot(ipc, pulled)
  if (getState().value === 'connecting' || getState().value === 'connected') return
  const target = expectedSnapshot
  if (target) {
    connectWs(localRuntimeUrl(target.port), { auth: 'token', token: target.token })
  } else {
    setWaitingRuntime()
  }
}

// ── auth 应答实例核对 + 拒绝重拉（本地形态，§6.3）─────────────────────────

/**
 * 实例核对失败处置（onAuthAccepted 回调返回 false 后的异步半边——ws-client 已
 * disconnect，此处按 streak 决定重连或失败呈现）：
 * - streak ≥ 2：停止自动重连，setFailed（失败呈现 + 手动重试入口）。
 * - 重拉快照失败（IPC 不可用）：无从重连，同 setFailed。
 * - 快照未推进（seq ≤ 期望）：目标未变，重连必再 mismatch，同 setFailed（有界后果，
 *   最多退化为手动重试）。
 * - 快照推进：按裁决表转向新目标重连（streak 保留累积，新连接再不一致即达 2）。
 *
 * 时序约束：本函数全部置态动作（setFailed / applyTargetSnapshot）必须在 ws-client 的
 * disconnect()（回调返回 false 分支的同步执行）**之后**——首个 await 之前的同步段不得
 * 置态，否则 disconnect 的终置 state='disconnected' 会覆盖 failed（onAuthAccepted 回调
 * 同步段调用本函数，首个 await 是同步/异步半边的分界）。streak ≥ 2 判定与拉取合并：
 * 多一次只读拉取无害，换取时序正确。
 */
async function recoverAfterMismatch(ipc: RuntimeIpcPorts): Promise<void> {
  const snapshot = await pullSnapshotQuietly(ipc)
  if (runtimeIdMismatchStreak >= RUNTIME_ID_MISMATCH_STOP_LIMIT || !snapshot) {
    setFailed()
    return
  }
  if (!applyTargetSnapshot(ipc, snapshot)) {
    setFailed()
  }
}

/**
 * auth 拒绝重拉换凭据（§6.3：拒绝后旧凭据重连必再拒，重拉取新凭据；仅本地形态）。
 * 抑制位语义：本地形态注册 onAuthRejected 即武装 ws-client 重连抑制（拒绝 → visibility
 * 自动重连短路，重连责任移交本控制器）。处置两分支：
 * - 重拉推进 seq（runtime 已重启换凭据的主形态）→ 断旧连新（抑制位在新连接 auth 成功
 *   markConnected 时自然复位）。
 * - 重拉失败（IPC 不可用）或快照未推进（凭据未变——拒绝另有原因的异常态）→ 置 failed
 *   等用户手动重试（retryRuntime 重启 runtime 换凭据）。抑制位不复位——重连责任留在
 *   快照驱动路径（新连接 auth 成功时复位），防止 visibility 用旧凭据徒劳重试。
 */
async function recoverAfterAuthRejection(ipc: RuntimeIpcPorts): Promise<void> {
  const snapshot = await pullSnapshotQuietly(ipc)
  if (!snapshot) {
    console.warn(
      '[core/use-connection] snapshot re-pull failed after auth rejection; failing for manual retry',
    )
  }
  if (!snapshot || !applyTargetSnapshot(ipc, snapshot)) {
    setFailed()
  }
}

/**
 * 安装本地形态 auth 信号消费（幂等）：auth 接受核对（fail-fast）+ auth 拒绝重拉换
 * 凭据。mock 形态无握手、remote 形态走壳层 D8（installAuthRejectionSignal），均不安装。
 */
function installLocalAuthVerification(ipc: RuntimeIpcPorts): void {
  if (removeAuthAcceptedListener && removeAuthRejectedLocalListener) return
  removeAuthAcceptedListener = onAuthAccepted((info) => {
    const expected = expectedSnapshot
    if (!expected || info.runtimeId === expected.runtimeId) {
      runtimeIdMismatchStreak = 0
      return true
    }
    runtimeIdMismatchStreak++
    console.error(
      `[core/use-connection] runtimeId mismatch: connected process reports '${info.runtimeId}' but expected '${expected.runtimeId}' (seq ${expected.seq}) — fail-fast, streak ${runtimeIdMismatchStreak}`,
    )
    // 异步半边（拉快照/setFailed）在 ws-client 的 disconnect 之后执行——同步段只计数。
    void recoverAfterMismatch(ipc)
    return false
  })
  removeAuthRejectedLocalListener = onAuthRejected(() => {
    void recoverAfterAuthRejection(ipc)
  })
}

/**
 * 安装 auth 拒绝信号消费（remote-use D8，远程形态专用，幂等）：ws-client onAuthRejected
 * 单槽注册一次，转发至壳层注入的 ports.onAuthRejected（经 currentPorts 取最新装配——重注入
 * 后转发目标跟随）。注册即武装 ws-client 重连抑制位（拒绝 → 抑制 visibility 自动重连 +
 * visibility 两个自动重连触发点）；本地形态不安装本转发（单槽被快照重拉消费占据）。
 */
function installAuthRejectionSignal(): void {
  if (removeAuthRejectedListener) return
  removeAuthRejectedListener = onAuthRejected(() => {
    currentPorts().onAuthRejected?.()
  })
}

/**
 * 远程形态连接发起（topology §2.4「远程 = profile」分支）。
 * 连接目标经注入的 connectionProfile 解析（一次 resolve 一次 connect）；auth 失败信号与
 * 重连抑制（D8）在本分支注册消费。未注入 connectionProfile = 远程形态未装配 → 显式抛错
 * （fail-fast，含恢复动作），不静默降级——静默会让移动壳以「连不上」的表象掩盖装配缺失，
 * 排障无据。
 */
async function connectRemoteProfile(ports: ConnectionPorts): Promise<void> {
  if (!ports.connectionProfile) {
    throw new Error(
      '[core/use-connection] remote connection mode active (ConnectionPorts.ipc absent) but no connectionProfile injected — provide { connectionProfile: { resolve(): Promise<{ url, token? }> } } via setConnectionPorts() at the shell assembly point (mobile shell; see renderer-package-topology.md §2.4)',
    )
  }
  installAuthRejectionSignal()
  const resolved = await ports.connectionProfile.resolve()
  // 无凭据（token 省略）≠ 跳过握手（S4 显式化，U1.3 假 connected 事故的根因修复）：
  // 走空串 token 强制握手探测——握手必被 runtime 拒（bad_token）→ onAuthRejected →
  // D8 恢复链（token 输入视图）可达。若误用 {auth:'skip'}，onopen 即 connected，runtime
  // 的 fail-closed 拒绝只回给发过 auth 的连接、永远不可达，客户端陷入假 connected 超时循环。
  const credentials: ConnectCredentials =
    resolved.token === undefined
      ? { auth: 'token', token: '' }
      : { auth: 'token', token: resolved.token }
  connectWs(resolved.url, credentials)
}

/** 当前注入端口（requirePorts 已在 init 校验，此处于事件回调内兜底取值） */
function currentPorts(): ConnectionPorts {
  return portsImpl as ConnectionPorts
}

/**
 * 连接形态裁决结果（resolveConnectionMode 输出，init 首连 / HMR 重连 / retryRuntime
 * 三处消费的统一词表）。local 携带窄化后的 ipc 视图：「local 必有 ipc」在谓词内已
 * 成立，随裁决结果携带让消费点零断言、零二次存在性判别（类型级绑定，非运行时检查）。
 */
type ConnectionMode =
  | { readonly kind: 'mock' }
  | { readonly kind: 'local'; readonly ipc: RuntimeIpcPorts }
  | { readonly kind: 'remote' }

/**
 * 连接形态薄谓词（renderer-package-topology §2.4「连接发现策略可插拔」的形态判定单点）。
 *
 * mock 优先于 ipc 存在性判别是桌面等价性要求：electron 装配恒注入 ipc（含 VITE_MOCK
 * 构建），若按 ipc 存在性先行会把 mock 构建导入本地分支（连真实 URL 而非 mock://）。
 */
function resolveConnectionMode(ports: ConnectionPorts): ConnectionMode {
  if (ports.env.isMock) return { kind: 'mock' }
  return ports.ipc ? { kind: 'local', ipc: ports.ipc } : { kind: 'remote' }
}

export function useConnection() {
  const state = getState()

  async function init(): Promise<void> {
    const ports = requirePorts()
    if (!ports) return

    // 入站消息分发器在任何模式下都安装（mock 模式仅收到 pong，无副作用）
    ensureDispatcher(ports)

    // W4：安装 visibilitychange 监听（幂等——removeVisibilityListener 检查防重复注册）。
    // 用户从其它标签页 / 系统切回应用（visibilityState 变 visible）且当前未连接时，
    // 用最近一次 url 主动重连（用户在场信号驱动的恢复入口；自动重连机制已删，
    // 断连恢复 = 前台恢复链三入口 / 用户手动重试 / 快照推送）
    if (!removeVisibilityListener) {
      removeVisibilityListener = ports.visibility.onVisibilityChange(() => {
        attemptForegroundReconnect(ports)
      })
    }

    // F 连接失败恢复：bfcache 恢复（pageshow persisted）与网络恢复（online）两个事件
    // 驱动重连入口，与 visibility 共用 attemptForegroundReconnect 同一检查链（含离线
    // 守卫——移动壳回前台时 WiFi 未恢复的形态由 online 事件接力，不发起注定失败的连接）。
    // 端口未注入（桌面装配）= 不安装监听，桌面行为不变。幂等键 = 各自取消函数。
    if (ports.pageEvents) {
      if (!removePageShowListener) {
        removePageShowListener = ports.pageEvents.onPersistedPageShow(() => {
          attemptForegroundReconnect(ports)
        })
      }
      if (!removeOnlineListener) {
        removeOnlineListener = ports.pageEvents.onOnline(() => {
          attemptForegroundReconnect(ports)
        })
      }
    }

    if (initialised) {
      // HMR 后重连（形态经 resolveConnectionMode 单点裁决；mock 跳过重连现状保持）：
      // 本地形态改重拉快照（§7：runtime 存活时 supervisor 快照必有值），remote 同走
      // profile 解析。
      const mode = resolveConnectionMode(ports)
      if (mode.kind === 'local') {
        await ensureConnectedToTarget(mode.ipc)
      } else if (mode.kind === 'remote') {
        // 远程形态：HMR 重连同走 profile 解析（未注入 → 显式失败，同首连）
        await connectRemoteProfile(ports)
      }
      return
    }
    initialised = true

    // L10：WS 连接状态监听在任何模式都安装（含 mock），确保 mock 断连时也 rejectAll pending。
    // 此前在 mock 分支之后，mock 模式跳过安装 → mock 断连时 pending 永不 reject。
    // M1（W09 follow-up）：connected false→true 迁移时恢复全部 bus 订阅——runtime 侧
    // ws onDisconnect → bus.unsubscribeAll(ws) 已清空该连接订阅，core 侧幂等检查
    // （subscribed 标记）不会自行失效，不主动重发则重连后 session 级消息永久丢失
    // （W09 删除 broadcast 兜底路径后 publish 定向推送是唯一通道）。首次连接时
    // subscriptionStates 为空 → no-op，无副作用。
    //
    // [review findings-confirmation #1.2] 本 watch 是断连清理的**单一汇合点**：连接异常关闭
    // （ws onclose → failed）与 IPC 崩溃（setRestarting/setFailed 置态）都经 state 迁移在
    // 此汇合调 pending.rejectAll + onRuntimeUnavailable（消两份触发逻辑）。
    // IPC 监听器（onRuntimeRestarting/onRuntimeFailed）只负责置态，不再各自携带清理副本。
    const stopStateWatch = watch(getState(), (newState, oldState) => {
      // 崩溃/断连路径：进入 restarting/failed 即收尾——任何旧态进入均适用（含未连上 /
      // 重试中 runtime 崩溃，对齐原 IPC 监听器无条件清理语义）。runtime 崩溃或连接死亡 =
      // pi 子进程没了 / 链路断了 = 流物理不可能恢复，立即收尾（事件驱动，无等待窗）。
      if (newState === 'restarting' || newState === 'failed') {
        pendingApi.rejectAll(
          transportUnavailableError(
            ports.t(newState === 'restarting' ? 'connection.runtimeRestarting' : 'connection.runtimeUnavailable'),
          ),
        )
        // [chat-log T-c] 记录掉线原因（重同步诊断 reason 的事实源）：restarting = runtime
        // 换代（主进程正在拉起新实例，重连后 epoch 翻转）；failed = 连接关闭 / 重启用尽
        // （同进程链路断开）。读点 = connected 边沿的 resubscribeAll / refreshHistory。
        noteConnectionUnavailable(newState === 'restarting' ? 'runtime-restart' : 'reconnect')
        ports.onRuntimeUnavailable(newState === 'restarting' ? 'restart' : 'disconnect')
        return
      }
      if (oldState === 'connected' && newState !== 'connected') {
        // 编排型拆连路径（applyTargetSnapshot 断旧连新 → disconnected）：快照推进 =
        // runtime 已换代，旧连接的在途流不可能恢复，直接收尾。code='disconnected' 供调用方
        // （useFileTree catch 等）识别传输断开类失败——构造统一走 transport/errors 工厂单点
        // （与 request.ts send-fail reject 同源，D10①）。
        // [chat-log T-c] 同进程拆连（旧 runtime 已被新实例取代但链路未经历 restarting）——
        // 重同步 reason 记 'reconnect'。
        noteConnectionUnavailable('reconnect')
        pendingApi.rejectAll(transportUnavailableError(ports.t('connection.disconnectedError')))
        ports.onRuntimeUnavailable('disconnect')
      }
      if (newState === 'connected' && oldState !== 'connected') {
        // [chat-log T-c] reason = 本次掉线原因（runtime 重启 / 同进程重连），透传给
        // session.subscribe 请求体供 runtime 写重同步诊断日志。
        resubscribeAll(lastUnavailableReason())
      }
    })
    removeStateWatch = stopStateWatch

    // pre-auth 队列丢弃 → 立即 reject 对应 pending（任何模式都安装，对齐 stateWatch 体例）。
    // 队列消息与 request 层 pending 一一对应：TCP open → auth.result 窗口内 send() 入队的
    // 消息在 auth 失败 / 断连清队时永无 reply，若不在此 reject，pending 将永久悬挂（request
    // 层无超时、由事件收终——本丢弃监听即收尾事件）。错误构造走 transport/errors 工厂单点
    // （code='disconnected' 供调用方识别传输断开类失败）；无 id 消息（非 RPC 型，如 flush
    // 前 close 的 notify）无 pending 可收，跳过。
    // 未送达标记（notDelivered）：清队消息没抵达 runtime 消息处理链，可证明未执行——与
    // 断连 rejectAll（可能已送达）区分，消费方据它走「可证明未执行」路径。
    if (!removeQueueDropListener) {
      removeQueueDropListener = onQueueDrop((msgs) => {
        for (const msg of msgs) {
          if (typeof msg.id !== 'string') continue
          pendingApi.reject(msg.id, notDeliveredError(ports.t('connection.disconnectedError')))
        }
      })
    }

    // ── 连接发现收敛点（renderer-package-topology §2.4 / connection-datasync-ssot §6.2）──
    // 形态经 resolveConnectionMode 薄谓词单点裁决（mock 优先级依据见其注释），本处只做
    // 分派消费。
    const mode = resolveConnectionMode(ports)

    // mock 模式：走 mock，不需要端口发现，也不监听 runtime 崩溃事件（mock 无 runtime 进程）。
    // 凭据显式 {auth:'skip'}（S4）：跳过握手，onopen 即 connected——mock 判别不再经
    // 'mock:' URL 前缀跨模块约定（URL 只是 platform factory 的路由标识）。
    if (mode.kind === 'mock') {
      connectWs(mockRuntimeUrl(), { auth: 'skip' })
      return
    }

    if (mode.kind === 'remote') {
      await connectRemoteProfile(ports)
      return
    }
    const ipc = mode.ipc

    // §6.2 实现顺序约束：先安装快照推送监听、后执行快照拉取——消除「拉取返回 null 与
    // 推送到达」交错间的丢失窗口（推送先到则拉取必非 null，两路汇合于 applyTargetSnapshot
    // 同一裁决入口）。快照推送不再无条件断连（§6.3 裁决表：重复广播不拆连、新 seq 才迁移）。
    removeRuntimePortListener = ipc.onRuntimePort((snapshot) => {
      applyTargetSnapshot(ipc, snapshot)
    })

    // 监听 runtime 崩溃重启中（主进程正在拉起新实例 → 进 restarting 态，停自动重连）。
    // [review findings-confirmation #1.2] 监听器只置态；pending 清理 + 对话流收尾
    // （onRuntimeUnavailable）统一在 stateWatch 汇合点执行（restarting 迁移分支），
    // 不在此携带副本——网络断连与 IPC 崩溃两条路径同一处触发。
    // runtime 崩溃 = pi 子进程没了 = 流不可能继续，收尾语义（chat 活跃态重置 + ask-user
    // pending 清空，T5）见 stateWatch / onRuntimeUnavailable 注释。
    removeRuntimeRestartingListener = ipc.onRuntimeRestarting(() => {
      setRestarting()
    })

    // 监听 runtime 重启用尽（主进程放弃 → 进 failed 态，等用户手动重试）。
    // 同上：只置态，清理经 stateWatch 的 failed 迁移分支汇合触发。
    //
    // [chat-log T-c / T-f F8] 掉线原因补写（排在状态迁移簿记之后）：runtime-failed 广播 =
    // supervisor 上报 runtime **进程**意外退出（换代形态）——比 ws onclose 的「链路断开」
    // 归因（'reconnect'）更权威。ADR-0190 后自动重启退役，该形态的恢复 = 用户点连接屏重试
    // （restartRuntime → 新进程 + 新 epoch），connected 边沿的 resubscribeAll /
    // refreshHistory 据此记 reason='runtime-restart'（与 restarting 迁移分支同值），重同步
    // 诊断才能区分「新纪元快照整体替换」与「同进程增量回放」两条触发路径。
    // 写序 = queueMicrotask：stateWatch 的 failed 分支（Vue flush 微任务，IPC 先到时在
    // setFailed 内已排队）会把原因记成 'reconnect'，本写点排在其后覆盖——IPC 先到 / ws
    // 先到两种到达序都收敛到 'runtime-restart'。
    removeRuntimeFailedListener = ipc.onRuntimeFailed(() => {
      setFailed()
      queueMicrotask(() => noteConnectionUnavailable('runtime-restart'))
    })

    // RD-3#2：runtime 启动失败（boot 的 startAndNotify 失败——binary 缺失/端口占用等）。
    // 失败后 main 不会自动重试，无目标可连：收到推送即置 failed（用户拿到重试入口）。
    // connected 检查防极端误伤：waitForHealth 超时但 runtime
    // 实际存活时推送与活连接并存，不干扰已建立的连接。
    removeRuntimeErrorListener = ipc.onRuntimeError(() => {
      if (getState().value !== 'connected') {
        setFailed()
      }
    })

    // auth 信号消费（本地形态）：应答 runtimeId 核对 fail-fast + 拒绝重拉换凭据（§6.3）。
    installLocalAuthVerification(ipc)

    // 启动失败真因拉取（boot 竞态兜底）：推送早于本监听安装时（main whenReady 启动失败
    // 先于 renderer 挂载——boot 失败的主形态），推送已丢，init 主动拉取一次。有失败记录
    // 说明 runtime 已死且 main 不会自动拉起 → 直接置 failed 短路徒劳自动重连（真因显示
    // 在连接屏 failed 分支，由壳层 App.vue 经 lib/ipc 拉取渲染；本编排只管状态转移）。
    const startError = await ipc.getRuntimeStartError()
    if (startError) {
      setFailed()
      return
    }

    // 首连快照拉取（§6.2）：null = runtime 尚未启动 → waiting-runtime 等待态（不发起
    // 连接——权威目标确认前不连接、不初始化；快照到达即经 applyTargetSnapshot 连接）。
    // 拉取本身失败（IPC 抛错）同样落等待态：推送监听已装（顺序约束），广播到达即恢复。
    const snapshot = await pullSnapshotQuietly(ipc)
    if (!snapshot) {
      setWaitingRuntime()
      return
    }
    applyTargetSnapshot(ipc, snapshot)
  }

  /**
   * waiting-runtime 态手动重试（用户从「正在启动 runtime」屏点重试触发）：主动重拉一次
   * 目标快照并按 §6.3 裁决表行动——与 init 首连 / HMR 重连同走 ensureConnectedToTarget
   * 单一入口（拉到快照 → applyTargetSnapshot 发起连接；仍 null → setWaitingRuntime 停留
   * 等待态）。重试失败不置 failed——failed 语义属连接控制器裁决表（重启用尽 / auth 核对
   * 失败），快照重拉只是重新触发拉取。背景（F1-13）：supervisor 4 广播点都是启动/重启
   * 事件、不重播，「初始拉取失败 + 广播已错发」形态下原实现只剩应用重载一条恢复路径。
   * 非本地形态无快照通道可拉，warn 落日志 no-op（对齐 retryRuntime 体例）。
   */
  async function retrySnapshot(): Promise<void> {
    const ports = requirePorts()
    if (!ports) return
    const mode = resolveConnectionMode(ports)
    if (mode.kind !== 'local') {
      console.warn(
        '[core/use-connection] retrySnapshot ignored — target snapshot re-pull requires ConnectionPorts.ipc (local mode)',
      )
      return
    }
    await ensureConnectedToTarget(mode.ipc)
  }

  /**
   * 手动重试（用户从「runtime 不可用」状态条点重试触发）。
   * 委托 IPC runtime-restart → 主进程 supervisor.restartRuntime。
   * supervisor 重启成功会广播快照（onRuntimePort 监听 → applyTargetSnapshot 迁移目标）。
   */
  async function retryRuntime(): Promise<void> {
    const ports = requirePorts()
    if (!ports) return
    // 重试 = 委托本地 supervisor 重启（非本地形态无该通道，移动壳 v1 不渲染此按钮——
    // token 失效走 profile 分支的凭据重摄路径）。warn 落日志不静默，防误接线无据可查。
    const mode = resolveConnectionMode(ports)
    if (mode.kind !== 'local') {
      console.warn(
        '[core/use-connection] retryRuntime ignored — ConnectionPorts.ipc absent (remote profile mode has no runtime-restart channel)',
      )
      return
    }
    await mode.ipc.restartRuntime()
  }

  function teardown(): void {
    if (removeRuntimePortListener) {
      removeRuntimePortListener()
      removeRuntimePortListener = null
    }
    if (removeRuntimeRestartingListener) {
      removeRuntimeRestartingListener()
      removeRuntimeRestartingListener = null
    }
    if (removeRuntimeFailedListener) {
      removeRuntimeFailedListener()
      removeRuntimeFailedListener = null
    }
    if (removeRuntimeErrorListener) {
      removeRuntimeErrorListener()
      removeRuntimeErrorListener = null
    }
    if (removeStateWatch) {
      removeStateWatch()
      removeStateWatch = null
    }
    // pre-auth 队列丢弃监听随 stateWatch 一同拆卸（teardown 后不应再有 pending reject 回调）
    if (removeQueueDropListener) {
      removeQueueDropListener()
      removeQueueDropListener = null
    }
    // W4：卸载 visibilitychange 监听（与 init 的安装配对，防内存泄漏 + 重复触发）
    if (removeVisibilityListener) {
      removeVisibilityListener()
      removeVisibilityListener = null
    }
    // F：卸载 pageshow / online 恢复入口监听（与 init 的安装配对）
    if (removePageShowListener) {
      removePageShowListener()
      removePageShowListener = null
    }
    if (removeOnlineListener) {
      removeOnlineListener()
      removeOnlineListener = null
    }
    // 本地形态 auth 信号监听卸载（与 installLocalAuthVerification 配对）
    if (removeAuthAcceptedListener) {
      removeAuthAcceptedListener()
      removeAuthAcceptedListener = null
    }
    if (removeAuthRejectedLocalListener) {
      removeAuthRejectedLocalListener()
      removeAuthRejectedLocalListener = null
    }
    // D8：卸载 auth 拒绝信号转发监听（与远程分支的注册配对；teardown 后不应再有转发回调）
    if (removeAuthRejectedListener) {
      removeAuthRejectedListener()
      removeAuthRejectedListener = null
    }
    if (removeTransportListener) {
      removeTransportListener()
      removeTransportListener = null
    }
    dispatcherInstalled = false
    disconnect()
    initialised = false
    lastConnectedUrl = null
    lastCredentials = null
    expectedSnapshot = null
    remoteProxyActive.value = false
    runtimeIdMismatchStreak = 0
  }

  return { state, init, teardown, retryRuntime, retrySnapshot }
}
