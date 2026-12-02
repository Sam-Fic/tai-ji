/**
 * chat-log 记录追加 / 公告广播的落点（chat-log T-b2，从 message-bus.ts 抽取——总线本体保持
 * 路由、seq 分配与出站批职责，本模块负责记录帧富化、出站守卫后的记录化与已入账帧广播）。
 *
 * `enrichRecordFrame` 与 `recordize` 由 publish 同步段调用；`broadcastRecord` 只转发已由
 * flipAndSeed 写入日志的纪元公告，不经 publish，避免二次分配 seq 与二次记录化。
 * 非广播记录追加由 ChatLogBusSink.appendChatLogRecord 承担，同样不经 publish。
 */
import type { ServerMessage } from '@taiji/shared'
import type { SessionLog, SessionLogRecordKind, SessionLogRegistry } from '../session-log/session-log.js'
import type { BusClient, SessionBusState } from './types.js'
import { chatLogFrameClassOf, chatLogRecordKey, buildChatLogRecord } from './chat-log-frames.js'

/** 总线侧窄能力（本模块不持 MessageBus 本体，避免把 god object 传进来）。 */
export interface ChatLogRecordSinkHost { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 取（不建）session 总线状态；无 = 该 session 尚无总线条目。 */
  sessionStateOf(sessionId: string): SessionBusState | undefined
  /** 走既有出站批与广播段（序列化 + 逐订阅者 send）。 */
  broadcast(sessionId: string, frame: ServerMessage): void
}

export class ChatLogRecordSink {
  private frameObserver: ((sessionId: string, frame: ServerMessage) => void) | undefined
  /** 序列化前的载荷富化钩子（filelog R15：notice/fileChanges 的 afterOrdinal 注入点）。 */
  private frameEnricher: ((sessionId: string, frame: ServerMessage) => void) | undefined

  constructor(
    private readonly host: ChatLogRecordSinkHost,
    /** 日志查询（只读 get 语义——不 ensure：种子是日志的唯一创建者）。 */
    private readonly lookup: (sessionId: string) => SessionLog | undefined,
  ) {}

  setFrameObserver(observer: (sessionId: string, frame: ServerMessage) => void): void {
    this.frameObserver = observer
  }

  setFrameEnricher(enricher: (sessionId: string, frame: ServerMessage) => void): void {
    this.frameEnricher = enricher
  }

  /**
   * publish 同步段的记录化接线（T-b1 形态，T-b2 随抽取迁入本模块）：
   * - record 类：补 key（缺省时按帧类型提取）/ epoch（序列化前——wire 帧携带），出站守卫
   *   裁决后再入日志（guard 丢弃 = seq 回滚 = 该帧从未占位，日志不同步收）；
   * - hint / transient 类：只观测在飞块文本与运行中工具尾窗（不进日志，fact-check L01）。
   *
   * 取用只读 lookup 不 ensure：日志由 SessionLogSeeder 在 session 激活 / reattach 时创建
   * （api.md 挂点「冷启动种子」），种子未就绪 = 该 session 尚不切日志快照（session.history
   * 走 epoch 0 文件直读）。惰性建实例会让「未种子化日志」被误当已激活，且种子段整体替换
   * 会把窗口内追加的记录连 seq 空间一起冲掉。
   */
  enrichRecordFrame(sessionId: string, frame: ServerMessage): void {
    if (frame.type === 'message.message_end' || frame.type === 'message.entry_appended' || frame.type === 'session.snapshot') return
    // [chat-log filelog R15] 序列化前富化（wire 帧携带）：notice/fileChanges 的 afterOrdinal
    // 由尾读器水位注入——live 帧锚点与 runtime 记录（tailOrdinal）共用同一个值，重同步后
    // 同一提示行不再移位。必须在 lookup 之前：未种子化 session 的提示帧同样需要锚点。
    this.frameEnricher?.(sessionId, frame)
    const chatLogClass = chatLogFrameClassOf(frame.type)
    if (chatLogClass !== 'record') return
    const log = this.lookup(sessionId)
    if (log === undefined) return
    const payload = frame.payload as Record<string, unknown>
    if (typeof payload['key'] !== 'string' || payload['key'] === '') {
      const extracted = chatLogRecordKey(frame.type, payload)
      if (extracted !== '') payload['key'] = extracted
    }
    payload['epoch'] = log.epoch
  }

  /**
   * 出站守卫裁决后的记录化（recordize）：record 类入日志（构造失败走 buildChatLogRecord
   * 单一降级出口——warn + 丢弃该条，不中断流）；hint / transient 类观测在飞态。与 publish
   * 同一同步段完成（fact-check P1a）。
   */
  recordize(sessionId: string, finalFrame: ServerMessage): void {
    this.frameObserver?.(sessionId, finalFrame)
    if (finalFrame.type === 'message.message_end' || finalFrame.type === 'message.entry_appended' || finalFrame.type === 'session.snapshot') return
    const chatLogClass = chatLogFrameClassOf(finalFrame.type)
    const log = chatLogClass !== undefined ? this.lookup(sessionId) : undefined
    if (log === undefined || chatLogClass === undefined) return
    if (chatLogClass === 'record') {
      const seq = typeof finalFrame.seq === 'number' ? finalFrame.seq : 0
      const record = buildChatLogRecord(finalFrame, seq, log.epoch)
      if (record !== null) log.append(record)
      return
    }
    log.observe(finalFrame)
  }

  /** 广播一条已在日志中的记录帧（纪元翻转公告；不分配 seq、不入日志、不入 ring）。 */
  broadcastRecord(sessionId: string, frame: ServerMessage): void {
    if (this.host.sessionStateOf(sessionId) === undefined) return
    this.host.broadcast(sessionId, frame)
  }
}

/**
 * chat-log 的 bus 侧装配（从 message-bus.ts 抽取——总线本体保持路由、seq 分配与出站批职责，
 * 本类持 ChatLogRecordSink，并接上非广播记录追加、纪元公告广播与已入账帧广播段）。
 *
 * chat-log 一族的记录化与广播装配集中在此，总线本体只保留路由和发布编排。
 */

/** 总线侧窄能力（本类不持 MessageBus 本体）。 */
export interface ChatLogBusSinkHost {
  /** 取（不建）session 总线状态；无 = 该 session 尚无总线条目。 */
  sessionStateOf(sessionId: string): SessionBusState | undefined
  /** 取（惰性建）session 总线状态——appendChatLogRecord 需在同一同步段推进 seqCounter。 */
  ensureSessionState(sessionId: string): SessionBusState
  /** 走既有出站批与广播段（序列化 + 逐订阅者 send）。 */
  broadcastLoggedRecord(sessionId: string, frame: ServerMessage): void
  /** 广播段原语（payload 可为按连接挑帧的函数——见 message-bus.broadcastText）。 */
  broadcastText(
    sessionId: string,
    messageType: string,
    topic: 'stream' | 'transient',
    startedAt: number,
    subscribers: ReadonlySet<BusClient>,
    payload: string | ((ws: BusClient) => string),
  ): void
}

export class ChatLogBusSink {
  readonly sink: ChatLogRecordSink
  private readonly registry: SessionLogRegistry | undefined

  /**
   * @param registry 可缺省：未装配会话日志的 bus（测试替身 / 无 registry 注入）也建本类——
   *   它的广播段（broadcastLoggedRecord）是 delta_batch 的出站通道，与「有没有日志」正交
   *   （没有日志时 recordize / appendChatLogRecord 走 lookup 落空自然 no-op）。
   */
  constructor(
    private readonly host: ChatLogBusSinkHost,
    registry?: SessionLogRegistry,
  ) {
    this.registry = registry
    this.sink = new ChatLogRecordSink(
      {
        sessionStateOf: (sid) => host.sessionStateOf(sid),
        broadcast: (sid, frame) => host.broadcastLoggedRecord(sid, frame),
      },
      (sid) => registry?.get(sid),
    )
  }

  /**
   * 记录追加（只入日志、无 live 帧）。未种子化的 session 不建日志（与 publish 同口径：
   * 种子是唯一创建者——惰性建实例会让「未种子化日志」被误当已激活）。
   *
   * seq 取自 bus 同一 seqCounter 空间（记录序 = runtime 发布序），与 SessionLog.append 在同一同步段完成
   * （fact-check P1a）。
   */
  appendChatLogRecord(sessionId: string, record: { kind: SessionLogRecordKind; key: string; payload: unknown }): void {
    const log: SessionLog | undefined = this.registry?.get(sessionId)
    if (log === undefined) return
    const state = this.host.ensureSessionState(sessionId)
    state.seqCounter += 1
    log.append({ seq: state.seqCounter, epoch: log.epoch, kind: record.kind, key: record.key, payload: record.payload })
  }

  /**
   * 广播一条已在日志中的记录帧（T-b2 纪元翻转公告；api.md 挂点「epoch 翻转」）。
   *
   * 为什么不走 publish：publish 会再分配一个 seq 并对 record 帧二次记录化——epoch 记录由
   * SessionLogRegistry.flipAndSeed 随种子段一并写入（seq 取自 bus 预留号段），经 publish
   * 广播会产生第二条 epoch 记录（回放方翻转两次）。本方法只走既有出站批与广播段：不碰
   * seq 计数器、不碰日志、不写 ring（记录已在日志，ring 是旧回放源）。
   */
  broadcastChatLogRecord(sessionId: string, frame: ServerMessage): void {
    if (this.host.sessionStateOf(sessionId) === undefined) return
    this.host.broadcastLoggedRecord(sessionId, frame)
  }

  /**
   * 已入账记录帧的广播段（序列化 + 逐订阅者 send；不分配 seq、不入 ring）。
   *
   * 序列化失败 = 单一降级出口（warn + 丢帧，不中断流）——与 publish 的序列化失败同取向。
   */
  broadcastLoggedRecord(sessionId: string, frame: ServerMessage): void {
    const state = this.host.sessionStateOf(sessionId)
    if (state === undefined) return
    let payload: string
    try {
      payload = JSON.stringify(frame)
    } catch (e) {
      console.error('[message-bus] chat-log record broadcast serialization failed — frame dropped:', e)
      return
    }
    this.host.broadcastText(sessionId, frame.type, 'stream', Date.now(), state.subscribers, payload)
  }
}
