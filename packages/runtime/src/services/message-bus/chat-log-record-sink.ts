/**
 * chat-log 出站口的落点（文件即日志：从 message-bus.ts 抽取——总线本体保持路由、seq 分配
 * 与出站批职责，本模块负责尾读器的出站帧观察、序列化前的载荷富化与已入账帧广播段）。
 *
 * `recordize` 与 `enrichRecordFrame` 由 publish 同步段调用：前者把出站帧交给尾读器观察
 * （observeFrame 维护在飞状态 / 提示记录水位），后者只执行富化钩子（filelog R15：仅
 * message.notice 的 afterOrdinal 注入；file_changes 用尾读器自持 tailOrdinal，
 * changeSetInvalidated 为 live-only 不注入）。日志副本已随 session-log 退役（design.md G2）
 * ——本模块不再持有任何记录化状态。
 */
import type { ServerMessage } from '@taiji/shared'
import type { BusClient, SessionBusState } from './types.js'
import { DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS, guardSerializedOutboundFrame, type OutboundFrameGuardOptions } from './outbound-frame-registry.js'

/** 总线侧窄能力（本模块不持 MessageBus 本体，避免把 god object 传进来）。 */
export interface ChatLogBusSinkHost {
  /** 取（不建）session 总线状态；无 = 该 session 尚无总线条目。 */
  sessionStateOf(sessionId: string): SessionBusState | undefined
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
  private frameObserver: ((sessionId: string, frame: ServerMessage) => void) | undefined
  /** 序列化前的载荷富化钩子（filelog R15：仅 message.notice 的 afterOrdinal 注入点）。 */
  private frameEnricher: ((sessionId: string, frame: ServerMessage) => void) | undefined

  constructor(
    private readonly host: ChatLogBusSinkHost,
    private readonly guardOptions: OutboundFrameGuardOptions = DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS,
  ) {}

  /** 装配尾读器的出站帧观察口；recordize 同步段调用，覆盖不经 interpreter 的提示/变更帧。 */
  setFrameObserver(observer: (sessionId: string, frame: ServerMessage) => void): void {
    this.frameObserver = observer
  }

  /** 序列化前的载荷富化口（message.notice 的 afterOrdinal 注入；file_changes 用自持 tailOrdinal、changeSetInvalidated 不注入）。 */
  setFrameEnricher(enricher: (sessionId: string, frame: ServerMessage) => void): void {
    this.frameEnricher = enricher
  }

  /**
   * publish 同步段的富化接线：序列化前钩子（message.notice 的 afterOrdinal 由尾读器水位
   * 注入——live 帧锚点与 runtime 提示记录共用同一个值，重同步后同一提示行不再移位；
   * file_changes 用尾读器自持 tailOrdinal、changeSetInvalidated 为 live-only 不注入）。
   * 对话事实帧（message_end / entry_appended / session.snapshot）不参与。
   */
  enrichRecordFrame(sessionId: string, frame: ServerMessage): void {
    if (frame.type === 'message.message_end' || frame.type === 'message.entry_appended' || frame.type === 'session.snapshot') return
    this.frameEnricher?.(sessionId, frame)
  }

  /**
   * publish 同步段的观察接线：出站帧交给尾读器（维护在飞块 / 运行中工具尾窗 / 提示记录
   * 水位）。对话事实帧（message_end / entry_appended / session.snapshot）已在配对或尾读器
   * 自身路径处理，不重复观察。
   */
  recordize(sessionId: string, finalFrame: ServerMessage): void {
    if (finalFrame.type === 'message.message_end' || finalFrame.type === 'message.entry_appended' || finalFrame.type === 'session.snapshot') return
    this.frameObserver?.(sessionId, finalFrame)
  }

  /**
   * 已入账帧的广播段（序列化 + 逐订阅者 send；不分配 seq、不入 ring）。
   *
   * 序列化失败 = 单一降级出口（warn + 丢帧，不中断流）——与 publish 的序列化失败同取向。
   * 合并批出站同样过 C-comm-14 等价双档判定（`message.delta_batch` 不经 publish 检查段，
   * 超 32MB 整条丢弃——批未登记大字段，与 registry miss 兜底同语义）。
   */
  broadcastLoggedRecord(sessionId: string, frame: ServerMessage): void {
    const state = this.host.sessionStateOf(sessionId)
    if (state === undefined) return
    let payload: string
    try {
      payload = JSON.stringify(frame)
    } catch (e) {
      console.error('[message-bus] chat-log frame broadcast serialization failed — frame dropped:', e)
      return
    }
    if (!guardSerializedOutboundFrame(frame.type, sessionId, payload, this.guardOptions)) return
    this.host.broadcastText(sessionId, frame.type, 'stream', Date.now(), state.subscribers, payload)
  }
}
