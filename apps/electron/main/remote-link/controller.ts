/**
 * RemoteLinkController（desktop-remote-connect M1，方案 B main 统一网关的连接持有方）。
 *
 * 职责（设计文档 §2 / §7 裁决）：
 * - local/remote 双 target 的 remote 侧：发起并持有对远程 runtime 的 WS 连接
 *   （上游，client 角色），同时持有本地代理 server（下游，renderer 接入点）——
 *   renderer 永远连 ws://localhost:<proxyPort>，凭据（remote token）不出 main；
 * - RemoteLinkPhase 状态机：idle/resolving/connecting/authenticating/loading/
 *   connected/reconnecting/failed（failed 附 failure 分类闭集），状态变更经
 *   rl:status-updated 推送（相位/attempt/hostInfo 变化即时推；纯 RTT 更新节流
 *   RTT_PUSH_THROTTLE_MS）；
 * - 断线退避重连：1s/2s/4s/8s 封顶 + attempt 计数（phase='reconnecting'），重连成功
 *   重放 auth（initial state 由远端 onConnect 推送经代理透传给下游）；auth 被拒 /
 *   版本不兼容 / 协议错误在重连中不可能收敛 → 直接 failed 不再重试（契约：重连
 *   退避只覆盖瞬时故障形态）；
 * - ws ping 每 PING_INTERVAL_MS 测 rttMs（远程网络调用，ADR-0190 白名单①）；
 * - restart 路由：remote 态 → runtime.restart 帧 → 等 runtime.restart.ack →
 *   reconnecting；local 态 → 委托本机 restartRuntime（renderer 单入口语义不变）；
 * - 快照注入：remote 活跃期把 getRuntimeTargetSnapshot / RUNTIME_PORT 推送载荷装饰为
 *   {port: 代理端口, mode:'remote-proxy', hostInfo, linkStatus}；seq/runtimeId/token
 *   原样透传（本组件不伪造代数——seq 单调性归 supervisor 唯一所有，renderer 侧模式
 *   迁移机制归 U 流按本契约消费）。
 *
 * local 模式零变化红线：未发起远程连接时（phase=idle/failed）本组件不持有任何
 * socket / timer，decorateSnapshot 原样返回入参引用，snapshotDecorator 返回 null
 * （send 装饰器直通）——现有 supervisor 快照链路行为逐字节不变。
 *
 * 依赖方向：controller → proxy-server + host-store + validators + ws + @taiji/shared。
 * 无 electron import（broadcast / now 经 deps 注入）——main 测试可全量驱动。
 */
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import {
  MAX_WS_PAYLOAD_BYTES,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RESTART_FRAME_TYPE,
  REMOTE_RESTART_ACK_FRAME_TYPE,
  RL_STATUS_UPDATED,
  RUNTIME_PORT,
} from '@taiji/shared'
import type { RemoteLinkFailureKind, RemoteLinkPhase, RemoteLinkStatus, RuntimeHostInfo, RuntimeTargetSnapshot } from '@taiji/shared'
import { LocalProxyServer } from './proxy-server.js'
import { InFlightHandshake, RemoteLinkError, awaitFirstFrame, awaitOpen, extractHostInfo, parseFrame, terminateQuietly } from './frames.js'
import type { UpstreamAuthResultFrame } from './frames.js'
import type { RemoteHostStore } from './host-store.js'
import { archiveConnectedState, recordConnectedBestEffort } from './archive-connected.js'
import type { RlConnectInput } from './validators.js'

/** 上游连接/握手各阶段超时（远程网络调用超时，ADR-0190 白名单①）。 */
const CONNECT_TIMEOUT_MS = 10_000
const AUTH_TIMEOUT_MS = 10_000
/** runtime.restart 帧的 ack 等待超时（同白名单①）。 */
const RESTART_ACK_TIMEOUT_MS = 10_000
/** ws ping 间隔（RTT 测量，任务规格值）。 */
const PING_INTERVAL_MS = 5_000
/** 纯 RTT 状态推送节流窗（任务规格 ~5s）。 */
const RTT_PUSH_THROTTLE_MS = 5_000
/** 重连退避：1s 起步 2 倍递增、8s 封顶（任务规格值）。 */
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 8_000
/** 退避递增底数（指数公式的倍率）。 */
const RECONNECT_BACKOFF_FACTOR = 2

/** rl:connect 结果（成功 / 分类失败 + 可操作 detail）。 */
export type RlConnectOutcome = { ok: true } | { ok: false; failure: RemoteLinkFailureKind; detail: string }

/** rl:restart-runtime 结果。 */
export type RlRestartOutcome = { ok: true } | { ok: false; detail: string }

export interface RemoteLinkControllerDeps { // oe-exempt:20261201:framework:DI 注入端口契约（deps 全注入去 electron 化，单实现为 ports 先行常态）
  /** 主机存档（rl:hosts:* 直达 + 按存档连的 token 来源 + 连接成功回写 lastConnectedAt）。 */
  hosts: RemoteHostStore
  /** 本机目标快照热读（spawn token / runtimeId 供代理下游 auth；RUNTIME_PORT 广播载荷源）。 */
  getLocalSnapshot(): RuntimeTargetSnapshot | null
  /** local 模式下 rl:restart-runtime 的委托（main.ts 注入 supervisor.restartRuntime）。 */
  restartLocalRuntime(): Promise<void>
  /** main → renderer 广播出口（对齐 supervisor broadcastToAllWindows 形态）。 */
  broadcast(channel: string, payload: unknown): void
  /** 时钟注入（测试用）；缺省 Date.now。 */
  now?(): number
  /** 以下超时/退避可注入（测试用）；缺省取上方常量。 */
  connectTimeoutMs?: number
  authTimeoutMs?: number
  restartAckTimeoutMs?: number
  pingIntervalMs?: number
  /** 重连退避序列（第 N 次尝试前的等待，越界取最后一项；缺省 1s/2s/4s/8s 公式）。 */
  reconnectDelaysMs?: number[]
  /**
   * 连接目标迁移回调：idle↔connected 边界（首连成功 / 断开 / 首连失败清场）各触发一次。
   * 为什么存在：core applyTargetSnapshot 以 supervisor seq 为幂等基准，controller 透传
   * seq 时同 seq 迁移广播被跳过——renderer 靠「重载后首拉快照」拿到代理端口（M1 裁决，
   * main.ts 注入窗口 reload）。remote 内部 reconnecting→connected 不触发（migrated 标记）。
   */
  onTargetMigration?: () => void
}

export class RemoteLinkController {
  readonly hosts: RemoteHostStore

  private readonly deps: RemoteLinkControllerDeps
  private readonly now: () => number
  private readonly connectTimeoutMs: number
  private readonly authTimeoutMs: number
  private readonly restartAckTimeoutMs: number
  private readonly pingIntervalMs: number
  private readonly reconnectDelaysMs: number[] | null

  // ── 状态（RemoteLinkStatus 的单一权威；经 rl:status-updated 推送） ─────────
  private phase: RemoteLinkPhase = 'idle'
  private target: { host: string; port: number } | null = null
  private hostInfo: RuntimeHostInfo | null = null
  private rttMs: number | undefined = undefined
  private reconnectAttempt = 0
  private failure: { kind: RemoteLinkFailureKind; detail: string } | null = null
  /** 迁移边标记：remote 会话存活期 = true（进入 connected 置位、离开/终结触发迁回后复位）。 */
  private migrationActive = false

  // ── 持有物 ──────────────────────────────────────────────────
  private proxy: LocalProxyServer | null = null
  private proxyPort: number | null = null
  private upstream: WebSocket | null = null
  /** 在途握手 socket 登记簿（handshakeOnce 登记、终态清空；取消/清场经 terminate 主动终止）。 */
  private readonly handshake = new InFlightHandshake()
  /** 连接代数：teardown / 新会话递增，使在途异步事件（close/frame/timer）按代失效。 */
  private generation = 0
  /**
   * 会话凭据归属（两者同清同置）：activeRecordId 非空 = 按存档连，或直连 save=true
   * 落档成功（archive 回写新建记录 id）——两种形态重连时都从存档热取完整三元组
   * （见 attemptReconnect）；activeToken = 直连形态的内存态凭据。
   */
  private activeRecordId: string | null = null
  private activeToken: string | null = null

  // ── 定时器与簿记 ────────────────────────────────────────────
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private lastPingSentAt = 0
  private lastRttPushAt = 0
  private pendingRestartAck: { id: string; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null
  /** 操作串行队列（对齐 supervisor startChain 形态：connect/disconnect/restart 排队，前序失败不毒化）。 */
  private opChain: Promise<unknown> = Promise.resolve()

  constructor(deps: RemoteLinkControllerDeps) {
    this.deps = deps
    this.hosts = deps.hosts
    this.now = deps.now ?? Date.now
    this.connectTimeoutMs = deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.authTimeoutMs = deps.authTimeoutMs ?? AUTH_TIMEOUT_MS
    this.restartAckTimeoutMs = deps.restartAckTimeoutMs ?? RESTART_ACK_TIMEOUT_MS
    this.pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS
    this.reconnectDelaysMs = deps.reconnectDelaysMs ?? null
  }

  // ── 状态读口 ──────────────────────────────────────────────────

  /** 当前状态快照（rl:get-status 返回与 rl:status-updated 推送的同形载荷）。 */
  getStatus(): RemoteLinkStatus {
    const status: RemoteLinkStatus = { phase: this.phase }
    if (this.target !== null) status.target = { ...this.target }
    if (this.hostInfo !== null) status.hostInfo = { ...this.hostInfo }
    if (this.rttMs !== undefined) status.rttMs = this.rttMs
    if (this.phase === 'reconnecting') status.reconnectAttempt = this.reconnectAttempt
    if (this.phase === 'failed' && this.failure !== null) status.failure = { ...this.failure }
    return status
  }

  /**
   * 当前远程会话所连的主机记录 id（rl:hosts:list 的 connected 装饰数据源）。
   * connected / reconnecting 都算「连着这条记录」（重连是同一会话的恢复期）；
   * 直连 save=true 落档成功时同样返回新建记录 id（archive 回写）；直连未保存 /
   * 落档失败（无记录可标）与其余相位返回 null。
   */
  connectedRecordId(): string | null {
    if (this.phase !== 'connected' && this.phase !== 'reconnecting') return null
    return this.activeRecordId
  }

  /**
   * remote 活跃判定（快照装饰的开关）：连接进行中至重连中的全部相位算活跃
   * （代理端口持续可用）；idle/failed 不活跃（快照原样 = local 现状）。
   */
  private isRemoteActive(): boolean {
    return (
      this.phase === 'resolving' ||
      this.phase === 'connecting' ||
      this.phase === 'authenticating' ||
      this.phase === 'loading' ||
      this.phase === 'connected' ||
      this.phase === 'reconnecting'
    )
  }

  /**
   * 快照装饰（remote 活跃期）：port 换代理端口 + mode/hostInfo/linkStatus 三字段补齐；
   * seq/runtimeId/token 原样透传（不伪造代数——见模块注释）。local 形态原样返回
   * 入参引用（零变化红线的构造性保证）。
   */
  decorateSnapshot(snapshot: RuntimeTargetSnapshot | null): RuntimeTargetSnapshot | null {
    if (snapshot === null || !this.isRemoteActive() || this.proxyPort === null) return snapshot
    return {
      ...snapshot,
      port: this.proxyPort,
      mode: 'remote-proxy',
      hostInfo: this.hostInfo ?? undefined,
      linkStatus: this.getStatus(),
    }
  }

  /**
   * send 装饰器取用口（main.ts 的窗口 send 包装按次调用）：remote 活跃返回装饰函数，
   * 否则 null（直通）。按次取用使模式切换即时生效，无需窗口重建。
   */
  snapshotDecorator(): ((snapshot: RuntimeTargetSnapshot) => RuntimeTargetSnapshot) | null {
    if (!this.isRemoteActive()) return null
    return (snapshot) => this.decorateSnapshot(snapshot) ?? snapshot
  }

  // ── rl:connect / rl:disconnect ──────────────────────────────

  /**
   * 发起远程连接（串行队列内执行）。契约：带 recordId = 按存档连；带 host/port/token =
   * 直连；两种都先清当前远程态再发起。Promise 在首连握手终态（connected / failed）
   * 时 resolve——进度过程经 rl:status-updated 相位推送承载。
   */
  connect(input: RlConnectInput): Promise<RlConnectOutcome> {
    const run = this.opChain.then(() => this.doConnect(input), () => this.doConnect(input))
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** 断开远程连接（本端主动，不产生 failed 态；idle 幂等）。 */
  disconnect(): Promise<void> {
    // 取消即时性（P3-7）：在途握手不等 opChain 串行收敛（doConnect 挂在握手终态上，
    // 最长 connect+auth 各 10s）——入队前同步终止握手 socket，让在途 doConnect 立即
    // 收敛（closed 分类），排队的 doDisconnect 再把终态落成 idle
    this.handshake.terminate()
    const run = this.opChain.then(() => this.doDisconnect(), () => this.doDisconnect())
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async doConnect(input: RlConnectInput): Promise<RlConnectOutcome> {
    // 1) 清当前远程态（契约：两种形态都先清；failed/idle 时为幂等 no-op）
    await this.teardownRemoteState()
    this.failure = null

    // 2) resolving：解析目标部件（存档查表或直连部件直取）
    let host: string
    let port: number
    let token: string
    let recordId: string | null = null
    if (input.kind === 'record') {
      const record = this.hosts.get(input.recordId)
      if (record === null) {
        return this.failConnect('record-not-found', `主机记录不存在（id=${input.recordId}），可能已被删除，请刷新主机列表`)
      }
      host = record.host
      port = record.port
      token = record.token
      recordId = record.id
    } else {
      host = input.host
      port = input.port
      token = input.token
    }
    this.target = { host, port }
    this.activeRecordId = recordId
    this.activeToken = token
    this.hostInfo = null
    this.rttMs = undefined
    this.reconnectAttempt = 0
    this.lastRttPushAt = this.now()
    this.setPhase('resolving')

    // 3) 起本地代理（127.0.0.1 临时端口；renderer 迁移目标）
    const proxy = new LocalProxyServer(
      {
        getSpawnAuth: () => {
          const snapshot = this.deps.getLocalSnapshot()
          return snapshot === null ? null : { token: snapshot.token, runtimeId: snapshot.runtimeId }
        },
      },
      (message) => console.warn(message),
    )
    let boundPort: number
    try {
      boundPort = await proxy.start()
    } catch (error) {
      await proxy.stop()
      return this.failConnect('closed', `本地代理启动失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.proxy = proxy
    this.proxyPort = boundPort

    // 4) 上游握手（connecting → authenticating → loading 相位经 setPhase 推送）
    const generation = ++this.generation
    let ws: WebSocket
    let connectedHostInfo: RuntimeHostInfo
    try {
      const handshake = await this.handshakeOnce(host, port, token, true, generation)
      ws = handshake.ws
      connectedHostInfo = handshake.hostInfo
    } catch (error) {
      if (error instanceof RemoteLinkError) return this.failConnect(error.kind, error.message)
      return this.failConnect('protocol-error', `连接异常：${error instanceof Error ? error.message : String(error)}`)
    }
    if (generation !== this.generation) {
      // teardown 已换代（doDisconnect 抢先）：丢弃这条连接
      terminateQuietly(ws)
      return { ok: false, failure: 'closed', detail: '连接已被断开操作取消' }
    }
    this.upstream = ws
    this.hostInfo = connectedHostInfo
    this.attachUpstream(ws, generation)

    // 5) connected 收尾：存档回写 / 直连落存档（best-effort，见 archive-connected.ts）
    this.setPhase('connected')
    if (!this.migrationActive) {
      this.migrationActive = true
      this.deps.onTargetMigration?.()
    }
    const archivedRecordId = archiveConnectedState(this.hosts, () => this.now(), recordId, input, host, port, token, connectedHostInfo.hostname)
    // 直连 save=true：新建记录回写为会话凭据归属（A21 裁决语义——「当前会话所连记录」
    // 的清单 connected 徽标覆盖直连保存的记录）；落档失败返回 null，无记录可标保持现状。
    // 同步段内回写：随后的 pushStatus / 之后的 rl:hosts:list 读到的都是已回写值
    if (archivedRecordId !== null) this.activeRecordId = archivedRecordId
    this.pushStatus()
    // 快照广播（装饰态）：renderer 迁移到代理端口
    this.broadcastRuntimePort()
    return { ok: true }
  }

  /**
   * 首连失败的统一收尾：清持有物 + failed 态 + 广播（状态 + 本地快照恢复）。
   * 清场不等完成、不占 opChain（proxy.stop() 遇不应答关闭帧的下游可拖到 ws closeTimeout，
   * 等它即阻塞排队的下一个操作）；迟到的复位按代隔离（见 teardownRemoteState），砸不到
   * opChain 上紧接着建立的下一个会话。
   */
  private failConnect(kind: RemoteLinkFailureKind, detail: string): RlConnectOutcome {
    void this.teardownRemoteState()
    this.fireTargetMigrationOnce()
    // failed 终态不带 target/hostInfo（与 rl:get-status 拉取口径一致）：teardown 的字段
    // 清场挂在 proxy.stop() 之后赶不上紧随的推送；且 failed 的归因可能正是连不上这个
    // host，推送里残留旧目标/主机信息有误导（rttMs 已由 doConnect 会话前置清零）
    this.target = null
    this.hostInfo = null
    this.phase = 'failed'
    this.failure = { kind, detail }
    this.pushStatus()
    this.broadcastRuntimePort()
    return { ok: false, failure: kind, detail }
  }

  private async doDisconnect(): Promise<void> {
    if (this.phase === 'idle') return
    await this.teardownRemoteState()
    this.fireTargetMigrationOnce()
    this.failure = null
    this.setPhase('idle')
    this.broadcastRuntimePort()
  }

  /**
   * 迁移边触发（方向化）：进入 remote 会话（首连 connected）标记 active 并触发；
   * 离开 remote（断开 / 会话终结失败）复位并触发迁回。remote 内 reconnecting→connected
   * 往返不触发（active 已置位）；首连即失败从未迁移过，不触发。缺省 = 无迁移动作。
   */
  private fireTargetMigrationOnce(): void {
    if (this.migrationActive) {
      this.migrationActive = false
      this.deps.onTargetMigration?.()
    }
  }

  // ── rl:restart-runtime ───────────────────────────────────────

  /**
   * 重启路由：remote 活跃且上游就绪 → runtime.restart 帧 → 等 ack → reconnecting
   * （远端以 REMOTE_RESTART_EXIT_CODE 受控退出、server supervisor 重新拉起；本端
   * 退避重连新实例，重连成功即拿到新 hostInfo.runtimeId）；remote 未就绪或 local
   * 态 → 委托本机 restartRuntime。
   */
  restartRuntime(): Promise<RlRestartOutcome> {
    const run = this.opChain.then(() => this.doRestartRuntime(), () => this.doRestartRuntime())
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async doRestartRuntime(): Promise<RlRestartOutcome> {
    // 路由判据以「remote 活跃」先行：活跃但上游未就绪（重连中）不能回落本机重启——
    // 那会把用户意图的「远端重启」错打到本机 runtime
    if (!this.isRemoteActive()) {
      try {
        await this.deps.restartLocalRuntime()
        return { ok: true }
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) }
      }
    }
    const proxy = this.proxy
    if (proxy === null || !proxy.isUpstreamReady || this.upstream === null) {
      return { ok: false, detail: '远程连接未就绪（重连中），无法执行远端重启；可先断开后重连' }
    }
    const requestId = randomUUID()
    const sent = proxy.sendUpstream(JSON.stringify({ type: REMOTE_RESTART_FRAME_TYPE, id: requestId, payload: {} }))
    if (!sent) return { ok: false, detail: '远程连接未就绪，重启请求未送达' }
    try {
      await this.awaitRestartAck(requestId)
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
    // ack 已受理（远端将受控退出并重启）：转 reconnecting 并主动进入退避循环。
    // 上游随远端退出而 close——close 事件在 reconnecting 相位被忽略（重连循环自持）。
    this.rttMs = undefined
    this.reconnectAttempt = 1
    this.setPhase('reconnecting')
    this.scheduleReconnect()
    return { ok: true }
  }

  /** 等 runtime.restart.ack（远端受理回执；超时 / 上游断开 / 连接清场 reject）。 */
  private awaitRestartAck(requestId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRestartAck = null
        reject(new Error('重启请求超时：远端未回应 ack'))
      }, this.restartAckTimeoutMs)
      this.pendingRestartAck = {
        id: requestId,
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error: Error) => {
          clearTimeout(timer)
          reject(error)
        },
        timer,
      }
    })
  }

  // ── 生命周期（main.ts before-quit 调用） ─────────────────────

  /** 终局清理：断上游 + 停代理 + 清定时器 + idle 化（不广播——app 正在退出无消费方）。 */
  dispose(): Promise<void> {
    // 同 disconnect：退出路径不被在途握手拖到超时收敛
    this.handshake.terminate()
    const run = this.opChain.then(
      () => this.teardownRemoteState().then(() => { this.phase = 'idle' }),
      () => this.teardownRemoteState().then(() => { this.phase = 'idle' }),
    )
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  // ── 内部：teardown / 相位 / 广播 ─────────────────────────────

  /**
   * 清全部 remote 持有物（socket / 代理 / 定时器 / 凭据态）。代数递增使在途事件按代
   * 失效；不触碰 phase 与 failure（调用方裁决终态）。
   *
   * 复位只清「本代」持有物：proxy.stop() 是唯一的 await 点，等待期间 opChain 上可能已经
   * 排进下一个会话（失败清场不占 opChain），它的 teardown 与字段写入都发生在本函数恢复
   * 之前——恢复后若已换代，字段此刻属于新会话，一律不动（本代的代理已就地停掉）。
   */
  private async teardownRemoteState(): Promise<void> {
    const teardownGeneration = ++this.generation
    this.stopPing()
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.rejectPendingRestartAck('连接已断开，重启请求未确认')
    this.upstream = null
    this.handshake.terminate()
    if (this.proxy !== null) await this.proxy.stop()
    if (teardownGeneration !== this.generation) return
    this.proxy = null
    this.proxyPort = null
    this.activeRecordId = null
    this.activeToken = null
    this.target = null
    this.hostInfo = null
    this.rttMs = undefined
    this.reconnectAttempt = 0
  }

  /** 作废未决的 runtime.restart ack 等待（上游断开 / 连接清场）：错误分类 closed，detail 即原因。 */
  private rejectPendingRestartAck(detail: string): void {
    const pending = this.pendingRestartAck
    this.pendingRestartAck = null
    pending?.reject(new RemoteLinkError('closed', detail))
  }

  private setPhase(phase: RemoteLinkPhase): void {
    this.phase = phase
    this.pushStatus()
  }

  /** 状态推送（即时；相位变化与 attempt 变化走此口）。 */
  private pushStatus(): void {
    this.lastRttPushAt = this.now()
    this.deps.broadcast(RL_STATUS_UPDATED, this.getStatus())
  }

  /** 纯 RTT 更新的节流推送（任务规格 ~5s；相位推送已即时，不受此限）。 */
  private pushRttThrottled(): void {
    if (this.now() - this.lastRttPushAt < RTT_PUSH_THROTTLE_MS) return
    this.pushStatus()
  }

  /** RUNTIME_PORT 广播（载荷 = 装饰判定后的快照；本机无快照时不产空载荷）。 */
  private broadcastRuntimePort(): void {
    const snapshot = this.deps.getLocalSnapshot()
    if (snapshot === null) return
    this.deps.broadcast(RUNTIME_PORT, this.decorateSnapshot(snapshot))
  }

  // ── 内部：上游握手与会话维持 ─────────────────────────────────

  /**
   * 单次上游握手：WS open → auth 帧 → 等 auth.result → hostInfo/版本校验。
   * announce=true 时推进 connecting/authenticating/loading 相位（首连四步进度）；
   * 重连循环传 false（相位保持 reconnecting，进度由 attempt 计数承载）。
   * hostInfo 只随返回值带出、不写状态单点：写点归调用方，且必须在代数复查通过之后——
   * 握手在途时可能已被断开 / 改连作废，作废尝试的结果不得落到新会话的状态上。
   * 任何失败 throw RemoteLinkError（kind 已分类），ws 一律就地清杀不外漏。
   */
  private async handshakeOnce(host: string, port: number, token: string, announce: boolean, generation: number): Promise<{ ws: WebSocket; hostInfo: RuntimeHostInfo }> {
    if (announce) this.setPhase('connecting')
    // 入站帧上限与代理下游 server 同标尺（MAX_WS_PAYLOAD_BYTES 16 MiB）：ws 缺省 100 MiB，
    // 远端可推超尺单帧并整帧透传到 renderer——入站上限在远端方向同样生效
    const ws = new WebSocket(`ws://${host}:${port}`, { maxPayload: MAX_WS_PAYLOAD_BYTES })
    // 登记在途握手 socket（创建至握手终态）：awaitOpen/awaitFirstFrame 的 stale 失效只在
    // 监听注册时判一次，取消/清场要主动终止只能经登记簿（见 InFlightHandshake）
    this.handshake.register(ws)
    try {
      await awaitOpen(ws, this.connectTimeoutMs, generation !== this.generation)
      if (announce) this.setPhase('authenticating')
      ws.send(JSON.stringify({ type: 'auth', payload: { token } }))
      const frame: UpstreamAuthResultFrame | null = await awaitFirstFrame(ws, this.authTimeoutMs, generation !== this.generation)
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
      if (announce) this.setPhase('loading')
      return { ws, hostInfo }
    } catch (error) {
      terminateQuietly(ws)
      throw error
    } finally {
      this.handshake.release(ws)
    }
  }

  /** 上游会话接线（透传经代理；close → 断线策略；ping 循环启动）。 */
  private attachUpstream(ws: WebSocket, generation: number): void {
    const proxy = this.proxy
    if (proxy === null) return
    proxy.attachUpstream(ws, {
      onFrame: (raw) => this.onUpstreamFrame(raw),
      onClosed: () => this.onUpstreamClosed(generation),
    })
    this.startPing(ws)
  }

  /** 上游帧观察：runtime.restart.ack 匹配 pending（type 相同 + id 相同或回执缺 id）。 */
  private onUpstreamFrame(raw: string): void {
    const pending = this.pendingRestartAck
    if (pending === null) return
    const frame = parseFrame(raw)
    if (frame === null || frame.type !== REMOTE_RESTART_ACK_FRAME_TYPE) return
    if (frame.id !== undefined && frame.id !== pending.id) return
    this.pendingRestartAck = null
    pending.resolve()
  }

  /**
   * 上游断开（本端未发起——发起路径 teardown 先换代）：connected 态 → 断线策略
   * （代理已关全部下游）+ 进重连退避；其余相位（reconnecting 中 / teardown 后）由
   * 重连循环与 teardown 自持，此处忽略。
   */
  private onUpstreamClosed(generation: number): void {
    if (generation !== this.generation) return
    this.stopPing()
    this.upstream = null
    // ack 未到而上游先断（远端在回 ack 前退出 / 断连）：立即作废 ack 等待——否则要挂满
    // restartAckTimeoutMs 才报失败，期间 opChain 上排队的 disconnect / connect 全部阻塞
    this.rejectPendingRestartAck('远端在 ack 前断开')
    if (this.phase !== 'connected') return
    this.rttMs = undefined
    this.enterReconnecting()
  }

  /** 进入重连退避（attempt=1 起；phase=reconnecting）。 */
  private enterReconnecting(): void {
    this.reconnectAttempt = 1
    this.setPhase('reconnecting')
    this.scheduleReconnect()
  }

  /** 第 N 次重连前的等待时长（1s/2s/4s/8s 封顶；测试可注入序列）。 */
  private reconnectDelay(attempt: number): number {
    if (this.reconnectDelaysMs !== null) {
      const index = Math.min(attempt - 1, this.reconnectDelaysMs.length - 1)
      return this.reconnectDelaysMs[Math.max(index, 0)] ?? RECONNECT_MAX_DELAY_MS
    }
    return Math.min(RECONNECT_BASE_DELAY_MS * RECONNECT_BACKOFF_FACTOR ** (attempt - 1), RECONNECT_MAX_DELAY_MS)
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    const delay = this.reconnectDelay(this.reconnectAttempt)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.attemptReconnect()
    }, delay)
  }

  /**
   * 单次重连尝试：摘旧上游（restart 场景远端尚未断开时避免双连接）→ 解析拨号目标 →
   * 全握手 → 成功接回代理透传并回 connected；auth/版本/协议失败不可能收敛 → failed 终态；
   * timeout/closed → attempt+1 继续退避（不设次数上限——重连恢复是唯一自动通道，
   * 终止入口是 rl:disconnect 与用户重试）。
   *
   * 尝试在途期间可能被断开 / 改连作废（代数已换）：迟到的结果——无论成功还是失败——
   * 一律丢弃，不 failCurrent、不推状态、不排定时器（否则已 idle 的控制器被打成 failed、
   * 改连后的新会话被撕掉、idle 态残留退避定时器）。
   */
  private async attemptReconnect(): Promise<void> {
    if (this.phase !== 'reconnecting') return
    // 摘旧上游：ack 后远端可能尚未断开，旧 socket 仍在代理上（防双连接双透传）
    this.proxy?.detachUpstream()
    this.upstream = null
    const dial = this.resolveReconnectDialTarget()
    if (!dial.ok) {
      this.failCurrent(dial.kind, dial.detail)
      return
    }
    const { host, port, token } = dial.dialTarget
    const generation = ++this.generation
    try {
      const { ws, hostInfo } = await this.handshakeOnce(host, port, token, false, generation)
      if (generation !== this.generation || this.phase !== 'reconnecting') { terminateQuietly(ws); return }
      this.upstream = ws
      this.hostInfo = hostInfo
      // 状态目标跟随实际落点（按存档连的记录可能在重连前被编辑）
      this.target = { host, port }
      this.attachUpstream(ws, generation)
      this.reconnectAttempt = 0
      if (this.activeRecordId !== null) recordConnectedBestEffort(this.hosts, () => this.now(), this.activeRecordId)
      this.setPhase('connected')
    } catch (error) {
      this.handleReconnectFailure(error, generation)
    }
  }

  /**
   * 重连拨号目标解析。按存档连：每次重连从存档热取完整三元组——host/port/token 必须
   * 同源。只热取 token 会把轮换后的新凭据发给冻结的旧地址；只冻结地址则编辑记录后改址
   * 不生效。直连：目标与凭据冻结在 connect 时刻（没有存档可热取）。
   * 解析失败（存档已删 / 直连目标缺失）返回终态归因，调用方 failCurrent。
   */
  private resolveReconnectDialTarget():
    | { ok: true; dialTarget: { host: string; port: number; token: string } }
    | { ok: false; kind: RemoteLinkFailureKind; detail: string } {
    if (this.activeRecordId !== null) {
      const record = this.hosts.get(this.activeRecordId)
      if (record === null) {
        return { ok: false, kind: 'record-not-found', detail: '主机记录已被删除或凭据缺失，请重新发起连接' }
      }
      return { ok: true, dialTarget: { host: record.host, port: record.port, token: record.token } }
    }
    if (this.target === null || this.activeToken === null) {
      return { ok: false, kind: 'closed', detail: '重连目标缺失，请重新发起连接' }
    }
    return { ok: true, dialTarget: { host: this.target.host, port: this.target.port, token: this.activeToken } }
  }

  /**
   * 重连握手失败分流：迟到结果（代数已换 / 已不在重连态）静默丢弃；非 RemoteLinkError
   * 包装为 protocol-error 终态；重连不可能收敛的三类（auth-rejected / version-incompatible /
   * protocol-error）立即终态（重试没有意义，契约：不进退避）；timeout / closed 是瞬时故障
   * 形态，退避续试。
   */
  private handleReconnectFailure(error: unknown, generation: number): void {
    if (generation !== this.generation || this.phase !== 'reconnecting') return
    if (!(error instanceof RemoteLinkError)) {
      this.failCurrent('protocol-error', `重连异常：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (error.kind === 'auth-rejected' || error.kind === 'version-incompatible' || error.kind === 'protocol-error') {
      this.failCurrent(error.kind, error.message)
      return
    }
    // timeout / closed：瞬时故障形态，退避续试
    this.reconnectAttempt += 1
    this.pushStatus()
    this.scheduleReconnect()
  }

  /**
   * 已建立会话失败的终态收尾（重连不可收敛三类 / 目标缺失）：teardown + failed + 广播。
   * 清场同样不等完成（同 failConnect）；它跑在 opChain 之外，复位按代隔离。
   */
  private failCurrent(kind: RemoteLinkFailureKind, detail: string): void {
    void this.teardownRemoteState()
    this.fireTargetMigrationOnce()
    // 同 failConnect：failed 推送不携带旧会话的 target/hostInfo/rttMs
    this.target = null
    this.hostInfo = null
    this.rttMs = undefined
    this.phase = 'failed'
    this.failure = { kind, detail }
    this.pushStatus()
    this.broadcastRuntimePort()
  }

  // ── 内部：RTT 心跳 ────────────────────────────────────────────

  /** ws ping 循环（RTT 测量；ws 库自动回 pong，'pong' 事件只对应本端发出的 ping）。 */
  private startPing(ws: WebSocket): void {
    this.stopPing()
    this.lastPingSentAt = this.now()
    this.pingTimer = setInterval(() => {
      if (this.upstream !== ws || ws.readyState !== WebSocket.OPEN) {
        this.stopPing()
        return
      }
      this.lastPingSentAt = this.now()
      ws.ping()
    }, this.pingIntervalMs)
    ws.on('pong', () => {
      if (this.upstream !== ws) return
      this.rttMs = Math.max(this.now() - this.lastPingSentAt, 0)
      this.pushRttThrottled()
    })
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }
}
