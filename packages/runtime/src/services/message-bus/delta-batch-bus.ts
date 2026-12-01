/**
 * delta 同拍合并器的 bus 侧装配（chat-log perf-batch 枝，从 message-bus.ts 抽取）。
 *
 * 存在理由：message-bus.ts 有 max-lines 预算，而 delta 合批 / body 订阅过滤是一族自包含的
 * 关注点（合并器 + 出站分化 + 订阅簿记）。本类持合并器实例并把 bus 的窄能力接给它；总线
 * 本体委托 delta 折算、帧前冲刷、记录回收、ack、订阅生命周期与清场。
 *
 * 零定时器：本类不新增任何调度原语，节拍只有 DeltaBatchCoalescer 的 queueMicrotask。
 */
import type { ServerMessage } from '@taiji/shared'
import type { SessionLogRegistry } from '../session-log/session-log.js'
import { chatLogConfig, type ChatLogDeltaMode } from '../session-log/config.js'
import type { BusClient } from './types.js'
import type { SessionBusState } from './types.js'
import { DeltaBatchCoalescer, toPendingDelta } from './delta-batch-coalescer.js'

/** 总线侧窄能力（本类不持 MessageBus 本体，避免把 god object 传进来）。 */
export interface DeltaBatchBusHost { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** per-session 总线状态表（订阅者集合的读源）。 */
  sessions: Map<string, SessionBusState>
  /** 走既有出站批与广播段（序列化一次 + 逐订阅者 send）。 */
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
  /** 在飞观测（chatLogSink.recordize 的 transient 分支）。 */
  recordize(sessionId: string, frame: ServerMessage): void
  /** 该 session 当前的 chat-log 纪元（未种子化 = 0）。 */
  epochOf(sessionId: string): number
}

export class DeltaBatchBusAdapter {
  /** delta 通道形态（启动读取一次；缺省 batch）。 */
  readonly mode: ChatLogDeltaMode
  readonly coalescer: DeltaBatchCoalescer

  constructor(private readonly host: DeltaBatchBusHost, registry?: SessionLogRegistry) {
    this.mode = chatLogConfig().deltaMode
    this.coalescer = new DeltaBatchCoalescer({
      sendTo: (sid, client, frame) => this.sendTo(sid, client as BusClient, frame),
      broadcast: (sid, frame) => this.host.broadcastLoggedRecord(sid, frame),
      broadcastSelective: (sid, pick) => this.broadcastSelective(sid, pick),
      observe: (sid, frame) => this.host.recordize(sid, frame),
      epochOf: (sid) => registry?.get(sid)?.epoch ?? 0,
      subscribersOf: (sid) => this.host.sessions.get(sid)?.subscribers ?? [],
      seqOf: (sid) => this.host.sessions.get(sid)?.seqCounter ?? 0,
    })
  }

  /** 该帧是否走同拍合并（batch / both 模式的逐条 delta）。 */
  isCoalescedDelta(type: string): boolean {
    return this.mode !== 'legacy' && (type === 'message.text_delta' || type === 'message.thinking_delta')
  }

  /** 折算一条逐条 delta 进待发批（publish 的 delta 分支）。 */
  offer(sessionId: string, message: ServerMessage): void {
    this.coalescer.offer(sessionId, toPendingDelta(message))
  }

  /** 顺序保证：任何非 delta 帧发布前冲刷待发批。 */
  beforeFrame(sessionId: string, _frame: ServerMessage): void {
    this.coalescer.flushBefore(sessionId)
  }

  afterFrame(sessionId: string, frame: ServerMessage): void {
    this.coalescer.reclaimAuthoritative(sessionId, frame)
  }

  /** 订阅建立：以 subscribe reply 的记录边界初始化该连接的背压基线。 */
  registerSubscriber(sessionId: string, ws: BusClient, watermark: number): void {
    this.coalescer.registerSubscriber(sessionId, ws, watermark)
  }

  /** 订阅成员变化：删除退订连接的 held / ack / body 订阅，其余连接不受影响。 */
  subscribersChanged(sessionId: string, removedClient?: BusClient): void {
    this.coalescer.subscribersChanged(sessionId, removedClient)
  }

  /** [chat-log conflation-ack] 消费方回水位（`client.ack`）：更新已 ack 水位并放行追平的扣留批。 */
  acknowledge(sessionId: string, watermark: number, client?: BusClient): void {
    this.coalescer.acknowledge(sessionId, watermark, client)
  }

  /** session 清场：丢弃待发批（提示可丢，事实记录不受影响）。 */
  dispose(sessionId: string): void {
    this.coalescer.dispose(sessionId)
  }

  /** body.subscribe：登记该连接的思考正文订阅（此后批帧携带该块 delta）。幂等。 */
  subscribeBody(sessionId: string, ws: BusClient, key: string, contentIndex: number): void {
    this.coalescer.subscribeBody(sessionId, ws, key, contentIndex)
  }

  /** 单连接定向出站：复用既有广播段，订阅者集合只含目标连接。 */
  private sendTo(sessionId: string, client: BusClient, frame: ServerMessage): void {
    let payload: string
    try {
      payload = JSON.stringify(frame)
    } catch (e) {
      console.error('[message-bus] delta_batch serialization failed — frame dropped:', e)
      return
    }
    this.host.broadcastText(sessionId, 'message.delta_batch', 'transient', Date.now(), new Set([client]), payload)
  }

  /**
   * 按连接挑帧的广播（body.subscribe 出站过滤）：每种帧只序列化一次（memo），逐订阅者按
   * `pick` 的结果发对应那份。只在存在 body 订阅时被调用——否则走单 payload 快路。
   */
  private broadcastSelective(sessionId: string, pick: (client: BusClient) => ServerMessage): void {
    const state = this.host.sessions.get(sessionId)
    if (state === undefined) return
    const serialized = new Map<ServerMessage, string>()
    this.host.broadcastText(sessionId, 'message.delta_batch', 'transient', Date.now(), state.subscribers, (ws) => {
      const frame = pick(ws)
      let payload = serialized.get(frame)
      if (payload === undefined) {
        try {
          payload = JSON.stringify(frame)
        } catch (e) {
          console.error('[message-bus] delta_batch selective serialization failed — frame dropped:', e)
          return '{}'
        }
        serialized.set(frame, payload)
      }
      return payload
    })
  }
}
